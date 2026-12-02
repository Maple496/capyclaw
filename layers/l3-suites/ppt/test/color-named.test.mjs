/**
 * 英文 CSS 色名回归（2026-11-14）。
 *
 * 事故：用户写 `background: black` 换底色，颜色全部算错——parseColor 只认
 * #rgb/#rrggbb/rgb()，具名色一律 null，于是 luminance('black') 被当成白底：
 * 黑底上留深蓝标题、浅灰卡片，ensureContrast 变成空操作，审计先瞎后拦，
 * 一次改色被拖成 22 次元素修补 + 11 张截图。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { contrastColor, ensureContrast, parseColor, relativeLuminance, resolveColor } from '../src/core/color.js'
import { compileManuscript } from '../src/core/manuscript/compile.mjs'
import { auditDeck } from '../src/core/audit.js'

test('parseColor 认英文 CSS 色名（大小写不敏感）', () => {
  assert.deepEqual(parseColor('black'), [0, 0, 0])
  assert.deepEqual(parseColor('white'), [255, 255, 255])
  assert.deepEqual(parseColor('navy'), [0, 0, 128])
  assert.deepEqual(parseColor('Grey'), [128, 128, 128])
  assert.deepEqual(parseColor('whitesmoke'), [245, 245, 245])
  /* 不认识的串仍然返回 null（不能被兜底逻辑吞掉） */
  assert.equal(parseColor('transparent'), null)
  assert.equal(parseColor('随便写的'), null)
})

test('resolveColor 先把具名色翻成 hex，中文色名不受影响', () => {
  assert.equal(resolveColor('black'), '#000000')
  assert.equal(resolveColor('White'), '#ffffff')
  assert.equal(resolveColor('黑色'), '#000000')
  assert.equal(resolveColor('我的深蓝'), '#1e3a8a', '中文仍是子串最长匹配')
  assert.equal(resolveColor('transparent'), 'transparent', '未知值原样透传')
})

test('具名色的亮度/对比色不再是「按白底算」', () => {
  assert.equal(relativeLuminance('black'), 0)
  assert.equal(contrastColor('black'), '#ffffff')
  assert.equal(contrastColor('white'), '#1f2d3d')
  const out = ensureContrast('#2563eb', 'black', 4.5)
  assert.match(out, /^#[0-9a-f]{6}$/)
  assert.ok(relativeLuminance(out) > relativeLuminance('#2563eb'), '深底上的蓝应该被提亮')
})

test('background: black 一次编译成型：白字 + 深表面卡 + 审计 pass', () => {
  const r = compileManuscript(`---
title: t
preset: clean
background: black
---

## 封面 {#p1 layout=cover}
kicker: 测试栏目
subtitle: 一句话结论

## 数字 {#p2 layout=stat}
| 18% | 留存 |
| 137 | 需求 |

## 两栏 {#p3 layout=two}
### 左栏
- a
- b
### 右栏
- c
- d
`)
  const els = r.deck.slides.flatMap((s) => s.elements || [])
  const title = els.find((e) => /cover_title/.test(e.id))
  const card = els.find((e) => /_card_/.test(e.id))
  const head = els.find((e) => /_h_/.test(e.id))

  assert.equal(title.defaultColor, '#ffffff', '黑底必须配白字')
  assert.equal(card.fill, '#1b2740', '黑底卡片用深表面色')
  assert.ok(parseColor(head.defaultColor), '强调色要落成可解析的 hex')

  const audit = auditDeck(r.deck)
  assert.deepEqual(audit.issues.filter((i) => i.code === 'contrast'), [],
    `不该有对比度问题：${JSON.stringify(audit.issues)}`)
})

test('background: white 盖掉深色预设时同样一次成型', () => {
  const r = compileManuscript(`---
title: t
preset: tech
background: white
---

## 封面 {#p1 layout=cover}
kicker: 测试栏目
subtitle: 一句话结论
`)
  const title = r.deck.slides[0].elements.find((e) => /cover_title/.test(e.id))
  assert.equal(title.defaultColor, '#1f2d3d', '白底必须配深字')
  assert.deepEqual(auditDeck(r.deck).issues.filter((i) => i.code === 'contrast'), [])
})
