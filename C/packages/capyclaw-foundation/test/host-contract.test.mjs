import test from 'node:test'
import assert from 'node:assert/strict'
import { assertHostContract, createMemoryHost, createDshHost, detectCapabilities, createKernel, definePlugin, toolProvider } from '../runtime/index.mjs'
import { createToolHost } from '../../capyclaw-tool-host/src/index.mjs'

const base = () => ({ 'os.events': '1.0.0', 'os.log': '1.0.0', 'os.caps': '1.0.0' })

test('runtime exports usable Host constructors and executable validation', () => {
  const memory = createMemoryHost()
  assert.equal(assertHostContract(memory), memory)
  const dsh = createDshHost({})
  assert.equal(assertHostContract(dsh), dsh)
})

test('Host v1 rejects invalid object, identity, versions and missing accessors', () => {
  for (const value of [null, undefined, [], 'host', 1]) {
    assert.throws(() => assertHostContract(value), /host must be an object/)
  }
  for (const kind of ['', '  ', 42, null]) {
    assert.throws(() => assertHostContract({ ...createMemoryHost(), kind }), /host.kind/)
  }
  for (const version of [undefined, null, 1, '1', '^1', 'v1.0.0', 'garbage', '0.9.0', '2.0.0']) {
    assert.throws(() => assertHostContract({ ...createMemoryHost(), version }), /host.version/)
  }
  assert.doesNotThrow(() => assertHostContract({ ...createMemoryHost(), version: '1.2.3' }))
  for (const method of ['capabilities', 'log', 'skills', 'tools', 'http', 'proc', 'ui']) {
    assert.throws(() => assertHostContract({ ...createMemoryHost(), [method]: true }), new RegExp(`host\\.${method}`))
  }
})

test('capabilities must be a synchronous map of versioned os.* names', () => {
  for (const value of [undefined, null, [], 'os.net', Promise.resolve({})]) {
    assert.throws(() => assertHostContract({ ...createMemoryHost(), capabilities: () => value }), /capability map/)
  }
  for (const value of [null, 1, '', '1', '^1', 'latest', '1.0.no']) {
    assert.throws(() => assertHostContract({ ...createMemoryHost(), capabilities: () => ({ 'os.future': value }) }), /capabilities/)
  }
  for (const name of ['', 'tools', 'os.', 'os. bad']) {
    assert.throws(() => assertHostContract({ ...createMemoryHost(), capabilities: () => ({ [name]: '1.0.0' }) }), /os\.\* name/)
  }
  // New capabilities/minor versions may be added without revising Host v1.
  assert.doesNotThrow(() => assertHostContract({ ...createMemoryHost(), capabilities: () => ({ ...base(), 'os.future': '2.1.0' }) }))
})

test('every advertised capability checks all required nested service functions', () => {
  const cases = [
    ['os.skills', 'skills', ['registerProvider']],
    ['os.tools', 'tools', ['register']],
    ['os.net', 'http', ['createApp', 'createSharedHost']],
    ['os.web', 'web', ['register']],
    ['os.proc', 'proc', ['start', 'stop']],
    ['os.ui', 'ui', ['createEditorHost']],
    ['os.plugins', 'plugins', ['listBundles', 'listPlugins', 'setBundleEnabled', 'setPluginEnabled']],
    ['os.assets', 'assets', ['put', 'get']],
  ]
  for (const [capability, accessor, methods] of cases) {
    for (const missing of methods) {
      const host = createMemoryHost()
      const service = host[accessor]()
      host[accessor] = () => ({ ...service, [missing]: true })
      assert.throws(() => assertHostContract(host), new RegExp(`host\\.${accessor}\\(\\)\\.${missing}`))
    }
    for (const value of [null, undefined, [], Promise.resolve({})]) {
      const host = createMemoryHost()
      host[accessor] = () => value
      assert.throws(() => assertHostContract(host), new RegExp(`host\\.${accessor}\\(\\)`), capability)
    }
  }
})

test('ui requires advertised os.net plus a complete HTTP service', () => {
  const host = createMemoryHost()
  host.capabilities = () => ({ ...base(), 'os.ui': '1.0.0' })
  assert.throws(() => assertHostContract(host), /os.ui requires os.net/)
  host.capabilities = () => ({ ...base(), 'os.ui': '1.0.0', 'os.net': '1.0.0' })
  host.http = () => ({ createApp() {} })
  assert.throws(() => assertHostContract(host), /http\(\).createSharedHost/)
})

test('logger may be absent, otherwise all logging methods must be functions', () => {
  for (const logger of [null, undefined]) {
    assert.doesNotThrow(() => assertHostContract({ ...createMemoryHost(), log: () => logger }))
  }
  for (const method of ['debug', 'info', 'warn', 'error']) {
    assert.throws(() => assertHostContract({
      ...createMemoryHost(),
      log: () => ({ debug() {}, info() {}, warn() {}, error() {}, [method]: false }),
    }), new RegExp(`log\\(\\)\\.${method}`))
  }
})

test('validation is side-effect free and rechecks late advertised services', () => {
  const host = createMemoryHost()
  let available = false
  let probes = 0
  host.capabilities = () => ({ ...base(), ...(available ? { 'os.proc': '1.0.0' } : {}) })
  host.proc = () => { probes++; return { start() { assert.fail('must not start') } } }
  assertHostContract(host)
  assert.equal(probes, 0)
  available = true
  assert.throws(() => assertHostContract(host), /proc\(\).stop/)
  assert.equal(probes, 1)
  assert.deepEqual(host.state.providers, [])
  assert.deepEqual(host.state.tools, [])
  assert.equal(host.state.services.size, 0)
  assert.deepEqual(host.state.apps, [])
})

