/**
 * workbench-framework 资源闭合回归（B 轴后续 / §2.3 P0）。
 *
 * createStore/createAssetStore/prepare 都在 listen 之前执行。任何「没进入正常服务」
 * 的路径——prepare 失败、listen 抛错、复用命中（reused）——都必须回收已创建的资源，
 * 否则引擎/仓库泄漏在仍存活的进程里（reused 分支的 stop 是 no-op，无人清理）。
 *
 * 直接对「拼装产物里的部署拷贝」测（它带 shared/ 依赖），用假 serviceHost.createApp
 * 控制 listen 行为，不起真实网络。制品不存在时 skip。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const FRAMEWORK = path.join(ROOT, 'A/artifacts/suites/ppt/package/node_modules/@capyclaw/ppt-workbench/server/workbench-framework.mjs')

function makeSpec(calls, { prepareThrows = false } = {}) {
  return {
    id: 'fw-test',
    createStore: async () => ({ close: async () => { calls.push('store.close') } }),
    createAssetStore: () => ({ close: async () => { calls.push('assetStore.close') } }),
    prepare: async (ctx) => {
      calls.push('prepare')
      if (prepareThrows) throw new Error('prepare-boom')
      return { engine: { fake: true } }
    },
    beforeStop: async () => { calls.push('beforeStop') },
    routes: () => [],
  }
}

function makeServiceHost(calls, listenBehavior) {
  const app = {
    use: () => () => {},
    close: async () => { calls.push('app.close') },
    listen: async (opts) => {
      calls.push('listen')
      /* 真实 service-host 的 listen 结果带 stop()；假宿主补齐形状，
       * 让非 reused 路径的 result.stop() 可测。 */
      return { stop: async () => { calls.push('info.stop') }, ...listenBehavior(opts) }
    },
  }
  return { createApp: () => app }
}

const startOptions = (serviceHost, extra = {}) => ({
  serviceHost,
  hostDir: path.join(os.tmpdir(), 'fw-resource-test'),
  port: 0,
  ...extra,
})

test('framework 资源闭合：复用命中（reused）回收 store/assetStore/引擎/app', async (t) => {
  if (!fs.existsSync(FRAMEWORK)) { t.skip('未构建制品'); return }
  const { createWorkbench } = await import(pathToFileURL(FRAMEWORK).href)
  const calls = []
  const serviceHost = makeServiceHost(calls, () => ({ reused: true, port: 1234, mode: 'standalone', url: 'http://127.0.0.1:1234' }))
  const startRelay = createWorkbench(makeSpec(calls))
  const result = await startRelay(startOptions(serviceHost))
  assert.equal(result.reused, true)
  assert.ok(calls.includes('beforeStop'), '复用命中必须调 beforeStop 清理 prepare 资源')
  assert.ok(calls.includes('store.close'), '复用命中必须关 store')
  assert.ok(calls.includes('assetStore.close'), '复用命中必须关自建 assetStore')
  assert.ok(calls.includes('app.close'), '复用命中必须关已建 app')
})

test('framework 资源闭合：listen 抛错回收已建资源后再抛', async (t) => {
  if (!fs.existsSync(FRAMEWORK)) { t.skip('未构建制品'); return }
  const { createWorkbench } = await import(pathToFileURL(FRAMEWORK).href)
  const calls = []
  const serviceHost = makeServiceHost(calls, () => { throw new Error('listen-boom') })
  const startRelay = createWorkbench(makeSpec(calls))
  await assert.rejects(() => startRelay(startOptions(serviceHost)), /listen-boom/)
  assert.ok(calls.includes('beforeStop'))
  assert.ok(calls.includes('store.close'))
  assert.ok(calls.includes('assetStore.close'))
  assert.ok(calls.includes('app.close'))
})

test('framework 资源闭合：prepare 抛错回收 store/assetStore（app 尚未建）', async (t) => {
  if (!fs.existsSync(FRAMEWORK)) { t.skip('未构建制品'); return }
  const { createWorkbench } = await import(pathToFileURL(FRAMEWORK).href)
  const calls = []
  const serviceHost = makeServiceHost(calls, () => ({ reused: true, port: 1, mode: 'standalone', url: 'http://x' }))
  const startRelay = createWorkbench(makeSpec(calls, { prepareThrows: true }))
  await assert.rejects(() => startRelay(startOptions(serviceHost)), /prepare-boom/)
  assert.ok(calls.includes('store.close'), 'prepare 失败必须关已建 store')
  assert.ok(calls.includes('assetStore.close'), 'prepare 失败必须关已建 assetStore')
  assert.ok(!calls.includes('listen'), 'prepare 失败不应走到 listen')
  assert.ok(!calls.includes('app.close'), 'prepare 阶段 app 尚未创建')
})

