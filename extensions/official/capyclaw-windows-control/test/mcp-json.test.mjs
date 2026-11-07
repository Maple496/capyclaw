import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CAPABILITY_TOOL,
  CAPABILITY_TOOL_NAME,
  augmentToolsList,
  capabilityResult,
  isCapabilityCall,
  parseSseOrJson,
  rpcError,
  toolNamesFrom,
} from '../lib/mcp-json.mjs'

test('parseSseOrJson 解析普通 JSON', () => {
  assert.deepEqual(parseSseOrJson('{"jsonrpc":"2.0","id":1,"result":{}}'), { jsonrpc: '2.0', id: 1, result: {} })
  assert.deepEqual(parseSseOrJson('[{"id":1},{"id":2}]'), [{ id: 1 }, { id: 2 }])
  assert.equal(parseSseOrJson(''), null)
})

test('parseSseOrJson 解析单段与多段 SSE', () => {
  const single = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n'
  assert.deepEqual(parseSseOrJson(single), { jsonrpc: '2.0', id: 1, result: { tools: [] } })

  const multi = 'data: {"id":1}\n\ndata: {"id":2}\n\n'
  assert.deepEqual(parseSseOrJson(multi), [{ id: 1 }, { id: 2 }])
})

test('augmentToolsList 注入一次契约工具', () => {
  const message = { result: { tools: [{ name: 'Screenshot' }] } }
  assert.equal(augmentToolsList(message), true)
  assert.equal(message.result.tools.length, 2)
  assert.equal(message.result.tools[1].name, CAPABILITY_TOOL_NAME)
  assert.equal(augmentToolsList(message), false)
  assert.equal(message.result.tools.length, 2)
})

test('augmentToolsList 不碰非工具响应', () => {
  assert.equal(augmentToolsList({ result: {} }), false)
  assert.equal(augmentToolsList({ result: { tools: 'nope' } }), false)
  assert.equal(augmentToolsList(null), false)
})

test('toolNamesFrom 提取名称与描述', () => {
  const names = toolNamesFrom({ result: { tools: [{ name: 'Click', description: '点击' }, { name: '' }, {}] } })
  assert.deepEqual(names, [{ name: 'Click', description: '点击' }])
  assert.equal(toolNamesFrom({ result: {} }), null)
})

test('isCapabilityCall 只认 tools/call', () => {
  assert.equal(isCapabilityCall({ method: 'tools/call', params: { name: CAPABILITY_TOOL_NAME } }), true)
  assert.equal(isCapabilityCall({ method: 'tools/list' }), false)
  assert.equal(isCapabilityCall({ method: 'tools/call', params: { name: 'Screenshot' } }), false)
})

test('capabilityResult 对通知返回 null', () => {
  assert.equal(capabilityResult({ method: 'tools/call' }, { contractVersion: '1.0.0' }), null)
  const response = capabilityResult({ id: 7 }, { contractVersion: '1.0.0' })
  assert.equal(response.id, 7)
  assert.equal(JSON.parse(response.result.content[0].text).contractVersion, '1.0.0')
})

test('rpcError 带 data 且 id 缺省为 null', () => {
  assert.deepEqual(rpcError(undefined, -32600, 'bad'), {
    jsonrpc: '2.0', id: null, error: { code: -32600, message: 'bad' },
  })
  assert.deepEqual(rpcError(3, -32000, 'x', { a: 1 }).error.data, { a: 1 })
})

test('契约工具 schema 不接受额外参数', () => {
  assert.equal(CAPABILITY_TOOL.inputSchema.additionalProperties, false)
})
