import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  ERROR_CODES,
  createLoader,
  definePlugin,
  httpRouter,
  lifecycleHook,
  runtimeDriver,
  skillProvider,
  toolProvider,
  uiPanel,
} from '../abi/index.mjs'
import { createToolProviderAdapter } from '../lib/adapters/tool-provider.mjs'
import { createRuntimeDriverAdapter } from '../lib/adapters/runtime-driver.mjs'
import { createHttpRouterAdapter } from '../lib/adapters/http-router.mjs'
import { createUiPanelAdapter } from '../lib/adapters/ui-panel.mjs'
import { createNet } from '../lib/subsystems/net.mjs'
import { createKernel, detectCapabilities } from '../lib/kernel.mjs'

const BASE_URL = pathToFileURL(path.join(os.tmpdir(), 'foundation-adapter', 'plugin.mjs')).href

/** 把测试用的普通对象 ctx 包成 Host 接口。 */
const hostOf = (ctx = {}) => ({
  kind: 'test',
  version: '1.0.0',
  capabilities: () => ({}),
  log: () => null,
  skills: () => ctx.skills,
  tools: () => (ctx.toolHost
    ? { register: (registry, options) => ctx.toolHost.registerWithDsh(null, registry, options) }
    : null),
  http: () => ctx.serviceHost,
  proc: () => ctx.serviceBroker,
  ui: () => ctx.editorHost,
})

function fakeServiceHost() {
  const mounts = []
  const unmounts = []
  const apps = []
  const shared = []
  return {
    mounts,
    unmounts,
    apps,
    shared,
    serviceHost: {
      createApp({ id }) {
        const routes = []
        const app = { id, routes, use: (fn) => { routes.push(fn); return () => {} }, dispatch: async () => {} }
        apps.push(app)
        return app
      },
      createSharedHost({ id }) {
        const host = {
          id,
          mount(prefix, child) {
            if (mounts.some(([seen]) => seen === prefix)) throw new Error(`前缀已挂载: ${prefix}`)
            mounts.push([prefix, child.id])
            return () => unmounts.push(prefix)
          },
          listen: () => Promise.resolve({ port: 0, url: 'http://127.0.0.1:0' }),
          close: async () => { shared.push('closed') },
          children: () => mounts.map(([prefix]) => prefix),
        }
        shared.push(host)
        return host
      },
    },
  }
}

test('tool-provider：provide() 产出的注册表交给 toolHost，dispose 反注册', () => {
  const registered = []
  const removed = []
  const ctx = {
    toolHost: {
      registerWithDsh(_ctx, registry, options) {
        registered.push({ registry, options })
        return () => removed.push(true)
      },
    },
  }
  const loader = createLoader({
    adapters: { 'tool-provider@1': createToolProviderAdapter({ host: hostOf(ctx), log: null }) },
    capabilities: { 'os.tools': '1.0.0' },
  })
  const spec = definePlugin({
    name: 'demo-tools',
    requires: ['os.tools@^1'],
    implements: [toolProvider({
      namespace: 'demo',
      provide: () => ({ TOOLS: [{ name: 'demo_ping' }], TOOL_IMPL: { demo_ping: () => 'pong' } }),
    })],
  })

  const handle = loader.mount(spec)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].options.namespace, 'demo')
  assert.equal(registered[0].registry.TOOLS.length, 1)
  handle.dispose()
  assert.equal(removed.length, 1)
})

test('tool-provider：provide() 返回非法形状时 E_ADAPTER_THREW', () => {
  const ctx = { toolHost: { registerWithDsh: () => () => {} } }
  const loader = createLoader({
    adapters: { 'tool-provider@1': createToolProviderAdapter({ host: hostOf(ctx), log: null }) },
    capabilities: { 'os.tools': '1.0.0' },
  })
  const spec = definePlugin({
    name: 'demo-tools',
    implements: [toolProvider({ namespace: 'demo', provide: () => ({}) })],
  })
  assert.throws(() => loader.mount(spec), (error) => {
    assert.equal(error.code, ERROR_CODES.E_ADAPTER_THREW)
    assert.match(error.message, /TOOLS/)
    return true
  })
})

test('http-router：routes(app) 挂到共享宿主前缀，dispose 卸载', async () => {
  const fake = fakeServiceHost()
  const net = createNet(hostOf({ serviceHost: fake.serviceHost }), { http: { port: 0 } })
  const loader = createLoader({
    adapters: { 'http-router@1': createHttpRouterAdapter({ host: hostOf({ serviceHost: fake.serviceHost }), net, log: null }) },
    capabilities: { 'os.net': '1.0.0' },
  })
  const spec = definePlugin({
    name: 'demo-router',
    requires: ['os.net@^1'],
    implements: [httpRouter({
      mount: '/plugins/demo',
      routes: (app) => app.use(async () => true),
    })],
  })

  const handle = loader.mount(spec)
  assert.deepEqual(fake.mounts, [['/plugins/demo', 'demo-router']])
  assert.equal(fake.apps[0].routes.length, 1)

  handle.dispose()
  assert.deepEqual(fake.unmounts, ['/plugins/demo'])
  await net.dispose()
  assert.deepEqual(fake.shared.filter((item) => item === 'closed'), ['closed'])
})

