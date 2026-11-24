// test/pipeline-darwin.test.mjs — macOS capture pipeline: argv assembly + selection
// ladder, all with an injected probe (no real ffmpeg / no macOS needed).
// Run: node test/pipeline-darwin.test.mjs   (in-process; sandbox-safe)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDarwinPipeline, DEFAULTS, ENCODER_CANDIDATES } from '../lib/pipeline-darwin.mjs';

const SCREEN = { width: 2880, height: 1800 }; // Retina-ish logical size

function makePipeline(overrides = {}) {
  const calls = [];
  const p = createDarwinPipeline({
    avfoundationScreenIndex: 2,
    runProbe: async (ffmpeg, args) => { calls.push(args); return overrides.probeResult ?? true; },
    ...overrides,
  });
  return { p, calls };
}

test('DEFAULTS: avfoundation source, no GPU-direct genes, interface parity', () => {
  assert.equal(DEFAULTS.captureSource, 'avfoundation');
  assert.equal(DEFAULTS.avfoundationScreenIndex, 1);
  // Windows MF genes kept (inert) so CaptureEngine._channelOpts forwarding works
  assert.ok('mfScenario' in DEFAULTS && 'mfRateControl' in DEFAULTS);
  assert.deepEqual(ENCODER_CANDIDATES, ['h264_videotoolbox', 'libx264']);
});

test('buildChannelArgs(jpeg): avfoundation input + scale + mjpeg image2pipe', () => {
  const { p } = makePipeline();
  const args = p.buildChannelArgs({
    channel: 'jpeg', source: 'avfoundation', screen: SCREEN,
    maxWidth: 1920, jpegFps: 60, jpegQuality: 5,
    h264Fps: 30, h264MaxWidth: 1920, bitrateKbps: 2000,
  });
  const joined = args.join(' ');
  assert.ok(joined.includes('-f avfoundation'));
  assert.ok(joined.includes('-framerate 60'));
  assert.ok(joined.includes('-capture_cursor 1'));
  assert.ok(joined.includes('-i 2:none'), 'screen index baked into device');
  assert.ok(joined.includes('-vf scale=1920:1200'), 'targetDims preserves aspect: 2880x1800→1920x1200');
  assert.ok(joined.includes('-fps_mode passthrough'));
  assert.ok(joined.includes('-c:v mjpeg'));
  assert.ok(joined.includes('-q:v 5'));
  assert.ok(joined.includes('-f image2pipe'));
  assert.equal(args.at(-1), 'pipe:1');
});

test('buildChannelArgs(h264): videotoolbox realtime + VBV + GOP genes', () => {
  const { p } = makePipeline();
  const args = p.buildChannelArgs({
    channel: 'h264', source: 'avfoundation', encoder: 'h264_videotoolbox', screen: SCREEN,
    maxWidth: 1920, h264MaxWidth: 1920, jpegFps: 60, h264Fps: 55,
    bitrateKbps: 8000, jpegQuality: 5, gopSeconds: 1, bufMult: 1,
  });
  const joined = args.join(' ');
  assert.ok(joined.includes('-c:v h264_videotoolbox'));
  assert.ok(joined.includes('-realtime true'));
  assert.ok(joined.includes('-allow_sw 1'));
  assert.ok(joined.includes('-b:v 8000k'));
  assert.ok(joined.includes('-maxrate 8000k'));
  assert.ok(joined.includes('-bufsize 8000k'), 'bufMult=1');
  assert.ok(joined.includes('-g 55'), 'GOP = fps*gopSeconds');
  assert.ok(joined.includes('-bf 0'));
  assert.ok(joined.includes('-pix_fmt yuv420p'));
  assert.ok(joined.includes('-f h264'));
});

test('buildChannelArgs(h264 libx264): zerolatency single-slice workhorse', () => {
  const { p } = makePipeline();
  const args = p.buildChannelArgs({
    channel: 'h264', source: 'avfoundation', encoder: 'libx264', screen: { width: 1920, height: 1080 },
    maxWidth: 1920, h264MaxWidth: 1920, jpegFps: 60, h264Fps: 30, bitrateKbps: 2000, jpegQuality: 5,
  });
  const joined = args.join(' ');
  assert.ok(joined.includes('-preset ultrafast'));
  assert.ok(joined.includes('-tune zerolatency'));
  assert.ok(joined.includes('slices=1'));
});

test('buildChannelArgs rejects unknown source/encoder', () => {
  const { p } = makePipeline();
  const base = { screen: SCREEN, maxWidth: 1920, h264MaxWidth: 1920, jpegFps: 60, h264Fps: 30, bitrateKbps: 2000, jpegQuality: 5 };
  assert.throws(() => p.buildChannelArgs({ ...base, channel: 'jpeg', source: 'ddagrab' }), /unknown capture source/);
  assert.throws(() => p.buildChannelArgs({ ...base, channel: 'h264', source: 'avfoundation', encoder: 'h264_nvenc' }), /unknown encoder/);
});

test('selectSource: probes avfoundation, returns it on success / null on failure', async () => {
  const ok = makePipeline({ probeResult: true });
  assert.equal(await ok.p.selectSource('ffmpeg', 'avfoundation', SCREEN), 'avfoundation');
  assert.ok(ok.calls[0].join(' ').includes('-i 2:none'));
  const bad = makePipeline({ probeResult: false });
  assert.equal(await bad.p.selectSource('ffmpeg', 'avfoundation', SCREEN), null);
});

test('selectChannels: ladder prefers videotoolbox, honors exclude + forceEncoder', async () => {
  const { p } = makePipeline();
  const r = await p.selectChannels('ffmpeg', null, { screen: SCREEN, h264Fps: 30 });
  assert.equal(r.encoder, 'h264_videotoolbox');
  assert.equal(r.gpuDirect, false, 'avfoundation has no zero-readback path');
  assert.equal(r.gpuScale, false);
  assert.equal(r.info.platform, 'darwin');
  const ex = await p.selectChannels('ffmpeg', null, { screen: SCREEN, exclude: ['h264_videotoolbox'] });
  assert.equal(ex.encoder, 'libx264', 'crash blacklist falls to software');
  const forced = await p.selectChannels('ffmpeg', null, { screen: SCREEN, forceEncoder: 'libx264' });
  assert.equal(forced.encoder, 'libx264');
  const none = makePipeline({ probeResult: false });
  assert.equal((await none.p.selectChannels('ffmpeg', null, { screen: SCREEN })).encoder, null);
});

test('screen index override reaches device string', () => {
  const p = createDarwinPipeline({ avfoundationScreenIndex: 0, runProbe: async () => true });
  const args = p.buildChannelArgs({
    channel: 'jpeg', source: 'avfoundation', screen: { width: 1920, height: 1080 },
    maxWidth: 1920, jpegFps: 15, jpegQuality: 5, h264Fps: 30, h264MaxWidth: 1920, bitrateKbps: 2000,
  });
  assert.ok(args.join(' ').includes('-i 0:none'));
});
