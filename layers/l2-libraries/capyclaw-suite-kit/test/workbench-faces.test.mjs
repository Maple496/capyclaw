/**
 * 工作台「面」装配的契约测试（实现已迁入 @capyclaw/foundation，本包只做 re-export）。
 *
 * 这一层的存在理由是「单一实现」：bridge 生成模板与手写 browser 宿主此前各有一份
 * 相同的装配代码；现在实现只有 foundation/lib/workbench/faces.mjs 一份，应用经
 * `ctx.os.workbench` 使用。测试用假宿主（tools/webServer/toolHost/modeGate）钉住：
 *   1) 面的装配顺序与降级策略（registerWithDsh 优先、老宿主降级、缺服务静默）；
 *   2) 释放栈语义（逆序、幂等、单个失败不打断）；
 *   3) 依赖边界与「本包不持有实现」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  OUTPUT_SCHEMA,
  createDisposerStack,
  toolText,
  attachToolFace,
  attachCapabilityFace,
  attachHostProbe,
  attachSurfaceFace,
  recordWorkbenchActivity,
} from '../src/workbench-faces.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE = path.join(HERE, '..', 'src', 'workbench-faces.mjs')
const silentLog = { warn() {}, info() {} }

function fakeRegistry(names = ['demo_read', 'demo_write']) {
  const TOOLS = names.map((name) => ({
    name,
    description: `${name} 示例`,
    inputSchema: { type: 'object', properties: {} },
    kind: name.endsWith('read') ? 'read' : 'write',
  }))
  const TOOL_IMPL = Object.fromEntries(names.map((name) => [name, async (args) => ({ name, args })]))
  return { TOOLS, TOOL_IMPL, ROUTING: { whenToUse: '示例领域', entryTools: names, triggers: ['示例'] } }
}

function fakeCtx(services = {}) {
  return { reflect: { get: (name) => services[name] ?? null } }
}

function fakeTools() {
  const calls = []
  return {
    calls,
    register(definition, options) {
      calls.push({ definition, options })
      return () => calls.push({ disposed: definition.name })
    },
  }
}

function fakeWebServer() {
  const routes = []
  return {
    routes,
    register({ kind, path: routePath, handler }) {
      routes.push({ kind, path: routePath, handler })
      return () => { routes.splice(routes.indexOf(routes.at(-1)), 1) }
    },
  }
}

test('导出面完整且 OUTPUT_SCHEMA 恒满足 execute 归一化', () => {
  assert.deepEqual(Object.keys(OUTPUT_SCHEMA), ['type', 'additionalProperties'])
  assert.equal(OUTPUT_SCHEMA.type, 'object')
  assert.equal(typeof attachToolFace, 'function')
  assert.equal(typeof attachCapabilityFace, 'function')
  assert.equal(typeof attachHostProbe, 'function')
  assert.equal(typeof attachSurfaceFace, 'function')
  assert.equal(typeof recordWorkbenchActivity, 'function')
})

test('依赖边界：实现只在 foundation（不绑宿主服务包），本包只做兼容 re-export', () => {
  /* 实现在 foundation/lib/workbench/faces.mjs —— 那是内核挂 ctx.os.workbench 的同一份代码。
   * 本包 src/workbench-faces.mjs 只允许是 re-export 外壳；再写一份实现（第二真源）会被这里判红。 */
  const shimSource = fs.readFileSync(SOURCE, 'utf8')
  const shimSpecifiers = [...shimSource.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1])
  assert.deepEqual(shimSpecifiers, ['@capyclaw/foundation/workbench'], 'suite-kit 只能转出 foundation 的实现在，不得自建装配代码')

  const implSource = fs.readFileSync(path.join(HERE, '..', '..', '..', 'l0-foundation', 'capyclaw-foundation', 'lib', 'workbench', 'faces.mjs'), 'utf8')
  const implSpecifiers = [...implSource.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1])
  /* foundation 内部只允许 node 内建、同目录 surface（握手协议）与 ../ctx-service.mjs
   * （ABI 提供的唯一服务解析实现）。禁止直连宿主服务包（capyclaw-tool-host 等）。 */
  const allowed = new Set([
    'node:fs', 'node:os', 'node:path', 'node:url', './surface.mjs', '../ctx-service.mjs',
  ])
  assert.ok(implSpecifiers.length > 0, '应至少有一个 import')
  for (const specifier of implSpecifiers) {
    assert.ok(allowed.has(specifier), `不允许的依赖：${specifier}（工作台面只能依赖 node 内建、同目录 surface 与 foundation 的服务解析器）`)
  }
})

