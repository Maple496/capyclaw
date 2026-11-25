// lib/hwprobe.mjs — evidence-based hardware channel auto-selection.
//
// Strategy borrowed from the open-source remote-desktop / capture ecosystem:
//   * OBS        — probe each encoder's real capabilities at startup, keep a
//                  ranked fallback list, never trust a name alone.
//   * Sunshine   — vendor-specific preference ladder + re-probe when the active
//                  encoder fails at runtime (driver updates, GPU contention).
//   * RustDesk   — negotiate the codec by what actually works on THIS machine,
//                  not by a hardcoded best case.
//
// Three layers, cheapest first:
//   1. Static inventory   : GPU vendor + driver via one CIM call (no encoding).
//   2. Functional probe   : actually encode N frames at the target resolution
//                           with each candidate's REAL production args. A name
//                           that "exists" in ffmpeg but cannot open (e.g. nvenc
//                           needing a newer driver API) fails here and is skipped.
//   3. Stability gate     : feed a STATIC color source (a perfect idle-desktop
//                           simulation) and count emitted VCL NALs. Encoders that
//                           silently drop duplicate frames (software Media
//                           Foundation) collapse to a slideshow and are rejected.
//
// The winner is cached in ~/.dsh-rsp-agent/hw-probe.json keyed by ffmpeg version
// + GPU driver versions + probe-algorithm version, so the ~4s probe cost is paid
// once per environment, not per start. CaptureEngine reports early crashes; two
// strikes blacklist the encoder and re-probe the ladder without it (runtime
// health降级), so a driver that dies mid-session self-heals to the next channel.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ENCODERS, targetDims } from './pipeline.mjs';

export const PROBE_VERSION = 3; // v3: + evolved encode defaults (video_conference/u_vbr/1s GOP) change gpuDirect throughput
export const MIN_IDLE_RATIO = 0.6;   // idle fps must be >= 60% of target to pass
const MAX_IDLE_RATIO = 2.5;          // > 2.5x target ⇒ multi-slice NALs (WebCodecs-hostile)

export function defaultCacheDir() { return path.join(os.homedir(), '.dsh-rsp-agent'); }

// ---- timed spawn: unlike pipeline.runProbe (bool), we need elapsed + stderr ----
function timedProbe(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    let proc;
    const t0 = performance.now();
    try { proc = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }); }
    catch (e) { return resolve({ ok: false, ms: 0, code: null, stderr: String(e?.message ?? e) }); }
    let err = '';
    let done = false;
    const finish = (ok, code) => {
      if (done) return; done = true; clearTimeout(timer);
      try { proc.kill(); } catch {}
      resolve({ ok, ms: Math.round(performance.now() - t0), code, stderr: err.slice(-600) });
    };
    const timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
    timer.unref?.();
    proc.stderr.on('data', (d) => { err += d.toString(); if (err.length > 4000) err = err.slice(-2000); });
    proc.on('error', (e) => { err += String(e?.message ?? e); finish(false, null); });
    proc.on('exit', (code) => finish(code === 0, code));
  });
}

// ---- layer 1: static GPU inventory ----
export function detectGpus(logger) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '@(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion) | ConvertTo-Json -Compress'],
        { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch { return resolve([]); }
    let out = '';
    let done = false;
    const finish = (gpus) => { if (done) return; done = true; clearTimeout(timer); try { proc.kill(); } catch {} resolve(gpus); };
    const timer = setTimeout(() => finish([]), 9000);
    timer.unref?.();
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('error', () => finish([]));
    proc.on('exit', () => {
      let gpus = [];
      try {
        const parsed = JSON.parse(out.trim());
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        gpus = arr.filter((g) => g && g.Name).map((g) => ({ name: String(g.Name), driver: String(g.DriverVersion ?? ''), vendor: vendorOf(String(g.Name)) }));
      } catch (e) { logger?.warn?.('[hwprobe] GPU inventory parse failed: ' + e.message); }
      finish(gpus);
    });
  });
}

export function vendorOf(name) {
  if (/oray|todesk|virtual|idd|parsec|usb|displaylink/i.test(name)) return 'virtual';
  if (/nvidia|geforce|quadro|rtx|gtx|tesla/i.test(name)) return 'nvidia';
  if (/amd|radeon|firepro|ryzen/i.test(name)) return 'amd';
  if (/intel|arc|iris|uhd|hd graphics/i.test(name)) return 'intel';
  return 'unknown';
}

