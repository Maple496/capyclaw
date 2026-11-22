/**
 * 契约面投影与基线 diff 单测（gate:mcp 的「契约基线对账」机制）。
 * 重点：纯版本 bump 不算漂移；同 major 内的工具面变化必须被捕获。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { canonical, contractSurface, diffSurface } from '../gates/contract-surface.mjs'

const tool = (name, extra = {}) => ({
  name,
  kind: 'write',
  since: '2.5.0',
  capability: 'authoring',
  description: `${name} 的描述`,
  inputSchema: { type: 'object', properties: { a: { type: 'string' } } },
  ...extra,
})
const contract = (tools) => ({
  contractVersion: '2.5.64',
  packageVersion: '2.5.64',
  toolCount: tools.length,
  tools,
  features: ['headless'],
  capabilities: [{ id: 'authoring', title: '成稿', tools: tools.map((t) => t.name) }],
})

test('surface 剥离易变字段（packageVersion/contractVersion/toolCount）', () => {
  const s = contractSurface(contract([tool('x_write')]))
  assert.equal(s.packageVersion, undefined)
  assert.equal(s.contractVersion, undefined)
  assert.equal(s.toolCount, undefined)
  assert.deepEqual(Object.keys(s).sort(), ['capabilities', 'features', 'tools'])
})

test('纯版本 bump（contractVersion/packageVersion 变、工具面不变）不算漂移', () => {
  const base = contractSurface(contract([tool('x_write')]))
  const bumped = contract([tool('x_write')])
  bumped.contractVersion = '2.6.0'
  bumped.packageVersion = '2.6.0'
  assert.deepEqual(diffSurface(base, contractSurface(bumped)), [])
})

test('工具增/删/改名都被捕获（改名 = 移除 + 新增）', () => {
  const base = contractSurface(contract([tool('x_write'), tool('x_read')]))
  const cur = contractSurface(contract([tool('x_write'), tool('x_read_v2')]))
  const drifts = diffSurface(base, cur)
  assert.ok(drifts.some((d) => d.includes('- 移除工具 x_read')))
  assert.ok(drifts.some((d) => d.includes('+ 新增工具 x_read_v2')))
})

test('inputSchema/description/capability 变化被捕获（toolCount 不变也拦）', () => {
  const base = contractSurface(contract([tool('x_write')]))
  const changed = tool('x_write', {
    description: '文案改了',
    inputSchema: { type: 'object', properties: { a: { type: 'number' } } },
    capability: 'other',
  })
  const drifts = diffSurface(base, contractSurface(contract([changed])))
  assert.equal(drifts.length, 3)
  assert.ok(drifts.every((d) => d.startsWith('~ 工具 x_write')))
})

test('JSON 键序无语义：重排键不算漂移；数组序有意义', () => {
  const base = contractSurface(contract([tool('x_write')]))
  const reordered = tool('x_write', { inputSchema: { properties: { a: { type: 'string' } }, type: 'object' } })
  assert.deepEqual(diffSurface(base, contractSurface(contract([reordered]))), [])
  assert.notEqual(canonical([1, 2]), canonical([2, 1]))
})

test('features / capabilities 变化被捕获', () => {
  const base = contractSurface(contract([tool('x_write')]))
  const f = contract([tool('x_write')])
  f.features = ['headless', 'export']
  assert.ok(diffSurface(base, contractSurface(f)).some((d) => d.includes('features')))
  const c = contract([tool('x_write')])
  c.capabilities = [{ id: 'authoring', title: '成稿', tools: ['x_write', 'x_extra'] }]
  assert.ok(diffSurface(base, contractSurface(c)).some((d) => d.includes('capabilities')))
})

test('基线即当前面时零漂移（生成基线后闸必须绿）', () => {
  const surface = contractSurface(contract([tool('x_write'), tool('x_read')]))
  const roundTrip = JSON.parse(JSON.stringify(surface))
  assert.deepEqual(diffSurface(roundTrip, surface), [])
})
