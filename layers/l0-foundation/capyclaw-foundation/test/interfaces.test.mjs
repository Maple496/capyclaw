import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ERROR_CODES,
  createLoader,
  createPlugin,
  defineDriver,
  definePlugin,
  clientPanel,
  hostEvent,
  ownServer,
  rawPlugin,
  serviceProvider,
  toolProvider,
} from '../abi/index.mjs'
import { createRawAdapter } from '../lib/adapters/raw.mjs'
import { createHostEventAdapter } from '../lib/adapters/host-event.mjs'
import { createClientPanelAdapter } from '../lib/adapters/client-panel.mjs'
import { createOwnServerAdapter } from '../lib/adapters/own-server.mjs'
import { createServiceProviderAdapter } from '../lib/adapters/service-provider.mjs'
import { createToolProviderAdapter } from '../lib/adapters/tool-provider.mjs'
import { createKernel } from '../lib/kernel.mjs'
import { createMemoryHost } from '../lib/host/memory.mjs'
import { createDshHost } from '../lib/host/dsh.mjs'

function loaderWith(adapter) {
  return createLoader({ adapters: { [adapter.kind]: adapter } })
}

test('raw@1：apply 拿到插件 ctx，同步 disposer 被调用', () => {
  const calls = []
  const ctx = { marker: 'ctx' }
  const loader = loaderWith(createRawAdapter({ log: null }))
  const spec = definePlugin({
    name: 'raw-demo',
    implements: [rawPlugin(({ ctx: pluginCtx }) => {
      calls.push(pluginCtx.marker)
      return () => calls.push('dispose')
    })],
  })

  const handle = loader.mount(spec, {}, { ctx })
  assert.deepEqual(calls, ['ctx'])
  handle.dispose()
  assert.deepEqual(calls, ['ctx', 'dispose'])
})

test('raw@1：异步 apply 先完成 start，dispose 仍能回收', async () => {
  const calls = []
  const loader = loaderWith(createRawAdapter({ log: null }))
  const spec = definePlugin({
    name: 'raw-async',
    implements: [rawPlugin(async ({ ctx }) => {
      calls.push(`start:${ctx.marker}`)
      return () => calls.push('dispose')
    })],
  })

  const handle = loader.mount(spec, {}, { ctx: { marker: 'async' } })
  await handle.waitUntilReady()
  assert.deepEqual(calls, ['start:async'])
  await handle.dispose()
  assert.deepEqual(calls, ['start:async', 'dispose'])
})

test('raw@1：缺少 Cordis ctx 时 E_ADAPTER_THREW', () => {
  const loader = loaderWith(createRawAdapter({ log: null }))
  const spec = definePlugin({
    name: 'raw-no-ctx',
    implements: [rawPlugin(() => () => {})],
  })
  assert.throws(() => loader.mount(spec), (error) => {
    assert.equal(error.code, ERROR_CODES.E_ADAPTER_THREW)
    assert.match(error.message, /Cordis ctx/)
    return true
  })
})

test('raw@1：额外 inject 保留原宿主服务依赖', () => {
  const spec = definePlugin({
    name: 'raw-inject',
    inject: ['serviceBroker'],
    implements: [rawPlugin(() => () => {})],
  })
  assert.deepEqual(spec.inject, ['serviceBroker'])
  const plugin = createPlugin(spec, 'file:///tmp/plugin.mjs')
  assert.deepEqual(plugin.inject, ['os', 'serviceBroker'])
})

test('只有 raw@1 可以声明额外 inject', () => {
  assert.throws(() => definePlugin({
    name: 'normal-inject',
    inject: ['serviceBroker'],
    implements: [toolProvider({ namespace: 'demo', provide: () => ({ TOOLS: [] }) })],
  }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_PLUGIN_SHAPE)
    return true
  })
})

