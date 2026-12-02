import test from 'node:test'
import assert from 'node:assert/strict'
import {
  driftHint, plainOf, plainProjection, sameStyle, sameText, styleProjection,
} from '../src/core/manuscript/compare.mjs'

const slide = (bg, elements) => ({ id: `s-${bg}`, background: { type: 'solid', color: bg }, elements })
const text = (id, html, box = {}) => ({ type: 'text', id, content: html, ...box })
const img = (id, src) => ({ type: 'image', id, src })

test('纯文字提取：去标签、解实体、压空白（样式不算文字）', () => {
  assert.equal(plainOf('<p style="font-size: 20px">甲 &amp; 乙</p>'), '甲 & 乙')
  assert.equal(plainOf('<p>a<br>b</p>'), 'a b')
  assert.equal(
    plainOf('<p style="color:#ffffff">同一句话</p>'),
    plainOf('<p style="color:#1f2d3d">同一句话</p>'),
    '同一句话只是颜色不同，纯文字必须相等',
  )
})

test('同步判断不看几何：编辑器重排文字框高度不算不同步', () => {
  const before = { slides: [slide('#ffffff', [text('t', '<p style="font-size: 32px">标题</p>', { left: 60, top: 46, width: 880, height: 70 })])] }
  const after = { slides: [slide('#ffffff', [text('t', '<p style="font-size: 32px">标题</p>', { left: 60, top: 46, width: 880, height: 47 })])] }
  assert.equal(sameStyle(before, after), true)
})

test('同步判断看底色：画布上手改底色 → 不同步，原因是 style-changed', () => {
  const manuscript = { slides: [slide('#ffffff', [text('t', '<p style="color:#1f2d3d">深圳</p>')])] }
  const canvas = { slides: [slide('#000000', [text('t', '<p style="color:#ffffff">深圳</p>')])] }
  assert.equal(sameStyle(manuscript, canvas), false, '底色/字色变了必须报不同步（下次写稿会被打回）')
  assert.equal(sameText(manuscript, canvas), true, '文字本身没变')
  const hint = driftHint(manuscript, canvas)
  assert.equal(hint.reason, 'style-changed')
  assert.equal(hint.expectedBackground, '#ffffff')
  assert.equal(hint.actualBackground, '#000000')
})

test('底色一样但字色不同：style-changed 要指出是哪个元素、哪两个颜色', () => {
  const a = { slides: [slide('#000000', [text('k', '<p style="color:#326dec">深圳</p>')])] }
  const b = { slides: [slide('#000000', [text('k', '<p style="color:#2563eb">深圳</p>')])] }
  const hint = driftHint(a, b)
  assert.equal(hint.reason, 'style-changed')
  assert.equal(hint.expectedBackground, hint.actualBackground, '底色相同')
  assert.equal(hint.element, 0)
  assert.equal(hint.expectedColor, '#326dec')
  assert.equal(hint.actualColor, '#2563eb')
})

test('元素数量不同也要说清楚（不是「文字不一致」）', () => {
  const a = { slides: [slide('#ffffff', [text('t', '<p>同</p>')])] }
  const b = { slides: [slide('#ffffff', [text('t', '<p>同</p>'), img('i', '/media/x')])] }
  const hint = driftHint(a, b)
  assert.equal(hint.reason, 'style-changed')
  assert.deepEqual(hint.elements, { expected: 1, actual: 2 })
})

test('文字真变了 → text-changed，并给出两边那句话', () => {
  const a = { slides: [slide('#ffffff', [text('t', '<p>旧的标题</p>')])] }
  const b = { slides: [slide('#ffffff', [text('t', '<p>新的标题</p>')])] }
  const hint = driftHint(a, b)
  assert.equal(hint.reason, 'text-changed')
  assert.equal(hint.slideIndex, 0)
  assert.equal(hint.expectedText, '旧的标题')
  assert.equal(hint.actualText, '新的标题')
})

test('页数不同 → slide-count，期望/实际都是页数（不是 0）', () => {
  const a = { slides: [slide('#ffffff', []), slide('#ffffff', [])] }
  const b = { slides: [slide('#ffffff', [])] }
  const hint = driftHint(a, b)
  assert.deepEqual(hint, { reason: 'slide-count', expected: 2, actual: 1 })
})

test('完全一致 → 没有漂移可解释', () => {
  const a = { slides: [slide('#ffffff', [text('t', '<p>同</p>'), img('i', '/media/abc')])] }
  assert.equal(driftHint(a, structuredClone(a)).reason, 'unknown')
  assert.equal(sameStyle(a, structuredClone(a)), true)
})

test('投影只看内容：deck 上的临时字段（id/rotate/fixedRatio）不影响判断', () => {
  const a = { slides: [slide('#ffffff', [{ type: 'text', id: 'x', content: '<p>同</p>' }])] }
  const b = { slides: [slide('#ffffff', [{ type: 'text', id: 'y', content: '<p>同</p>', rotate: 3, fixedRatio: true }])] }
  assert.equal(sameStyle(a, b), true)
  assert.deepEqual(plainProjection(a), [['同']])
  assert.deepEqual(styleProjection(a)[0][1], [['text', '<p>同</p>']])
})
