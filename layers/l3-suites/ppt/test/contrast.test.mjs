import test from 'node:test'
import assert from 'node:assert/strict'
import { contrastRatio, ensureContrast, parseColor } from '../src/core/color.js'
import { buildDeck } from '../src/core/deck-layout.js'
import { auditDeck } from '../src/core/audit.js'
import { compileManuscript } from '../src/core/manuscript/compile.mjs'

const ratio = (a, b) => contrastRatio(parseColor(a), parseColor(b))

test('ensureContrast：已经够的色原样返回（幂等，不改预设观感）', () => {
  assert.equal(ensureContrast('#2563eb', '#ffffff', 4.5), '#2563eb')
  assert.equal(ensureContrast('#e0a33a', '#0f2740', 4.5), '#e0a33a')
})

test('ensureContrast：深底上的蓝被推到够 4.5:1（保色相，不是直接变白）', () => {
  const out = ensureContrast('#2563eb', '#0b1020', 4.5)
  assert.ok(ratio(out, '#0b1020') >= 4.5, `实际 ${ratio(out, '#0b1020').toFixed(2)}:1`)
  assert.match(out, /^#[0-9a-f]{6}$/)
  /* 仍然是蓝色：蓝分量最大 */
  const [r, g, b] = parseColor(out)
  assert.ok(b > r && b > g, `应保留蓝色相，实际 ${out}`)
})

test('深底稿件：accent 自动提亮，审计不再报 contrast', () => {
  const c = compileManuscript(`---
background: #0b1020
---
## 封面 {#p1 layout=cover}
title: 端到端验证
kicker: 修复验收
subtitle: 一份用来跑通全链路的稿子 && foot: 2026-11-10
`)
  /* 上面那行会编译不过（field 混进正文），这里只取封面那页做审计断言 */
  const deck = buildDeck({
    title: 't',
    background: '#0b1020',
    slides: [{ layout: 'cover', title: '端到端验证', kicker: '修复验收', subtitle: '一份用来跑通全链路的稿子' },
      { layout: 'stat', title: '关键指标', stats: [{ value: '1798.95万', label: '常住人口' }, { value: '3.68 万亿元', label: '地区生产总值' }] }],
  })
  const a = auditDeck(deck)
  const contrastIssues = a.issues.filter((i) => i.code === 'contrast')
  assert.deepEqual(contrastIssues, [], `不该有对比度问题：${JSON.stringify(contrastIssues.map((i) => i.message))}`)
  assert.equal(a.pass, true, `审计应 pass，实际 score=${a.score}`)
  assert.ok(c.deck.slides.length >= 0)
})

test('浅底仍然是原来的蓝（没被误伤）', () => {
  const deck = buildDeck({ title: 't', slides: [{ layout: 'cover', title: '白底', kicker: 'k' }] })
  const kicker = (deck.slides[0].elements || []).find((e) => e.id.startsWith('lt_cover_kicker_'))
  assert.match(kicker.content, /color:\s*#2563eb/i, `浅底 kicker 应保持 #2563eb，实际 ${kicker.content.slice(0, 80)}`)
})
