// lib/capture.mjs — process lifecycle + frame framing ONLY.
//
// All knowledge of *how* to capture/encode (sources, encoders, ffmpeg argv,
// capability probes, defaults) lives in lib/pipeline.mjs (single source of truth)
// and is consumed here through an injected `pipeline` interface (dependency
// inversion). This module owns: lazy per-channel process start/stop, restart on
// crash, JPEG SOI/EOI framing + change-dedup + heartbeat, and Annex-B NAL framing
// + GOP-head cache. It knows nothing about argv layout or the wire protocol.
//
//   const cap = new CaptureEngine({ screen, logger, pipeline? });
//   await cap.start();                 // resolves ffmpeg + source + encoder
//   const off = cap.subscribe('jpeg', (buf) => ws.sendBinary(buf));
//   cap.subscribe('h264', (nal) => ws.sendBinary(nal), (head) => head.forEach(...));
//   cap.stats(); cap.stop();

import { spawn } from 'node:child_process';
import defaultPipeline from './pipeline.mjs';

// ---- JPEG frame splitter: SOI(FFD8) ... EOI(FFD9) ----
function* jpegFrames(state) {
  for (;;) {
    const buf = state.buf;
    const soi = buf.indexOf(Buffer.from([0xff, 0xd8]));
    if (soi < 0) { state.buf = buf.length > 1 ? buf.subarray(buf.length - 1) : Buffer.alloc(0); return; }
    const eoi = buf.indexOf(Buffer.from([0xff, 0xd9]), soi + 2);
    if (eoi < 0) { state.buf = buf.subarray(soi); return; } // wait for rest of frame
    const frame = buf.subarray(soi, eoi + 2);
    state.buf = buf.subarray(eoi + 2);
    yield frame;
  }
}

// ---- Annex-B NAL splitter ----
function findStartCode(buf, from) {
  for (let i = from; i + 2 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) return { pos: i, len: 3 };
      if (i + 3 < buf.length && buf[i + 2] === 0 && buf[i + 3] === 1) return { pos: i, len: 4 };
    }
  }
  return null;
}
function* nalUnits(state) {
  for (;;) {
    const buf = state.buf;
    const first = findStartCode(buf, 0);
    if (!first) { state.buf = Buffer.alloc(0); return; }
    const next = findStartCode(buf, first.pos + first.len);
    if (!next) { state.buf = buf.subarray(first.pos); return; } // incomplete NAL
    const nal = buf.subarray(first.pos, next.pos);
    state.buf = buf.subarray(next.pos);
    yield nal;
  }
}
const nalType = (nal) => (nal.length > 4 ? (nal[nal[3] === 1 ? 4 : 3] & 0x1f) : 0);

