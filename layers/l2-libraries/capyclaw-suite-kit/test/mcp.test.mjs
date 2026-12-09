import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { attachMcpRoute, createWorkbenchMcp, guardRegistry } from '../src/mcp.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

function fixture({ name = 'demo-workbench', version = '1.2.3' } = {}) {
  const calls = { handlers: [], routes: [] }
  const toolHost = {
    createMcpHandler(options) {
      calls.handlers.push(options)
      return async () => {}
    },
    buildInstructions(options) {
      calls.instructions = options
      return `# ${options.title}\n规则:${options.rules.join(';')}`
    },
  }
  const registry = {
    TOOLS: [{ name: 'demo_ping' }],
    TOOL_IMPL: { demo_ping: () => ({ ok: true }) },
    CAPABILITIES: [{ id: 'demo', title: '演示', tools: ['demo_ping'] }],
  }
  return { toolHost, registry, name, version, calls }
}

test('registry 形态是唯一接法：handler 拿到活引用而不是 { tools, callTool }', () => {
  const { toolHost, registry, name, version, calls } = fixture()
  const handler = createWorkbenchMcp({ toolHost, registry, name, version, instructions: { title: 'T', intro: 'I', rules: [] } })
  assert.equal(typeof handler, 'function')
  assert.equal(calls.handlers.length, 1)
  const options = calls.handlers[0]
  assert.equal(options.registry, registry)
  assert.equal(options.tools, undefined)
  assert.equal(options.callTool, undefined)
  assert.deepEqual(options.serverInfo, { name, version })
})