async function ffmpegVersion(ffmpeg) {
  const r = await timedProbe(ffmpeg, ['-hide_banner', '-version'], 6000);
  const m = r.stderr.match(/ffmpeg version (\S+)/);
  return m ? m[1] : 'unknown';
}

// ---- layer 2: functional encode probe at target resolution, real args ----
async function functionalProbe(ffmpeg, name, enc, dims, frames = 60) {
  const args = ['-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `testsrc2=size=${dims.w}x${dims.h}:rate=30`,
    '-frames:v', String(frames), '-c:v', enc.ffmpegName ?? name,
    '-pix_fmt', enc.pixFmt ?? 'yuv420p',
    '-b:v', '4000k', '-maxrate', '4000k', '-bufsize', '8000k', '-g', '60', '-bf', '0',
    ...enc.args(), '-f', 'null', '-'];
  const r = await timedProbe(ffmpeg, args, 15000);
  return { ok: r.ok, ms: r.ms, msPerFrame: +(r.ms / frames).toFixed(2), code: r.code, stderr: r.ok ? '' : r.stderr };
}

// ---- layer 3: idle stability gate — static source, count real VCL NALs ----
function idleProbe(ffmpeg, name, enc, dims, fps, seconds = 3) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `color=c=black:size=${dims.w}x${dims.h}:rate=${fps}`,
      '-t', String(seconds), '-c:v', enc.ffmpegName ?? name,
      '-pix_fmt', enc.pixFmt ?? 'yuv420p',
      '-b:v', '4000k', '-maxrate', '4000k', '-bufsize', '8000k', '-g', String(fps * 2), '-bf', '0',
      ...enc.args(), '-f', 'h264', 'pipe:1'];
    let proc;
    try { proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); }
    catch { return resolve({ fps: 0, vcl: 0 }); }
    let buf = Buffer.alloc(0);
    let vcl = 0;
    let done = false;
    const finish = () => {
      if (done) return; done = true; clearTimeout(timer);
      try { proc.kill(); } catch {}
      resolve({ fps: +(vcl / seconds).toFixed(1), vcl });
    };
    const timer = setTimeout(finish, (seconds + 8) * 1000);
    timer.unref?.();
    proc.stdout.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      // count complete VCL NALs (type 1 = non-IDR slice, 5 = IDR slice)
      for (;;) {
        const first = startCode(buf, 0);
        if (!first) { buf = Buffer.alloc(0); break; }
        const next = startCode(buf, first.pos + first.len);
        if (!next) { buf = buf.subarray(first.pos); break; }
        const nal = buf.subarray(first.pos, next.pos);
        const hdr = nal[first.len];
        const type = hdr & 0x1f;
        if (type === 1 || type === 5) vcl++;
        buf = buf.subarray(next.pos);
      }
    });
    proc.on('error', finish);
    proc.on('exit', finish);
  });
}
function startCode(buf, from) {
  for (let i = from; i + 2 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) return { pos: i, len: 3 };
      if (i + 3 < buf.length && buf[i + 2] === 0 && buf[i + 3] === 1) return { pos: i, len: 4 };
    }
  }
  return null;
}

// ---- GPU scaling probe (scale_d3d11): crash-prone on some drivers ----
async function probeGpuScale(ffmpeg, dims) {
  const r = await timedProbe(ffmpeg, ['-hide_banner', '-loglevel', 'error',
    '-fflags', '+genpts', '-init_hw_device', 'd3d11va',
    '-filter_complex', `ddagrab=0:framerate=5:draw_mouse=1,scale_d3d11=${dims.w}:${dims.h}:format=bgra,hwdownload,format=bgra`,
    '-frames:v', '3', '-f', 'null', '-'], 9000);
  return r.ok;
}