test('释放栈：逆序、幂等、单个 disposer 抛错不打断其余', () => {
  const order = []
  const stack = createDisposerStack()
  stack.push(() => order.push('first'))
  stack.push(() => { throw new Error('boom') })
  stack.push(() => order.push('last'))
  assert.equal(stack.size(), 3)
  stack.release()
  assert.deepEqual(order, ['last', 'first'])
  assert.equal(stack.size(), 0)
  stack.release() // 重复释放安全
  assert.deepEqual(order, ['last', 'first'])
})

test('toolText：覆盖 null/字符串/content 块/text 字段/对象', () => {
  assert.equal(toolText(null), 'ok')
  assert.equal(toolText('done'), 'done')
  assert.equal(toolText({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }), 'a\nb')
  assert.equal(toolText({ text: 'x' }), 'x')
  assert.equal(toolText({ ok: 1 }), JSON.stringify({ ok: 1 }, null, 2))
})

test('工具面：无 registry / 无 tools 时静默返回 none，不抛错', () => {
  const none = attachToolFace({ ctx: fakeCtx(), toolHost: null, registry: null, tools: null, domain: 'demo', push() {}, log: silentLog })
  assert.equal(none.path, 'none')
  assert.equal(none.hasTools, false)

  const noTools = attachToolFace({ ctx: fakeCtx(), toolHost: null, registry: fakeRegistry(), tools: null, domain: 'demo', push() {}, log: silentLog })
  assert.equal(noTools.path, 'none')
  assert.equal(noTools.registered.length, 0)
})

test('工具面：优先 registerWithDsh（全有或全无 + domain 传给路由卡）', () => {
  const tools = fakeTools()
  const pushed = []
  const seen = []
  const toolHost = {
    registerWithDsh(ctxArg, registry, options) {
      seen.push({ ctxArg, registry, options })
      return () => seen.push('disposed')
    },
  }
  const registry = fakeRegistry()
  const state = attachToolFace({
    ctx: fakeCtx({ systemPrompt: { section: () => () => {} } }),
    toolHost, registry, tools, domain: 'demo', push: (d) => pushed.push(d), log: silentLog,
  })
  assert.equal(state.path, 'registerWithDsh')
  assert.deepEqual(state.registered, ['demo_read', 'demo_write'])
  assert.equal(state.errors.length, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].options.domain, 'demo')
  assert.equal(seen[0].ctxArg.tools, tools)
  assert.equal(pushed.length, 1)
})

test('工具面：registerWithDsh 抛错时不降级、记录错误（全有或全无语义）', () => {
  const state = attachToolFace({
    ctx: fakeCtx(),
    toolHost: { registerWithDsh() { throw new Error('缺 systemPrompt') } },
    registry: fakeRegistry(), tools: fakeTools(), domain: 'demo', push() {}, log: silentLog,
  })
  assert.equal(state.path, 'registerWithDsh')
  assert.match(state.errors.join('|'), /缺 systemPrompt/)
  assert.equal(state.registered.length, 0)
})

