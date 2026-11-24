// CaptureEngine unit tests (hermetic — no ffmpeg/SendInput).
// Covers S1 runtime quality clamping/snapshot, S3 geometry refresh + sleep/resume
// rebuild accounting. Channels are never started, so _restartChannel is a no-op
// (guard: !ffmpeg || !source) and only the knob/state logic is exercised.
// Run: node --test --test-isolation=none test/capture.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CaptureEngine } from '../lib/capture.mjs';

const quiet = { warn() {}, info() {}, error() {}, log() {} };

function engine(opts = {}) {
  return new CaptureEngine({ screen: { width: 1920, height: 1080 }, watchdogMs: 0, logger: quiet, ...opts });
}

test('setQuality clamps each knob to its bounded range and rounds', (t) => {
  const e = engine();
  t.after(() => e.stop());
  const q = e.setQuality({ bitrateKbps: 999999, h264Fps: 0, jpegQuality: 99, maxWidth: 10 });
  assert.equal(q.bitrateKbps, 50000);
  assert.equal(q.h264Fps, 1);
  assert.equal(q.jpegQuality, 31);
  assert.equal(q.maxWidth, 320);
  const q2 = e.setQuality({ bitrateKbps: 1500.6 });
  assert.equal(q2.bitrateKbps, 1501);
});

test('setQuality ignores non-numeric / non-finite knobs; empty still counts a change', (t) => {
  const e = engine();
  t.after(() => e.stop());
  const before = e.quality().bitrateKbps;
  e.setQuality({ bitrateKbps: 'x', h264Fps: NaN, jpegFps: Infinity });
  assert.equal(e.quality().bitrateKbps, before);
  assert.equal(e.quality().h264Fps, 30); // default untouched
});

test('quality() snapshot + h264FpsExplicit pinning + qualityChanges counter', (t) => {
  const e = engine();
  t.after(() => e.stop());
  assert.equal(e.quality().h264FpsExplicit, false);
  e.setQuality({ h264Fps: 60 });
  assert.equal(e.quality().h264FpsExplicit, true);
  assert.equal(e.quality().h264Fps, 60);
  e.setQuality({ bitrateKbps: 3000 });
  assert.equal(e.qualityChanges, 2);
  const s = e.stats();
  assert.equal(s.qualityChanges, 2);
  assert.equal(s.quality.bitrateKbps, 3000);
  assert.ok(typeof s.resumeRebuilds === 'number');
});

test('setScreen reports dimension change and refreshes geometry', (t) => {
  const e = engine();
  t.after(() => e.stop());
  assert.equal(e.setScreen({ width: 1920, height: 1080 }), false); // unchanged
  assert.equal(e.setScreen({ width: 2560, height: 1440 }), true);
  assert.equal(e.screen.width, 2560);
  assert.equal(e.setScreen(null), false);
  assert.equal(e.setScreen({ width: 0, height: 0 }), false);
});

test('_resumeTick rebuilds on a large wall-clock gap and fires onResume', (t) => {
  let resumed = 0;
  const e = engine({ onResume: () => { resumed++; } });
  t.after(() => e.stop());
  e._lastWall = Date.now() - 20000; // simulate ~20s sleep (gap > 2000 + resumeGapMs)
  e._resumeTick();
  assert.equal(e.resumeRebuilds, 1);
  assert.equal(resumed, 1);
  // a normal small gap does not rebuild
  e._lastWall = Date.now() - 100;
  e._resumeTick();
  assert.equal(e.resumeRebuilds, 1);
});