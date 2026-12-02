import { test } from 'node:test'
import assert from 'node:assert/strict'

import { normalizeDeck } from '../src/editor/deck-shape.js'

test('服务端空稿子 {} 补成 slides: []，别让 PPTist 拒绝后留着示例页', () => {
  assert.deepEqual(normalizeDeck({}), { title: '', slides: [] })
  assert.deepEqual(normalizeDeck(undefined), { title: '', slides: [] })
  assert.deepEqual(normalizeDeck(null), { title: '', slides: [] })
})

test('正常稿子原样保留（标题、幻灯片、页面尺寸都不动）', () => {
  const deck = { title: '周报助手', slides: [{ id: 'a' }, { id: 'b' }], width: 1000, height: 562.5 }
  const normalized = normalizeDeck(deck)
  assert.equal(normalized.title, '周报助手')
  assert.equal(normalized.slides.length, 2)
  assert.equal(normalized.width, 1000)
  assert.equal(normalized.height, 562.5)
  /* 不深拷贝：slides 里的对象还是同一批引用 */
  assert.equal(normalized.slides[0], deck.slides[0])
})

test('字段类型不对时补默认值，不把非法值塞给编辑器', () => {
  assert.deepEqual(normalizeDeck({ title: 42, slides: 'nope' }), { title: '', slides: [] })
  assert.deepEqual(normalizeDeck({ slides: [{ id: 'a' }, null, 'x'] }).slides.length, 1)
  assert.deepEqual(normalizeDeck([]), { title: '', slides: [] })
})