test('工具面降级：老宿主挂 modeGate 声明 + 逐工具注册 + 单个失败不中断', async () => {
  const tools = fakeTools()
  const declared = []
  const installed = { tools: null, prompt: 0 }
  const modeGate = {
    declareTools: (domain, names, suite) => declared.push({ type: 'tools', domain, names, suite }),
    declareRouting: (domain, card) => declared.push({ type: 'routing', domain, card }),
    install: (registeredTools) => { installed.tools = registeredTools },
    installPrompt: (systemPrompt) => { installed.prompt += 1; return () => { installed.prompt -= 1 } },
    whenFor: (name) => (name.endsWith('read') ? { label: 'read' } : undefined),
  }
  const registry = fakeRegistry()
  registry.TOOLS.push({ name: 'broken', description: '坏的', inputSchema: {} })
  registry.TOOL_IMPL.broken = () => { throw new Error('不应被调用') }
  const originalRegister = tools.register
  tools.register = (definition, options) => {
    if (definition.name === 'broken') throw new Error('schema 不支持')
    return originalRegister.call(tools, definition, options)
  }
  const pushed = []
  const state = attachToolFace({
    ctx: fakeCtx({ systemPrompt: { section: () => () => {} } }),
    toolHost: { modeGate }, registry, tools, domain: 'demo', push: (d) => pushed.push(d), log: silentLog,
  })
  assert.equal(state.path, 'fallback')
  assert.deepEqual(state.registered, ['demo_read', 'demo_write'])
  assert.match(state.errors.join('|'), /broken: schema 不支持/)
  assert.deepEqual(declared.map((entry) => entry.type), ['tools', 'routing'])
  assert.equal(declared[0].domain, 'demo')
  assert.deepEqual(declared[0].names, ['demo_read', 'demo_write', 'broken'])
  assert.equal(installed.tools, tools)
  assert.equal(installed.prompt, 1)
  assert.equal(tools.calls.length, 2)
  assert.deepEqual(tools.calls[0].options, { when: { label: 'read' } })
  assert.deepEqual(tools.calls[1].options, {})
  /* pushed = 安装感知闸 prompt 的释放器 + 两个成功注册的工具 */
  assert.equal(pushed.length, 3)
  const output = tools.calls[0].definition.output
  assert.equal(output.schema, OUTPUT_SCHEMA)
  assert.deepEqual(output.render(null, { content: [{ type: 'text', text: 'hi' }] }), [{ type: 'text', text: 'hi' }])
  const result = await tools.calls[0].definition.execute({ x: 1 }, { agent: { session: { id: 's1' } } })
  assert.deepEqual(result, { name: 'demo_read', args: { x: 1 } })
})

test('描述符面：按语义表注册并随手释放；宿主缺席时 available:false', () => {
  const registered = []
  const unregistered = []
  const toolHost = {
    registerCapabilityDescriptor(descriptor, options) {
      registered.push({ descriptor, options })
    },
    unregisterCapabilityDescriptor(name) { unregistered.push(name) },
  }
  const pushed = []
  const registry = fakeRegistry()
  const state = attachCapabilityFace({
    toolHost, registry, baseUrl: 'http://127.0.0.1:1/capyclaw/demo', suite: 'demo',
    semanticsFor: (name) => ({ produces: [`result:${name}`], consumes: [] }),
    title: '示例工作台', mountPath: '/capyclaw/demo', push: (d) => pushed.push(d), log: silentLog,
  })
  assert.equal(state.available, true)
  assert.equal(state.registered, 2)
  assert.equal(registered.length, 2)
  assert.equal(registered[0].descriptor.controlMode, 'interface')
  assert.equal(registered[0].descriptor.surface.embeddable, true)
  assert.equal(registered[0].descriptor.surface.embedPath, '/capyclaw/demo')
  assert.equal(registered[0].descriptor.surface.title, '示例工作台')
  assert.deepEqual(registered[0].descriptor.produces, ['result:demo_read'])
  assert.equal(registered[0].options.baseUrl, 'http://127.0.0.1:1/capyclaw/demo')
  for (const dispose of pushed) dispose()
  assert.deepEqual(unregistered, ['demo_read', 'demo_write'])

  const skipped = attachCapabilityFace({ toolHost: null, registry, baseUrl: 'x', suite: 'demo', push() {}, log: silentLog })
  assert.equal(skipped.available, false)
  assert.equal(skipped.registered, 0)
})

