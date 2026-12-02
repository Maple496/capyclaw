import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { attachMcpRoute, createWorkbenchMcp } from '../src/mcp.mjs'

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

test('不引入任何依赖包：装配层只依赖宿主注入的 toolHost（模块零 import）', () => {
  const source = readFileSync(path.join(HERE, '..', 'src', 'mcp.mjs'), 'utf8')
  const bareImports = [...source.matchAll(/^\s*import\s+[^'"]*['"]([^'"]+)['"]/gm)].map((match) => match[1])
  assert.deepEqual(bareImports, [], `mcp.mjs 不应静态 import：${bareImports.join(', ')}`)
})
