/**
 * os.workbench 端口（工作台「面」装配的唯一实现）契约测试。
 *
 * 这些面此前分散在 suite-kit 的装配器与两个生成的宿主模板里；现在实现只有
 * `lib/workbench/faces.mjs` 一份，内核把它挂成 `ctx.os.workbench`。测试同时钉住：
 *   - 端口形状与内核暴露（应用只依赖 ctx.os，不 import 装配库）
 *   - 宿主服务解析：显式传入优先、resolve 兜底、缺席优雅降级
 *   - 工具面两条路径、能力描述符面、自检端点、表面握手、活动台账、释放栈
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createKernel } from '../lib/kernel.mjs'
import {
  OUTPUT_SCHEMA,
  createDisposerStack,
  createWorkbenchFaces,
} from '../lib/workbench/faces.mjs'

const registry = () => ({
  TOOLS: [
    { name: 'demo_tool', description: '演示工具', inputSchema: { type: 'object' } },
  ],
  TOOL_IMPL: { demo_tool: async (args, exec) => ({ args: args || {}, ok: true, sessionId: exec?.agent?.session?.id }) },
  ROUTING: { whenToUse: '演示', triggers: ['演示'], entryTools: ['demo_tool'] },
})

function mockResponse() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers },
    end(body) { this.body = body },
  }
}

function mockWebServer() {
  const routes = []
  return {
    routes,
    register(route) {
      routes.push(route)
      return () => { route.disposed = true }
    },
  }
}

test('内核暴露 os.workbench 端口（能力表 + 对象形状）', () => {
  const kernel = createKernel({})
  assert.equal(kernel.os.caps.version('os.workbench'), '1.0.0')
  for (const name of ['attachToolFace', 'attachCapabilityFace', 'attachHostProbe', 'attachSurfaceFace', 'recordWorkbenchActivity']) {
    assert.equal(typeof kernel.os.workbench[name], 'function', `缺少 ${name}`)
  }
  assert.equal(typeof kernel.os.workbench.createDisposerStack, 'function')
  assert.equal(kernel.os.workbench.OUTPUT_SCHEMA, OUTPUT_SCHEMA)
  kernel.dispose()
})

test('宿主服务解析：显式传入优先，resolve 兜底，缺席降级', () => {
  const explicitHost = { registerWithDsh: () => () => {} }
  const resolvedHost = { registerWithDsh: () => () => {} }
  const seen = []
  const resolvedTools = { register: () => () => {} }
  const faces = createWorkbenchFaces({
    resolve: (name) => {
      seen.push(name)
      if (name === 'toolHost') return resolvedHost
      if (name === 'tools') return resolvedTools
      if (name === 'systemPrompt') return { section: () => () => {} }
      return null
    },
  })
  // 显式优先：注册到 explicitHost，而不是 resolve 出来的 host
  const state = faces.attachToolFace({ toolHost: explicitHost, registry: registry(), tools: resolvedTools })
  assert.equal(state.path || 'none', state.registered.length ? 'registerWithDsh' : 'none', '显式 host 应命中规范路径')
  assert.ok(state.registered.includes('demo_tool'))
  assert.ok(seen.includes('systemPrompt'), '未显式传 systemPrompt 时应问 resolve')
  // 全缺席：静默降级，不抛
  const empty = createWorkbenchFaces()
  const none = empty.attachToolFace({ registry: registry() })
  assert.equal(none.path, 'none')
  assert.equal(none.hasTools, false)
})

test('工具面：规范路径 registerWithDsh（带 domain，宿主服务由 resolve 提供）', () => {
  const calls = []
  const tools = { register: () => () => {} }
  const systemPrompt = { section: () => () => {} }
  const toolHost = {
    registerWithDsh(daemon, reg, options) {
      calls.push({ daemon, reg, options })
      return () => {}
    },
  }
  const faces = createWorkbenchFaces({
    resolve: (name) => ({ toolHost, tools, systemPrompt })[name] || null,
  })
  const stack = faces.createDisposerStack()
  const state = faces.attachToolFace({ registry: registry(), domain: 'demo', push: (d) => stack.push(d) })
  assert.equal(state.path, 'registerWithDsh')
  assert.deepEqual(state.registered, ['demo_tool'])
  assert.deepEqual(state.errors, [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].daemon.tools, tools)
  assert.equal(calls[0].daemon.systemPrompt, systemPrompt)
  assert.deepEqual(calls[0].options, { domain: 'demo' })
  assert.equal(stack.size(), 1, '注册失败也要把释放函数入栈（registerWithDsh 返回了 disposer）')
  stack.release()
})

test('工具面：老宿主降级路径补 modeGate 声明（模式锁 / 路由卡 / 感知段）', async () => {
  const declared = []
  const registered = []
  const tools = {
    register(tool, options) {
      registered.push({ tool, options })
      return () => {}
    },
  }
  const toolHost = {
    modeGate: {
      declareTools(domain, names) { declared.push(['tools', domain, names]) },
      declareRouting(domain, card) { declared.push(['routing', domain, card]) },
      install(face) { declared.push(['install', face === tools]) },
      installPrompt(sp) { declared.push(['prompt', !!sp]); return () => {} },
      whenFor(name) { return { mode: 'write', name } },
    },
  }
  const faces = createWorkbenchFaces({ resolve: (name) => ({ toolHost, tools, systemPrompt: {} })[name] || null })
  const state = faces.attachToolFace({ registry: registry(), domain: 'demo' })
  assert.equal(state.path, 'fallback')
  assert.deepEqual(state.registered, ['demo_tool'])
  assert.deepEqual(declared[0], ['tools', 'demo', ['demo_tool']])
  assert.equal(declared[1][0], 'routing')
  assert.equal(declared[2][1], true)
  assert.deepEqual(registered[0].options, { when: { mode: 'write', name: 'demo_tool' } })
  // 降级路径的 execute 仍把第二个 exec 参数透传给业务实现（多会话要靠它）
  const result = await registered[0].tool.execute({ x: 1 }, { agent: { session: { id: 's1' } } })
  assert.deepEqual(result, { args: { x: 1 }, ok: true, sessionId: 's1' })
})

test('工具面：registerWithDsh 抛错时不伪装成「没有工具面」，错误可见', () => {
  const toolHost = { registerWithDsh() { throw new Error('注册失败') } }
  const faces = createWorkbenchFaces({ resolve: (name) => (name === 'tools' ? { register: () => () => {} } : name === 'toolHost' ? toolHost : null) })
  const warnings = []
  const state = faces.attachToolFace({ registry: registry(), domain: 'demo', log: { warn: (msg) => warnings.push(msg) } })
  assert.equal(state.path, 'registerWithDsh')
  assert.deepEqual(state.registered, [])
  assert.deepEqual(state.errors, ['注册失败'])
  assert.equal(warnings.length, 1)
})

test('能力描述符面：逐工具注册 + 释放时注销；宿主缺席时 available=false', () => {
  const registered = []
  const unregistered = []
  const toolHost = {
    registerCapabilityDescriptor(descriptor, options) { registered.push({ descriptor, options }) },
    unregisterCapabilityDescriptor(name) { unregistered.push(name) },
  }
  const faces = createWorkbenchFaces({ resolve: (name) => (name === 'toolHost' ? toolHost : null) })
  const stack = faces.createDisposerStack()
  const state = faces.attachCapabilityFace({
    registry: registry(),
    baseUrl: 'http://127.0.0.1:1',
    suite: 'demo',
    title: '演示',
    mountPath: '/capyclaw/demo',
    push: (d) => stack.push(d),
  })
  assert.equal(state.available, true)
  assert.equal(state.registered, 1)
  assert.equal(registered[0].descriptor.surface.embeddable, true)
  assert.equal(registered[0].descriptor.surface.embedPath, '/capyclaw/demo')
  assert.deepEqual(registered[0].options, { baseUrl: 'http://127.0.0.1:1' })
  stack.release()
  assert.deepEqual(unregistered, ['demo_tool'])
  // 老宿主：没有描述符面 → 跳过，不影响其余面（用没有 resolve 的端口复现）
  const missing = createWorkbenchFaces().attachCapabilityFace({ registry: registry(), baseUrl: 'x', suite: 'demo' })
  assert.equal(missing.available, false)
  assert.equal(missing.registered, 0)
})

test('自检端点：200/500 JSON，禁用缓存', async () => {
  const webServer = mockWebServer()
  const faces = createWorkbenchFaces({ resolve: (name) => (name === 'webServer' ? webServer : null) })
  const ok = faces.attachHostProbe({ mountPath: '/capyclaw/demo', payload: () => ({ workbench: 'demo' }) })
  assert.equal(ok, true)
  const route = webServer.routes.find((r) => r.path === '/capyclaw/demo/__host__')
  assert.ok(route, '自检端点必须挂在 mountPath/__host__')
  /* DSH 0.2.2-rc.2 起路由默认 required；自检面不经过浏览器，必须显式 anonymous。 */
  assert.equal(route.auth, 'anonymous')
  const res = mockResponse()
  route.handler({}, res)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(res.body), { workbench: 'demo' })

  const failFaces = createWorkbenchFaces({ resolve: () => webServer })
  failFaces.attachHostProbe({ mountPath: '/capyclaw/fail', payload: () => { throw new Error('坏了') } })
  const failRoute = webServer.routes.find((r) => r.path === '/capyclaw/fail/__host__')
  const failRes = mockResponse()
  failRoute.handler({}, failRes)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(failRes.statusCode, 500)
  assert.match(JSON.parse(failRes.body).error, /坏了/)
  // 无 webServer 时静默跳过
  assert.equal(createWorkbenchFaces().attachHostProbe({ mountPath: '/x', payload: () => ({}) }), false)
})

