/**
 * workbench@1 复合接口适配器测试：工作台从 raw@1 逃生舱迁到标准 ABI 的落点。
 *
 * 钉住四件事：
 *   1. 接口已进入 ABI（kinds/builder/入口导出），且是 unique-by-id；
 *   2. 适配器只把「窄宿主服务包」交给 setup，应用拿不到原生 ctx；
 *   3. setup 返回的工具注册表被装配成标准面（工具 / 描述符 / 自检 / 表面 / 台账）；
 *   4. 释放顺序 = 先释放面（路由/工具/描述符）再停业务运行时；
 *   5. setup 返回值按字段校验、有效 controlMode 词表外挂载失败（E_PLUGIN_SHAPE）、
 *      publishDescriptors 同步/异步都兼容、__host__ 带 ok（2026-12-08 canvas/ppt 描述符整批被拒后收紧）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import * as abi from '../abi/index.mjs'
import { CONTROL_MODES, isControlMode, resolveControlMode } from '../abi/control-mode.mjs'
import { INTERFACE_KIND_NAMES, getInterfaceKind } from '../abi/kinds.mjs'
import { assertWorkbenchSetup, createWorkbenchAdapter, effectiveControlMode } from '../lib/adapters/workbench.mjs'
import { createWorkbenchFaces } from '../lib/workbench/faces.mjs'

function registry() {
  return {
    TOOLS: [{ name: 'demo_tool', description: '演示工具', inputSchema: { type: 'object' } }],
    TOOL_IMPL: { demo_tool: async (args) => ({ ok: true, args: args || {} }) },
    ROUTING: { whenToUse: '演示', triggers: ['演示'], entryTools: ['demo_tool'] },
  }
}

function mockResponse() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers },
    end(body) { this.body = body },
  }
}

function fixture({ setup, mountPath = '/capyclaw/demo', webServer = true, controlMode, implPatch } = {}) {
  const routes = []
  const registered = []
  const registeredDescriptors = []
  const unregisteredDescriptors = []
  const activity = []
  const disposed = []
  const services = {
    webServer: webServer
      ? { register(route) { routes.push(route); return () => { route.disposed = true } } }
      : null,
    toolHost: {
      registerWithDsh(daemon, reg, options) {
        registered.push({ daemon, reg, options })
        return () => { disposed.push('tools') }
      },
      registerCapabilityDescriptor(descriptor) {
        registeredDescriptors.push(descriptor)
        return () => { disposed.push('descriptor') }
      },
      unregisterCapabilityDescriptor(name) {
        unregisteredDescriptors.push(name)
      },
    },
    tools: { register: () => () => { disposed.push('tool') } },
    systemPrompt: { section: () => () => {} },
    assets: null,
    serviceHost: null,
  }
  const portal = { recordActivity(entry) { activity.push(entry); return true } }
  const os = {
    workbench: createWorkbenchFaces({ resolve: (name) => (name === 'portal' ? portal : services[name] || null) }),
  }
  const ctx = { get: (name) => services[name] || undefined }
  const adapter = createWorkbenchAdapter({ log: null })
  const built = abi.workbench({
    id: 'demo-workbench',
    mountPath,
    domain: 'demo',
    title: '演示工作台',
    suite: 'demo',
    ...(controlMode ? { controlMode } : {}),
    setup: setup || (async ({ host, config }) => {
      activity.push({ setupSeenWebServer: !!host.webServer, config })
      return {
        registry: registry(),
        url: 'http://127.0.0.1:1/demo',
        editorUrl: 'http://127.0.0.1:1/demo/',
        semanticsFor: () => ({ produces: [], consumes: [] }),
        selfCheck: () => ({ ping: 'pong' }),
        dispose: async () => { disposed.push('runtime') },
      }
    }),
  })
  /* implPatch：模拟绕过 builder 校验的坏 impl（真实内核 loader 也会在 mount 时按 schema 拦）。 */
  const impl = implPatch ? { ...built, ...implPatch } : built
  const instance = adapter.compile(impl, {
    spec: { name: 'demo-workbench-host' },
    config: { flag: 1 },
    context: { os, ctx },
  })
  return { instance, routes, registered, registeredDescriptors, unregisteredDescriptors, activity, disposed, services }
}

