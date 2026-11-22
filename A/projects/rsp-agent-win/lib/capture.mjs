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
    this.graceMs = opts.graceMs ?? 4000;
    this.heartbeatMs = opts.heartbeatMs ?? 5000;
    this.preferredSource = opts.captureSource ?? D.captureSource;
    this.forceEncoder = opts.forceEncoder ?? null;
    this.ffmpeg = null;
    this.ffmpegConfigured = opts.ffmpeg ?? null;
    this.source = null;
    this.encoder = null;
    this.gpuScale = false;
    this.gpuDirect = false;
    this.encoderInfo = null;
    this._blacklist = [];
    this.available = false;
    this._stopped = false;
    this._startPromise = null;

    const mk = () => ({
      proc: null, viewers: new Set(), buf: Buffer.alloc(0), stopTimer: null,
      restartTimer: null, frames: 0, sent: 0, dup: 0, fps: 0, emaInterval: 0,
      lastArrival: 0, lastSentAt: 0, stderr: [],
    });
    this.jpeg = mk();
    this.jpeg.last = null;
    this.h264 = mk();
    this.h264.gopHead = [];
    this.h264.nals = 0;
    this.h264.bytes = 0;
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
          // Pure-GPU direct encode sustains the display refresh rate; lift the
          // viewer channel to 60fps unless the operator pinned h264Fps explicitly.
          if (this.gpuDirect && !this._h264FpsExplicit) this.h264Fps = this.gpuDirectFps;
        } else {
          this.encoder = await P.selectEncoder(this.ffmpeg, this.logger);
        }
      }
      this.available = !!this.ffmpeg && !!this.source;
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
    };
  }

  _spawnChannel(channel) {
    const ch = this[channel];
    if (ch.proc || this._stopped || !this.ffmpeg || !this.source) return;
    if (channel === 'h264' && !this.encoder) return;
    const args = this.pipeline.buildChannelArgs(this._channelOpts(channel));
    const proc = spawn(this.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    ch.proc = proc;
    ch.buf = Buffer.alloc(0);
    ch.spawnedAt = performance.now();
    proc.stdout.on('data', (d) => this._onData(channel, d));
    proc.stderr.on('data', (d) => { ch.stderr.push(d.toString()); if (ch.stderr.length > 10) ch.stderr.shift(); });
    proc.on('error', (err) => { this.logger?.warn?.(`[rsp-agent] ${channel} ffmpeg error: ${err.message}`); ch.proc = null; });
    proc.on('exit', (code) => {
      ch.proc = null;
      if (this._stopped || ch.viewers.size === 0) return;
      // Runtime health降级 (Sunshine-style): an encoder that dies within 3s of
      // spawn, twice running, is unhealthy on THIS machine right now (driver
      // contention, GPU reset). Blacklist it and re-probe the ladder without it.
      const early = performance.now() - (ch.spawnedAt ?? 0) < 3000;
      ch.earlyFails = early ? (ch.earlyFails ?? 0) + 1 : 0;
      if (channel === 'h264' && ch.earlyFails >= 2 && this.encoder && this.pipeline.selectChannels) {
        this._blacklist.push(this.encoder);
        this.logger?.warn?.(`[rsp-agent] h264 encoder ${this.encoder} crashed early x${ch.earlyFails}; blacklisting and re-probing`);
        ch.earlyFails = 0;
        this._reselectEncoder().then(() => { if (ch.viewers.size > 0 && this.encoder) this._spawnChannel(channel); });
        return;
      }
      this.logger?.warn?.(`[rsp-agent] ${channel} ffmpeg exited (code=${code}); restarting in 1s`);
      ch.restartTimer = setTimeout(() => { if (ch.viewers.size > 0) this._spawnChannel(channel); }, 1000);
      ch.restartTimer.unref?.();
    });
  }

  async _reselectEncoder() {
    try {
      const sel = await this.pipeline.selectChannels(this.ffmpeg, this.logger, {
        screen: this.screen, h264Fps: this.h264Fps, h264MaxWidth: this.h264MaxWidth,
        exclude: this._blacklist, reprobe: true,
      });
      this.encoder = sel.encoder; this.gpuScale = !!sel.gpuScale; this.encoderInfo = sel.info ?? null;
      this.logger?.info?.(`[rsp-agent] re-probed encoder → ${this.encoder ?? 'none'} (gpuScale=${this.gpuScale})`);
    } catch (e) {
      this.logger?.warn?.('[rsp-agent] encoder re-probe failed: ' + e.message);
      this.encoder = null;
    }
  }

  _onData(channel, chunk) {
    const ch = this[channel];
    const now = performance.now();
    if (ch.lastArrival) {
      const interval = now - ch.lastArrival;
      ch.emaInterval = ch.emaInterval ? ch.emaInterval * 0.9 + interval * 0.1 : interval;
      ch.fps = ch.emaInterval > 0 ? +(1000 / ch.emaInterval).toFixed(1) : 0;
    }
    ch.lastArrival = now;
    ch.buf = ch.buf.length ? Buffer.concat([ch.buf, chunk]) : chunk;

    if (channel === 'jpeg') {
      for (const frame of jpegFrames(ch)) {
        ch.frames++;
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
    return () => {
      ch.viewers.delete(cb);
      if (ch.viewers.size === 0 && !ch.stopTimer) {
        ch.stopTimer = setTimeout(() => this._stopChannel(channel), this.graceMs);
        ch.stopTimer.unref?.();
      }
    };
  }

  _stopChannel(channel) {
    const ch = this[channel];
    ch.stopTimer = null;
    if (ch.viewers.size > 0) return;
    if (ch.restartTimer) { clearTimeout(ch.restartTimer); ch.restartTimer = null; }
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
      jpeg: { viewers: j.viewers.size, running: !!j.proc, captured: j.frames, sent: j.sent, dupSkipped: j.dup, fps: j.fps, lastFrameAgeMs: j.lastArrival ? Math.round(performance.now() - j.lastArrival) : null },
      h264: { viewers: h.viewers.size, running: !!h.proc, nals: h.nals, bytes: h.bytes, fps: h.fps, gopHead: h.gopHead.length, lastFrameAgeMs: h.lastArrival ? Math.round(performance.now() - h.lastArrival) : null },
    };
  }

  stop() {
    this._stopped = true;
    for (const channel of ['jpeg', 'h264']) {
      const ch = this[channel];
      if (ch.stopTimer) clearTimeout(ch.stopTimer);
      if (ch.restartTimer) clearTimeout(ch.restartTimer);
      if (ch.proc) { try { ch.proc.kill(); } catch {} ch.proc = null; }
      ch.viewers.clear();
    }
  }
}