test('framework 资源闭合：外部传入的 assetStore 不归框架关', async (t) => {
  if (!fs.existsSync(FRAMEWORK)) { t.skip('未构建制品'); return }
  const { createWorkbench } = await import(pathToFileURL(FRAMEWORK).href)
  const calls = []
  let externalClosed = false
  const external = { close: async () => { externalClosed = true } }
  const serviceHost = makeServiceHost(calls, () => ({ reused: true, port: 1, mode: 'standalone', url: 'http://x' }))
  const startRelay = createWorkbench(makeSpec(calls))
  await startRelay(startOptions(serviceHost, { assetStore: external }))
  assert.equal(externalClosed, false, '外部 assetStore 不由本框架关闭')
  assert.ok(calls.includes('store.close'), '自建 store 仍要关')
  assert.ok(!calls.includes('assetStore.close'), '不得关外部 assetStore')
})

test('framework 资产周期 GC：启动即跑+周期触发，stop 后定时器必须清掉', async (t) => {
  if (!fs.existsSync(FRAMEWORK)) { t.skip('未构建制品'); return }
  const { createWorkbench } = await import(pathToFileURL(FRAMEWORK).href)
  const calls = []
  const gcCalls = []
  const spec = makeSpec(calls)
  spec.createAssetStore = () => ({
    gc: async (options) => { gcCalls.push(options); return { removed: 0, freedBytes: 0, orphanTmpRemoved: 1 } },
    close: async () => { calls.push('assetStore.close') },
  })
  spec.getTuning = () => ({ assetGcIntervalMs: 60 })
  const serviceHost = makeServiceHost(calls, () => ({ reused: false, port: 1, mode: 'standalone', url: 'http://x' }))
  const startRelay = createWorkbench(spec)
  const result = await startRelay(startOptions(serviceHost))
  assert.equal(result.reused, false)
  /* 启动即跑一轮 + 至少一个周期。 */
  await new Promise((r) => setTimeout(r, 200))
  assert.ok(gcCalls.length >= 2, `应启动即跑+周期触发（实际 ${gcCalls.length}）`)
  /* 默认只清孤儿 tmp：不按龄/量淘汰（内容寻址资产被稿件引用，须显式 opt-in）。 */
  assert.equal(gcCalls[0].maxAgeMs, 0)
  assert.equal(gcCalls[0].maxBytes, 0)
  await result.stop()
  const countAtStop = gcCalls.length
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(gcCalls.length, countAtStop, 'stop 后 GC 定时器必须已清掉')
})

test('framework 资产 GC：tuning 显式 opt-in 龄/量淘汰参数透传；<=0 关闭', async (t) => {
  if (!fs.existsSync(FRAMEWORK)) { t.skip('未构建制品'); return }
  const { createWorkbench } = await import(pathToFileURL(FRAMEWORK).href)
  const calls = []
  const gcCalls = []
  const spec = makeSpec(calls)
  spec.createAssetStore = () => ({
    gc: async (options) => { gcCalls.push(options); return { removed: 0, freedBytes: 0, orphanTmpRemoved: 0 } },
    close: async () => { calls.push('assetStore.close') },
  })
  spec.getTuning = () => ({ assetGcIntervalMs: 50, assetGcMaxAgeMs: 86400000, assetGcMaxBytes: 1073741824 })
  const serviceHost = makeServiceHost(calls, () => ({ reused: false, port: 1, mode: 'standalone', url: 'http://x' }))
  const result = await createWorkbench(spec)(startOptions(serviceHost))
  await new Promise((r) => setTimeout(r, 120))
  assert.ok(gcCalls.length >= 1)
  assert.equal(gcCalls[0].maxAgeMs, 86400000, 'opt-in 龄淘汰必须透传')
  assert.equal(gcCalls[0].maxBytes, 1073741824, 'opt-in 量淘汰必须透传')
  await result.stop()

  /* intervalMs<=0 → 完全不起 GC。 */
  const gcCalls2 = []
  const spec2 = makeSpec([])
  spec2.createAssetStore = () => ({ gc: async (o) => { gcCalls2.push(o); return {} }, close: async () => {} })
  spec2.getTuning = () => ({ assetGcIntervalMs: 0 })
  const host2 = makeServiceHost([], () => ({ reused: false, port: 1, mode: 'standalone', url: 'http://x' }))
  const result2 = await createWorkbench(spec2)(startOptions(host2))
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(gcCalls2.length, 0, 'assetGcIntervalMs<=0 必须整体关闭')
  await result2.stop()
})

test('framework 资产 GC：reused 形态不起定时器（资源马上回收）', async (t) => {
  if (!fs.existsSync(FRAMEWORK)) { t.skip('未构建制品'); return }
  const { createWorkbench } = await import(pathToFileURL(FRAMEWORK).href)
  const calls = []
  const gcCalls = []
  const spec = makeSpec(calls)
  spec.createAssetStore = () => ({ gc: async (o) => { gcCalls.push(o); return {} }, close: async () => { calls.push('assetStore.close') } })
  spec.getTuning = () => ({ assetGcIntervalMs: 30 })
  const serviceHost = makeServiceHost(calls, () => ({ reused: true, port: 1, mode: 'standalone', url: 'http://x' }))
  const result = await createWorkbench(spec)(startOptions(serviceHost))
  assert.equal(result.reused, true)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(gcCalls.length, 0, 'reused 形态不得起 GC 定时器')
  assert.ok(calls.includes('assetStore.close'))
})