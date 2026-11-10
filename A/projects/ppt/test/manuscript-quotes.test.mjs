import test from 'node:test'
import assert from 'node:assert/strict'
import { compileManuscript } from '../src/core/manuscript/compile.mjs'

test('字段值的外层引号被去掉：background: "#000000" 编译成真正的黑色', () => {
  const c = compileManuscript(`---
title: 引号
background: "#000000"
---
## 封面 {#p1 layout=cover}
title: 标题
kicker: "带引号的口径"
`)
  assert.equal(c.deck.slides[0].background.color, '#000000', '不能把引号带进颜色值')
  const kicker = c.deck.slides[0].elements.find((e) => String(e.id).startsWith('lt_cover_kicker_'))
  assert.match(kicker.content, /带引号的口径/)
  /* 取纯文本再断言：不能出现引号（HTML 属性里的引号不算） */
  const plain = String(kicker.content).replace(/<[^>]+>/g, '')
  assert.doesNotMatch(plain, /["'“”]/)
})

test('单引号也去掉；值中间的引号不动（只削成对的外层引号）', () => {
  const c = compileManuscript(`---
title: t
background: '#0b1020'
---
## 封面 {#p1 layout=cover}
title: 他说"你好"就走
`)
  assert.equal(c.deck.slides[0].background.color, '#0b1020')
  const title = c.deck.slides[0].elements.find((e) => String(e.id).startsWith('lt_cover_title_'))
  assert.match(title.content, /他说/)
  assert.match(title.content, /你好/)
})

test('只有一边有引号时不乱削（避免把正常文案吃掉）', () => {
  const c = compileManuscript(`---
title: t
---
## 封面 {#p1 layout=cover}
title: "半截引号
`)
  const title = c.deck.slides[0].elements.find((e) => String(e.id).startsWith('lt_cover_title_'))
  assert.match(title.content, /半截引号/, '单边引号保留原样')
})
