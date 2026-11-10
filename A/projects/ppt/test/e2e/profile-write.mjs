/* 归因：一次 9 页稿件写入的 15ms 花在哪。 */
import { compileManuscript } from '../../src/core/manuscript/compile.mjs'
import { deckDiffOps, applyPresentation, applyGeometry } from '../../src/core/manuscript/sync.mjs'
import { auditDeck } from '../../src/core/audit.js'

const SRC = `---
title: 归因
---
${Array.from({ length: 9 }, (_, i) => `## 第 ${i + 1} 页 {#p${i + 1} layout=bullets}\ntitle: 第 ${i + 1} 页\n- 甲\n- 乙\n- 丙\n`).join('\n')}`

const n = 50
const time = (label, fn) => {
  fn()
  const t0 = performance.now()
  for (let i = 0; i < n; i++) fn()
  const ms = (performance.now() - t0) / n
  console.log(label.padEnd(22), ms.toFixed(2), 'ms')
  return ms
}

let deck
time('compile', () => { deck = compileManuscript(SRC).deck })
time('audit', () => auditDeck(deck))
const empty = { title: '', slides: [] }
time('diff vs empty', () => deckDiffOps(empty, deck))
time('applyPresentation', () => applyPresentation(deck, empty))
time('applyGeometry', () => applyGeometry(deck, empty))
time('JSON stringify', () => JSON.stringify(deck))
console.log('deck bytes', Buffer.byteLength(JSON.stringify(deck)))
console.log('ops vs empty', deckDiffOps(empty, deck)?.length)