test('ABI：workbench@1 已登记且为 unique-by-id，builder 从入口导出', () => {
  assert.ok(INTERFACE_KIND_NAMES.includes('workbench@1'))
  const definition = getInterfaceKind('workbench@1')
  assert.equal(definition.unique, true)
  assert.equal(definition.uniqueBy, 'id')
  assert.equal(typeof abi.workbench, 'function')
  const impl = abi.workbench({ id: 'demo', mountPath: '/capyclaw/demo', domain: 'demo', setup: () => ({}) })
  assert.equal(impl.kind, 'workbench@1')
})

test('compile：mountPath 必须以 / 开头，缺 os.workbench 报 E_CAP_MISSING', () => {
  const adapter = createWorkbenchAdapter({ log: null })
  const make = (impl, context) => () => adapter.compile(impl, { spec: { name: 'x-host' }, config: {}, context })
  assert.throws(() => make({
    id: 'x', mountPath: 'capyclaw/demo', domain: 'demo', setup: () => ({}),
  }, { os: { workbench: {} }, ctx: {} })(), /mountPath 必须以 \/ 开头/)
  assert.throws(() => make({
    id: 'x', mountPath: '/capyclaw/x', domain: 'demo', setup: () => ({}),
  }, { os: {}, ctx: {} })(), (error) => error.code === 'E_CAP_MISSING')
})

test('setup 拿窄宿主服务包（不含 ctx），返回工具注册表被装配成标准面', async () => {
  const seen = {}
  const fx = fixture({
    setup: async ({ host, config, os, log }) => {
      seen.host = host
      seen.config = config
      seen.hasOs = !!os
      seen.hasLog = log === null
      return {
        registry: registry(),
        url: 'http://127.0.0.1:1/demo',
        editorUrl: 'http://127.0.0.1:1/demo/',
        selfCheck: () => ({ ping: 'pong' }),
      }
    },
  })
  const info = await fx.instance.start()
  assert.equal(info.id, 'demo-workbench')
  assert.equal(seen.config.flag, 1)
  assert.equal(seen.hasOs, true)
  assert.equal(seen.hasLog, true)
  assert.equal(seen.host.ctx, undefined, 'setup 不得拿到原生 ctx')
  assert.ok(seen.host.webServer, 'setup 需要 webServer 拉起 relay')
  assert.ok(seen.host.toolHost, 'setup 需要 toolHost 装配工具面')
  /* 工具面：走 registerWithDsh 规范路径，domain 透传 */
  assert.equal(fx.registered.length, 1)
  assert.deepEqual(fx.registered[0].options, { domain: 'demo' })
  assert.equal(fx.registered[0].daemon.tools, seen.host.tools)
  /* 描述符面 + 自检端点 + 表面握手路由都挂在同一 mountPath 下 */
  const paths = fx.routes.map((route) => route.path)
  assert.ok(paths.includes('/capyclaw/demo/__host__'), `缺少自检路由：${paths.join(',')}`)
  assert.ok(paths.includes('/capyclaw/demo/embed.js'))
  assert.ok(paths.includes('/capyclaw/demo/api/surface'))
  /* 活动台账写的是 editorUrl */
  assert.equal(fx.activity.length, 1)
  assert.equal(fx.activity[0].url, 'http://127.0.0.1:1/demo/')
})

test('自检端点合并 setup 的 selfCheck 业务字段', async () => {
  const fx = fixture()
  await fx.instance.start()
  const probe = fx.routes.find((route) => route.path === '/capyclaw/demo/__host__')
  const res = mockResponse()
  /* 自检端点内部用 Promise 链回写响应（payload 可能是异步的），等一个宏任务再断言。 */
  probe.handler({}, res)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.workbench, 'demo-workbench')
  assert.equal(body.mode, 'embedded')
  assert.equal(body.mountPath, '/capyclaw/demo')
  assert.equal(body.ping, 'pong')
  assert.equal(body.tools.path, 'registerWithDsh')
})

test('释放：先释放面（逆序），再停业务运行时，且幂等', async () => {
  const fx = fixture()
  await fx.instance.start()
  await fx.instance.dispose()
  assert.ok(fx.disposed.includes('runtime'), '业务运行时未停止')
  assert.equal(fx.routes[0].disposed, true, '面释放后路由应被注销')
  assert.equal(fx.instance.disposed, true)
  await fx.instance.dispose()
  assert.equal(fx.disposed.filter((item) => item === 'runtime').length, 1, 'dispose 不得重复停运行时')
})

test('setup 不返回工具注册表时挂载失败（不静默少面）', async () => {
  const fx = fixture({ setup: async () => ({ url: 'http://x' }) })
  await assert.rejects(() => fx.instance.start(), (error) => error.code === 'E_PLUGIN_SHAPE')
  await fx.instance.dispose()
})