// ---- pure-GPU direct probe: ddagrab D3D11 texture → hardware encoder, no readback ----
// Counts VCL NALs from the real h264 pipe (same parser as idleProbe). `chain` is the
// full filtergraph after ddagrab (may include GPU downscale + format conversion).
function probeGpuDirect(ffmpeg, name, enc, screen, fps, chain = '', seconds = 3) {
  return new Promise((resolve) => {
    const kbps = Math.max(4000, Math.round(4000 * (screen.width * screen.height) / (1920 * 1080)));
    const args = ['-hide_banner', '-loglevel', 'error',
      '-fflags', '+genpts', '-init_hw_device', 'd3d11va',
      '-filter_complex', `ddagrab=0:framerate=${fps}:draw_mouse=1${chain}`,
      '-t', String(seconds), '-fps_mode', 'passthrough',
      '-c:v', enc.ffmpegName ?? name,
      '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`,
      '-g', String(fps * 2), '-bf', '0',
      ...enc.args(), '-f', 'h264', 'pipe:1'];
    let proc;
    try { proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); }
    catch { return resolve({ ok: false, fps: 0, vcl: 0 }); }
    let buf = Buffer.alloc(0);
    let vcl = 0;
    let done = false;
    const finish = () => {
      if (done) return; done = true; clearTimeout(timer);
      try { proc.kill(); } catch {}
      const f = +(vcl / seconds).toFixed(1);
      resolve({ ok: f >= fps * MIN_IDLE_RATIO, fps: f, vcl });
    };
    const timer = setTimeout(finish, (seconds + 8) * 1000);
    timer.unref?.();
    proc.stdout.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      for (;;) {
        const first = startCode(buf, 0);
        if (!first) { buf = Buffer.alloc(0); break; }
        const next = startCode(buf, first.pos + first.len);
        if (!next) { buf = buf.subarray(first.pos); break; }
        const type = buf[first.pos + first.len] & 0x1f;
        if (type === 1 || type === 5) vcl++;
        buf = buf.subarray(next.pos);
      }
    });
    proc.on('error', finish);
    proc.on('exit', finish);
  });
}

// ---- vendor preference ladder (always ends with the full candidate set) ----
const ALL = ['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_mf_hw', 'libx264', 'h264_mf'];
const BY_VENDOR = {
  nvidia: ['h264_nvenc', 'h264_mf_hw', 'libx264', 'h264_mf'],
  amd: ['h264_amf', 'h264_mf_hw', 'libx264', 'h264_mf'],
  intel: ['h264_qsv', 'h264_mf_hw', 'libx264', 'h264_mf'],
  unknown: ['h264_mf_hw', 'h264_nvenc', 'h264_amf', 'h264_qsv', 'libx264', 'h264_mf'],
};
export function buildLadder(gpus, exclude = []) {
  const vendors = [...new Set(gpus.map((g) => g.vendor).filter((v) => v && v !== 'virtual'))];
  const order = [];
  for (const v of vendors) for (const e of (BY_VENDOR[v] ?? [])) if (!order.includes(e)) order.push(e);
  if (!order.length) order.push(...BY_VENDOR.unknown);
  for (const e of ALL) if (!order.includes(e)) order.push(e);
  return order.filter((e) => ENCODERS[e] && !exclude.includes(e));
}

function readCache(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeCache(file, data) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch {}
}

