/**
 * foundation P1 回归：
 *   failures 键控 + forceRelease 强制释放出口（dispose 失败不再永久锁死 unique）
 *   events.emit 接住 async 订阅者 rejection
 *   log 安全格式化（循环引用不崩调用方、Error 保留根因）
 *   service-provider 异步 provide → E_PLUGIN_SHAPE 且无 unhandledRejection
 *   Host 契约失败归一 AbiError（不再裸 TypeError）
 *   http-router mount 失败回收已建 app
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createLoader, definePlugin, ownServer, httpRouter } from '../abi/index.mjs'
import { AbiError, ERROR_CODES } from '../abi/errors.mjs'
import { createOwnServerAdapter } from '../lib/adapters/own-server.mjs'
import { createHttpRouterAdapter } from '../lib/adapters/http-router.mjs'
import { createServiceProviderAdapter } from '../lib/adapters/service-provider.mjs'
import { createEvents } from '../lib/subsystems/events.mjs'
import { createLogger } from '../lib/subsystems/log.mjs'
import { createNet } from '../lib/subsystems/net.mjs'
import { assertHostContract } from '../lib/host/contract.mjs'

const flush = () => new Promise((r) => setImmediate(r))
const hostOf = (ctx = {}) => ({
  kind: 'test', version: '1.0.0', capabilities: () => ({}), log: () => null,
  skills: () => ctx.skills, tools: () => null, http: () => ctx.serviceHost,
  proc: () => ctx.serviceBroker, ui: () => ctx.editorHost,
})

/* ---- failures 键控 + forceRelease 出口 ---- */

function ownLoader() {
  const app = { use() { return () => {} }, async listen() { return { url: 'http://x' } }, async close() {} }
  const adapter = createOwnServerAdapter({ host: { http: () => ({ createApp: () => app }) }, log: null })
  return createLoader({ adapters: { 'own-server@1': adapter } })
}
const ownSpec = (name) => definePlugin({
  name,
  implements: [ownServer({ id: 'shared-relay', port: () => 0, handler() {}, stop() { throw new Error('stop-boom') } })],
})

test('forceRelease：dispose 失败锁死 unique → 显式强制释放后可重挂', async () => {
  const loader = ownLoader()
  const h1 = loader.mount(ownSpec('own-a'), {}, { os: {} })
  await h1.waitUntilReady()
  const r1 = await h1.dispose()
  assert.equal(r1.ok, false, 'stop 抛错 → dispose 失败、保留所有权')
  /* unique 'shared-relay' 仍被占用：换个 name 重挂同 id 必须撞 E_DUP_INTERFACE。 */
  assert.throws(() => loader.mount(ownSpec('own-b'), {}, { os: {} }), (e) => e.code === ERROR_CODES.E_DUP_INTERFACE)
  /* 显式强制释放出口：不假装资源已清（cleanupErrors 保留），但放开 name/unique 占用。 */
  const forced = loader.forceRelease('own-a')
  assert.equal(forced.ok, true)
  assert.equal(forced.forced, true)
  assert.ok(forced.cleanupErrors.length > 0, '强制释放须如实带回残留清理错误')
  const h2 = loader.mount(ownSpec('own-b'), {}, { os: {} })
  await h2.waitUntilReady()
  await h2.dispose()
})

test('failures 按 name 键控：成功插件不继承他人失败，report 形状仍是数组', async () => {
  const loader = ownLoader()
  const bad = loader.mount(ownSpec('own-bad'), {}, { os: {} })
  await bad.waitUntilReady()
  await bad.dispose() // stop 抛错 → 记一条失败
  const failures = loader.report().failures
  assert.ok(Array.isArray(failures), 'report().failures 对外仍是数组')
  assert.ok(failures.some((f) => f.detail?.plugin === 'own-bad'))
  /* 强制释放后该插件失败被清除。 */
  loader.forceRelease('own-bad')
  assert.ok(!loader.report().failures.some((f) => f.detail?.plugin === 'own-bad'))
})

/* ---- events.emit 接住 async rejection ---- */

test('events.emit：async 订阅者 rejection 交给 onError，不产生 unhandledRejection', async () => {
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  process.on('unhandledRejection', onUnhandled)
  try {
    const seen = []
    const events = createEvents({ onError: (e, topic) => seen.push([topic, e.message]) })
    events.on('t', async () => { throw new Error('async-boom') })
    const delivered = events.emit('t', {})
    assert.equal(delivered, 1)
    await flush(); await flush()
    assert.deepEqual(seen, [['t', 'async-boom']])
    assert.deepEqual(unhandled, [])
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
})

/* ---- log 安全格式化 ---- */

test('log：循环引用不崩调用方、Error 保留根因', () => {
  const lines = []
  const underlying = { debug: (l) => lines.push(l), info: (l) => lines.push(l), warn: (l) => lines.push(l), error: (l) => lines.push(l) }
  const log = createLogger({ log: () => underlying }, {})
  const circular = { name: 'loop' }; circular.self = circular
  assert.doesNotThrow(() => log.info(circular))
  assert.ok(lines.some((l) => l.includes('[Circular]')))
  log.info(new Error('root-cause'))
  assert.ok(lines.some((l) => l.includes('root-cause')), 'Error 的 message/stack 不得丢成 {}')
})

/* ---- service-provider 异步 provide ---- */

test('service-provider：异步 provide → E_PLUGIN_SHAPE 且无 unhandledRejection', async () => {
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  process.on('unhandledRejection', onUnhandled)
  try {
    const adapter = createServiceProviderAdapter({ log: null })
    const impl = { service: 'demo', provide: () => Promise.reject(new Error('provide-boom')) }
    assert.throws(
      () => adapter.compile(impl, { spec: { name: 'p' }, config: {}, context: { ctx: { provide: () => () => {} }, os: {} } }),
      (e) => e.code === ERROR_CODES.E_PLUGIN_SHAPE,
    )
    await flush(); await flush()
    assert.deepEqual(unhandled, [], '被拒的 provide promise 必须被接住')
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
})

/* ---- Host 契约归一 AbiError ---- */

test('Host 契约失败抛 AbiError（E_KERNEL_MISSING），不再裸 TypeError', () => {
  assert.throws(
    () => assertHostContract({}),
    (e) => e instanceof AbiError && e.code === ERROR_CODES.E_KERNEL_MISSING && /host\.kind/.test(e.message),
  )
})

/* ---- http-router mount 失败回收 app ---- */

test('http-router：net.mount 抛错 → 已建 app 被回收，不留句柄', () => {
  const closed = []
  const serviceHost = {
    createApp({ id }) { return { id, use: () => () => {}, close: () => closed.push(id) } },
    createSharedHost() {
      return { mount: () => { throw new Error('mount-boom') }, listen: async () => ({ port: 0, url: 'http://x' }), close: async () => {}, children: () => [] }
    },
  }
  const net = createNet(hostOf({ serviceHost }))
  const adapter = createHttpRouterAdapter({ host: hostOf({ serviceHost }), net, log: null })
  const loader = createLoader({ adapters: { 'http-router@1': adapter }, capabilities: { 'os.net': '1.0.0' } })
  assert.throws(() => loader.mount(definePlugin({
    name: 'router-x', implements: [httpRouter({ mount: '/x', routes: (app) => { app.use(() => {}) } })],
  })), /mount-boom|挂载前缀/)
  assert.ok(closed.includes('router-x'), 'mount 失败必须回收已创建的子 app')
})