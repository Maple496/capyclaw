/**
 * plugin-kit LLM 感知补强回归：
 *   结果大小上限+截断提示（原生/MCP 同源 normalizeToolResult）
 *   MCP tools/list 活引用（函数 provider）+ listChanged 能力如实申报
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeToolResult, DEFAULT_MAX_TEXT_BYTES } from '../src/tools/result.mjs'
import { createMcpHandler } from '../src/service/mcp-http.mjs'

test('normalizeToolResult 超限 text 截断并带提示，未超限不动', () => {
  const big = 'x'.repeat(DEFAULT_MAX_TEXT_BYTES + 5000)
  const out = normalizeToolResult(big)
  const text = out.content[0].text
  assert.ok(text.length < big.length, '超限必须截断')
  assert.ok(text.includes('[truncated:'), '必须带截断提示')
  assert.ok(text.startsWith('x'.repeat(100)))
  const small = normalizeToolResult('hello')
  assert.equal(small.content[0].text, 'hello')
})

test('normalizeToolResult 自定义上限 + image 块不受影响', () => {
  const out = normalizeToolResult('abcdefghij', { maxTextBytes: 4 })
  assert.ok(out.content[0].text.startsWith('abcd'))
  assert.ok(out.content[0].text.includes('[truncated:'))
  const img = { type: 'image', data: 'y'.repeat(100000), mimeType: 'image/png' }
  const mixed = normalizeToolResult({ content: [img, { type: 'text', text: 'z'.repeat(100000) }] }, { maxTextBytes: 10 })
  assert.equal(mixed.content[0].data.length, 100000, 'image 块不截断')
  assert.ok(mixed.content[1].text.includes('[truncated:'))
})

async function withMcp(tools, callTool, fn, opts = {}) {
  const handler = createMcpHandler({ tools, callTool, ...opts })
  const server = http.createServer((req, res) => { handler(req, res) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const rpc = (method, params) => fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).then((r) => r.json())
  try { await fn(rpc) } finally { await new Promise((r) => server.close(r)) }
}

test('MCP tools/list 活引用：函数 provider 每次读最新工具集', async () => {
  const t1 = { name: 'a', inputSchema: { type: 'object', properties: {} } }
  const t2 = { name: 'b', inputSchema: { type: 'object', properties: {} } }
  let list = [t1]
  await withMcp(() => list, async (name) => ({ text: `called:${name}` }), async (rpc) => {
    assert.deepEqual((await rpc('tools/list', {})).result.tools.map((t) => t.name), ['a'])
    list = [t1, t2]
    assert.deepEqual((await rpc('tools/list', {})).result.tools.map((t) => t.name), ['a', 'b'])
    const call = await rpc('tools/call', { name: 'b', arguments: {} })
    assert.equal(call.result.content[0].text, 'called:b')
  })
})

test('MCP 大结果经 tools/call 也被截断（两面同源）', async () => {
  const tools = [{ name: 'big', inputSchema: { type: 'object', properties: {} } }]
  await withMcp(tools, async () => 'q'.repeat(DEFAULT_MAX_TEXT_BYTES + 1000), async (rpc) => {
    const reply = await rpc('tools/call', { name: 'big', arguments: {} })
    assert.ok(reply.result.content[0].text.includes('[truncated:'))
  })
})

test('initialize listChanged 如实申报（默认 false，显式 true 才报）', async () => {
  const tools = [{ name: 'a', inputSchema: { type: 'object', properties: {} } }]
  await withMcp(tools, async () => 'x', async (rpc) => {
    const init = await rpc('initialize', {})
    assert.equal(init.result.capabilities.tools.listChanged, false)
  })
  await withMcp(tools, async () => 'x', async (rpc) => {
    const init = await rpc('initialize', {})
    assert.equal(init.result.capabilities.tools.listChanged, true)
  }, { listChanged: true })
})