test('defineDriver：返回 Cordis 形状，且不 inject os', () => {
  const driver = defineDriver({
    name: 'demo-driver',
    service: 'demoService',
    inject: ['toolHost'],
    apply() {},
  })
  assert.equal(driver.name, 'demo-driver')
  assert.deepEqual(driver.inject, ['toolHost'])
  assert.equal(driver.driver.service, 'demoService')
  assert.equal(typeof driver.apply, 'function')
})

test('defineDriver：缺 service / apply 时 E_PLUGIN_SHAPE', () => {
  assert.throws(() => defineDriver({ name: 'demo-driver', apply() {} }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_PLUGIN_SHAPE)
    return true
  })
  assert.throws(() => defineDriver({ name: 'demo-driver', service: 'demoService' }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_PLUGIN_SHAPE)
    return true
  })
})

test('kernel：os.plugins / os.assets 门面可用，mount 把 os 传给 raw', async () => {
  const kernel = createKernel(null, {}, { host: createMemoryHost() })
  assert.deepEqual(await kernel.os.plugins.listBundles(), [])
  const enabled = await kernel.os.plugins.setBundleEnabled('demo', true)
  assert.equal(enabled.application, 'applied')
  const asset = await kernel.os.assets.put(Buffer.from('hello'), 'text/plain')
  assert.equal(asset.url, `/assets/${asset.id}`)
  assert.equal((await kernel.os.assets.get(asset.id)).contentType, 'text/plain')

  let sawOs = false
  const handle = kernel.os.mount(definePlugin({
    name: 'raw-os',
    implements: [rawPlugin(({ os }) => {
      sawOs = os === kernel.os
      return () => {}
    })],
  }), {}, { baseUrl: 'file:///tmp/raw-os/plugin.mjs', ctx: {} })
  assert.equal(sawOs, true)
  await handle.dispose()
  await kernel.dispose()
})

test('kernel：os.files 可选门面——file-center 在场返回服务，缺席返回 null（不抛错）', async () => {
  // 缺席：内存宿主无 files 访问器 → os.files === null，os.caps 不 advertise（与 os.assets 同构）
  const absent = createKernel(null, {}, { host: createMemoryHost() })
  assert.equal(absent.os.files, null)
  assert.equal(absent.os.caps.has('os.files'), false)
  await absent.dispose()

  // 在场：dsh 宿主探测到 fileCenter 的 put/get/materialize → advertise os.files，
  // 门面直接返回服务——消费者的「有没有共享文件通道」只由这一处宣告，不再各自探方法。
  const fileCenter = { put() {}, get() {}, materialize() {}, list() {} }
  const present = createKernel({ fileCenter }, {}, { host: createDshHost({ fileCenter }) })
  assert.equal(present.os.caps.has('os.files'), true)
  assert.equal(present.os.files, fileCenter)
  await present.dispose()
})

test('client-panel@1：prepare 完成后注入 bootGlobals，dispose 注销', async () => {  const handlers = new Map()
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
  }
  const adapter = createClientPanelAdapter({ host: {}, net: { mount() {} }, log: null })
  const loader = createLoader({ adapters: { 'client-panel@1': adapter } })
  const spec = definePlugin({
    name: 'panel-demo',
    implements: [clientPanel({
      prepare: async () => ({ url: 'http://127.0.0.1:1/' }),
      bootGlobals: ({ state }) => ({ __PANEL__: state.url }),
    })],
  })
  const handle = loader.mount(spec, {}, { ctx })
  const before = []
  handlers.get('webserver/index-inject')(before)
  assert.deepEqual(before, [])
  await handle.waitUntilReady()
  const table = []
  handlers.get('webserver/index-inject')(table)
  assert.deepEqual(table, [{ kind: 'global', name: '__PANEL__', value: 'http://127.0.0.1:1/' }])
  await handle.dispose()
  assert.equal(handlers.has('webserver/index-inject'), false)
})

test('client-panel@1：root 必须同时提供 mount', () => {
  assert.throws(() => definePlugin({
    name: 'panel-root',
    implements: [clientPanel({ root: './ui' })],
  }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_SCHEMA)
    return true
  })
})

