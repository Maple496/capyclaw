import test from 'node:test'
import assert from 'node:assert/strict'
import { compileManuscript } from '../src/core/manuscript/compile.mjs'
import { auditDeck } from '../src/core/audit.js'
import { contrastRatio, parseColor, relativeLuminance } from '../src/core/color.js'

/* 背景 × 预设 矩阵：一次成稿就必须全部可读、审计 0 issue。
   这条测试存在的理由：'background: black' 当年因为英文色名不解析，
   编译出的是黑底深字（视觉不可读），而审计用同一套解析器，反而 pass ——
   所以这里不看审计结论，同时直接量每页标题对它自己背景的对比度。 */

const BODY = `## 封面 {#p1 layout=cover}
title: 标题验收
kicker: 矩阵回归
subtitle: 一句话结论
foot: 2026-11-10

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

## 表格 {#p4 layout=table}
| 周 | 交付物 |
| W1 | 需求 |
| W2 | 灰度 |

## 结构 {#p5 layout=bullets}
- 一
- 二`

const PRESETS = ['clean', 'business', 'warm', 'tech']
const BACKGROUNDS = ['(none)', 'black', '#000000', 'white', '#0b1020', 'navy', '#fbf7f0', '白色']

const front = (preset, bg) =>
  `---\ntitle: t\npreset: ${preset}\n${bg === '(none)' ? '' : `background: ${bg}\n`}---\n\n`

const elements = (deck) => deck.slides.flatMap((s) => s.elements || [])
const fillOf = (el) => (typeof el.fill === 'string' ? el.fill : null)

test('预设 × 背景：28 种组合全部审计 0 issue', () => {
  const failures = []
  for (const preset of PRESETS) {
    for (const bg of BACKGROUNDS) {
      const { deck } = compileManuscript(front(preset, bg) + BODY)
      const audit = auditDeck(deck)
      if (!audit.pass || (audit.issues || []).length) {
        failures.push(
          `${preset}/${bg}: pass=${audit.pass} score=${audit.score}\n   ` +
            (audit.issues || []).map((i) => `${i.page}:${i.element} ${i.message}`).join('\n   '),
        )
      }
    }
  }
  assert.deepEqual(failures, [], `这些组合有问题：\n${failures.join('\n')}`)
})

test('预设 × 背景：每页标题与它实际压着的底色对比度 ≥ 4.5:1', () => {
  const failures = []
  for (const preset of PRESETS) {
    for (const bg of BACKGROUNDS) {
      const { deck } = compileManuscript(front(preset, bg) + BODY)
      for (const slide of deck.slides) {
        /* 标题压的是卡片就量卡片，否则量幻灯片背景 */
        const cards = (slide.elements || []).filter((e) => /_card/.test(e.id) && fillOf(e))
        const pageBg = typeof slide.background === 'string'
          ? slide.background
          : slide.background?.color || '#ffffff'
        for (const el of slide.elements || []) {
          const isText = /_(title|h|val|kicker|num|q)_/.test(el.id) || /^(lt_)?(cover|sec|st|two|bullets)_/.test(el.id)
          if (!isText || !el.defaultColor) continue
          const under = cards.find((c) => {
            const overlapX = el.left < c.left + c.width && c.left < el.left + el.width
            const overlapY = el.top < c.top + c.height && c.top < el.top + el.height
            return overlapX && overlapY
          })
          const target = under ? fillOf(under) : pageBg
          const fg = parseColor(el.defaultColor)
          const bgc = parseColor(target)
          if (!fg || !bgc) {
            failures.push(`${preset}/${bg} ${el.id}: 解析失败 fg=${el.defaultColor} bg=${target}`)
            continue
          }
          const r = contrastRatio(fg, bgc)
          if (r < 4.5) {
            failures.push(
              `${preset}/${bg} ${el.id}: ${el.defaultColor} on ${target} = ${r.toFixed(2)}:1`,
            )
          }
        }
      }
    }
  }
  assert.deepEqual(failures, [], `可读性不足：\n${failures.join('\n')}`)
})

test('英文色名与 hex 等价：black 与 #000000 编译出同一套配色', () => {
  const pick = (deck) => {
    const els = elements(deck)
    const one = (re) => els.find((e) => re.test(e.id)) || {}
    return {
      title: one(/lt_cover_title/).defaultColor,
      card: fillOf(one(/lt_st_card/)),
      accent: one(/lt_cover_kicker/).defaultColor,
    }
  }
  const named = pick(compileManuscript(front('clean', 'black') + BODY).deck)
  const hex = pick(compileManuscript(front('clean', '#000000') + BODY).deck)
  assert.deepEqual(named, hex)
  assert.equal(relativeLuminance('black'), 0)
})
