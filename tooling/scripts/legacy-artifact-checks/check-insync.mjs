/**
 * 用真实稿件 + 真实 deck 复现「同步判断」：
 *   修复前：expandMediaRefs 的返回值（数字）被当成 deck → 期望 deck 为空 → inSync 永远 false
 *   修复后：同 style 投影（底色 + 元素类型 + 原文，不看几何）比较
 *           → 能区分「文字改了」与「只是样式/底色改了」
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = 'layers/l3-suites/ppt/src'
const load = (rel) => import(pathToFileURL(join(SRC, rel)).href)

const { compileManuscript } = await load('core/manuscript/compile.mjs')
const { expandDeckMediaRefs } = await load('mcp/tools/domains/manuscript-media.mjs')

const HOME = join(process.env.USERPROFILE || '.', '.dsh-ppt-bridge')
const manuscript = JSON.parse(readFileSync(join(HOME, 'manuscript.json'), 'utf8'))
const deck = JSON.parse(readFileSync(join(HOME, 'state.json'), 'utf8')).deck
const BASE = '/api/desktop/works/ppt-bridge'

/* 与 routes/manuscript.mjs 一致的三个投影 */
const textOf = (e) => String(e.content ?? e.text ?? e.value ?? '')
const plainOf = (html) => String(html || '')
  .replace(/<br\s*\/?>/gi, ' ').replace(/<\/p>/gi, ' ').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim()
const styleProjection = (d) => (d?.slides || []).map((s) => [
  String(s.background?.color || ''),
  (s.elements || []).map((e) => [String(e.type || ''), textOf(e)]),
])
const plainProjection = (d) => (d?.slides || []).map((s) => (s.elements || []).map((e) => plainOf(textOf(e))))
const sameStyle = (a, b) => JSON.stringify(styleProjection(a)) === JSON.stringify(styleProjection(b))
const sameText = (a, b) => JSON.stringify(plainProjection(a)) === JSON.stringify(plainProjection(b))

const compiled = compileManuscript(manuscript.src)
const expect = expandDeckMediaRefs(compiled.deck, BASE)
console.log(`稿件 ${manuscript.src.length} 字 → ${compiled.deck.slides.length} 页；deck ${deck.slides.length} 页`)
console.log(`\ninSync（style 投影）= ${sameStyle(expect, deck)}`)
console.log(`纯文字相同？        = ${sameText(expect, deck)}`)

if (!sameStyle(expect, deck)) {
  const a = styleProjection(expect)
  const b = styleProjection(deck)
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (JSON.stringify(a[i]) === JSON.stringify(b[i])) continue
    console.log(`\n第 ${i + 1} 页差异：底色 稿件=${(a[i] || [])[0]} / 画布=${(b[i] || [])[0]}`)
    const ea = (a[i] || [])[1] || []
    const eb = (b[i] || [])[1] || []
    for (let k = 0; k < Math.max(ea.length, eb.length); k += 1) {
      if (JSON.stringify(ea[k]) === JSON.stringify(eb[k])) continue
      console.log(`  元素 ${k}: 稿件=${JSON.stringify(ea[k] || null).slice(0, 120)}`)
      console.log(`          画布=${JSON.stringify(eb[k] || null).slice(0, 120)}`)
      break
    }
    break
  }
  console.log('\n→ drift 应报：', sameText(expect, deck) ? 'style-changed（文字一样，样式/底色变了）' : 'text-changed')
}
