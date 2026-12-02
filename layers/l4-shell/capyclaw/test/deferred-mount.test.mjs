import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { appendLedger, ledgerFileFor } from '@capyclaw/plugin-kit/ledger'
import { executeEnable, executeEnvironmentPlan, manualActionFor } from '../index.js'

// 降级挂载契约（2026-11-27 桌面端宿主崩溃的收尾）：live 重新启用时旧 fiber 还可能占着 webserver
// 前缀。service-host 为了保护宿主不再 throw，而是降级挂载——旧实例继续服务、本次记 mount-deferred。
// 于是 manager 回报「成功」，可用户看到的其实还是旧代码。这里钉死：只要本次 enable 窗口内出现了
// service-host 的 mount-deferred，就必须上报 restart-required（带「重启」动作），不许装作干净成功、
// 也不许谎报失败；无关来源/过期的记录不得误伤。

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-deferred-')) }
async function withDir(fn) {
  const dir = tmpDir()
  try { return await fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
function setDisk(dir, name, version) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { [name]: `${name}@${version}` } }))
  const p = path.join(dir, 'node_modules', name)
  fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ name, version }))
}
const ctxWith = (mgr, dir) => ({ pluginManager: mgr, profileContext: { dir } })

/** 台账文件：plugin-kit 在测试进程里只接受临时目录（否则返回 null），这里正好满足。 */
const ledgerOf = (dir) => ledgerFileFor(dir)

/** 一次「停着的 bundle」+ 一个 enable 期间可选写台账的 manager 桩。 */
function makeManager({ name, enabled = false, onEnable = null }) {
  const calls = []
  const rows = [{ name, version: '0.1.0', enabled }]
  return {
    calls,
    rows,
    async listBundles() { return rows.map((r) => ({ ...r })) },
    async listPlugins() { return [] },
    async setBundleEnabled(n, on) {
      calls.push(['enable', n, on])
      if (on && onEnable) onEnable(n)
      const row = rows.find((r) => r.name === n)
      if (row) row.enabled = on
      return { application: 'applied', error: null }
    },
    async installBundle() { return { application: 'applied' } },
    async updateBundle() { return { result: { application: 'applied' } } },
    async removeBundle() { return { application: 'applied' } },
    async setPluginEnabled() { return { application: 'applied' } },
  }
}

const deferredRecord = (dir, { source = 'service-host', name = 'canvas-workbench', at } = {}) => appendLedger({
  ...(at ? { at } : {}),
  source,
  name,
  phase: 'runtime',
  action: 'mount-deferred',
  ok: false,
  degraded: true,
  code: 'prefix-held',
  message: 'webserver: duplicate prefix route "/capyclaw/canvas" has been registered',
  mountPath: '/capyclaw/canvas',
}, { file: ledgerOf(dir) })

const planFor = (name) => ({ actions: [], manifest: { bundles: [name] } })

const NAME = '@capyclaw/example-suite'

test('enable 说成功、台账却有降级挂载 → 上报 restart-required（不装作干净成功）', () => withDir(async (dir) => {
  setDisk(dir, NAME, '0.1.0')
  const mgr = makeManager({ name: NAME, onEnable: () => deferredRecord(dir) })
  const results = await executeEnvironmentPlan(ctxWith(mgr, dir), planFor(NAME))
  assert.equal(results.length, 1)
  const r = results[0]
  assert.equal(r.ok, true, '目标已达成，ok 仍为 true')
  assert.equal(r.application, 'restart-required')
  assert.equal(r.recovered, 'mount-deferred')
  assert.equal(r.error, null)
  assert.match(String(r.note), /重启 DSH/, '必须说明要重启才会挂上新代码')
  assert.match(String(r.note), /\/capyclaw\/canvas/, '必须指出被占的前缀')
  assert.deepEqual(manualActionFor(r), { kind: 'restart', name: NAME }, '面板要给出「重启」动作')
}))

test('台账没有降级记录 → 照旧 applied，一个字都不多说', () => withDir(async (dir) => {
  setDisk(dir, NAME, '0.1.0')
  const mgr = makeManager({ name: NAME })
  const results = await executeEnvironmentPlan(ctxWith(mgr, dir), planFor(NAME))
  assert.equal(results[0].application, 'applied')
  assert.equal(results[0].recovered, undefined)
  assert.equal(results[0].note, undefined)
  assert.equal(results[0].manual, undefined)
}))

test('过期的降级记录（本次 enable 之前）不得误伤这一次', () => withDir(async (dir) => {
  setDisk(dir, NAME, '0.1.0')
  deferredRecord(dir, { at: Date.now() - 60 * 60 * 1000 })
  const mgr = makeManager({ name: NAME })
  const results = await executeEnvironmentPlan(ctxWith(mgr, dir), planFor(NAME))
  assert.equal(results[0].application, 'applied')
  assert.equal(results[0].recovered, undefined)
}))

test('别的来源写了同名 action 不算（只认 service-host 的降级挂载）', () => withDir(async (dir) => {
  setDisk(dir, NAME, '0.1.0')
  const mgr = makeManager({ name: NAME, onEnable: () => deferredRecord(dir, { source: 'wizard' }) })
  const results = await executeEnvironmentPlan(ctxWith(mgr, dir), planFor(NAME))
  assert.equal(results[0].application, 'applied')
  assert.equal(results[0].recovered, undefined)
}))

test('executeEnable（修复/激活路径）同样上报 restart-required', () => withDir(async (dir) => {
  setDisk(dir, NAME, '0.1.0')
  const mgr = makeManager({ name: NAME, onEnable: () => deferredRecord(dir) })
  const results = await executeEnable(ctxWith(mgr, dir), [NAME])
  assert.equal(results.length, 1)
  assert.equal(results[0].ok, true)
  assert.equal(results[0].application, 'restart-required')
  assert.equal(results[0].recovered, 'mount-deferred')
  assert.match(String(results[0].note), /重启 DSH/)
}))