test('http-router：前缀冲突被包装成 E_ADAPTER_THREW', () => {
  const fake = fakeServiceHost()
  const net = createNet(hostOf({ serviceHost: fake.serviceHost }))
  const adapter = createHttpRouterAdapter({ host: hostOf({ serviceHost: fake.serviceHost }), net, log: null })
  const loader = createLoader({ adapters: { 'http-router@1': adapter }, capabilities: { 'os.net': '1.0.0' } })
  const make = (name) => definePlugin({
    name,
    implements: [httpRouter({ mount: '/plugins/same', routes: () => {} })],
  })

  loader.mount(make('one'))
  assert.throws(() => loader.mount(make('two')), (error) => {
    assert.equal(error.code, ERROR_CODES.E_ADAPTER_THREW)
    assert.match(error.message, /前缀已挂载/)
    return true
  })
})

test('http-router：service(name) 探测公共服务；routes() 返回函数登记为 disposer', () => {
  const fake = fakeServiceHost()
  const net = createNet(hostOf({ serviceHost: fake.serviceHost }))
  const adapter = createHttpRouterAdapter({ host: hostOf({ serviceHost: fake.serviceHost }), net, log: null })
  const loader = createLoader({ adapters: { 'http-router@1': adapter }, capabilities: { 'os.net': '1.0.0' } })
  const fakeStore = { marker: 'work-store-service' }
  let seen = null
  let missing = 'unset'
  let cleaned = 0
  const spec = definePlugin({
    name: 'demo-svc',
    implements: [httpRouter({
      mount: '/plugins/svc',
      routes: (app, { service }) => {
        seen = service('workStore')
        missing = service('noSuchService')
        app.use(async () => true)
        return () => { cleaned += 1 }
      },
    })],
  })
  const handle = loader.mount(spec, {}, { ctx: { workStore: fakeStore } })
  assert.equal(seen, fakeStore)
  assert.equal(missing, undefined)
  assert.equal(cleaned, 0)
  handle.dispose()
  assert.equal(cleaned, 1)
  assert.deepEqual(fake.unmounts, ['/plugins/svc'])
})

test('http-router：routes 清理函数抛错 → 上抛进 cleanupErrors，不再假装成功', async () => {
  const fake = fakeServiceHost()
  const net = createNet(hostOf({ serviceHost: fake.serviceHost }))
  const adapter = createHttpRouterAdapter({
    host: hostOf({ serviceHost: fake.serviceHost }), net,
    log: { warn: () => {}, debug: () => {} },
  })
  const loader = createLoader({ adapters: { 'http-router@1': adapter }, capabilities: { 'os.net': '1.0.0' } })
  const spec = definePlugin({
    name: 'demo-bad-cleanup',
    implements: [httpRouter({
      mount: '/plugins/bad',
      routes: (app) => { app.use(async () => true); return () => { throw new Error('cleanup-boom') } },
    })],
  })
  const handle = loader.mount(spec)
  const result = await handle.dispose()
  /* unmount 仍须执行（清理失败不跳过卸载）。 */
  assert.deepEqual(fake.unmounts, ['/plugins/bad'])
  /* 旧实现吞错只 warn → loader 误判成功释放 claims，但定时器/句柄实际泄漏。
   * 修复后清理失败必须如实上报（ok:false + errors），保留「失败保留所有权」语义。 */
  assert.equal(result.ok, false, '清理失败必须如实上报，不能假装成功')
  assert.ok(result.errors.some((e) => /cleanup-boom/.test(e.message)))
})

test('ui-panel：editorHost 的路由挂进子 app 并挂载前缀', () => {
  const fake = fakeServiceHost()
  const net = createNet(hostOf({ serviceHost: fake.serviceHost }))
  const editorCalls = []
  const ctx = {
    serviceHost: fake.serviceHost,
    editorHost: {
      createEditorHost(options) {
        editorCalls.push(options)
        return { routes: () => [async () => true] }
      },
    },
  }
  const loader = createLoader({
    adapters: { 'ui-panel@1': createUiPanelAdapter({ host: hostOf(ctx), net, log: null }) },
    capabilities: { 'os.ui': '1.0.0', 'os.net': '1.0.0' },
  })
  const spec = definePlugin({
    name: 'demo-ui',
    implements: [uiPanel({ mount: '/ui', root: './ui', index: 'index.html' })],
  })

  const handle = loader.mount(spec, {}, { baseUrl: BASE_URL })
  assert.equal(editorCalls.length, 1)
  assert.equal(editorCalls[0].basePath, '')
  assert.equal(fake.apps[0].routes.length, 1)
  assert.deepEqual(fake.mounts, [['/ui', 'demo-ui']])
  handle.dispose()
})

