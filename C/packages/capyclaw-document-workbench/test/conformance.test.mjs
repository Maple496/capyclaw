/**
 * 适配器一致性检查（assertAdapterConforms）的测试：
 * 合规的适配器通过，缺函数 / 清单为空 / ID 重复 必须被指定出来。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { assertAdapterConforms } from '../src/model/conformance.mjs'

const sample = {
  pages: [
    { id: 'p0', elements: [{ id: 'a', type: 'text', text: '甲', left: 0, top: 0, width: 10, height: 10 }] },
    { id: 'p1', elements: [{ id: 'b', type: 'text', text: '乙', left: 0, top: 0, width: 10, height: 10 }] },
  ],
}

const schema = {
  pages: (doc) => doc.pages,
  pageId: (page, i) => page.id || `p${i}`,
  nodes: (page) => page.elements,
  nodeId: (node) => node.id,
  nodeType: (node) => node.type,
  role: () => 'body',
  box: (node) => ({ x: node.left, y: node.top, w: node.width, h: node.height }),
  text: (node) => node.text,
}

test('合规适配器：通过，并给出页面/节点数', () => {
  const result = assertAdapterConforms(schema, sample, { name: 'demo' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.stats, { pages: 2, nodes: 2 })
})

test('缺适配函数：逐项列出', () => {
  const broken = { ...schema, box: undefined, text: undefined }
  const result = assertAdapterConforms(broken, sample, { name: 'demo' })
  assert.equal(result.ok, false)
  assert.equal(result.issues.length, 2)
  assert.match(result.issues[0], /box/)
})

test('要求稳定 ID 时，缺失或重复都要报', () => {
  const noIds = { pages: () => [{ id: 'p0', elements: [{ text: '甲' }, { text: '乙' }] }] }
  const miss = assertAdapterConforms({ ...schema, ...noIds }, sample, { name: 'demo', requireIds: true })
  assert.equal(miss.ok, false)
  assert.match(miss.issues.join(' '), /没有稳定 ID/)

  const dup = {
    pages: () => [{ id: 'p0', elements: [{ id: 'same' }, { id: 'same' }] }],
  }
  const dupe = assertAdapterConforms({ ...schema, ...dup }, sample, { name: 'demo', requireIds: true })
  assert.equal(dupe.ok, false)
  assert.match(dupe.issues.join(' '), /ID 重复/)
})

test('不要求 ID 时可按 path 定位（Canvas 形态）', () => {
  const pathSchema = { ...schema, nodeId: () => null }
  const pathSample = { pages: [{ id: 'p0', elements: [{ text: '甲' }, { text: '乙' }] }] }
  const result = assertAdapterConforms(pathSchema, pathSample, { name: 'canvas', requireIds: false })
  assert.equal(result.ok, true)
})

test('清单为空要被发现', () => {
  const emptySchema = { ...schema, pages: () => [], nodes: () => [] }
  const result = assertAdapterConforms(emptySchema, sample, { name: 'demo' })
  assert.equal(result.ok, false)
  assert.match(result.issues.join(' '), /pages 投影为空/)
})