export class CaptureEngine {
  constructor(opts = {}) {
    this.pipeline = opts.pipeline ?? defaultPipeline;
    const D = this.pipeline.DEFAULTS;
    this.logger = opts.logger ?? console;
    this.screen = opts.screen ?? { width: 1920, height: 1080 };
    this.maxWidth = opts.maxWidth ?? D.maxWidth;
    this.h264MaxWidth = opts.h264MaxWidth ?? D.h264MaxWidth;
    this.jpegFps = opts.jpegFps ?? D.jpegFps;
    this.h264Fps = opts.h264Fps ?? D.h264Fps;
    this._h264FpsExplicit = opts.h264Fps != null;
    this.gpuDirectFps = opts.gpuDirectFps ?? D.gpuDirectFps ?? 60;
    this.bitrateKbps = opts.bitrateKbps ?? D.bitrateKbps;
    this.jpegQuality = opts.jpegQuality ?? D.jpegQuality;
    // Evolutionary-tuner genes (forwarded to buildChannelArgs / encoder args).
    this.gopSeconds = opts.gopSeconds ?? D.gopSeconds;
    this.bufMult = opts.bufMult ?? D.bufMult;
    this.mfScenario = opts.mfScenario ?? D.mfScenario;
    this.mfRateControl = opts.mfRateControl ?? D.mfRateControl;
    // Resource/stability genes (phase-3 GA): jpegIdleFps>0 → while the h264 channel
    // has viewers (human watching the GPU path), run the expensive JPEG 4K-readback
    // channel at this lower fps; full jpegFps returns when h264 has no viewers.
    // watchdogMs>0 → restart a channel that produced no output for that long while
    // viewers are attached (silent-stall self-heal).
    this.jpegIdleFps = opts.jpegIdleFps ?? D.jpegIdleFps ?? 0;
    this.watchdogMs = opts.watchdogMs ?? D.watchdogMs ?? 0;
    this.watchdogRestarts = 0;
    this.graceMs = opts.graceMs ?? 4000;
    this.heartbeatMs = opts.heartbeatMs ?? 5000;
    this.preferredSource = opts.captureSource ?? D.captureSource;
    this.forceEncoder = opts.forceEncoder ?? null;
    this.ffmpeg = null;
    this.ffmpegConfigured = opts.ffmpeg ?? null;
    this.source = null;
    this.encoder = null;
    this._lastGoodEncoder = null;
    this._reselectTimer = null;
    this._reselectDelay = 5000;
    this.gpuScale = false;
    this.gpuDirect = false;
    this.encoderInfo = null;
    this._blacklist = [];
    this.available = false;
    this._stopped = false;
    this._started = false;
    this._startPromise = null;

    const mk = () => ({
      proc: null, pendingProc: null, viewers: new Set(), buf: Buffer.alloc(0), stopTimer: null,
      restartTimer: null, frames: 0, sent: 0, dup: 0, fps: 0, emaInterval: 0, frameStamps: [],
      lastArrival: 0, lastSentAt: 0, stderr: [], runningFps: 0, respawnMs: 1000,
    });
    this.jpeg = mk();
    this.jpeg.last = null;
    this.h264 = mk();
    this.h264.gopHead = [];
    this.h264.nals = 0;
    this.h264.bytes = 0;
    if (this.watchdogMs > 0) {
      this._watchdog = setInterval(() => this._watchdogTick(), Math.min(1000, this.watchdogMs / 2));
      this._watchdog.unref?.();
    }
    // S3: sleep/resume detection. performance.now() freezes across suspend on some
    // platforms, so watch the WALL clock: a jump far beyond the tick interval means
    // the machine slept (or the clock stepped). ffmpeg capture pipelines rarely
    // survive suspend, so rebuild any live channel from scratch on resume.
    this.resumeGapMs = opts.resumeGapMs ?? 8000;
    this.resumeRebuilds = 0;
    this.qualityChanges = 0;
    this.onResume = opts.onResume ?? null; // host hook: refresh input geometry after resume
    this._lastWall = Date.now();
    this._resumeTimer = setInterval(() => this._resumeTick(), 2000);
    this._resumeTimer.unref?.();
  }

  // Effective JPEG fps: drop to the idle tier while a human watches via h264.
  _jpegEffectiveFps() {
    if (this.jpegIdleFps > 0 && this.jpegIdleFps < this.jpegFps && this.h264.viewers.size > 0) return this.jpegIdleFps;
    return this.jpegFps;
  }

  // Respawn the JPEG channel when its effective fps tier changes (h264 viewer
  // join/leave). Rare transition; short respawn gap, keeps ch.last for late joiners.
  _adaptJpeg() {
    const ch = this.jpeg;
    if (!ch.proc || this._stopped) return;
    const want = this._jpegEffectiveFps();
    if (ch.runningFps === want) return;
    ch.respawnMs = 100; // fast restart for a deliberate tier switch
    try { ch.proc.kill(); } catch {}
  }

  _watchdogTick() {
    if (this._stopped) return;
    const now = performance.now();
    for (const name of ['jpeg', 'h264']) {
      const ch = this[name];
      if (ch.viewers.size === 0) continue;
      if (ch.proc && ch.lastArrival && now - ch.lastArrival > this.watchdogMs) {
        this.watchdogRestarts++;
        this.logger?.warn?.(`[rsp-agent] ${name} stalled ${Math.round(now - ch.lastArrival)}ms with viewers; watchdog restart`);
        ch.lastArrival = 0;
        try { ch.proc.kill(); } catch {}
      } else if (!ch.proc && !ch.pendingProc && !ch.restartTimer && !ch.stopTimer && this._started) {
        // self-heal: viewers attached but no process and no pending (re)start
        this._spawnChannel(name);
      }
    }
  }