test('runtime-driver：翻译成 broker 规格，start 拉起、dispose 回收', async () => {
  const started = []
  const stopped = []
  const ctx = {
    serviceBroker: {
      async start(spec) {
        started.push(spec)
        return { services: [{ id: spec.id }], errors: [] }
      },
      stop(id) {
        stopped.push(id)
      },
    },
  }
  const loader = createLoader({
    adapters: { 'runtime-driver@1': createRuntimeDriverAdapter({ host: hostOf(ctx), config: {}, log: null }) },
    capabilities: { 'os.proc': '1.0.0' },
  })
  const spec = definePlugin({
    name: 'demo-driver',
    requires: ['os.proc@^1'],
    implements: [runtimeDriver({
      id: 'demo-relay',
      entry: './server/relay.mjs',
      port: 39399,
      health: { path: '/healthz' },
      args: ['--dir', './data'],
    })],
  })

  const handle = loader.mount(spec, {}, { baseUrl: BASE_URL })
  await handle.ready
  assert.equal(started.length, 1)
  const service = started[0]
  assert.equal(service.id, 'demo-relay')
  assert.equal(service.ports.main, 39399)
  assert.equal(service.healthPath, '/healthz')
  assert.equal(service.keepAlive, true)
  assert.ok(service.cmd.includes('--port'))
  assert.ok(service.cmd.includes('39399'))
  assert.ok(service.cmd.some((part) => part.endsWith(path.join('server', 'relay.mjs'))))

  await handle.dispose()
  assert.deepEqual(stopped, ['demo-relay'])
})

test('runtime-driver：broker 报错进入 report.failures', async () => {
  const ctx = {
    serviceBroker: {
      async start(spec) { return { services: [], errors: [{ id: spec.id, error: '端口被占用' }] } },
      stop() {},
    },
  }
  const loader = createLoader({
    adapters: { 'runtime-driver@1': createRuntimeDriverAdapter({ host: hostOf(ctx), config: {}, log: null }) },
    capabilities: { 'os.proc': '1.0.0' },
  })
  const spec = definePlugin({
    name: 'demo-driver',
    implements: [runtimeDriver({ id: 'demo-relay', entry: './relay.mjs' })],
  })
  const handle = loader.mount(spec, {}, { baseUrl: BASE_URL })
  await handle.ready
  const failures = loader.report().failures
  assert.equal(failures.length, 1)
  assert.match(failures[0].message, /端口被占用/)
})

test('内核：能力表按 ctx 实际服务探测，不做空头承诺', () => {
  assert.deepEqual(Object.keys(detectCapabilities({})).sort(), ['os.caps', 'os.events', 'os.exec', 'os.log', 'os.workbench'])
  assert.ok(detectCapabilities({ skills: { registerProvider() {} } })['os.skills'])
  assert.ok(!detectCapabilities({ skills: { registerProvider() {} } })['os.net'])

  const kernel = createKernel({})
  assert.deepEqual(kernel.os.caps.list().sort(), ['os.caps', 'os.events', 'os.exec', 'os.log', 'os.workbench'])
  assert.equal(kernel.os.caps.has('os.skills'), false)
})

test('内核：Cordis Proxy 语义下不直接读取未 inject 的服务', async () => {
  /* 模拟真实 Cordis：ctx 是 Proxy，读取未 inject 的服务直接抛错；
   * 服务只能通过 ctx.get(name) 探测。 */
  const store = {
    skills: {
      registerProvider(factory) {
        registered.push(factory())
        return () => {}
      },
    },
  }
  const registered = []
  const target = { get: (name) => store[name] }
  const ctx = new Proxy(target, {
    get(object, prop, receiver) {
      if (prop in object) return Reflect.get(object, prop, receiver)
      if (typeof prop === 'string') throw new Error(`cannot get property "${prop}" without inject`)
      return undefined
    },
  })

  const capabilities = detectCapabilities(ctx)
  assert.equal(capabilities['os.skills'], '1.0.0')
  assert.equal(capabilities['os.net'], undefined)

  const kernel = createKernel(ctx)
  ctx.os = kernel.os
  const spec = definePlugin({
    name: 'proxy-demo',
    requires: ['os.skills@^1'],
    implements: [lifecycleHook({ onStart() {} })],
  })
  assert.doesNotThrow(() => kernel.os.mount(spec))
  kernel.dispose()
})
