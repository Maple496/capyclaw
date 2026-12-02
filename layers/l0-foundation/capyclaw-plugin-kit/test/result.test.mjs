import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeToolResult, resultText } from '../src/tools/result.mjs'
import { createMcpHandler } from '../src/service/mcp-http.mjs'

const textOf = (normalized) => normalized.content.map((c) => c.text).join('')

/* ---- normalizeToolResult 单元：保留空串/纯字符串/对象，不伪造 'ok' ---- */

test('normalizeToolResult 各形态归一', () => {
  assert.deepEqual(normalizeToolResult({ content: [{ type: 'text', text: 'c' }] }), { content: [{ type: 'text', text: 'c' }] })
  assert.deepEqual(normalizeToolResult({ text: 't' }), { content: [{ type: 'text', text: 't' }] })
  assert.deepEqual(normalizeToolResult({ text: '' }), { content: [{ type: 'text', text: '' }] })
  assert.deepEqual(normalizeToolResult('s'), { content: [{ type: 'text', text: 's' }] })
  assert.deepEqual(normalizeToolResult(''), { content: [{ type: 'text', text: '' }] })
  assert.deepEqual(normalizeToolResult(undefined), { content: [{ type: 'text', text: '' }] })
  assert.deepEqual(normalizeToolResult(null), { content: [{ type: 'text', text: '' }] })
  assert.deepEqual(normalizeToolResult({ a: 1 }), { content: [{ type: 'text', text: '{"a":1}' }] })
})

test('normalizeToolResult 透传 isError（true/false），不凭空添加', () => {
  assert.equal(normalizeToolResult({ text: 'x', isError: true }).isError, true)
  assert.equal(normalizeToolResult({ content: [], isError: false }).isError, false)
  assert.ok(!('isError' in normalizeToolResult('x')))
})

test('resultText 拼接 content 文本', () => {
  assert.equal(resultText(normalizeToolResult({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] })), 'a\nb')
  assert.equal(resultText(null), '')
})

/* ---- B 轴 P0-5：MCP 面 tools/call 与原生面同一归一化（真实 HTTP 往返） ---- */

async function withMcpServer(callTool, fn) {
  const tools = [{ name: 't', inputSchema: { type: 'object', properties: {} } }]
  const handler = createMcpHandler({ tools, callTool })
  const server = http.createServer((req, res) => { handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await fn(async (params) => {
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
      })
      return res.json()
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('P0-5 MCP tools/call 保留纯字符串/空 text/对象，不丢成 ok', async () => {
  const cases = [
    ['plain-result', 'plain-result'],
    [{ text: '' }, ''],
    [{ text: 'kept' }, 'kept'],
    [{ a: 1 }, '{"a":1}'],
    [undefined, ''],
  ]
  for (const [ret, expected] of cases) {
    await withMcpServer(async () => ret, async (call) => {
      const reply = await call({ name: 't', arguments: {} })
      assert.equal(textOf(reply.result), expected, `返回 ${JSON.stringify(ret)} 应归一为 ${JSON.stringify(expected)}`)
    })
  }
})

test('P0-5 MCP tools/call 透传 content 与 isError:true', async () => {
  await withMcpServer(async () => ({ content: [{ type: 'text', text: 'err' }], isError: true }), async (call) => {
    const reply = await call({ name: 't', arguments: {} })
    assert.equal(reply.result.isError, true)
    assert.equal(textOf(reply.result), 'err')
  })
})

test('P0-5 MCP tools/call 实现抛错 → isError:true 且带原因', async () => {
  await withMcpServer(async () => { throw new Error('impl-boom') }, async (call) => {
    const reply = await call({ name: 't', arguments: {} })
    assert.equal(reply.result.isError, true)
    assert.ok(textOf(reply.result).includes('impl-boom'))
  })
})