  start() {
    if (this._startPromise) return this._startPromise;
    this._startPromise = (async () => {
      const P = this.pipeline;
      this.ffmpeg = await P.resolveFfmpeg(this.ffmpegConfigured, this.logger);
      if (this.ffmpeg) {
        this.source = await P.selectSource(this.ffmpeg, this.preferredSource, this.screen, this.logger);
        const selOpts = { screen: this.screen, h264Fps: this.h264Fps, h264MaxWidth: this.h264MaxWidth, gpuDirectFps: this.gpuDirectFps, exclude: this._blacklist, forceEncoder: this.forceEncoder };
        if (P.selectChannels) {
          const sel = await P.selectChannels(this.ffmpeg, this.logger, selOpts);
          this.encoder = sel.encoder; this.gpuScale = !!sel.gpuScale; this.gpuDirect = !!sel.gpuDirect; this.encoderInfo = sel.info ?? null;
          this._lastGoodEncoder = this.encoder;
          // Pure-GPU direct encode sustains the display refresh rate; lift the
          // viewer channel to 60fps unless the operator pinned h264Fps explicitly.
          if (this.gpuDirect && !this._h264FpsExplicit) this.h264Fps = this.gpuDirectFps;
        } else {
          this.encoder = await P.selectEncoder(this.ffmpeg, this.logger);
          this._lastGoodEncoder = this.encoder;
        }
      }
      this.available = !!this.ffmpeg && !!this.source;
      this._started = true;
      return { ffmpeg: this.ffmpeg, source: this.source, encoder: this.encoder, gpuScale: this.gpuScale, gpuDirect: this.gpuDirect, h264Fps: this.h264Fps };
    })();
    return this._startPromise;
  }

  _channelOpts(channel) {
    return {
      channel, source: this.source, encoder: this.encoder, screen: this.screen,
      gpuScale: this.gpuScale, gpuDirect: this.gpuDirect,
      maxWidth: this.maxWidth, h264MaxWidth: this.h264MaxWidth,
      jpegFps: this.jpegFps, h264Fps: this.h264Fps,
      bitrateKbps: this.bitrateKbps, jpegQuality: this.jpegQuality,
      gopSeconds: this.gopSeconds, bufMult: this.bufMult,
      mfScenario: this.mfScenario, mfRateControl: this.mfRateControl,
    };
  }

