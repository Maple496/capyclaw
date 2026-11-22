import { test } from 'node:test'
import assert from 'node:assert/strict'

import { EMPTY_DECK, EMPTY_DOC } from '../src/server/store/doc.mjs'

test('新建稿子的 state 里就带 deck 键：缺键会让编辑器保留自带示例页', () => {
  const doc = EMPTY_DOC()
  assert.ok(doc.deck, 'deck 必须存在（哪怕是空的）')
  assert.deepEqual(doc.deck, { title: '', slides: [] })
  assert.equal(doc.title, '')
  assert.equal(doc.seq, 0)
})

test('空 deck 每次都是独立对象，别让两个会话共享同一份数组', () => {
  const a = EMPTY_DOC()
  const b = EMPTY_DOC()
  assert.notEqual(a.deck, b.deck)
  assert.notEqual(a.deck.slides, b.deck.slides)
  assert.notEqual(EMPTY_DECK().slides, EMPTY_DECK().slides)
})
