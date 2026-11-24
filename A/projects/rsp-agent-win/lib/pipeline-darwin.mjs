// lib/pipeline-darwin.mjs — macOS capture/encode pipeline (SINGLE SOURCE for darwin).
//
// Drop-in replacement for lib/pipeline.mjs on macOS: exports the SAME injected
// `pipeline` interface that lib/capture.mjs consumes (DEFAULTS, resolveFfmpeg,
// selectSource, selectChannels/selectEncoder, buildChannelArgs, targetDims), so
// CaptureEngine needs ZERO changes — the host just injects this pipeline on darwin
// (see lib/platform.mjs + docs/MACOS-AGENT.md). capture.mjs owns process lifecycle
// and JPEG/Annex-B framing; this module owns only platform-specific argv knowledge.
//
// Platform mapping (vs the Windows pipeline):
//   capture:  avfoundation (CoreGraphics screen capture) replaces ddagrab/gdigrab.
//   encode:   h264_videotoolbox (Apple hardware encoder, universal on macOS)
//             replaces the nvenc/amf/qsv/MediaFoundation vendor ladder; libx264
//             zerolatency stays the software workhorse / fallback.
//   ffmpeg:   Homebrew paths (/opt/homebrew/bin, /usr/local/bin) replace WinGet/C:\.
//   probe:    simple functional encoder ladder replaces WMI GPU detection (hwprobe):
//             VideoToolbox is present on every Mac, so no vendor sniffing is needed.
//
// No GPU-direct path: avfoundation reads frames back to system memory (unlike
// ddagrab's D3D11 textures), so gpuDirect/gpuScale are always false here. The
// hardware win on macOS is the VideoToolbox ENCODER, not zero-readback capture.
//
// Requires: ffmpeg with avfoundation + h264_videotoolbox (brew install ffmpeg),
// and Screen Recording permission (TCC) for the host process. See MACOS-AGENT.md.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
// runProbe / targetDims are platform-neutral pure helpers shared with the Windows
// pipeline (single source of truth for the generic bits). Importing does not modify
// pipeline.mjs; only the platform-specific descriptors below are darwin-owned.
import { runProbe, targetDims } from './pipeline.mjs';

export const DEFAULTS = {
  captureSource: 'avfoundation',
  // avfoundation device index of the screen to capture ("Capture screen N").
  // Determined via `ffmpeg -f avfoundation -list_devices true -i ""`; 1 is the
  // common default on a single-display Mac. Override through createDarwinPipeline.
  avfoundationScreenIndex: 1,
  maxWidth: 1920,
  h264MaxWidth: 1920,
  jpegFps: 60,
  h264Fps: 30,
  gpuDirectFps: 60, // unused on darwin (no gpuDirect); kept for interface parity
  bitrateKbps: 2000,
  jpegQuality: 5,
  gopSeconds: 0.5,
  bufMult: 2,
  // mfScenario/mfRateControl are Windows Media Foundation genes; inert on darwin
  // but kept so CaptureEngine's _channelOpts forwarding stays interface-compatible.
  mfScenario: 'video_conference',
  mfRateControl: 'ld_vbr',
  jpegIdleFps: 10,
  watchdogMs: 3000,
};

// ---- ffmpeg discovery (Homebrew) ----
export async function resolveFfmpeg(configured, logger) {
  const candidates = [
    configured,
    'ffmpeg',
    '/opt/homebrew/bin/ffmpeg', // Apple Silicon Homebrew
    '/usr/local/bin/ffmpeg',    // Intel Homebrew
  ].filter(Boolean);
  for (const c of candidates) {
    if (c !== 'ffmpeg' && !existsSync(c)) continue;
    if (await runProbe(c, ['-hide_banner', '-version'], 5000)) return c;
  }
  logger?.warn?.('[rsp-agent-darwin] ffmpeg not found; brew install ffmpeg (screen capture unavailable)');
  return null;
}

// ---- capture source: avfoundation ----
// kind 'vf' = post-input -vf scale (avfoundation is a real -i input device, not a
// filter_complex source like ddagrab). screenIndex is baked into the closures by
// createDarwinPipeline so the standard probe(region)/input(fps,region) signatures
// (which carry no opts) still select the right device.
function makeAvfoundation(screenIndex) {
  const device = `${screenIndex}:none`; // <video device>:<audio device> — none = no audio
  return {
    kind: 'vf',
    probe: () => [
      '-f', 'avfoundation', '-framerate', '5', '-capture_cursor', '1',
      '-i', device, '-frames:v', '2', '-f', 'null', '-',
    ],
    input: (fps) => [
      '-f', 'avfoundation', '-framerate', String(fps), '-capture_cursor', '1',
      '-i', device,
    ],
    filter: (fps, w, h) => `scale=${w}:${h}`,
  };
}