test('表面握手：/embed.js 由 foundation/client 提供，/api/surface 报协议版本', async () => {
  const webServer = mockWebServer()
  const faces = createWorkbenchFaces({ resolve: (name) => (name === 'webServer' ? webServer : null) })
  const ok = faces.attachSurfaceFace({ mountPath: '/capyclaw/demo', suite: 'demo' })
  assert.equal(ok, true)
  const embedRoute = webServer.routes.find((r) => r.path === '/capyclaw/demo/embed.js')
  const surfaceRoute = webServer.routes.find((r) => r.path === '/capyclaw/demo/api/surface')
  assert.ok(embedRoute && surfaceRoute, '必须同时挂 embed.js 与 api/surface')
  assert.equal(embedRoute.auth, 'anonymous', '嵌入握手面必须显式 anonymous（否则无 cookie 客户端 401）')
  assert.equal(surfaceRoute.auth, 'anonymous')
  const embedRes = mockResponse()
  embedRoute.handler({}, embedRes)
  assert.match(embedRes.body, /CapyclawEmbed/)
  const surfaceRes = mockResponse()
  surfaceRoute.handler({}, surfaceRes)
  const surface = JSON.parse(surfaceRes.body)
  assert.equal(surface.ok, true)
  assert.equal(surface.suite, 'demo')
  assert.equal(surface.embeddable, true)
  assert.equal(surface.embedPath, '/capyclaw/demo')
  assert.equal(surface.protocolVersion, 1)
})