test('own-server@1：通过 service-host 监听、处理请求并按序关闭', async () => {
  const calls = []
  let handler
  const app = {
    use(fn) { handler = fn; return () => {} },
    async listen({ port }) { calls.push(['listen', port]); return { url: 'http://127.0.0.1:39610' } },
    async close() { calls.push(['close']) },
  }
  const adapter = createOwnServerAdapter({
    host: { http: () => ({ createApp: () => app }) },
    log: null,
  })
  const loader = createLoader({ adapters: { 'own-server@1': adapter } })
  const spec = definePlugin({
    name: 'own-demo',
    implements: [ownServer({
      id: 'relay',
      port: () => 39610,
      handler(req, res) { calls.push(['request', req.url]); res.end('ok') },
      start() { calls.push(['start']) },
      stop() { calls.push(['stop']) },
    })],
  })
  const handle = loader.mount(spec, {}, { os: {} })
  const res = { headersSent: false, end() { calls.push(['end']) } }
  handler({ url: '/ping' }, res, { pathname: '/ping' })
  assert.deepEqual(calls[0], ['request', '/ping'])
  assert.deepEqual(calls[1], ['end'])
  await handle.waitUntilReady()
  assert.deepEqual(calls.slice(2), [['listen', 39610], ['start']])
  await handle.dispose()
  assert.deepEqual(calls.slice(-2), [['stop'], ['close']])
})

test('own-server@1：宿主有网页端口时挂前缀，不新起端口', async () => {
  const calls = []
  const registered = []
  const app = {
    use() { return () => {} },
    async listen(options) {
      calls.push(['listen', options])
      return { url: `http://127.0.0.1:${options.webServer.port}${options.basePath}`, mode: 'embedded' }
    },
    async close() { calls.push(['close']) },
  }
  const webServer = {
    port: 10170,
    register(route) {
      registered.push(route)
      return () => { calls.push(['unregister', route.path]) }
    },
  }
  const adapter = createOwnServerAdapter({
    host: { http: () => ({ createApp: () => app }), web: () => webServer },
    log: null,
  })
  const loader = createLoader({ adapters: { 'own-server@1': adapter } })
  const spec = definePlugin({
    name: 'own-embedded',
    implements: [ownServer({ id: 'relay', handler(_req, res) { res.end('ok') } })],
  })
  const handle = loader.mount(spec, {}, { os: {} })
  await handle.waitUntilReady()
  const [options] = calls[0].slice(1)
  assert.equal(options.webServer, webServer, '必须把宿主网页端口交给 service-host')
  assert.equal(options.basePath, '/plugins/relay')
  assert.equal(options.port, undefined, '内嵌时不得再申请端口')
  await handle.dispose()
  assert.deepEqual(calls.at(-1), ['close'])
  // 自定义 mount 前缀优先于默认值
  const handle2 = loader.mount(definePlugin({
    name: 'own-embedded-mount',
    implements: [ownServer({ id: 'relay2', mount: '/ddr0-account', handler(_req, res) { res.end('ok') } })],
  }), {}, { os: {} })
  await handle2.waitUntilReady()
  assert.equal(calls.at(-1).slice(1)[0].basePath, '/ddr0-account')
  await handle2.dispose()
})

