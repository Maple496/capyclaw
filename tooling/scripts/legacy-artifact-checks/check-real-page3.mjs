/**
 * 用真实 deck（复制出来的深圳城市观察）跑版面体检，看第 3 页到底报什么。
 * 只读：GET /deck，不写任何东西。
 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const BASE = 'http://127.0.0.1:39311/api/desktop/works/ppt-bridge'
const ROOT = resolve('artifacts/suites/ppt/package/node_modules/@capyclaw/ppt-workbench')
const load = (rel) => import(pathToFileURL(resolve(ROOT, rel)).href)

const { inspectDeck, formatInspect, measureElement } = await load('core/inspect.js')

const res = await fetch(`${BASE}/deck`)
const doc = await res.json()
const deck = doc.deck
console.log(`deck: ${deck.title} / ${deck.slides.length} 页`)

const page3 = deck.slides[2]
console.log('\n=== 第 3 页原始元素（id | 类型 | 盒子 | 字号 | 纯文本）===')
for (const el of page3.elements) {
  const m = measureElement(el)
  console.log(`${m.id.padEnd(16)} ${m.kind}  ${Math.round(m.box.left)},${Math.round(m.box.top)} ${Math.round(m.box.width)}x${Math.round(m.box.height)}  fs=${m.fontSize}  ${m.lines}行/需${m.need}  「${m.excerpt}」`)
}

console.log('\n=== ppt_inspect {slide:3} 会返回 ===')
console.log(formatInspect(inspectDeck(deck, { only: 2 })))

console.log('\n=== ppt_inspect（整份）===')
const whole = inspectDeck(deck)
console.log(formatInspect(whole))
console.log(`[整份 ${formatInspect(whole).length} 字符]`)
