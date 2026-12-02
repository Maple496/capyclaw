/**
 * 内核池单测（假 SDK）：运行时自检、启动/复用/限额、网络只由配置决定、终端生命周期、回收。
 * 真内核端到端见 kernel.e2e.test.mjs。
 *
 * 说明：文件进出、目录挂载、运行期网络开关的 API 已随工具面收敛删除（终端里的 cp/cat 就够了），
 * 所以这里不再有 putFile/getFile/mountDir/setNet 的用例——删掉的东西要继续被测，才是冗余。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createKernelPool, DEFAULTS } from '../lib/vm.mjs'
import { createFakeSdk } from './helpers.mjs'

function makePool(overrides = {}, sdkOptions = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unkernel-vm-test-'))
  const sdk = createFakeSdk({ cacheDir: path.join(dataDir, 'cache'), ...sdkOptions })
  const pool = createKernelPool({
    config: { dataDir, ...overrides },
    dataDir,
    sdkLoader: async () => sdk,
    log: {},
  })
  return { pool, sdk, dataDir, cleanup: async () => { await pool.dispose().catch(() => {}); fs.rmSync(dataDir, { recursive: true, force: true }) } }
}

test('checkSupport 归一化 runtime 报告', async (t) => {
  const { pool, cleanup } = makePool()
  t.after(cleanup)
  const report = await pool.checkSupport()
  assert.deepEqual(report, { ok: true, wasm: true, bigint: true, jspi: true, memory64: true, problems: [] })
})

test('checkSupport 失败转 support_check_failed', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unkernel-vm-test-'))
  const pool = createKernelPool({
    config: { dataDir },
    dataDir,
    sdkLoader: async () => ({
      checkSupport: async () => { throw new Error('boom') },
    }),
  })
  t.after(async () => { await pool.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  await assert.rejects(pool.checkSupport(), (error) => error.code === 'support_check_failed')
})

test('boot 用 worker:true + /work 9p 挂载 + 解析镜像', async (t) => {
  const { pool, sdk, cleanup } = makePool({ memoryMiB: 192 })
  t.after(cleanup)
  const entry = await pool.boot('default')
  assert.equal(entry.name, 'default')
  const spec = sdk.record.created[0].spec
  assert.equal(spec.worker, true, '宿主事件循环不能被 guest 卡死，必须 worker 模式')
  assert.equal(spec.memoryMiB, 192)
  assert.equal(spec.distro, '/fake/alpine.erofs')
  assert.ok(spec.mounts, '缺 /work 挂载时终端读写 /work 全废')
  assert.ok(spec.mounts['/work'], `期望 /work 挂载，实际 ${Object.keys(spec.mounts || {})}`)
  assert.equal(spec.mounts['/work'].kind, 'nodeFs')
  assert.equal(sdk.record.fetchDistro.length, 1)
  assert.equal(sdk.record.fetchDistro[0].name, 'alpine')

  const status = await pool.status()
  assert.equal(status.ok, true)
  assert.equal(status.suite, 'unkernel')
  assert.equal(status.domain, 'unkernel')
  assert.equal(status.vm.length, 1)
  assert.equal(status.vm[0].state, 'running')
  assert.equal(status.vm[0].distro, 'alpine')
  assert.equal(status.dirs.guestWorkDir, '/work')
  assert.equal(status.limits.maxVms, DEFAULTS.maxVms)
})

test('ensure 复用同一台 VM，并发只启动一次', async (t) => {
  const { pool, sdk, cleanup } = makePool()
  t.after(cleanup)
  const [a, b] = await Promise.all([pool.ensure('default'), pool.ensure('default')])
  assert.equal(a, b)
  await pool.ensure('default')
  assert.equal(sdk.record.created.length, 1)
})

test('maxVms 上限生效，且复用已有 name 不受限', async (t) => {
  const { pool, cleanup } = makePool({ maxVms: 1 })
  t.after(cleanup)
  await pool.boot('a')
  await assert.rejects(pool.boot('b'), (error) => error.code === 'too_many_vms')
  await pool.boot('a') // 同名复用
})

test('网络只由配置决定：默认 boot 不带 net，allowNetwork 打开后带 direct', async (t) => {
  const off = makePool()
  t.after(off.cleanup)
  await off.pool.boot('default')
  assert.equal(off.sdk.record.created[0].spec.net, undefined, '默认必须没有网')

  const on = makePool({ allowNetwork: true })
  t.after(on.cleanup)
  await on.pool.boot('default')
  assert.deepEqual(on.sdk.record.created[0].spec.net, { kind: 'net', backend: { kind: 'direct' } })
  assert.equal((await on.pool.status()).vm[0].net, true)
})

test('终端：openTerm 起 login shell、写入进出、resize 转发 SIGWINCH、close 摘掉终端', async (t) => {
  const { pool, sdk, cleanup } = makePool()
  t.after(cleanup)
  const term = await pool.openTerm('default', { cols: 100, rows: 30 })
  assert.equal(term.name, 'default')
  assert.equal(term.ended, false)
  const spawn = sdk.record.spawns.at(-1)
  assert.equal(spawn.file, '/bin/sh')
  assert.deepEqual(spawn.args, ['-i'])
  assert.equal(spawn.options.cols, 100)
  assert.equal(spawn.options.rows, 30)
  assert.equal(spawn.options.user, 'root', '9p 挂载只有 root 能读写')

  await pool.termWrite('default', 'echo hi\n')
  assert.match(sdk.record.ptyInput, /echo hi/)
  pool.termResize('default', 9999, 1)
  assert.equal(sdk.record.resizes.at(-1).cols, 400, '列上限 400')
  assert.equal(sdk.record.resizes.at(-1).rows, 5, '行下限 5')

  const closed = await pool.termClose('default')
  assert.equal(closed.closed, true)
  assert.equal(sdk.record.closes, 1)
  assert.equal(pool.termInfo('default'), null)
})

test('stop 优先干净 poweroff，并清掉条目与终端', async (t) => {
  const { pool, sdk, cleanup } = makePool()
  t.after(cleanup)
  await pool.openTerm('default')
  assert.equal((await pool.status()).vm[0].state, 'running')
  const result = await pool.stop('default')
  assert.equal(result.stopped, true)
  assert.equal(result.clean, true)
  assert.equal(result.exit.kind, 'halt')
  assert.equal(sdk.record.closes, 1, '停沙箱要先把终端关掉')
  assert.equal((await pool.status()).vm.length, 0)
})

test('stop 不存在的沙箱返回 stopped:false', async (t) => {
  const { pool, cleanup } = makePool()
  t.after(cleanup)
  const result = await pool.stop('nope')
  assert.equal(result.stopped, false)
  assert.match(result.note, /没有/)
})

test('VM 自行退出（wasm trap / poweroff）后条目被清理，下次调用自动重启', async (t) => {
  const { pool, sdk, cleanup } = makePool()
  t.after(cleanup)
  const entry = await pool.boot('default')
  entry.vm.exit({ code: 254, reason: 'wasm trap', kind: 'trap' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal((await pool.status()).vm.length, 0, 'exited.then 必须清理条目')
  await pool.openTerm('default')
  assert.equal(sdk.record.created.length, 2, '条目已清理，应自动重启一台')
})

test('dispose 后拒绝再启动', async (t) => {
  const { pool, cleanup } = makePool()
  t.after(cleanup)
  await pool.boot('default')
  await pool.dispose()
  await assert.rejects(pool.boot('default'), (error) => error.code === 'disposed')
})

test('settings/limits 反映 config 覆盖', async (t) => {
  const { pool, cleanup } = makePool({ memoryMiB: 512, execTimeoutMs: 12345 })
  t.after(cleanup)
  const limits = pool.limits()
  assert.equal(limits.execTimeoutMs, 12345)
  assert.equal(limits.maxOutputBytes, DEFAULTS.maxOutputBytes)
  assert.equal(pool.settings().memoryMiB, 512)
  assert.equal(limits.guestWorkDir, '/work')
})
