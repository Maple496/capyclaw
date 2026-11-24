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
// Encoder choice is evidence-based (lib/hwprobe.mjs): a vendor ladder of
// functional probes at the target resolution + an idle-stability gate, cached
// per ffmpeg/driver environment, with runtime crash降级. Hardware encoders are
// preferred; libx264 zerolatency (single slice) is the software workhorse.
// h264_mf_hw = Media Foundation with -hw_encoding true + nv12: on NVIDIA/AMD/
// Intel this drives the GPU's dedicated encoder silicon (works even when the
// nvenc API version is too new for the installed driver) AND keeps duplicate
// frames at idle (~28fps measured). Plain h264_mf (software MFT) is LAST resort:
// it drops duplicate frames, collapsing idle fps to a slideshow (~5.6fps).

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const DEFAULTS = {
  captureSource: 'ddagrab',
  maxWidth: 1920,
  h264MaxWidth: 1920,
  jpegFps: 60, // full tier when AI-only (no h264 viewer); idle tier kicks in when watched
  h264Fps: 30,
  gpuDirectFps: 60, // pure-GPU direct encode keeps up with a 60 Hz desktop; viewer gets 60 fps
  // Evolved defaults v2 (scripts/evolve.mjs resource-aware GA, 30 genomes, seed 11):
  // fitness 232.95, h264 glass-to-glass p50 ~5-11ms / interval 16ms (60fps), JPEG idle
  // 10fps (interval 100ms) while watched, agent CPU 0.75 cores (vs ~2.1 baseline), 0 drops.
  // ld_vbr + 0.5s GOP + 2000k base (x4 area-scale at 4K) beat u_vbr/cbr on latency;
  // jpegIdleFps 10 saves the ~2-core 4K readback+scale+mjpeg cost when a human watches h264.
  bitrateKbps: 2000,
  jpegQuality: 5,
  gopSeconds: 0.5,
  bufMult: 2,
  mfScenario: 'video_conference',
  mfRateControl: 'ld_vbr',
  // Phase-4 resource/stability genes: jpegIdleFps 0 = disabled (JPEG always full fps);
  // >0 = JPEG drops to this fps while h264 has viewers (saves the ~2-core 4K
  // readback+scale+mjpeg cost when a human watches the GPU path). GA optimum = 10.
  // watchdogMs = restart a stalled channel after this long with viewers attached.
  // GA scored 0 (no stalls in short windows) but production keeps 3000 as a zero-cost
  // safety net for long-run stability (user m01556): healthy system never triggers it.
  jpegIdleFps: 10,
  watchdogMs: 3000,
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
    // Default: hwdownload to BGRA then software scale (scale_d3d11 crashes on
    // some drivers). When hwprobe verified GPU scaling works (o.gpuScale), keep
    // the resize on the GPU and download the SMALLER frame (4x less PCIe traffic
    // at 4K→1080p, and no CPU scale cost).
    // gpuDirect (h264 only): keep the ddagrab D3D11 texture on the GPU all the
    // way into the hardware encoder — no hwdownload, no CPU scale, zero readback.
    filter: (fps, w, h, o = {}) => o.gpuDirect && o.channel === 'h264'
      ? `ddagrab=0:framerate=${fps}:draw_mouse=1`
      : o.gpuScale
      ? `ddagrab=0:framerate=${fps}:draw_mouse=1,scale_d3d11=${w}:${h}:format=bgra,hwdownload,format=bgra`
      : `ddagrab=0:framerate=${fps}:draw_mouse=1,hwdownload,format=bgra,scale=${w}:${h}`,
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

// ---- encoders ----
// `hardware` marks GPU-silicon encoders (hwprobe prefers them); `pixFmt` is the
// pixel format the encoder must receive (MF hardware MFT only accepts nv12/d3d11,
// NOT yuv420p — feeding yuv420p fails format negotiation).
export const ENCODER_CANDIDATES = ['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_mf_hw', 'libx264', 'h264_mf'];
export const ENCODERS = {
  // threads=1 forces ONE slice per frame. -tune zerolatency otherwise enables
  // sliced-threads (~12 slice NALs/frame), which breaks simple clients that treat
  // each VCL NAL as a whole frame (WebCodecs flicker). Single thread also removes
  // frame-thread latency; 1080p30 ultrafast is well within one core.
  libx264: { hardware: false, args: () => ['-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '1', '-x264-params', 'slices=1'] },
  h264_nvenc: { hardware: true, args: () => ['-preset', 'p1', '-tune', 'ull', '-rc', 'cbr', '-rc-lookahead', '0', '-delay', '0'] },
  h264_qsv: { hardware: true, args: () => ['-preset', 'veryfast', '-look_ahead', '0'] },
  h264_amf: { hardware: true, args: () => ['-usage', 'ultralowlatency', '-quality', 'speed'] },
  // Media Foundation HARDWARE path: -hw_encoding true selects the GPU vendor's
  // MFT (NVIDIA/AMD/Intel); display_remoting scenario is tuned for screen share;
  // nv12 is the only system-memory format the HW MFT accepts. Keeps dup frames.
  // o.mfScenario / o.mfRateControl let the evolutionary tuner explore MF modes.
  h264_mf_hw: { hardware: true, pixFmt: 'nv12', ffmpegName: 'h264_mf', args: (o = {}) => ['-hw_encoding', 'true', '-scenario', o.mfScenario ?? 'display_remoting', '-rate_control', o.mfRateControl ?? 'cbr'] },
  // Software MFT last resort (drops duplicate frames → idle slideshow).
  h264_mf: { hardware: false, args: () => [] },
};

// Smart, evidence-based selection (hwprobe). Kept under the original name for
// the injected-pipeline contract; opts.smart===false forces the legacy ladder.
export async function selectEncoder(ffmpeg, logger, opts = {}) {
  if (opts.smart === false) {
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
  const sel = await selectChannels(ffmpeg, logger, opts);
  return sel.encoder;
}

// Richer selection result for CaptureEngine: encoder + whether GPU scaling was
// verified + probe metadata (surfaced in /stats for observability).
export async function selectChannels(ffmpeg, logger, opts = {}) {
  const { selectHardware } = await import('./hwprobe.mjs');
  const sel = await selectHardware({
    ffmpeg, logger,
    screen: opts.screen, fps: opts.h264Fps ?? DEFAULTS.h264Fps,
    maxWidth: opts.h264MaxWidth ?? DEFAULTS.h264MaxWidth,
    gpuDirectFps: opts.gpuDirectFps ?? DEFAULTS.gpuDirectFps,
    exclude: opts.exclude, reprobe: opts.reprobe, cacheDir: opts.cacheDir,
    forceEncoder: opts.forceEncoder,
  });
  return { encoder: sel.encoder, gpuScale: !!sel.gpuScale, gpuDirect: !!sel.gpuDirect, info: sel };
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
  const gpuDirect = !!(o.gpuDirect && o.channel === 'h264' && o.source === 'ddagrab');
  const fps = o.channel === 'jpeg' ? o.jpegFps : o.h264Fps;
  // gpuDirect encodes the NATIVE desktop resolution (no scale stage exists).
  const { w, h } = gpuDirect
    ? { w: o.screen.width, h: o.screen.height }
    : targetDims(o.screen, o.channel === 'jpeg' ? o.maxWidth : o.h264MaxWidth);
  const args = ['-hide_banner', '-loglevel', 'error', ...src.input(fps, o.screen)];
  const filter = src.filter(fps, w, h, { ...o, gpuDirect });
  if (src.kind === 'filter_complex') args.push('-filter_complex', filter);
  else args.push('-vf', filter);
  // Zero-drop pacing for ALL channels: ddagrab's framerate= already caps acquisition
  // and dup_frames fills the grid, so passthrough encodes EVERY captured frame. CFR
  // (-r) re-times onto a fixed grid and DROPS frames whose timestamps collide — the
  // root cause of "same-machine screen share drops frames". passthrough never drops.
  args.push('-fps_mode', 'passthrough');
  if (o.channel === 'jpeg') {
    args.push('-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-q:v', String(o.jpegQuality), '-f', 'image2pipe', 'pipe:1');
  } else {
    const enc = ENCODERS[o.encoder];
    if (!enc) throw new Error('unknown encoder: ' + o.encoder);
    // GOP / buffer are tunable genes for the evolutionary search. Short GOP = faster
    // recovery + more keyframes; small VBV buffer = lower encode latency (less rate
    // smoothing). Defaults: g=2s of frames, bufsize=2x bitrate.
    const g = Math.max(2, Math.round(o.h264Fps * (o.gopSeconds ?? 2)));
    const bufMult = o.bufMult ?? 2;
    // gpuDirect: native-resolution hardware encode needs bitrate scaled by pixel
    // area (4K = 4x 1080p), and NO -pix_fmt (frames stay D3D11 textures end-to-end).
    const kbps = gpuDirect
      ? Math.max(o.bitrateKbps, Math.round(o.bitrateKbps * (w * h) / (1920 * 1080)))
      : o.bitrateKbps;
    args.push('-c:v', enc.ffmpegName ?? o.encoder, '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`,
      '-bufsize', `${Math.round(kbps * bufMult)}k`, '-g', String(g), '-bf', '0');
    if (!gpuDirect) args.push('-pix_fmt', enc.pixFmt ?? 'yuv420p');
    args.push(...enc.args(o), '-f', 'h264', 'pipe:1');
  }
  return args;
}

// The injected interface CaptureEngine consumes (dependency inversion seam).
export const pipeline = { DEFAULTS, CAPTURE_SOURCES, ENCODERS, runProbe, resolveFfmpeg, selectSource, selectEncoder, selectChannels, buildChannelArgs, targetDims };
export default pipeline;