test('宿主没有 webServer 时明确失败（嵌入式是唯一生产形态）', async () => {
  const fx = fixture({ webServer: false })
  await assert.rejects(() => fx.instance.start(), (error) => error.code === 'E_CAP_MISSING')
})

test('自定义描述符面：setup 提供 publishDescriptors 时走套件形状，默认逐工具面不启用', async () => {
  const calls = []
  const fx = fixture({
    setup: async () => ({
      registry: registry(),
      url: 'http://127.0.0.1:1/demo',
      editorUrl: 'http://127.0.0.1:1/demo/',
      publishDescriptors: ({ baseUrl }) => {
        calls.push(baseUrl)
        return { registered: 2, names: ['demo.alpha', 'demo.beta'] }
      },
    }),
  })
  const info = await fx.instance.start()
  assert.equal(info.id, 'demo-workbench')
  /* 自定义面被调用一次，且 baseUrl 是业务运行时地址（与默认面同一基准） */
  assert.deepEqual(calls, ['http://127.0.0.1:1/demo'])
  /* 默认的「按 registry.TOOLS 逐工具注册」必须让位，避免同一个 conductor 看见两份描述符 */
  assert.equal(fx.registeredDescriptors.length, 0, '自定义描述符面启用后不得再注册默认逐工具描述符')
  await fx.instance.dispose()
  assert.deepEqual(fx.unregisteredDescriptors.sort(), ['demo.alpha', 'demo.beta'], '自定义描述符必须全部注销')
})

test('hostInfo 业务字段并入 __host__ 自检响应（不覆盖面字段）', async () => {
  const fx = fixture({
    setup: async () => ({
      registry: registry(),
      url: 'http://127.0.0.1:1/demo',
      editorUrl: 'http://127.0.0.1:1/demo/',
      hostInfo: () => ({ protocol: 'mail/1', binary: '/usr/bin/himalaya', hasConfig: true }),
    }),
  })
  await fx.instance.start()
  const probe = fx.routes.find((route) => route.path === '/capyclaw/demo/__host__')
  const res = mockResponse()
  probe.handler({}, res)
  await new Promise((resolve) => setImmediate(resolve))
  const body = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(body.protocol, 'mail/1')
  assert.equal(body.binary, '/usr/bin/himalaya')
  assert.equal(body.hasConfig, true)
  /* 面字段仍由适配器拥有：业务 hostInfo 不得改写工作台身份 */
  assert.equal(body.workbench, 'demo-workbench')
  assert.equal(body.mountPath, '/capyclaw/demo')
  assert.equal(body.tools.path, 'registerWithDsh')
})

test('hostInfo 抛错不影响自检端点（业务字段缺失而不是 500）', async () => {
  const fx = fixture({
    setup: async () => ({
      registry: registry(),
      url: 'http://127.0.0.1:1/demo',
      editorUrl: 'http://127.0.0.1:1/demo/',
      hostInfo: () => { throw new Error('probe failed') },
    }),
  })
  await fx.instance.start()
  const probe = fx.routes.find((route) => route.path === '/capyclaw/demo/__host__')
  const res = mockResponse()
  probe.handler({}, res)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.workbench, 'demo-workbench')
  assert.equal(body.protocol, undefined)
})

test('afterFaces：在工具面/描述符面之后、自检之前执行（套件钩子）', async () => {
  let seenWhenCalled = null
  const fx = fixture({
    setup: async () => ({
      registry: registry(),
      url: 'http://127.0.0.1:1/demo',
      editorUrl: 'http://127.0.0.1:1/demo/',
      afterFaces: () => {
        /* 此时工具面（registerWithDsh）与默认逐工具描述符面都已就位 */
        seenWhenCalled = {
          registeredTools: fx.registered.length,
          registeredDescriptors: fx.registeredDescriptors.length,
          hostProbe: fx.routes.some((route) => route.path === '/capyclaw/demo/__host__'),
        }
      },
    }),
  })
  await fx.instance.start()
  assert.deepEqual(seenWhenCalled, {
    registeredTools: 1,
    registeredDescriptors: 1,
    hostProbe: false,
  })
  /* 自检路由随后才挂 */
  assert.ok(fx.routes.some((route) => route.path === '/capyclaw/demo/__host__'))
})