test('dsh capability detection requires callable complete services, including proc.stop and ui HTTP dependency', () => {
  const ctx = {
    skills: { registerProvider: true },
    toolHost: { registerWithDsh: true },
    serviceHost: { createApp() {}, createSharedHost: true },
    serviceBroker: { start() {} },
    editorHost: { createEditorHost() {} },
  }
  assert.deepEqual(detectCapabilities(ctx), base())
  ctx.skills.registerProvider = () => {}
  ctx.toolHost.registerWithDsh = () => {}
  ctx.serviceBroker.stop = () => {}
  assert.deepEqual(detectCapabilities(ctx), { ...base(), 'os.skills': '1.0.0', 'os.proc': '1.0.0' })
  ctx.tools = { register: true }
  assert.equal(detectCapabilities(ctx)['os.tools'], undefined)
  ctx.tools.register = () => {}
  assert.deepEqual(detectCapabilities(ctx), { ...base(), 'os.skills': '1.0.0', 'os.tools': '1.0.0', 'os.proc': '1.0.0' })
  ctx.serviceHost.createSharedHost = () => {}
  assert.equal(detectCapabilities(ctx)['os.ui'], '1.0.0')
  assert.doesNotThrow(() => assertHostContract(createDshHost(ctx)))
  // 网页端口能力：只有宿主真的提供 webServer.register 才算
  ctx.webServer = { register: true }
  assert.equal(detectCapabilities(ctx)['os.web'], undefined)
  assertHostContract(createDshHost(ctx))
  ctx.webServer.register = () => () => {}
  assert.equal(detectCapabilities(ctx)['os.web'], '1.0.0')
  delete ctx.serviceHost.createApp
  assert.equal(detectCapabilities(ctx)['os.net'], undefined)
  assert.equal(detectCapabilities(ctx)['os.ui'], undefined)

  ctx.pluginManager = { listBundles: true, listPlugins: true, setBundleEnabled: true, setPluginEnabled: true }
  assert.equal(detectCapabilities(ctx)['os.plugins'], undefined)
  ctx.pluginManager.listBundles = () => {}
  ctx.pluginManager.listPlugins = () => {}
  ctx.pluginManager.setBundleEnabled = () => {}
  ctx.pluginManager.setPluginEnabled = () => {}
  assert.equal(detectCapabilities(ctx)['os.plugins'], '1.0.0')

  ctx.assets = { put: true, get: true }
  assert.equal(detectCapabilities(ctx)['os.assets'], undefined)
  ctx.assets.put = () => {}
  ctx.assets.get = () => {}
  assert.equal(detectCapabilities(ctx)['os.assets'], '1.0.0')

  // os.works：可选持久化层（work-store），探测到 backendFor 才 advertise
  ctx.workStore = { backendFor: true }
  assert.equal(detectCapabilities(ctx)['os.works'], undefined)
  ctx.workStore.backendFor = () => {}
  assert.equal(detectCapabilities(ctx)['os.works'], '1.0.0')
  assert.doesNotThrow(() => assertHostContract(createDshHost(ctx)))
})

test('dsh native tools register through a non-injected Proxy using real tool-host source', async () => {
  const registered = new Map()
  const store = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    toolHost: createToolHost(),
  }
  // Actual JavaScript Proxy enforces Cordis's access boundary; this is not a
  // Cordis installation/profile. The repository tool-host is the real source.
  const ctx = new Proxy({ get: (name) => store[name] }, {
    get(target, property, receiver) {
      if (property in target) return Reflect.get(target, property, receiver)
      if (typeof property === 'string') throw new Error(`cannot get property "${property}" without inject`)
      return undefined
    },
  })
  assert.throws(() => ctx.tools, /without inject/)
  const host = createDshHost(ctx)
  assert.equal(host.capabilities()['os.tools'], undefined, 'tool-host alone cannot register native tools')
  store.tools = {
    register(tool) {
      assert.equal(registered.has(tool.name), false)
      registered.set(tool.name, tool)
      return () => registered.delete(tool.name)
    },
  }
  assert.equal(host.capabilities()['os.tools'], '1.0.0', 'late native tools are detected without direct ctx access')
  assert.equal(assertHostContract(host), host)
  const kernel = createKernel(ctx, {}, { host })
  try {
    const handle = kernel.os.mount(definePlugin({
      name: 'proxy-native-tools', requires: ['os.tools@^1'],
      implements: [toolProvider({ namespace: 'proxy', provide: () => ({
        TOOLS: [{ name: 'ping', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }],
        TOOL_IMPL: { ping: async ({ text }) => ({ text: `pong:${text}` }) },
      }) })],
    }))
    await handle.ready
    /* 框架核心 mode_lock/mode_status 随首个 os.tools 安装方一起注册（引用计数），
     * 故按名字断言，不锁定绝对数量。 */
    assert.ok(registered.has('proxy_ping'))
    assert.ok(registered.has('mode_lock'), '核心锁定工具随安装方注册')
    /* 原生面 execute 现在统一归一为 MCP content 形态（与 MCP 面一致，B 轴 P0-2）。 */
    assert.deepEqual(await registered.get('proxy_ping').execute({ text: 'native' }), { content: [{ type: 'text', text: 'pong:native' }] })
    assert.deepEqual(kernel.os.report().failures, [])
    await handle.dispose()
    await handle.dispose()
    assert.deepEqual([...registered.keys()], [], '唯一安装方卸载后核心工具与 guard 也摘除（引用计数归零）')
    delete store.tools
    assert.equal(host.capabilities()['os.tools'], undefined, 'removed native tools are no longer advertised')
  } finally {
    await kernel.dispose()
  }
})
