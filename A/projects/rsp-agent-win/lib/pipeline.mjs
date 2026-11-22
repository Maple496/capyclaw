// lib/pipeline.mjs — SINGLE SOURCE OF TRUTH for the FFmpeg capture/encode pipeline.
//
// Pure descriptors + argv builders + capability probes. No process lifecycle, no
// framing, no protocol: those live in capture.mjs / agent.mjs respectively.
// CaptureEngine depends on this module only through an injected `pipeline`
// interface (dependency inversion), so tests can substitute fake argv builders.
//
// Capture source choice follows the open-source remote-desktop consensus
// (RustDesk `scrap`, Sunshine, OBS all use DXGI Desktop Duplication on Windows):
//   ddagrab  = DXGI Desktop Duplication, event-driven, low latency, low CPU.
//   gdigrab  = legacy GDI polling fallback (older ffmpeg / no D3D11).
// Encoder choice prefers hardware then a constant-fps, single-slice software
// encoder (libx264 zerolatency). h264_mf is LAST resort: Media Foundation drops
// duplicate frames, collapsing idle fps to a slideshow (measured ~5.6fps idle).

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const DEFAULTS = {
  captureSource: 'ddagrab',
  maxWidth: 1280,
  h264MaxWidth: 1920,
  jpegFps: 15,
  h264Fps: 30,
  bitrateKbps: 4000,
  jpegQuality: 4,
};

// ---- process probe (selection logic belongs with the pipeline, not lifecycle) ----
export function runProbe(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let proc;
    try { proc = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }); }
    catch { return resolve(false); }
    let done = false;
    const finish = (ok) => { if (!done) { done = true; try { proc.kill(); } catch {} resolve(ok); } };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    proc.on('error', () => { clearTimeout(timer); finish(false); });
    proc.on('exit', (code) => { clearTimeout(timer); finish(code === 0); });
  });
}

export async function resolveFfmpeg(configured, logger) {
  const local = process.env.LOCALAPPDATA ?? '';
  const candidates = [
    configured,
    'ffmpeg',
    local && path.join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c !== 'ffmpeg' && !existsSync(c)) continue;
    if (await runProbe(c, ['-hide_banner', '-version'], 5000)) return c;
  }
  logger?.warn?.('[rsp-agent] ffmpeg not found; screen capture unavailable');
  return null;
}

// ---- capture sources ----
// Each source: probe(ffmpeg)->argv, input(fps,region)->argv, filter(fps,w,h)->string,
// and whether the filter is a source (-filter_complex, no -i) or a post-input -vf.
export const CAPTURE_SOURCES = {
  ddagrab: {
    kind: 'filter_complex',
    probe: () => [
      '-fflags', '+genpts', '-init_hw_device', 'd3d11va',
      '-filter_complex', 'ddagrab=0:framerate=5:draw_mouse=1,hwdownload,format=bgra',
      '-frames:v', '2', '-f', 'null', '-',
    ],
    input: () => ['-fflags', '+genpts', '-init_hw_device', 'd3d11va'],
    // hwdownload to BGRA then software scale (scale_d3d11 crashes on some drivers).
    filter: (fps, w, h) => `ddagrab=0:framerate=${fps}:draw_mouse=1,hwdownload,format=bgra,scale=${w}:${h}`,
  },
  gdigrab: {
    kind: 'vf',
    probe: (region) => [
      '-f', 'gdigrab', '-framerate', '5', '-draw_mouse', '1',
      '-video_size', `${region.width}x${region.height}`, '-offset_x', '0', '-offset_y', '0',
      '-i', 'desktop', '-frames:v', '2', '-f', 'null', '-',
    ],
    input: (fps, region) => [
      '-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', '1',
      '-video_size', `${region.width}x${region.height}`, '-offset_x', '0', '-offset_y', '0',
      '-i', 'desktop',
    ],
    filter: (fps, w, h) => `scale=${w}:${h}`,
  },
};

