// test/platform.test.mjs — platform router: backend selection + input helper discovery.
// Pure routing tests; no real ffmpeg/browser/input injection. Sandbox-safe in-process.
// Run: node test/platform.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePipeline, resolveInputHelper, describePlatform, SUPPORTED_PLATFORMS } from '../lib/platform.mjs';

test('resolvePipeline(darwin): avfoundation pipeline with injected screen index', async () => {
  const p = await resolvePipeline({ platform: 'darwin', avfoundationScreenIndex: 3 });
  assert.ok(p);
  assert.equal(p.DEFAULTS.captureSource, 'avfoundation');
  assert.equal(p.screenIndex, 3);
  assert.deepEqual(p.ENCODER_CANDIDATES, ['h264_videotoolbox', 'libx264']);
  // interface parity with the Windows pipeline (what capture.mjs consumes)
  for (const k of ['DEFAULTS', 'resolveFfmpeg', 'selectSource', 'selectChannels', 'buildChannelArgs', 'targetDims']) {
    assert.ok(k in p, 'missing interface member: ' + k);
  }
});

test('resolvePipeline(win32): existing Windows pipeline unchanged', async () => {
  const p = await resolvePipeline({ platform: 'win32' });
  assert.ok(p);
  assert.equal(p.DEFAULTS.captureSource, 'ddagrab');
  assert.ok('h264_nvenc' in p.ENCODERS, 'Windows vendor ladder intact');
});

test('resolvePipeline(unsupported): explicit null, never guessed Windows args', async () => {
  assert.equal(await resolvePipeline({ platform: 'linux' }), null);
  assert.equal(await resolvePipeline({ platform: 'freebsd' }), null);
});

test('resolveInputHelper(darwin): missing binary → clear build hint, not crash', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rsp-plat-'));
  const r = resolveInputHelper({ platform: 'darwin', libDir: tmp, hostDir: tmp });
  assert.equal(r.supported, false);
  assert.match(r.buildHint, /swiftc/);
  assert.match(r.reason, /RspInputHost\.darwin/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('resolveInputHelper(darwin): built binary found → helper exe, no ps1 fallback', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rsp-plat-'));
  const bin = path.join(tmp, 'RspInputHost.darwin');
  fs.writeFileSync(bin, '#!/bin/sh\n');
  const r = resolveInputHelper({ platform: 'darwin', libDir: tmp, hostDir: tmp });
  assert.equal(r.supported, true);
  assert.equal(r.helper, 'exe'); // input.mjs helperMode 'exe' disables powershell fallback
  assert.equal(r.exePath, bin);
  // explicit override wins
  const r2 = resolveInputHelper({ platform: 'darwin', libDir: tmp, hostDir: tmp, exePath: bin });
  assert.equal(r2.exePath, bin);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('resolveInputHelper(win32): keeps existing auto staging path', () => {
  const r = resolveInputHelper({ platform: 'win32' });
  assert.equal(r.supported, true);
  assert.equal(r.helper, 'auto');
});

test('describePlatform: coherent summary', async () => {
  const d = await describePlatform({ platform: 'darwin', libDir: os.tmpdir(), hostDir: os.tmpdir() });
  assert.equal(d.platform, 'darwin');
  assert.equal(d.supported, true);
  assert.equal(d.capture, 'avfoundation');
  assert.equal(d.input, null); // helper not built in tmp
  const w = await describePlatform({ platform: 'win32' });
  assert.equal(w.capture, 'ddagrab/gdigrab');
  assert.equal(w.input, 'sendinput');
  assert.deepEqual(SUPPORTED_PLATFORMS, ['win32', 'darwin']);
});
