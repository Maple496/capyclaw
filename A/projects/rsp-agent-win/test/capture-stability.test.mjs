// Regression tests for rsp-capture-fix-plan items 1-4 (hermetic — no real ffmpeg).
// Each asserts the FIXED behaviour that the old code got wrong:
//   1 fps counts parsed frames / VCL NALs, not stdout chunks
//   2 exponential restart backoff + earlyFails not cleared by merely-long-lived runs
//   3 a failed encoder re-probe keeps the last-good encoder + schedules a retry
//   4 no spawn without a live audience; stop() kills in-flight spawns
// Run: node --test --test-isolation=none test/capture-stability.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CaptureEngine } from '../lib/capture.mjs';
import { DEFAULTS } from '../lib/pipeline.mjs';

const quiet = { warn() {}, info() {}, error() {}, log() {} };
const engine = (opts = {}) => new CaptureEngine({ screen: { width: 1920, height: 1080 }, watchdogMs: 0, logger: quiet, ...opts });

// Two complete minimal JPEG frames (SOI..EOI) in ONE stdout chunk.
const twoJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from([0xff, 0xd8, 0xff, 0xd9])]);
const nal = (type) => Buffer.from([0, 0, 0, 1, 0x60 | type, 0x00]); // header low5 = type
// SPS(7) PPS(8) IDR(5) + two non-IDR(1): 5 NALs but only 3 displayable VCL frames.
// trailing AUD(9) start-code lets the 5th NAL complete framing (last NAL otherwise
// stays buffered awaiting the next start code); AUD is not VCL so fps stays 3.
const h264Chunk = Buffer.concat([nal(7), nal(8), nal(5), nal(1), nal(1), nal(9)]);

test('item1: jpeg fps counts parsed frames, not chunks (2 frames in 1 chunk)', (t) => {
  const e = engine();
  t.after(() => e.stop());
  e._onData('jpeg', twoJpeg);
  assert.equal(e.jpeg.frames, 2);
  assert.equal(e.jpeg.fps, 2, 'fps must reflect 2 parsed frames, not 1 chunk');
  assert.equal(e.jpeg.sent, 1, 'identical second frame still deduped');
});

test('item1: h264 fps counts only VCL NALs (SPS/PPS/IDR+2 slices => 3)', (t) => {
  const e = engine();
  t.after(() => e.stop());
  e._onData('h264', h264Chunk);
  assert.equal(e.h264.nals, 5);
  assert.equal(e.h264.fps, 3, 'fps must count VCL(1/5) only, not all 5 NALs nor 1 chunk');
  assert.equal(e.h264.gopHead.length, 3);
});

test('item2: consecutive early crashes double the restart backoff', (t) => {
  const e = engine();
  t.after(() => e.stop());
  const ch = e.jpeg;
  ch.viewers.add(() => {});
  ch.spawnedAt = performance.now() - 100; // early (<3s)
  ch.respawnMs = 1000;
  e._onChannelExit('jpeg', ch, { kill() {} }, 1);
  assert.equal(ch.earlyFails, 1);
  assert.equal(ch.respawnMs, 2000, 'backoff must widen after an early crash');
});

test('item2: a merely-long-lived run (5s) does NOT clear earlyFails', (t) => {
  const e = engine();
  t.after(() => e.stop());
  const ch = e.jpeg;
  ch.viewers.add(() => {});
  ch.earlyFails = 1;
  ch.spawnedAt = performance.now() - 5000; // >3s (old reset threshold) but <30s
  e._onChannelExit('jpeg', ch, { kill() {} }, 1);
  assert.equal(ch.earlyFails, 1, 'earlyFails must survive a 5s run (old code reset at >3s)');
});

test('item2: two early crashes blacklist the encoder and re-probe', async (t) => {
  let reprobed = 0;
  const fakePipeline = {
    DEFAULTS,
    selectChannels: async () => { reprobed++; return { encoder: 'libx264', gpuScale: false, gpuDirect: false, info: null }; },
  };
  const e = engine({ pipeline: fakePipeline });
  t.after(() => e.stop());
  e.encoder = 'h264_mf_hw';
  const ch = e.h264;
  ch.viewers.add(() => {});
  for (let i = 0; i < 2; i++) {
    ch.spawnedAt = performance.now() - 100;
    e._onChannelExit('h264', ch, { kill() {} }, 1);
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(e._blacklist.includes('h264_mf_hw'), 'unhealthy encoder blacklisted');
  assert.equal(reprobed, 1);
  assert.equal(e.encoder, 'libx264');
});

test('item3: failed re-probe keeps last-good encoder and schedules a retry', async (t) => {
  const fakePipeline = { DEFAULTS, selectChannels: async () => { throw new Error('probe fail'); } };
  const e = engine({ pipeline: fakePipeline });
  t.after(() => e.stop());
  e._lastGoodEncoder = 'libx264';
  e.encoder = null;
  await e._reselectEncoder();
  assert.equal(e.encoder, 'libx264', 'must fall back to last-good, not stay null');
  assert.ok(e._reselectTimer, 'a bounded retry must be scheduled');
  e.stop();
  assert.equal(e._reselectTimer, null);
});

test('item4: no spawn without a live audience; stop kills in-flight spawn', (t) => {
  const e = engine();
  e.ffmpeg = 'fake-ffmpeg';
  e.source = 'ddagrab';
  e.encoder = 'libx264';
  e._spawnChannel('jpeg'); // viewers empty
  assert.equal(e.jpeg.proc, null, 'must not spawn an orphan ffmpeg with no viewers');
  let killed = false;
  e.jpeg.pendingProc = { kill() { killed = true; } };
  e.stop();
  assert.ok(killed, 'stop() must kill an in-flight spawn');
  assert.equal(e.jpeg.pendingProc, null);
});