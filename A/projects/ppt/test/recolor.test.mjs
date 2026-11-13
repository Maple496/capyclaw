import test from 'node:test'
import assert from 'node:assert/strict'
import { applyOp, createOpDispatcher } from '../src/core/ops.js'
import { auditDeck } from '../src/core/audit.js'
import { contrastRatio, parseColor } from '../src/core/color.js'

/** 最小 deck 适配器：够 recolor op 用（getSlides/updateSlide + 视口）。 */
function fakeApp(deck) {
  return {
    viewportSize: 1000,
    viewportRatio: 0.5625,
    getSlides: () => deck.slides,
    updateSlide(i, slide) { deck.slides[i] = slide; return true },
  }
}

/** stat 版式的一页：三张卡片 + 卡片上的数字/标签 + 一条装饰色条。 */
function statDeck() {
  return {
    title: 't',
    slides: [{
      id: 'lt_stat_0',
      background: { type: 'solid', color: '#0b1020' },
      elements: [
        { type: 'shape', id: 'card', left: 60, top: 150, width: 277, height: 260, fill: '#1b2740' },
        { type: 'text', id: 'val', left: 60, top: 190, width: 277, height: 110, content: '<p style="font-size: 54px; color: #ffffff">1798.95万</p>' },
        { type: 'text', id: 'lab', left: 60, top: 310, width: 277, height: 60, content: '<p style="font-size: 16px; color: #c9d3e0">常住人口</p>' },
        { type: 'shape', id: 'bar', left: 60, top: 46, width: 90, height: 4, fill: '#22d3ee' },
      ],
    }],
  }
}

test('换浅底：卡片用表面色（不是文字色），文字与卡片对比度够', () => {
  const deck = statDeck()
  const app = fakeApp(deck)
  applyOp(app, { op: 'recolor', background: '#ffffff' })

  const els = deck.slides[0].elements
  const card = els.find((e) => e.id === 'card')
  const val = els.find((e) => e.id === 'val')
  const bar = els.find((e) => e.id === 'bar')

  assert.equal(deck.slides[0].background.color, '#ffffff')
  assert.notEqual(card.fill, '#ffffff'.toUpperCase() === card.fill ? '#000' : '#1f2d3d',
    '卡片不能刷成文字色（否则数字叠在同色卡片上看不见）')
  assert.equal(card.fill, '#f3f4f6', '浅底 → 浅灰表面色')

  const textColor = /color:\s*([^;"']+)/.exec(val.content)[1].trim()
  assert.equal(textColor, '#1f2d3d', '浅底 → 深字（contrastColor）')
  assert.ok(contrastRatio(parseColor(textColor), parseColor(card.fill)) >= 4.5,
    `数字与卡片对比度应 ≥4.5:1，实际 ${contrastRatio(parseColor(textColor), parseColor(card.fill))}`)

  /* 装饰色条跟着文字色走（保持强调感），不受表面色影响 */
  assert.equal(bar.fill, textColor)
})

test('换深底：卡片用深表面色、文字变白，审计仍 pass', () => {
  const deck = statDeck()
  deck.slides[0].background = { type: 'solid', color: '#ffffff' }
  deck.slides[0].elements[0].fill = '#f3f4f6'
  const app = fakeApp(deck)
  applyOp(app, { op: 'recolor', background: '#0f2740' })

  const els = deck.slides[0].elements
  const card = els.find((e) => e.id === 'card')
  assert.equal(card.fill, '#1b2740', '深底 → 深表面色')
  const textColor = /color:\s*([^;"']+)/.exec(els.find((e) => e.id === 'val').content)[1].trim()
  assert.equal(textColor, '#ffffff')

  const audit = auditDeck(deck)
  const contrastIssues = audit.issues.filter((i) => i.code === 'contrast')
  assert.deepEqual(contrastIssues, [], `不该有对比度问题：${JSON.stringify(contrastIssues)}`)
})

test('显式 shapes：装饰形状照办；卡片压不住字色时退回表面色', () => {
  const deck = statDeck()
  const app = fakeApp(deck)
  applyOp(app, { op: 'recolor', background: '#ffffff', shapes: '#ff0000' })
  const els = deck.slides[0].elements
  assert.equal(els.find((e) => e.id === 'bar').fill, '#ff0000', '装饰形状按调用方要求')
  /* 卡片是文字的背景：#1f2d3d 压在 #ff0000 上只有 2.8:1，刷上去审计必拦 */
  assert.equal(els.find((e) => e.id === 'card').fill, '#f3f4f6', '压不住字色 → 退回表面色')

  const audit = auditDeck(deck)
  assert.deepEqual(audit.issues.filter((i) => i.code === 'contrast'), [], '不该留下对比度问题')
})

test('显式 shapes：卡片上压得住字色时照办（不夺走调用方的意图）', () => {
  const deck = statDeck()
  const app = fakeApp(deck)
  applyOp(app, { op: 'recolor', background: '#ffffff', shapes: '#fde68a' })
  const els = deck.slides[0].elements
  assert.equal(els.find((e) => e.id === 'card').fill, '#fde68a', '可读的卡片色原样保留')
  assert.equal(els.find((e) => e.id === 'bar').fill, '#fde68a')
})

test('shapes:null：不动装饰形状，但文字的背景（卡片）仍要跟着背景明暗走', () => {
  const deck = statDeck()
  const app = fakeApp(deck)
  applyOp(app, { op: 'recolor', background: '#ffffff', shapes: null })
  const els = deck.slides[0].elements
  /* 卡片是「文字的背景」而不是装饰：换浅底后必须换成浅表面色，否则白底上一块深卡很奇怪 */
  assert.equal(els.find((e) => e.id === 'card').fill, '#f3f4f6')
  /* 装饰（色条）按 shapes:null 的约定保持原样 */
  assert.equal(els.find((e) => e.id === 'bar').fill, '#22d3ee', '装饰保持原色')
})