export async function selectSource(ffmpeg, preferred, region, logger) {
  const order = [preferred, ...Object.keys(CAPTURE_SOURCES).filter((k) => k !== preferred)];
  for (const name of order) {
    const src = CAPTURE_SOURCES[name];
    if (!src) continue;
    const probeArgs = ['-hide_banner', '-loglevel', 'error', ...src.probe(region)];
    if (await runProbe(ffmpeg, probeArgs, 8000)) { logger?.info?.('[rsp-agent] capture source: ' + name); return name; }
  }
  logger?.warn?.('[rsp-agent] no working capture source');
  return null;
}

// ---- encoders (ordered preference) ----
export const ENCODER_CANDIDATES = ['h264_nvenc', 'h264_amf', 'h264_qsv', 'libx264', 'h264_mf'];
export const ENCODERS = {
  // threads=1 forces ONE slice per frame. -tune zerolatency otherwise enables
  // sliced-threads (~12 slice NALs/frame), which breaks simple clients that treat
  // each VCL NAL as a whole frame (WebCodecs flicker). Single thread also removes
  // frame-thread latency; 1080p30 ultrafast is well within one core.
  libx264: { args: () => ['-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '1', '-x264-params', 'slices=1'] },
  h264_nvenc: { args: () => ['-preset', 'p1', '-tune', 'ull', '-rc', 'cbr', '-rc-lookahead', '0', '-delay', '0'] },
  h264_qsv: { args: () => ['-preset', 'veryfast', '-look_ahead', '0'] },
  h264_amf: { args: () => ['-usage', 'ultralowlatency', '-quality', 'speed'] },
  h264_mf: { args: () => [] },
};

export async function selectEncoder(ffmpeg, logger) {
  for (const enc of ENCODER_CANDIDATES) {
    const ok = await runProbe(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30',
      '-frames:v', '5', '-c:v', enc, '-f', 'null', '-',
    ], 8000);
    if (ok) { logger?.info?.('[rsp-agent] h264 encoder: ' + enc); return enc; }
  }
  logger?.warn?.('[rsp-agent] no working h264 encoder; h264 channel disabled');
  return null;
}

// ---- target dims (even height for yuv420) ----
export function targetDims(screen, capWidth) {
  const w = Math.min(screen.width, capWidth);
  const h = Math.max(2, Math.round((w * screen.height) / screen.width / 2) * 2);
  return { w, h };
}

// ---- the one place that assembles a full ffmpeg argv for a channel ----
export function buildChannelArgs(o) {
  const src = CAPTURE_SOURCES[o.source];
  if (!src) throw new Error('unknown capture source: ' + o.source);
  const fps = o.channel === 'jpeg' ? o.jpegFps : o.h264Fps;
  const { w, h } = targetDims(o.screen, o.channel === 'jpeg' ? o.maxWidth : o.h264MaxWidth);
  const args = ['-hide_banner', '-loglevel', 'error', ...src.input(fps, o.screen)];
  const filter = src.filter(fps, w, h);
  if (src.kind === 'filter_complex') args.push('-filter_complex', filter);
  else args.push('-vf', filter);
  // Cap output to the target fps (CFR). ddagrab is event-driven: on a constantly
  // changing desktop (e.g. a window live-mirroring another stream) it otherwise
  // runs uncapped (~368fps measured), pinning bitrate at maxrate and burning CPU.
  args.push('-fps_mode', 'cfr', '-r', String(fps));
  if (o.channel === 'jpeg') {
    args.push('-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-q:v', String(o.jpegQuality), '-f', 'image2pipe', 'pipe:1');
  } else {
    const enc = ENCODERS[o.encoder];
    if (!enc) throw new Error('unknown encoder: ' + o.encoder);
    const g = Math.max(2, Math.round(o.h264Fps * 2));
    args.push('-c:v', o.encoder, '-b:v', `${o.bitrateKbps}k`, '-maxrate', `${o.bitrateKbps}k`,
      '-bufsize', `${o.bitrateKbps * 2}k`, '-g', String(g), '-bf', '0', '-pix_fmt', 'yuv420p',
      ...enc.args(), '-f', 'h264', 'pipe:1');
  }
  return args;
}

// The injected interface CaptureEngine consumes (dependency inversion seam).
export const pipeline = { DEFAULTS, CAPTURE_SOURCES, ENCODERS, runProbe, resolveFfmpeg, selectSource, selectEncoder, buildChannelArgs, targetDims };
export default pipeline;