// ---- encoders ----
// h264_videotoolbox = Apple's hardware H.264 encoder (VideoToolbox framework).
// -realtime true prioritizes low-latency encode; -allow_sw 1 lets VideoToolbox
// fall back to its software path on unsupported configs instead of failing hard.
// libx264 zerolatency single-slice mirrors the Windows software workhorse (one
// slice per frame so simple WebCodecs clients treat each VCL NAL as a whole frame).
export const ENCODER_CANDIDATES = ['h264_videotoolbox', 'libx264'];
export const ENCODERS = {
  h264_videotoolbox: { hardware: true, args: () => ['-realtime', 'true', '-allow_sw', '1'] },
  libx264: { hardware: false, args: () => ['-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '1', '-x264-params', 'slices=1'] },
};

// ---- the injected interface, parameterized by screen index ----
export function createDarwinPipeline(opts = {}) {
  const screenIndex = opts.avfoundationScreenIndex ?? opts.screenIndex ?? DEFAULTS.avfoundationScreenIndex;
  const probe = opts.runProbe ?? runProbe; // test injection seam (no real ffmpeg needed)
  const CAPTURE_SOURCES = { avfoundation: makeAvfoundation(screenIndex) };

  async function selectSource(ffmpeg, preferred, region, logger) {
    const order = [preferred, ...Object.keys(CAPTURE_SOURCES).filter((k) => k !== preferred)];
    for (const name of order) {
      const src = CAPTURE_SOURCES[name];
      if (!src) continue;
      const probeArgs = ['-hide_banner', '-loglevel', 'error', ...src.probe(region)];
      if (await probe(ffmpeg, probeArgs, 8000)) { logger?.info?.('[rsp-agent-darwin] capture source: ' + name); return name; }
    }
    logger?.warn?.('[rsp-agent-darwin] no working capture source (check Screen Recording permission + screen index)');
    return null;
  }

  // Functional encoder ladder (no WMI/GPU sniffing): probe each candidate by
  // encoding a few synthetic frames at the target resolution; first that works wins.
  // Honors exclude (runtime crash blacklist) and forceEncoder, like the Windows path.
  async function selectChannels(ffmpeg, logger, o = {}) {
    const fps = o.h264Fps ?? DEFAULTS.h264Fps;
    const { w, h } = targetDims(o.screen ?? { width: 1920, height: 1080 }, o.h264MaxWidth ?? DEFAULTS.h264MaxWidth);
    const exclude = new Set(o.exclude ?? []);
    const ladder = o.forceEncoder ? [o.forceEncoder] : ENCODER_CANDIDATES;
    for (const enc of ladder) {
      if (exclude.has(enc)) continue;
      const def = ENCODERS[enc];
      if (!def) continue;
      const ok = await probe(ffmpeg, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=${fps}`,
        '-frames:v', '5', '-c:v', enc, ...def.args(o), '-f', 'null', '-',
      ], 8000);
      if (ok) {
        logger?.info?.('[rsp-agent-darwin] h264 encoder: ' + enc);
        return { encoder: enc, gpuScale: false, gpuDirect: false, info: { hardware: def.hardware, encoder: enc, platform: 'darwin' } };
      }
    }
    logger?.warn?.('[rsp-agent-darwin] no working h264 encoder; h264 channel disabled');
    return { encoder: null, gpuScale: false, gpuDirect: false, info: null };
  }

  async function selectEncoder(ffmpeg, logger, o = {}) {
    return (await selectChannels(ffmpeg, logger, o)).encoder;
  }

  // Assemble a full ffmpeg argv for a channel — same shape as the Windows builder
  // (zero-drop passthrough pacing, GOP/VBV genes, JPEG image2pipe / h264 Annex-B).
  function buildChannelArgs(o) {
    const src = CAPTURE_SOURCES[o.source];
    if (!src) throw new Error('unknown capture source: ' + o.source);
    const fps = o.channel === 'jpeg' ? o.jpegFps : o.h264Fps;
    const { w, h } = targetDims(o.screen, o.channel === 'jpeg' ? o.maxWidth : o.h264MaxWidth);
    const args = ['-hide_banner', '-loglevel', 'error', ...src.input(fps, o.screen)];
    args.push('-vf', src.filter(fps, w, h));
    // passthrough never drops frames (avfoundation framerate= caps acquisition).
    args.push('-fps_mode', 'passthrough');
    if (o.channel === 'jpeg') {
      args.push('-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-q:v', String(o.jpegQuality), '-f', 'image2pipe', 'pipe:1');
    } else {
      const enc = ENCODERS[o.encoder];
      if (!enc) throw new Error('unknown encoder: ' + o.encoder);
      const g = Math.max(2, Math.round(o.h264Fps * (o.gopSeconds ?? 2)));
      const bufMult = o.bufMult ?? 2;
      const kbps = o.bitrateKbps;
      args.push('-c:v', o.encoder, '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`,
        '-bufsize', `${Math.round(kbps * bufMult)}k`, '-g', String(g), '-bf', '0',
        '-pix_fmt', enc.pixFmt ?? 'yuv420p');
      args.push(...enc.args(o), '-f', 'h264', 'pipe:1');
    }
    return args;
  }

  return { DEFAULTS, CAPTURE_SOURCES, ENCODERS, ENCODER_CANDIDATES, runProbe, resolveFfmpeg, selectSource, selectEncoder, selectChannels, buildChannelArgs, targetDims, screenIndex };
}

// Default instance (screen index 1). The host injects createDarwinPipeline({...})
// when the operator pins a different screen index.
export const pipeline = createDarwinPipeline();
export default pipeline;