test('afterFaces 抛错：挂载失败并释放面与业务运行时（不泄漏）', async () => {
  const fx = fixture({
    setup: async () => ({
      registry: registry(),
      url: 'http://127.0.0.1:1/demo',
      editorUrl: 'http://127.0.0.1:1/demo/',
      afterFaces: () => { throw new Error('guard failed') },
      dispose: async () => { fx.disposed.push('runtime') },
    }),
  })
  await assert.rejects(() => fx.instance.start(), /guard failed/)
  assert.ok(fx.disposed.includes('runtime'), '钩子失败必须释放业务运行时')
  assert.ok(fx.registeredDescriptors.length > 0, '前置面曾就位')
})

/* ── 契约收紧（2026-12-08）：setup 返回值与 controlMode ──────────────────────────
 * 事故：canvas/ppt 的入口 controlMode 是 app 名，描述符注册表只认 interface|browser，
 * 22 + 32 条描述符在宿主上逐条被拒、只 warn，工具「注册成功」但能力发现为空。
 * 适配器现在：setup 返回值按字段校验；有效 controlMode 词表外直接挂载失败（E_PLUGIN_SHAPE）。 */
const base = () => ({ registry: registry(), url: 'http://127.0.0.1:1/demo' })

test('assertWorkbenchSetup：registry 形状不对 → E_PLUGIN_SHAPE，信息说清字段与实际值', () => {
  const valid = { ...base(), editorUrl: 'x', mountPath: '/capyclaw/demo', domain: 'demo', suite: 'demo', title: 'T', controlMode: 'browser',
    semanticsFor: () => ({}), surfaceFor: () => ({}), selfCheck: () => ({}), hostInfo: () => ({}), dispose: () => {},
    publishDescriptors: () => ({}), afterFaces: () => {}, surface: { suite: 'demo' }, activity: { id: 'a' } }
  assert.equal(assertWorkbenchSetup(valid, { id: 'w' }), valid)

  const check = (app, pattern, field) => {
    assert.throws(() => assertWorkbenchSetup(app, { plugin: 'p', id: 'w' }), (error) => {
      assert.equal(error.code, 'E_PLUGIN_SHAPE')
      assert.equal(error.detail.plugin, 'p')
      assert.equal(error.detail.id, 'w')
      assert.match(error.message, pattern)
      if (field) assert.equal(error.detail.field, field)
      return true
    })
  }
  check({ ...base(), registry: null }, /必须返回 toolRegistry/, null)
  check({ ...base(), registry: { TOOLS: 'x', TOOL_IMPL: {} } }, /TOOLS string 'x'，TOOL_IMPL object \{\}/, null)
  check({ ...base(), registry: { TOOLS: [], TOOL_IMPL: [] } }, /TOOL_IMPL Array\(0\)/, null)
  check({ ...base(), url: 42 }, /url 必须是字符串.*实际：number/, 'url')
  check({ ...base(), title: [] }, /title 必须是字符串.*实际：Array\(0\)/, 'title')
  check({ ...base(), selfCheck: 'nope' }, /selfCheck 必须是函数.*实际：string 'nope'/, 'selfCheck')
  check({ ...base(), publishDescriptors: {} }, /publishDescriptors 必须是函数.*实际：object \{\}/, 'publishDescriptors')
  check({ ...base(), surface: [] }, /surface 必须是普通对象.*实际：Array\(0\)/, 'surface')
  check({ ...base(), activity: 'x' }, /activity 必须是对象.*实际：string 'x'/, 'activity')
  check([], /必须返回对象.*实际：Array\(0\)/)
  check(undefined, /必须返回对象.*实际：undefined/)
})