test('结构体说明书由 toolHost.buildInstructions 生成，能力表自动填 registry.CAPABILITIES', () => {
  const { toolHost, registry, calls } = fixture()
  const handler = createWorkbenchMcp({
    toolHost,
    registry,
    name: 'demo-workbench',
    version: '1.0.0',
    instructions: { title: '演示工作台', intro: '一句话', rules: ['先 demo_ping'] },
  })
  assert.equal(typeof handler, 'function')
  assert.equal(calls.instructions.title, '演示工作台')
  assert.equal(calls.instructions.intro, '一句话')
  assert.deepEqual(calls.instructions.rules, ['先 demo_ping'])
  assert.deepEqual(calls.instructions.capabilities, registry.CAPABILITIES)
  assert.match(calls.handlers[0].instructions, /^# 演示工作台/)
})

test('字符串说明书原样透传（桥套件自建文案）', () => {
  const { toolHost, registry, calls } = fixture()
  createWorkbenchMcp({ toolHost, registry, name: 'demo', instructions: '# 手写说明' })
  assert.equal(calls.handlers[0].instructions, '# 手写说明')
})

test('缺 toolHost / registry / serverInfo.name 时明确报错', () => {
  const { toolHost, registry } = fixture()
  assert.throws(() => createWorkbenchMcp({ registry }), TypeError)
  assert.throws(() => createWorkbenchMcp({ toolHost }), TypeError)
  assert.throws(() => createWorkbenchMcp({ toolHost, registry, name: '' }), TypeError)
  assert.throws(
    () => createWorkbenchMcp({ toolHost, registry, serverInfo: { version: '1.0.0' } }),
    TypeError,
  )
})

test('attachMcpRoute：默认 POST /mcp，guard 包装路由，返回 handler 便于链式', async () => {
  let captured = null
  const app = {
    post(routePath, route) {
      captured = { routePath, route }
    },
  }
  const seen = []
  const handler = async (req, res) => { seen.push(req.id) }
  const guarded = (route) => async (req, res) => {
    try {
      await route(req, res)
    } catch {
      res.error = true
    }
  }
  const returned = attachMcpRoute(app, handler, { guard: guarded })
  assert.equal(returned, handler)
  assert.equal(captured.routePath, '/mcp')
  assert.equal(typeof captured.route, 'function')
  await captured.route({ id: 'r1' }, {})
  assert.deepEqual(seen, ['r1'])
})

test('attachMcpRoute：自定义路径、无 guard 时直挂；缺 app/handler 报错', () => {
  let captured = null
  const app = { post(routePath, route) { captured = { routePath, route } } }
  const handler = async () => {}
  attachMcpRoute(app, handler, { path: '/api/mcp' })
  assert.equal(captured.routePath, '/api/mcp')
  assert.equal(typeof captured.route, 'function')
  assert.throws(() => attachMcpRoute(null, handler), TypeError)
  assert.throws(() => attachMcpRoute(app, null), TypeError)
})

function guardFixture() {
  const seen = []
  const registry = {
    TOOLS: [{ name: 'demo_ping' }, { name: 'demo_echo' }],
    TOOL_IMPL: {
      demo_ping: (args, context) => {
        seen.push(['demo_ping', args, context])
        return { ok: true }
      },
      demo_echo: (args, context) => {
        seen.push(['demo_echo', args, context])
        return args
      },
    },
    CAPABILITIES: [{ id: 'demo', title: '演示', tools: ['demo_ping', 'demo_echo'] }],
    ROUTING: { domain: 'demo', whenToUse: '演示' },
    exemptTool: (name) => name === 'demo_ping',
    registerTool(tool, impl) {
      this.TOOLS.push(tool)
      this.TOOL_IMPL[tool.name] = impl
    },
  }
  return { registry, seen }
}

test('guardRegistry：守卫抛错即拒绝——底层实现不被调用，错误原样冒出', () => {
  const { registry, seen } = guardFixture()
  const guardedNames = []
  const view = guardRegistry(registry, (name) => {
    guardedNames.push(name)
    if (name === 'demo_echo') throw new Error(`契约快照与运行时 major 不一致，已拒绝 ${name}`)
  })
  assert.throws(() => view.TOOL_IMPL.demo_echo({ v: 1 }), /契约快照与运行时 major 不一致，已拒绝 demo_echo/)
  assert.deepEqual(seen, [], '被拒绝的调用不得打到底层实现')
  assert.deepEqual(guardedNames, ['demo_echo'])
  /* guard 放行时：args 与第二个参数 context 原样透传 */
  const context = { req: { id: 'r1' } }
  assert.deepEqual(view.TOOL_IMPL.demo_ping({ v: 2 }, context), { ok: true })
  assert.deepEqual(seen, [['demo_ping', { v: 2 }, context]])
})

test('guardRegistry：TOOLS 是同一引用（活引用），registerTool 之后新工具立刻可见且同样被守卫', () => {
  const { registry } = guardFixture()
  const denied = []
  const view = guardRegistry(registry, (name) => {
    if (name === 'demo_new') {
      denied.push(name)
      throw new Error(`denied ${name}`)
    }
  })
  assert.equal(view.TOOLS, registry.TOOLS)
  const before = view.TOOLS.map((tool) => tool.name)
  registry.registerTool({ name: 'demo_new' }, () => 'never')
  assert.deepEqual(view.TOOLS.map((tool) => tool.name), [...before, 'demo_new'])
  assert.equal(registry.TOOLS.length, 3)
  assert.throws(() => view.TOOL_IMPL.demo_new(), /demo_new/)
  assert.deepEqual(denied, ['demo_new'])
})

test('guardRegistry：CAPABILITIES / ROUTING / exemptTool 等其余键原样透传（同一引用，后挂的键也可见）', () => {
  const { registry } = guardFixture()
  const view = guardRegistry(registry, () => {})
  assert.equal(view.CAPABILITIES, registry.CAPABILITIES)
  assert.equal(view.ROUTING, registry.ROUTING)
  assert.equal(view.exemptTool, registry.exemptTool)
  assert.equal(view.registerTool, registry.registerTool)
  assert.equal(view.exemptTool('demo_ping'), true)
  registry.FEATURES = ['x']
  assert.equal(view.FEATURES, registry.FEATURES)
  assert.equal(view.TOOL_IMPL, view.TOOL_IMPL, '同一个视图每次取 TOOL_IMPL 都是同一个包装对象')
})

test('guardRegistry：非函数键透传、缺失键 undefined、原型链方法不包', () => {
  const { registry } = guardFixture()
  registry.TOOL_IMPL.__meta = { note: 'x' }
  let guardRuns = 0
  const view = guardRegistry(registry, () => { guardRuns += 1 })
  assert.equal(view.TOOL_IMPL.__meta, registry.TOOL_IMPL.__meta)
  assert.equal(view.TOOL_IMPL.nope, undefined)
  assert.equal(view.TOOL_IMPL.hasOwnProperty('demo_ping'), true)
  assert.equal(guardRuns, 0, '读取时不跑守卫')
  assert.deepEqual(Object.keys(view.TOOL_IMPL).sort(), ['__meta', 'demo_echo', 'demo_ping'])
  assert.equal(typeof view.TOOL_IMPL.demo_ping, 'function')
  assert.notEqual(view.TOOL_IMPL.demo_ping, registry.TOOL_IMPL.demo_ping, '取到的是包装函数而非原函数')
})

test('guardRegistry：入参不合法时明确报错；配合 createWorkbenchMcp 时交给 toolHost 的就是视图', () => {
  const { registry } = guardFixture()
  const calls = { handlers: [] }
  const toolHost = {
    createMcpHandler(options) {
      calls.handlers.push(options)
      return async () => {}
    },
  }
  assert.throws(() => guardRegistry(null, () => {}), TypeError)
  assert.throws(() => guardRegistry({ TOOLS: [] }, () => {}), TypeError)
  assert.throws(() => guardRegistry(registry, null), TypeError)
  const view = guardRegistry(registry, (name) => {
    if (name === 'demo_echo') throw new Error('denied')
  })
  createWorkbenchMcp({ toolHost, registry: view, name: 'demo', version: '1.0.0' })
  const options = calls.handlers[0]
  assert.equal(options.registry, view)
  assert.equal(options.registry.TOOLS, registry.TOOLS, '装配层拿到的 TOOLS 仍是活引用')
  assert.equal(typeof options.registry.TOOL_IMPL.demo_echo, 'function')
  assert.throws(() => options.registry.TOOL_IMPL.demo_echo({}), /denied/)
})

test('不引入任何依赖包：装配层只依赖宿主注入的 toolHost（模块零 import）', () => {
  const source = readFileSync(path.join(HERE, '..', 'src', 'mcp.mjs'), 'utf8')
  const bareImports = [...source.matchAll(/^\s*import\s+[^'"]*['"]([^'"]+)['"]/gm)].map((match) => match[1])
  assert.deepEqual(bareImports, [], `mcp.mjs 不应静态 import：${bareImports.join(', ')}`)
})
