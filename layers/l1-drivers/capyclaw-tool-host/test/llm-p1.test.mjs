/**
 * tool-host LLM 感知补强回归：
 *   descriptors 查询侧通配（问「谁产出 artifact:file/*」命中具体类型）+ 深冻结 + owner 校验
 *   registry 动态增删工具 + MCP tools/list 活引用（增删后重新 list 即见）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { createDescriptorRegistry } from '../src/descriptors.mjs'
import { createToolHost, createMcpHandler, defineTool, defineCapability } from '../src/index.mjs'

const base = {
  name: 'capyclaw.session.open', suite: 'capyclaw', capability: 'session.open',
  controlMode: 'interface', kind: 'control', produces: ['session:subsession'], consumes: [],
}

test('descriptors 查询侧通配：query 带 /* 命中具体声明类型', () => {
  const reg = createDescriptorRegistry()
  reg.register({ ...base, name: 'ppt.export', suite: 'ppt', kind: 'write', produces: ['artifact:file/pptx'], consumes: ['artifact:deck'] })
  /* 旧实现只把声明当 pattern：查询侧通配永远不命中具体类型。 */
  assert.equal(reg.discover({ produces: 'artifact:file/*' }).length, 1)
  assert.equal(reg.discover({ consumes: 'artifact:deck' })[0].descriptor.name, 'ppt.export')
  assert.equal(reg.discover({ produces: 'artifact:image/*' }).length, 0)
})

test('descriptors 深冻结：注册后嵌套结构不可改写', () => {
  const reg = createDescriptorRegistry()
  const entry = reg.register(base, { baseUrl: 'http://a' })
  assert.ok(Object.isFrozen(entry.descriptor))
  assert.ok(Object.isFrozen(entry.descriptor.produces))
  assert.throws(() => { entry.descriptor.produces.push('hack') }, TypeError)
})

test('descriptors owner 校验：跨套件同名覆盖拒绝，同套件刷新/force 放行', () => {
  const reg = createDescriptorRegistry()
  reg.register(base, { baseUrl: 'http://a' })
  assert.throws(() => reg.register({ ...base, suite: 'ppt' }), (e) => e.code === 'DESCRIPTOR_OWNER_CONFLICT')
  reg.register({ ...base, kind: 'write' }) // 同套件刷新 OK
  assert.equal(reg.discover({ name: base.name })[0].descriptor.kind, 'write')
  reg.register({ ...base, suite: 'ppt', kind: 'read' }, { force: true }) // 显式 force OK
  assert.equal(reg.discover({ name: base.name })[0].descriptor.suite, 'ppt')
})

/* ---- registry 动态增删 + MCP 活引用（真实 HTTP 往返） ---- */

async function withRegistryMcp(registry, fn) {
  const handler = createMcpHandler({ registry })
  const server = http.createServer((req, res) => { handler(req, res) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const rpc = (method, params) => fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).then((r) => r.json())
  try { await fn(rpc) } finally { await new Promise((r) => server.close(r)) }
}

test('registry 动态增删工具 + MCP tools/list 活引用', async () => {
  const cap = defineCapability({ id: 'demo', title: 'Demo', tools: [defineTool({ name: 't1', handler: () => 'one' })] })
  const registry = createToolHost().createRegistry([cap])
  await withRegistryMcp(registry, async (rpc) => {
    let list = await rpc('tools/list', {})
    assert.deepEqual(list.result.tools.map((t) => t.name), ['t1'])

    registry.registerTool(defineTool({ name: 't2', handler: () => 'two' }), 'demo')
    list = await rpc('tools/list', {})
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['t1', 't2'], '新注册工具立刻可见')

    const call = await rpc('tools/call', { name: 't2', arguments: {} })
    assert.equal(call.result.content[0].text, 'two')

    registry.unregisterTool('t1')
    list = await rpc('tools/list', {})
    assert.deepEqual(list.result.tools.map((t) => t.name), ['t2'], '注销后不再列出')
    const gone = await rpc('tools/call', { name: 't1', arguments: {} })
    assert.equal(gone.result.isError, true, '注销的工具调用报未知')
  })
})

test('registry.registerTool 重名拒绝、缺 handler 拒绝', () => {
  const cap = defineCapability({ id: 'demo', title: 'Demo', tools: [defineTool({ name: 't1', handler: () => 'x' })] })
  const registry = createToolHost().createRegistry([cap])
  assert.throws(() => registry.registerTool(defineTool({ name: 't1', handler: () => 'y' })), /已存在/)
  assert.throws(() => registry.registerTool({ name: 'nohandler' }), /handler/)
  assert.equal(registry.unregisterTool('absent'), false)
})

/* ---- createMcpHandler 透传体积上限：maxBodyBytes / maxBatch 到达底层，没传保持底层默认 ---- */

async function withRawMcp(options, fn) {
  const handler = createMcpHandler(options)
  const server = http.createServer((req, res) => { handler(req, res) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const post = (body) => fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }))
  try { await fn(post) } finally { await new Promise((r) => server.close(r)) }
}

const ping = (id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })

test('createMcpHandler：maxBodyBytes / maxBatch 透传到底层 handler', async () => {
  const cap = defineCapability({ id: 'demo', title: 'Demo', tools: [defineTool({ name: 't1', handler: () => 'one' })] })
  const registry = createToolHost().createRegistry([cap])
  await withRawMcp({ registry, maxBodyBytes: 4096, maxBatch: 1 }, async (post) => {
    const tooBig = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(5000) } }))
    assert.equal(tooBig.status, 413, '超过 maxBodyBytes → 413')
    const batch = await post(`[${ping(1)}, ${ping(2)}]`)
    assert.equal(batch.status, 400, '批量超过 maxBatch → 400')
    assert.match(batch.json.error.message, /max 1/)
    const one = await post(ping(3))
    assert.equal(one.status, 200, '单条正常请求不受影响')
  })
  /* 没传：保持底层默认（批量 2 条远低于默认 100，不该被拒） */
  await withRawMcp({ registry }, async (post) => {
    const batch = await post(`[${ping(1)}, ${ping(2)}]`)
    assert.equal(batch.status, 200)
    assert.equal(Array.isArray(batch.json), true)
  })
})