test('effectiveControlMode：缺省 interface，app 覆盖 impl，词表外 → E_PLUGIN_SHAPE 并指向入口声明', () => {
  const impl = { id: 'w' }
  assert.equal(effectiveControlMode({}, impl), 'interface')
  assert.equal(effectiveControlMode({}, { id: 'w', controlMode: 'browser' }), 'browser')
  assert.equal(effectiveControlMode({ controlMode: 'interface' }, { id: 'w', controlMode: 'browser' }), 'interface')
  assert.throws(() => effectiveControlMode({ controlMode: 'canvas' }, impl), (error) => {
    assert.equal(error.code, 'E_PLUGIN_SHAPE')
    assert.equal(error.detail.controlMode, 'canvas')
    assert.equal(error.detail.id, 'w')
    assert.match(error.message, /workbench w 的 controlMode 非法：只能是 interface \| browser，收到 'canvas'/)
    assert.match(error.message, /workbench\(\{ id: 'w'/)
    return true
  })
  assert.throws(() => effectiveControlMode({}, { id: 'ppt', controlMode: 'ppt' }), /收到 'ppt'/)
  /* 词表就是 tool-host 描述符注册表用的那份（单一真源），两边不得各写一套。 */
  assert.deepEqual([...CONTROL_MODES], ['interface', 'browser'])
  assert.equal(isControlMode('interface'), true)
  assert.equal(isControlMode('ppt'), false)
  assert.equal(resolveControlMode(undefined, { fallback: 'browser' }), 'browser')
  assert.throws(() => resolveControlMode('wall', { label: 'wall' }), (error) => error.code === 'CONTROL_MODE_INVALID' && /wall 非法/.test(error.message))
})

test('挂载期：setup 返回词表外的 controlMode → 挂载失败 E_PLUGIN_SHAPE，且已拉起的业务运行时被释放', async () => {
  const fx = fixture({ setup: async () => ({ ...base(), controlMode: 'canvas', dispose: async () => { fx.disposed.push('runtime') } }) })
  await assert.rejects(() => fx.instance.start(), (error) => error.code === 'E_PLUGIN_SHAPE' && /收到 'canvas'/.test(error.message))
  assert.ok(fx.disposed.includes('runtime'), '校验失败必须释放 setup 拉起的运行时')
  assert.equal(fx.registered.length, 0, '不得先装配工具面再静默丢描述符')
})

test('挂载期：入口 workbench({ controlMode }) 词表外同样挂载失败；合法值进描述符与 __host__', async () => {
  /* builder 先拦（kinds schema enum），绕过 builder 的坏 impl 由适配器在挂载期拦——两道都在。 */
  assert.throws(() => abi.workbench({ id: 'demo', mountPath: '/capyclaw/demo', domain: 'demo', controlMode: 'ppt', setup: () => ({}) }),
    (error) => error.code === 'E_SCHEMA' && /controlMode 必须是 interface \| browser 之一/.test(error.message))
  const bad = fixture({ implPatch: { controlMode: 'ppt' } })
  await assert.rejects(() => bad.instance.start(), (error) => error.code === 'E_PLUGIN_SHAPE' && /workbench\(\{ id: 'demo-workbench'/.test(error.message))

  const fx = fixture({ controlMode: 'browser' })
  const info = await fx.instance.start()
  assert.equal(info.controlMode, 'browser')
  assert.ok(fx.registeredDescriptors.length > 0)
  assert.equal(fx.registeredDescriptors[0].controlMode, 'browser', '描述符按有效控制面装配')

  const probe = fx.routes.find((route) => route.path === '/capyclaw/demo/__host__')
  const payload = await callRoute(probe)
  assert.equal(payload.controlMode, 'browser')
  assert.equal(payload.ok, true, 'tools.errors 与 descriptors.errors 都为空才 ok')
})

test('__host__.ok：描述符注册出错时为 false；publishDescriptors 异步/返回数组都兼容', async () => {
  const fx = fixture({
    setup: async () => ({
      ...base(),
      publishDescriptors: async () => ({ registered: 2, names: ['linux_a', 'linux_b'] }),
    }),
  })
  await fx.instance.start()
  const payload = await callRoute(fx.routes.find((route) => route.path === '/capyclaw/demo/__host__'))
  assert.equal(payload.descriptors.registered, 2)
  assert.equal(payload.descriptors.custom, true)
  assert.equal(payload.ok, true)
  await fx.instance.dispose()
  assert.deepEqual(fx.unregisteredDescriptors.sort(), ['linux_a', 'linux_b'], 'names 由适配器统一注销')

  /* 注册表拒收（词表外 controlMode 的工具）→ errors 非空 → ok:false，而不是静默 */
  const broken = fixture({
    setup: async () => ({
      ...base(),
      publishDescriptors: () => { throw new Error('publish failed') },
    }),
  })
  await broken.instance.start()
  const failed = await callRoute(broken.routes.find((route) => route.path === '/capyclaw/demo/__host__'))
  assert.deepEqual(failed.descriptors.errors, ['publish failed'])
  assert.equal(failed.ok, false)
})

/** 直接调自检路由（绕过 webServer），拿 JSON 载荷。端点内部用 Promise 链回写，等一个宏任务。 */
async function callRoute(route) {
  const res = mockResponse()
  route.handler({}, res)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(res.statusCode, 200)
  return JSON.parse(res.body)
}