test('自检端点：挂 exact 路由并返回 JSON；payload 抛错时 500', async () => {
  const webServer = fakeWebServer()
  const pushed = []
  assert.equal(attachHostProbe({ webServer, mountPath: '/capyclaw/demo', payload: () => ({ ok: true }), push: (d) => pushed.push(d) }), true)
  assert.equal(webServer.routes.length, 1)
  assert.deepEqual({ kind: webServer.routes[0].kind, path: webServer.routes[0].path }, { kind: 'exact', path: '/capyclaw/demo/__host__' })

  const respond = () => {
    const captured = {}
    return {
      captured,
      res: {
        writeHead: (status, headers) => { captured.status = status; captured.headers = headers },
        end: (body) => { captured.body = body },
      },
    }
  }
  const ok = respond()
  webServer.routes[0].handler({}, ok.res)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(ok.captured.status, 200)
  assert.deepEqual(JSON.parse(ok.captured.body), { ok: true })
  assert.equal(ok.captured.headers['cache-control'], 'no-store')

  const failing = fakeWebServer()
  attachHostProbe({ webServer: failing, mountPath: '/capyclaw/demo', payload: () => { throw new Error('坏了') }, push() {} })
  const bad = respond()
  failing.routes[0].handler({}, bad.res)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(bad.captured.status, 500)
  assert.match(bad.captured.body, /坏了/)

  assert.equal(attachHostProbe({ webServer: null, mountPath: '/x', payload: () => ({}), push() {} }), false)
})

test('表面握手：/embed.js、/visibility.js 与 /api/surface 都挂在工作台前缀下', async () => {
  const webServer = fakeWebServer()
  const pushed = []
  assert.equal(attachSurfaceFace({ webServer, mountPath: '/capyclaw/demo', suite: 'demo', push: (d) => pushed.push(d), log: silentLog }), true)
  const paths = webServer.routes.map((route) => route.path).sort()
  assert.deepEqual(paths, ['/capyclaw/demo/api/surface', '/capyclaw/demo/embed.js', '/capyclaw/demo/visibility.js'])

  const embed = webServer.routes.find((route) => route.path.endsWith('/embed.js'))
  const captured = {}
  embed.handler({}, { writeHead: () => {}, end: (body) => { captured.embed = body } })
  assert.match(captured.embed, /capyclaw|surface|embed/i)

  const visibility = webServer.routes.find((route) => route.path.endsWith('/visibility.js'))
  visibility.handler({}, { writeHead: () => {}, end: (body) => { captured.visibility = body } })
  assert.match(captured.visibility, /CapyclawVisibility/)

  const surface = webServer.routes.find((route) => route.path.endsWith('/api/surface'))
  surface.handler({}, { writeHead: () => {}, end: (body) => { captured.surface = JSON.parse(body) } })
  assert.equal(captured.surface.suite, 'demo')
  assert.equal(captured.surface.embedPath, '/capyclaw/demo')
  assert.equal(captured.surface.embeddable, true)
  assert.equal(pushed.length, 3)

  assert.equal(attachSurfaceFace({ webServer: null, mountPath: '/x', suite: 'demo', push() {}, log: silentLog }), false)
})

test('活动台账：portal 缺席或抛错都不影响服务', async () => {
  const entries = []
  const ok = await recordWorkbenchActivity({
    loadPortal: async () => ({ recordActivity: (entry) => entries.push(entry) }),
    entry: { id: 'demo-workbench', url: 'http://127.0.0.1/x', title: '示例' },
  })
  assert.equal(ok, true)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].kind, 'service')
  assert.equal(entries[0].id, 'demo-workbench')

  assert.equal(await recordWorkbenchActivity({ loadPortal: async () => null, entry: { id: 'x', url: 'y', title: 'z' } }), false)
  assert.equal(await recordWorkbenchActivity({ loadPortal: async () => { throw new Error('boom') }, entry: { id: 'x', url: 'y', title: 'z' }, log: silentLog }), false)
})