// ---- the orchestrator ----
export async function selectHardware(opts = {}) {
  const { ffmpeg, logger } = opts;
  const screen = opts.screen ?? { width: 1920, height: 1080 };
  const fps = opts.fps ?? 30;
  const maxWidth = opts.maxWidth ?? 1920;
  const exclude = opts.exclude ?? [];
  const reprobe = opts.reprobe || process.env.RSP_HW_REPROBE === '1';
  const cacheFile = path.join(opts.cacheDir ?? defaultCacheDir(), 'hw-probe.json');
  const dims = targetDims(screen, maxWidth);

  const ver = await ffmpegVersion(ffmpeg);
  const gpus = await detectGpus(logger);
  const key = [PROBE_VERSION, ver, gpus.map((g) => `${g.name}:${g.driver}`).join(';')].join('|');

  if (!reprobe && !opts.forceEncoder) {
    const c = readCache(cacheFile);
    if (c && c.key === key && c.encoder && !exclude.includes(c.encoder)) {
      logger?.info?.(`[hwprobe] cache hit → ${c.encoder} (gpuScale=${c.gpuScale}, idle=${c.idleFps}fps)`);
      return c;
    }
  }

  const ladder = buildLadder(gpus, exclude);
  // Forced-encoder mode (A/B experiments): probe ONLY this encoder, never cache.
  if (opts.forceEncoder && ENCODERS[opts.forceEncoder]) {
    const name = opts.forceEncoder; const enc = ENCODERS[name];
    const fp = await functionalProbe(ffmpeg, name, enc, dims);
    if (fp.ok) {
      const idle = await idleProbe(ffmpeg, name, enc, dims, fps);
      const gpuScale = await probeGpuScale(ffmpeg, dims);
      const gd = enc.hardware ? await probeGpuDirect(ffmpeg, name, enc, screen, opts.gpuDirectFps ?? 60) : { ok: false, fps: 0 };
      logger?.info?.(`[hwprobe] FORCED ${name}: ${fp.msPerFrame}ms/f idle=${idle.fps}fps gpuScale=${gpuScale} gpuDirect=${gd.ok}(${gd.fps}fps)`);
      return { key, encoder: name, hardware: !!enc.hardware, msPerFrame: fp.msPerFrame, idleFps: idle.fps, gpuScale, gpuDirect: gd.ok, gpuDirectFps: gd.fps, gpus, probes: [{ encoder: name, ...fp, idleFps: idle.fps }], probedAt: new Date().toISOString(), forced: true };
    }
    logger?.warn?.(`[hwprobe] forced encoder ${name} failed probe; falling back to ladder`);
  }
  logger?.info?.(`[hwprobe] probing ladder: ${ladder.join(' → ')} @ ${dims.w}x${dims.h}`);
  const probes = [];
  let chosen = null;
  let fallback = null;
  for (const name of ladder) {
    const enc = ENCODERS[name];
    const fp = await functionalProbe(ffmpeg, name, enc, dims);
    const row = { encoder: name, ...fp };
    if (!fp.ok) { probes.push(row); logger?.info?.(`[hwprobe]   ${name}: FAIL (${fp.code}) ${fp.stderr.split('\n')[0] ?? ''}`); continue; }
    const idle = await idleProbe(ffmpeg, name, enc, dims, fps);
    row.idleFps = idle.fps; row.vcl = idle.vcl;
    probes.push(row);
    const idleOk = idle.fps >= fps * MIN_IDLE_RATIO && idle.fps <= fps * MAX_IDLE_RATIO;
    logger?.info?.(`[hwprobe]   ${name}: ok ${fp.msPerFrame}ms/f, idle ${idle.fps}fps ${idleOk ? 'PASS' : 'REJECT(slideshow/multislice)'}`);
    const cand = { encoder: name, hardware: !!enc.hardware, msPerFrame: fp.msPerFrame, idleFps: idle.fps };
    if (idleOk) { chosen = cand; break; }
    if (!fallback) fallback = cand;
  }
  if (!chosen && fallback) {
    chosen = fallback;
    logger?.warn?.(`[hwprobe] no encoder passed the idle gate; using ${fallback.encoder} (idle ${fallback.idleFps}fps) — stability may suffer`);
  }
  if (!chosen) logger?.warn?.('[hwprobe] no working h264 encoder; h264 channel disabled');

  const gpuScale = chosen ? await probeGpuScale(ffmpeg, dims) : false;
  // Pure-GPU direct encode probe (zero readback) — only meaningful for hardware
  // encoders that accept D3D11 textures. Probed at the viewer target fps (60).
  const gdFps = opts.gpuDirectFps ?? 60;
  const gd = chosen?.hardware
    ? await probeGpuDirect(ffmpeg, chosen.encoder, ENCODERS[chosen.encoder], screen, gdFps)
    : { ok: false, fps: 0 };
  const result = {
    key, encoder: chosen?.encoder ?? null, hardware: chosen?.hardware ?? false,
    msPerFrame: chosen?.msPerFrame ?? null, idleFps: chosen?.idleFps ?? null,
    gpuScale, gpuDirect: gd.ok, gpuDirectFps: gd.fps, gpus, probes, probedAt: new Date().toISOString(),
  };
  // item6: a re-probe triggered while DXGI duplication slots are exhausted (or that
  // finds no working encoder) must NOT poison the good cache with a degraded/null
  // selection; keep the previous known-good result instead.
  const ddaExhausted = probes.some((p) => !p.ok && (/too many open duplication/i.test(p.stderr ?? '') || p.code === 16 || p.code === -16));
  if (reprobe && (ddaExhausted || !chosen)) {
    const prev = readCache(cacheFile);
    logger?.warn?.(`[hwprobe] re-probe degraded (ddaExhausted=${ddaExhausted}, chosen=${chosen?.encoder ?? 'none'}); keeping cached ${prev?.encoder ?? 'none'}, not writing`);
    if (prev && prev.key === key && prev.encoder && !exclude.includes(prev.encoder)) return prev;
    return result;
  }
  writeCache(cacheFile, result);
  logger?.info?.(`[hwprobe] selected ${result.encoder} hardware=${result.hardware} gpuScale=${gpuScale} gpuDirect=${gd.ok}(${gd.fps}fps) idle=${result.idleFps}fps`);
  return result;
}

export default { selectHardware, detectGpus, vendorOf, buildLadder, defaultCacheDir, PROBE_VERSION };