test('活动台账：portal 经 resolve 注入；写入失败不影响服务', async () => {
  const recorded = []
  const portal = { recordActivity: (entry) => recorded.push(entry) }
  const faces = createWorkbenchFaces({ resolve: (name) => (name === 'portal' ? portal : null) })
  const ok = await faces.recordWorkbenchActivity({ entry: { id: 'demo-workbench', url: 'http://127.0.0.1:1', title: '演示' } })
  assert.equal(ok, true)
  assert.deepEqual(recorded[0], { kind: 'service', id: 'demo-workbench', url: 'http://127.0.0.1:1', title: '演示' })

  const broken = createWorkbenchFaces({ resolve: (name) => (name === 'portal' ? { recordActivity() { throw new Error('台账坏了') } } : null) })
  const warnings = []
  assert.equal(await broken.recordWorkbenchActivity({ entry: { id: 'x', url: 'u', title: 't' }, log: { warn: (m) => warnings.push(m) } }), false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /台账坏了/)
})

test('释放栈：逆序、幂等、单个释放失败不阻断其余', () => {
  const order = []
  const stack = createDisposerStack()
  stack.push(() => order.push('a'))
  stack.push(() => { throw new Error('b 失败') })
  stack.push(() => order.push('c'))
  stack.release()
  stack.release()
  assert.deepEqual(order, ['c', 'a'])
  assert.equal(stack.size(), 0)
})