test('own-server@1：mounts 多前缀直接挂宿主网页端口，start/stop 与逆序卸载', async () => {
  const calls = []
  const registered = []
  const webServer = {
    port: 10170,
    register(route) {
      registered.push(route)
      return () => { calls.push(['unregister', route.path]) }
    },
  }
  const adapter = createOwnServerAdapter({
    /* 多前缀不需要 service-host：http() 故意返回 null，证明请求链不依赖它。 */
    host: { http: () => null, web: () => webServer },
    log: null,
  })
  const loader = createLoader({ adapters: { 'own-server@1': adapter } })
  const spec = definePlugin({
    name: 'own-multi',
    implements: [ownServer({
      id: 'gateway',
      mounts: [
        { path: '/s', handler(req, res, api) { calls.push(['read', req.url, api.mount, api.embedded]); res.end('read') } },
        { path: '/__gateway__', handler(req, res, api) { calls.push(['control', req.url, api.mount]); res.end('control') } },
      ],
      start(api) { calls.push(['start', api.mounts]) },
      stop(api) { calls.push(['stop', api.mounts]) },
    })],
  })
  const handle = loader.mount(spec, {}, { os: { marker: true } })
  await handle.waitUntilReady()
  assert.deepEqual(registered.map((route) => [route.kind, route.path]), [['prefix', '/s'], ['prefix', '/__gateway__']])
  /* DSH 0.2.2-rc.2 起 webServer 路由默认 `auth: 'required'`，无桌面 cookie 的本地客户端
   * （AI 侧桥、宿主自检）会被 401。本地 app 面必须显式声明 anonymous。 */
  assert.deepEqual(registered.map((route) => route.auth), ['anonymous', 'anonymous'])
  assert.deepEqual(calls[0], ['start', ['/s', '/__gateway__']])

  /* handler 收到完整 req.url（前缀由 webServer 按段匹配，不剥前缀）。 */
  const res = { headersSent: false, end() {} }
  registered[0].handler({ url: '/s/session-1/' }, res)
  assert.deepEqual(calls[1], ['read', '/s/session-1/', '/s', true])
  registered[1].handler({ url: '/__gateway__/health' }, res)
  assert.deepEqual(calls[2], ['control', '/__gateway__/health', '/__gateway__'])

  await handle.dispose()
  const stopAt = calls.findIndex((entry) => Array.isArray(entry) && entry[0] === 'stop')
  assert.deepEqual(calls[stopAt], ['stop', ['/s', '/__gateway__']])
  const unregistered = calls.slice(stopAt + 1).filter((entry) => Array.isArray(entry) && entry[0] === 'unregister').map((entry) => entry[1])
  assert.deepEqual(unregistered, ['/__gateway__', '/s'], 'stop 之后按注册的逆序卸载')
})

test('own-server@1：多前缀没有宿主网页端口时明确报 E_CAP_MISSING', () => {
  const adapter = createOwnServerAdapter({ host: { http: () => null, web: () => null }, log: null })
  const loader = createLoader({ adapters: { 'own-server@1': adapter } })
  const spec = definePlugin({
    name: 'own-multi-noweb',
    implements: [ownServer({
      id: 'gateway',
      mounts: [{ path: '/s', handler(_req, res) { res.end('x') } }],
    })],
  })
  assert.throws(() => loader.mount(spec, {}, { os: {} }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_CAP_MISSING)
    return true
  })
})

test('own-server@1：handler 与 mounts 只能二选一，前缀不许重复', () => {
  const shape = (impl) => assert.throws(() => definePlugin({ name: 'own-shape', implements: [ownServer(impl)] }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_SCHEMA)
    return true
  })
  shape({ id: 'csrf' })                                            // 两个都没给
  shape({ id: 'csrf', handler() {}, mounts: [{ path: '/s', handler() {} }] }) // 同时给
  shape({ id: 'csrf', mounts: [{ path: '/s', handler() {} }, { path: '/s', handler() {} }] }) // 前缀重复
})

test('host-event@1：注册事件并在 dispose 时注销', () => {
  const handlers = new Map()
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
  }
  const loader = loaderWith(createHostEventAdapter({ log: null }))
  const spec = definePlugin({
    name: 'event-demo',
    implements: [hostEvent({ event: 'ready', handler: () => {} })],
  })

  const handle = loader.mount(spec, {}, { ctx })
  assert.equal(handlers.size, 1)
  handle.dispose()
  assert.equal(handlers.size, 0)
})

