// item9 (rsp-capture-fix-plan): default-drift guard.
// Asserts the CaptureEngine constructor defaults and the createAgent fallbacks both
// agree with lib/pipeline.mjs DEFAULTS (the single source of truth), so a future
// tweak to one cannot silently drift from the others.
// Run: node --test --test-isolation=none test/defaults-drift.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../lib/pipeline.mjs';
import { CaptureEngine } from '../lib/capture.mjs';
import { createAgent } from '../lib/agent.mjs';

const quiet = { warn() {}, info() {}, error() {}, log() {} };

test('CaptureEngine defaults equal pipeline.DEFAULTS', (t) => {
  const e = new CaptureEngine({ logger: quiet }); // no overrides: assert true defaults
  t.after(() => e.stop());
  for (const k of ['maxWidth', 'h264MaxWidth', 'jpegFps', 'h264Fps', 'gpuDirectFps',
    'bitrateKbps', 'jpegQuality', 'gopSeconds', 'bufMult', 'mfScenario', 'mfRateControl',
    'jpegIdleFps', 'watchdogMs']) {
    assert.equal(e[k], DEFAULTS[k], `capture.${k} drifted from pipeline.DEFAULTS.${k}`);
  }
  assert.equal(e.preferredSource, DEFAULTS.captureSource);
});

test('createAgent fallbacks (no capture) equal pipeline.DEFAULTS', () => {
  const a = createAgent({ token: 't', port: 0, logger: quiet });
  const info = a.info();
  assert.equal(info.screen.fps, DEFAULTS.jpegFps, 'agent jpegFps fallback drifted');
  assert.equal(info.screen.maxWidth, DEFAULTS.maxWidth, 'agent maxWidth fallback drifted');
});

test('createAgent defers to a default CaptureEngine (no override drift)', (t) => {
  const e = new CaptureEngine({ watchdogMs: 0, logger: quiet });
  t.after(() => e.stop());
  const a = createAgent({ token: 't', port: 0, logger: quiet, capture: e });
  const info = a.info();
  assert.equal(info.screen.fps, e.jpegFps);
  assert.equal(info.screen.fps, DEFAULTS.jpegFps);
  assert.equal(info.screen.maxWidth, e.maxWidth);
});