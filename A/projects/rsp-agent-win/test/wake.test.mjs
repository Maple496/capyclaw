// wake.mjs 单元测试：clampHoldMs 边界 + wakeDisplay 各平台分支（spawnImpl 注入，不真启动进程）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { clampHoldMs, wakeDisplay } from '../lib/wake.mjs';

test('clampHoldMs：默认/夹取/取整/非法值', () => {
  assert.equal(clampHoldMs(undefined), 2000);
  assert.equal(clampHoldMs(null), 2000);
  assert.equal(clampHoldMs('x'), 2000);
  assert.equal(clampHoldMs(NaN), 2000);
  assert.equal(clampHoldMs(-5), 0);
  assert.equal(clampHoldMs(99999), 30000);
  assert.equal(clampHoldMs(1234.9), 1234);
  assert.equal(clampHoldMs(0), 0);
  assert.equal(clampHoldMs(30000), 30000);
});

function fakeSpawn({ emit = 'spawn', exitCode = 0 } = {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.kill = () => { child.killed = true; };
    setImmediate(() => {
      if (emit === 'spawn') child.emit('spawn');
      else if (emit === 'error') child.emit('error', new Error('ENOENT'));
      if (emit === 'exit') child.emit('exit', exitCode);
    });
    return child;
  };
  fn.calls = calls;
  return fn;
}

test('darwin：caffeinate -u -t <秒>，spawn 即成功', async () => {
  const spawnImpl = fakeSpawn();
  const r = await wakeDisplay({ platform: 'darwin', holdMs: 5000, spawnImpl });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'caffeinate');
  assert.equal(r.holdMs, 5000);
  assert.equal(spawnImpl.calls[0].cmd, 'caffeinate');
  assert.deepEqual(spawnImpl.calls[0].args, ['-u', '-t', '5']);
  assert.equal(spawnImpl.calls[0].opts.detached, true);
});

test('darwin：holdMs 夹取到 [0,30000]，秒数向上取整至少 1', async () => {
  const spawnImpl = fakeSpawn();
  const r = await wakeDisplay({ platform: 'darwin', holdMs: 99999, spawnImpl });
  assert.equal(r.holdMs, 30000);
  assert.deepEqual(spawnImpl.calls[0].args, ['-u', '-t', '30']);
  const spawn2 = fakeSpawn();
  await wakeDisplay({ platform: 'darwin', holdMs: 0, spawnImpl: spawn2 });
  assert.deepEqual(spawn2.calls[0].args, ['-u', '-t', '1']);
});

test('darwin：spawn error → ok:false 带 error', async () => {
  const r = await wakeDisplay({ platform: 'darwin', spawnImpl: fakeSpawn({ emit: 'error' }) });
  assert.equal(r.ok, false);
  assert.match(r.error, /ENOENT/);
});

test('win32：powershell SetThreadExecutionState(3)，exit 0 → ok:true', async () => {
  const spawnImpl = fakeSpawn({ emit: 'exit', exitCode: 0 });
  const r = await wakeDisplay({ platform: 'win32', holdMs: 2000, spawnImpl });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'SetThreadExecutionState');
  assert.equal(spawnImpl.calls[0].cmd, 'powershell.exe');
  const cmdLine = spawnImpl.calls[0].args.join(' ');
  assert.match(cmdLine, /SetThreadExecutionState\(3\)/);
  assert.match(cmdLine, /-NoProfile/);
});

test('win32：非零退出 → ok:false', async () => {
  const r = await wakeDisplay({ platform: 'win32', spawnImpl: fakeSpawn({ emit: 'exit', exitCode: 1 }) });
  assert.equal(r.ok, false);
});

test('其它平台：ok:false，不 spawn', async () => {
  const spawnImpl = fakeSpawn();
  const r = await wakeDisplay({ platform: 'linux', spawnImpl });
  assert.equal(r.ok, false);
  assert.equal(spawnImpl.calls.length, 0);
});
