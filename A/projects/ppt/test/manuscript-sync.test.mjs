/** 稿件 → deck 落地层：保住人工视觉/几何，并且只改真正变了的页。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { compileManuscript } from '../src/core/manuscript/compile.mjs'
import { deckDiffOps, slideSig } from '../src/core/manuscript/sync.mjs'

const SRC = `---
title: 落地层
---
## 封面 {#p1 layout=cover}
kicker: 测试
title: 封面标题
subtitle: 副标题

## 三条要点 {#p2 layout=bullets}
title: 三条要点
- 一
- 二
- 三

## 引用 {#p3 layout=quote}
title: 引用
quote: 引用内容
author: 作者

## 结束 {#p4 layout=end}
title: 结束
subtitle: 结束语
`

const build = (src) => compileManuscript(src).deck
const stripIds = (s) => JSON.parse(JSON.stringify(s, (k, v) => (k === 'id' ? undefined : v)))

test('删掉中间一页只发一次 remove-slide（id 漂移不算改动）', () => {
  const prev = build(SRC)
  const next = build(SRC.replace(/\n## 引用[\s\S]*?(?=\n## 结束)/, ''))
  assert.equal(next.slides.length, 3)
  const ops = deckDiffOps(prev, next)
  assert.ok(ops, '应当能算出补丁，而不是退回 load')
  assert.deepEqual(ops.map((o) => o.op), ['remove-slide'])
  assert.equal(ops[0].index, 2)
})

test('改一处文字只发一次 update-slide', () => {
  const prev = build(SRC)
  const next = build(SRC.replace('- 二\n', '- 二（改过）\n'))
  const ops = deckDiffOps(prev, next)
  assert.deepEqual(ops.map((o) => [o.op, o.index]), [['update-slide', 1]])
  assert.match(JSON.stringify(ops[0].slide), /二（改过）/)
})

test('末尾追加一页只发一次 add-slide', () => {
  const prev = build(SRC)
  const next = build(`${SRC}\n## 新的一页 {#p5 layout=bullets}\ntitle: 新的一页\n- 甲\n`)
  const ops = deckDiffOps(prev, next)
  assert.deepEqual(ops.map((o) => [o.op, o.index]), [['add-slide', 4]])
})

test('换预设（主题变了）退回 load', () => {
  const prev = build(SRC)
  const next = build(SRC.replace('---\ntitle: 落地层\n---', '---\ntitle: 落地层\npreset: tech\n---'))
  assert.equal(deckDiffOps(prev, next), null)
})

test('空 deck 没有可比对的基线', () => {
  assert.equal(deckDiffOps({ slides: [] }, build(SRC)), null)
})

/* 下面三条是「单一真源」的护栏：视觉层从稿件来，不再从旧 deck 搬。 */
test('底色写在稿件的 frontmatter 里，就整份变蓝（不再依赖画布 recolor）', () => {
  const deck = build(SRC.replace('---\ntitle: 落地层\n---', '---\ntitle: 落地层\nbackground: #14306b\naccent: #f5b301\n---'))
  for (const s of deck.slides) assert.equal(s.background.color, '#14306b')
  assert.equal(deck.theme.backgroundColor, '#14306b')
  /* 深底自动配白字，否则审计会判对比度不足 */
  const title = deck.slides[0].elements.find((e) => e.type === 'text' && /font-size: 50/.test(e.content))
  assert.match(title.content, /color:#ffffff/)
})

test('单页 background 只改那一页，且字色跟着换', () => {
  const deck = build(SRC.replace('- 二\n', '- 二\nbackground: #0f172a\n'))
  assert.equal(deck.slides[1].background.color, '#0f172a')
  assert.equal(deck.slides[0].background.color, '#ffffff')
  assert.match(deck.slides[1].elements.find((e) => /font-size: 32/.test(e.content || '')).content, /color:#ffffff/)
})

test('备注和图片也在稿件里：notes 进 slide，图片只在有图位的版式生效', () => {
  const withNotes = build(SRC.replace('- 二\n', '- 二\nnotes: 讲这里慢一点\n'))
  assert.equal(withNotes.slides[1].notes, '讲这里慢一点')
  const withImg = build(SRC.replace('- 二\n', '- 二\n![芯片](attachment:sha256-abc)\n'))
  assert.ok(withImg.slides[1].elements.some((e) => e.type === 'image' && e.src === 'attachment:sha256-abc'))
  const onQuote = build(SRC.replace('> ', '![图](x)\n> '))
  assert.ok(!onQuote.slides[2].elements.some((e) => e.type === 'image'))
})

test('删页后几何按编译结果重排（画布手动改动不再被搬过来）', () => {
  const prev = build(SRC)
  const next = build(SRC.replace(/\n## 引用[\s\S]*?(?=\n## 结束)/, ''))
  /* 仍然只删一页，不因为 id 漂移把后面每页都算成改动 */
  assert.deepEqual(deckDiffOps(prev, next).map((o) => o.op), ['remove-slide'])
  /* 编译产物里不存在「从旧 deck 借几何」的入口：位置完全由版式决定 */
  const moved = next.slides[2].elements.find((e) => e.type === 'text')
  assert.ok(moved.left > 0 && moved.left < 1000)
})

test('签名忽略 id 与几何，只看这一页由什么构成', () => {
  const deck = build(SRC)
  const a = deck.slides[1]
  const b = JSON.parse(JSON.stringify(a))
  b.id = 'lt_bullets_99'
  b.elements[0].left = 1
  b.elements[0].id = 'x'
  assert.equal(slideSig(a), slideSig(b))
  b.elements[1].content = '换了文字'
  assert.notEqual(slideSig(a), slideSig(b))
  assert.notEqual(JSON.stringify(stripIds(a)), JSON.stringify(stripIds(b)))
})

test('主题跟着稿件走：改底色只重画那一页，换预设才整份重排', () => {
  const prev = build(SRC)
  const tinted = build(SRC.replace('- 二\n', '- 二\nbackground: #0f172a\n'))
  assert.deepEqual(deckDiffOps(prev, tinted).map((o) => o.op), ['update-slide'])
  assert.equal(tinted.theme.backgroundColor, '#ffffff')
  const retheme = build(SRC.replace('---\ntitle: 落地层\n---', '---\ntitle: 落地层\nbackground: #14306b\n---'))
  assert.equal(retheme.theme.backgroundColor, '#14306b')
  assert.equal(deckDiffOps(prev, retheme), null)
})