test('service-provider@1：provide/start/stop 顺序正确，dispose 撤销服务', async () => {
  const calls = []
  const services = new Map()
  const ctx = {
    provide(name, value) {
      services.set(name, value)
      calls.push(`provide:${name}`)
      return () => {
        services.delete(name)
        calls.push(`withdraw:${name}`)
      }
    },
  }
  const loader = loaderWith(createServiceProviderAdapter({ log: null }))
  const spec = definePlugin({
    name: 'service-demo',
    implements: [serviceProvider({
      service: 'demoService',
      provide: () => ({ ping: () => 'pong' }),
      start: () => calls.push('start'),
      stop: () => calls.push('stop'),
    })],
  })

  const handle = loader.mount(spec, {}, { ctx })
  assert.equal(services.get('demoService').ping(), 'pong')
  await handle.waitUntilReady()
  assert.deepEqual(calls, ['provide:demoService', 'start'])
  await handle.dispose()
  assert.deepEqual(calls, ['provide:demoService', 'start', 'stop', 'withdraw:demoService'])
  assert.equal(services.size, 0)
})

test('service-provider@1：同一个服务名不能被两个插件提供', () => {
  const ctx = { provide: () => () => {} }
  const loader = loaderWith(createServiceProviderAdapter({ log: null }))
  const make = (name) => definePlugin({
    name,
    implements: [serviceProvider({ service: 'sharedService', provide: () => ({}) })],
  })
  loader.mount(make('one'), {}, { ctx })
  assert.throws(() => loader.mount(make('two'), {}, { ctx }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_DUP_INTERFACE)
    return true
  })
})

test('tool-provider：prefixNamespace=false 时保留工具原名，并转发元数据', () => {
  const registered = []
  const ctx = {
    toolHost: {
      registerWithDsh(_ctx, registry, options) {
        registered.push({ registry, options })
        return () => {}
      },
    },
  }
  const adapter = createToolProviderAdapter({
    host: {
      kind: 'test',
      version: '1.0.0',
      capabilities: () => ({}),
      log: () => null,
      skills: () => null,
      tools: () => ({
        register: (registry, options) => ctx.toolHost.registerWithDsh(null, registry, options),
      }),
      http: () => null,
      proc: () => null,
      ui: () => null,
    },
    log: null,
  })
  const loader = createLoader({ adapters: { 'tool-provider@1': adapter }, capabilities: { 'os.tools': '1.0.0' } })
  const spec = definePlugin({
    name: 'browser-tools',
    requires: ['os.tools@^1'],
    implements: [toolProvider({
      prefixNamespace: false,
      instructions: 'browser tools',
      capabilities: { browser: '1.0.0' },
      provide: () => ({ TOOLS: [{ name: 'browser_navigate' }], TOOL_IMPL: {} }),
    })],
  })

  loader.mount(spec)
  assert.equal(registered[0].options.namespace, '')
  assert.equal(registered[0].options.instructions, 'browser tools')
  assert.deepEqual(registered[0].options.capabilities, { browser: '1.0.0' })
})

test('tool-provider：prefixNamespace 未关闭时 namespace 必填（schema 与适配器语义对齐）', () => {
  const catchSchema = (options) => {
    try {
      toolProvider(options)
      return null
    } catch (error) {
      assert.equal(error.code, ERROR_CODES.E_SCHEMA)
      return error
    }
  }

  // 默认（以及显式 true）会给工具名加命名空间前缀，所以必须声明 namespace。
  const missing = catchSchema({ provide: () => ({ TOOLS: [] }) })
  assert.ok(missing)
  assert.match(JSON.stringify(missing.detail), /namespace 必填/)

  const explicitTrue = catchSchema({ prefixNamespace: true, provide: () => ({ TOOLS: [] }) })
  assert.ok(explicitTrue)

  // prefixNamespace:false 表示工具名已自带前缀，namespace 用不到，允许省略。
  const noPrefix = toolProvider({ prefixNamespace: false, provide: () => ({ TOOLS: [] }) })
  assert.equal('namespace' in noPrefix, false)
  assert.equal(noPrefix.prefixNamespace, false)
})