  _spawnChannel(channel) {
    const ch = this[channel];
    // Item4: never spawn without a live audience — a start()/subscribe race that
    // resolves after the last viewer left would otherwise leave an orphan ffmpeg.
    if (ch.proc || ch.pendingProc || this._stopped || !this.ffmpeg || !this.source || ch.viewers.size === 0) return;
    if (channel === 'h264' && !this.encoder) return;
    const o = this._channelOpts(channel);
    if (channel === 'jpeg') { o.jpegFps = this._jpegEffectiveFps(); ch.runningFps = o.jpegFps; }
    const args = this.pipeline.buildChannelArgs(o);
    const proc = spawn(this.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    ch.proc = proc;
    ch.buf = Buffer.alloc(0);
    ch.spawnedAt = performance.now();
    ch.lastArrival = 0;
    proc.stdout.on('data', (d) => this._onData(channel, d));
    proc.stderr.on('data', (d) => { ch.stderr.push(d.toString()); if (ch.stderr.length > 10) ch.stderr.shift(); });
    proc.on('error', (err) => { this.logger?.warn?.(`[rsp-agent] ${channel} ffmpeg error: ${err.message}`); if (ch.proc === proc) ch.proc = null; });
    proc.on('exit', (code) => {
      if (ch.proc === proc) ch.proc = null;
      this._onChannelExit(channel, ch, proc, code);
    });
  }

  // Shared crash/exit policy for a channel's CURRENT process (spawn + handover paths).
  _onChannelExit(channel, ch, proc, code) {
    if (proc.__retired) return; // replaced by an atomic handover / resume rebuild, not a crash
    if (ch.pendingProc) return; // handover in flight: the candidate provides continuity
    if (this._stopped || ch.viewers.size === 0) return;
    // Runtime health降级 (Sunshine-style): an encoder that dies within 3s of
    // spawn, twice running, is unhealthy on THIS machine right now (driver
    // contention, GPU reset). Blacklist it and re-probe the ladder without it.
    const alive = performance.now() - (ch.spawnedAt ?? 0);
    const early = alive < 3000;
    // Item2: a merely-long-lived run must NOT zero the consecutive-early-fail
    // counter (that made the blacklist unreachable for spaced early crashes);
    // only a genuinely healthy >=30s run clears it.
    if (early) ch.earlyFails = (ch.earlyFails ?? 0) + 1;
    else if (alive > 30000) ch.earlyFails = 0;
    if (channel === 'h264' && ch.earlyFails >= 2 && this.encoder && this.pipeline.selectChannels) {
      this._blacklist.push(this.encoder);
      this.logger?.warn?.(`[rsp-agent] h264 encoder ${this.encoder} crashed early x${ch.earlyFails}; blacklisting and re-probing`);
      ch.earlyFails = 0;
      this._reselectEncoder().then(() => { if (ch.viewers.size > 0 && this.encoder) this._spawnChannel(channel); });
      return;
    }
    // Item2: exponential restart backoff 1s→2s→4s→… capped 30s; reset to 1s only
    // after a healthy >=10s run so consecutive crashes widen the gap.
    const delay = ch.respawnMs ?? 1000;
    ch.respawnMs = alive > 10000 ? 1000 : Math.min(30000, delay * 2);
    this.logger?.warn?.(`[rsp-agent] ${channel} ffmpeg exited (code=${code}); restarting in ${delay}ms`);
    ch.restartTimer = setTimeout(() => { ch.restartTimer = null; if (ch.viewers.size > 0) this._spawnChannel(channel); }, delay);
    ch.restartTimer.unref?.();
  }

  // S1/S2: atomic quality switch. Spawn the replacement pipeline FIRST and only
  // retire the old one once the replacement emits its first frame — viewers see a
  // continuous stream (h264 gets a fresh SPS/PPS/IDR; JPEG keeps ch.last). If the
  // candidate dies or stays silent, the old stream keeps running untouched.
  _restartChannel(channel) {
    const ch = this[channel];
    if (this._stopped || !this.ffmpeg || !this.source) return;
    if (channel === 'h264' && !this.encoder) return;
    if (!ch.proc || ch.pendingProc || ch.viewers.size === 0) return; // nothing live / no audience to switch
    const old = ch.proc;
    const o = this._channelOpts(channel);
    if (channel === 'jpeg') o.jpegFps = this._jpegEffectiveFps();
    const args = this.pipeline.buildChannelArgs(o);
    let proc;
    try { proc = spawn(this.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
    catch (e) { this.logger?.warn?.(`[rsp-agent] ${channel} quality-switch spawn failed: ${e.message}`); return; }
    ch.pendingProc = proc;
    const newFps = channel === 'jpeg' ? o.jpegFps : null;
    let handed = false;
    const handover = () => {
      if (handed || this._stopped) return;
      handed = true;
      ch.pendingProc = null;
      old.__retired = true;
      old.stdout.removeAllListeners('data');
      old.stderr.removeAllListeners('data');
      ch.proc = proc;
      ch.buf = Buffer.alloc(0);
      ch.lastArrival = 0;
      ch.spawnedAt = performance.now();
      if (newFps != null) ch.runningFps = newFps;
      try { old.kill(); } catch {}
    };
    proc.stdout.on('data', (d) => { if (!handed) handover(); if (ch.proc === proc) this._onData(channel, d); });
    proc.stderr.on('data', (d) => { ch.stderr.push(d.toString()); if (ch.stderr.length > 10) ch.stderr.shift(); });
    proc.on('error', (err) => {
      this.logger?.warn?.(`[rsp-agent] ${channel} quality-switch ffmpeg error: ${err.message}`);
      if (ch.pendingProc === proc) ch.pendingProc = null;
      if (handed && ch.proc === proc) ch.proc = null;
    });
    proc.on('exit', (code) => {
      if (ch.pendingProc === proc) ch.pendingProc = null;
      if (!handed) {
        this.logger?.warn?.(`[rsp-agent] ${channel} quality-switch candidate exited (code=${code}) before first frame; keeping current stream`);
        return;
      }
      if (ch.proc === proc) ch.proc = null;
      this._onChannelExit(channel, ch, proc, code);
    });
    const abort = setTimeout(() => {
      if (!handed && ch.pendingProc === proc) {
        ch.pendingProc = null;
        this.logger?.warn?.(`[rsp-agent] ${channel} quality-switch candidate silent 5s; aborting, keeping current stream`);
        try { proc.kill(); } catch {}
      }
    }, 5000);
    abort.unref?.();
  }

  // S1: runtime capture re-tune. Applies bounded knobs, then atomically restarts
  // only the channels whose knobs changed. Returns the effective quality snapshot.
  setQuality(q = {}) {
    const applied = {};
    const num = (k, lo, hi) => {
      if (typeof q[k] !== 'number' || !Number.isFinite(q[k])) return;
      this[k] = Math.min(hi, Math.max(lo, Math.round(q[k])));
      applied[k] = this[k];
    };
    num('bitrateKbps', 100, 50000);
    num('h264Fps', 1, 120);
    num('h264MaxWidth', 320, 7680);
    num('jpegFps', 1, 120);
    num('jpegQuality', 1, 31);
    num('maxWidth', 320, 7680);
    if (applied.h264Fps != null) this._h264FpsExplicit = true; // operator pinned; don't auto-lift to gpuDirectFps
    if (applied.bitrateKbps != null || applied.h264Fps != null || applied.h264MaxWidth != null) this._restartChannel('h264');
    if (applied.jpegFps != null || applied.jpegQuality != null || applied.maxWidth != null) this._restartChannel('jpeg');
    this.qualityChanges++;
    return this.quality();
  }

  quality() {
    return {
      bitrateKbps: this.bitrateKbps, h264Fps: this.h264Fps, h264MaxWidth: this.h264MaxWidth,
      jpegFps: this.jpegFps, jpegQuality: this.jpegQuality, maxWidth: this.maxWidth,
      h264FpsExplicit: this._h264FpsExplicit,
    };
  }

  // S3: geometry refresh after resume / remote resolution change. Returns whether
  // the capture dimensions changed (live channels are atomically restarted).
  setScreen(screen) {
    if (!screen || !screen.width || !screen.height) return false;
    const changed = screen.width !== this.screen.width || screen.height !== this.screen.height;
    this.screen = { ...this.screen, ...screen };
    if (changed) for (const name of ['jpeg', 'h264']) if (this[name].proc) this._restartChannel(name);
    return changed;
  }

  _resumeTick() {
    if (this._stopped) return;
    const now = Date.now();
    const gap = now - this._lastWall;
    this._lastWall = now;
    if (gap <= 2000 + this.resumeGapMs) return;
    this.resumeRebuilds++;
    this.logger?.warn?.(`[rsp-agent] wall-clock gap ${gap}ms (sleep/resume); rebuilding live capture channels`);
    for (const name of ['jpeg', 'h264']) {
      const ch = this[name];
      if (ch.pendingProc) { try { ch.pendingProc.kill(); } catch {} ch.pendingProc = null; }
      if (ch.proc) { ch.proc.__retired = true; try { ch.proc.kill(); } catch {} ch.proc = null; }
      ch.buf = Buffer.alloc(0);
      ch.lastArrival = 0;
      if (ch.viewers.size > 0) this._spawnChannel(name);
    }
    // Geometry may have changed across suspend (dock/undock, remote resolution
    // change): let the host re-query the input helper and call setScreen().
    try { this.onResume?.(); } catch {}
  }

  async _reselectEncoder() {
    try {
      const sel = await this.pipeline.selectChannels(this.ffmpeg, this.logger, {
        screen: this.screen, h264Fps: this.h264Fps, h264MaxWidth: this.h264MaxWidth,
        gpuDirectFps: this.gpuDirectFps, exclude: this._blacklist, reprobe: true,
      });
      this.encoder = sel.encoder; this.gpuScale = !!sel.gpuScale; this.gpuDirect = !!sel.gpuDirect; this.encoderInfo = sel.info ?? null;
      this._lastGoodEncoder = this.encoder;
      this._reselectDelay = 5000;
      if (this.gpuDirect && !this._h264FpsExplicit) this.h264Fps = this.gpuDirectFps;
      this.logger?.info?.(`[rsp-agent] re-probed encoder → ${this.encoder ?? 'none'} (gpuScale=${this.gpuScale}, gpuDirect=${this.gpuDirect})`);
    } catch (e) {
      // Item3: a failed re-probe must NOT leave encoder=null forever (the h264
      // channel would stay dead). Fall back to the last known-good encoder and
      // schedule a bounded retry so the channel keeps producing frames.
      this.logger?.warn?.('[rsp-agent] encoder re-probe failed: ' + e.message + '; keeping last-good + scheduled retry');
      this.encoder = this._lastGoodEncoder ?? this.encoder;
      this._scheduleReselect();
    }
  }

  // Item3: bounded backoff retry of a failed encoder re-probe; respawns h264 once
  // a usable encoder is back and viewers are still attached.
  _scheduleReselect() {
    if (this._stopped || this._reselectTimer) return;
    const delay = this._reselectDelay ?? 5000;
    this._reselectDelay = Math.min(30000, delay * 2);
    this._reselectTimer = setTimeout(() => {
      this._reselectTimer = null;
      this._reselectEncoder().then(() => {
        if (!this._stopped && this.encoder && this.h264.viewers.size > 0 && !this.h264.proc) this._spawnChannel('h264');
      });
    }, delay);
    this._reselectTimer.unref?.();
  }

  // Item1: fps must count PARSED frames / VCL NALs, not stdout chunks (one chunk
  // can carry several frames ⇒ the old chunk-EMA reported a phantom 2:1 drop).
  // A sliding 1000ms window of per-frame timestamps is exact even when frames
  // arrive bursted inside a single chunk.
  _tickFrame(ch, now) {
    const stamps = ch.frameStamps;
    stamps.push(now);
    const cutoff = now - 1000;
    while (stamps.length && stamps[0] < cutoff) stamps.shift();
    ch.fps = stamps.length;
  }

  _onData(channel, chunk) {
    const ch = this[channel];
    const now = performance.now();
    ch.lastArrival = now;
    ch.buf = ch.buf.length ? Buffer.concat([ch.buf, chunk]) : chunk;

    if (channel === 'jpeg') {
      for (const frame of jpegFrames(ch)) {
        ch.frames++;
        this._tickFrame(ch, now);
        const isDup = ch.last && frame.length === ch.last.length && frame.equals(ch.last);
        ch.last = frame;
        const heartbeat = now - ch.lastSentAt >= this.heartbeatMs;
        if (isDup && !heartbeat) { ch.dup++; continue; }
        ch.sent++;
        ch.lastSentAt = now;
        for (const cb of ch.viewers) { try { cb(frame); } catch {} }
      }
    } else {
      for (const nal of nalUnits(ch)) {
        ch.frames++;
        ch.nals++;
        ch.bytes += nal.length;
        const type = nalType(nal);
        // Only VCL slices (non-IDR=1 / IDR=5) are displayable frames; SPS/PPS/SEI
        // must not inflate the fps counter.
        if (type === 1 || type === 5) this._tickFrame(ch, now);
        // cache GOP head (SPS=7, PPS=8, IDR=5) for late joiners
        if (type === 7 || type === 8) {
          ch.gopHead = ch.gopHead.filter((n) => nalType(n) !== type);
          ch.gopHead.push(nal);
        } else if (type === 5) {
          ch.gopHead = ch.gopHead.filter((n) => nalType(n) !== 5);
          ch.gopHead.push(nal);
          ch.gopHead.sort((a, b) => nalType(a) - nalType(b));
        }
        for (const cb of ch.viewers) { try { cb(nal); } catch {} }
      }
    }
  }

  // subscribe(channel, cb[, onHead]) -> unsubscribe fn
  subscribe(channel, cb, onHead) {
    const ch = this[channel];
    ch.viewers.add(cb);
    if (ch.stopTimer) { clearTimeout(ch.stopTimer); ch.stopTimer = null; }
    if (channel === 'h264' && onHead && ch.gopHead.length) {
      for (const nal of ch.gopHead) { try { onHead(nal); } catch {} }
    }
    if (!ch.proc) {
      if (channel === 'h264') {
        this.start().then(() => this._spawnChannel(channel));
      } else {
        this._spawnChannel(channel);
      }
    }
    // h264 viewer count drives the JPEG idle tier (resource gene).
    if (channel === 'h264') this._adaptJpeg();
    return () => {
      ch.viewers.delete(cb);
      if (ch.viewers.size === 0 && !ch.stopTimer) {
        ch.stopTimer = setTimeout(() => this._stopChannel(channel), this.graceMs);
        ch.stopTimer.unref?.();
      }
      if (channel === 'h264') this._adaptJpeg();
    };
  }

  _stopChannel(channel) {
    const ch = this[channel];
    ch.stopTimer = null;
    if (ch.viewers.size > 0) return;
    if (ch.restartTimer) { clearTimeout(ch.restartTimer); ch.restartTimer = null; }
    if (ch.pendingProc) { ch.pendingProc.__retired = true; try { ch.pendingProc.kill(); } catch {} ch.pendingProc = null; }
    if (ch.proc) { try { ch.proc.kill(); } catch {} ch.proc = null; }
    ch.buf = Buffer.alloc(0);
  }

  stats() {
    const j = this.jpeg, h = this.h264;
    return {
      available: this.available,
      ffmpeg: this.ffmpeg,
      source: this.source,
      encoder: this.encoder,
      gpuScale: this.gpuScale,
      gpuDirect: this.gpuDirect,
      h264Fps: this.h264Fps,
      encoderInfo: this.encoderInfo ? { hardware: this.encoderInfo.hardware, idleFps: this.encoderInfo.idleFps, msPerFrame: this.encoderInfo.msPerFrame, gpuDirect: this.encoderInfo.gpuDirect, gpuDirectFps: this.encoderInfo.gpuDirectFps, probedAt: this.encoderInfo.probedAt } : null,
      region: { width: this.screen.width, height: this.screen.height, maxWidth: this.maxWidth, h264MaxWidth: this.h264MaxWidth },
      jpegIdleFps: this.jpegIdleFps, watchdogMs: this.watchdogMs, watchdogRestarts: this.watchdogRestarts,
      qualityChanges: this.qualityChanges, resumeRebuilds: this.resumeRebuilds, quality: this.quality(),
      jpeg: { viewers: j.viewers.size, running: !!j.proc, runningFps: j.runningFps, captured: j.frames, sent: j.sent, dupSkipped: j.dup, fps: j.fps, lastFrameAgeMs: j.lastArrival ? Math.round(performance.now() - j.lastArrival) : null },
      h264: { viewers: h.viewers.size, running: !!h.proc, nals: h.nals, bytes: h.bytes, fps: h.fps, gopHead: h.gopHead.length, lastFrameAgeMs: h.lastArrival ? Math.round(performance.now() - h.lastArrival) : null },
    };
  }

  stop() {
    this._stopped = true;
    if (this._watchdog) clearInterval(this._watchdog);
    if (this._resumeTimer) clearInterval(this._resumeTimer);
    if (this._reselectTimer) { clearTimeout(this._reselectTimer); this._reselectTimer = null; }
    for (const channel of ['jpeg', 'h264']) {
      const ch = this[channel];
      if (ch.stopTimer) clearTimeout(ch.stopTimer);
      if (ch.restartTimer) clearTimeout(ch.restartTimer);
      if (ch.pendingProc) { ch.pendingProc.__retired = true; try { ch.pendingProc.kill(); } catch {} ch.pendingProc = null; }
      if (ch.proc) { try { ch.proc.kill(); } catch {} ch.proc = null; }
      ch.viewers.clear();
    }
  }
}