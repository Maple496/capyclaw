/**
 * 用用户真实 manuscript.json 做「只编译、不写盘」验证：
 * 版式改完之后，stat 页的长数字应该自己缩到一个能放下的字号。
 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const HOME = resolve(process.env.TEMP || '.', 'ppt-verify-copy')
const ROOT = resolve('artifacts/suites/ppt/package/node_modules/@capyclaw/ppt-workbench')
const load = (rel) => import(pathToFileURL(resolve(ROOT, rel)).href)

const { compileManuscript } = await load('core/manuscript/compile.mjs')
const { inspectDeck, formatInspect } = await load('core/inspect.js')

const state = JSON.parse(readFileSync(resolve(HOME, 'manuscript.json'), 'utf8'))
const compiled = compileManuscript(state.src)
console.log(`稿件 ${state.src.length} 字 → ${compiled.deck.slides.length} 页，findings ${compiled.findings.length}`)

const report = inspectDeck(compiled.deck)
console.log(formatInspect(report))

const stat = compiled.deck.slides.filter((s) => String(s.id).startsWith('lt_stat_'))
for (const slide of stat) {
  const values = slide.elements.filter((e) => /^lt_st_val_/.test(e.id)).map((e) => ({
    id: e.id,
    size: /font-size:\s*(\d+)px/.exec(e.content)[1],
    text: e.content.replace(/<[^>]+>/g, ''),
    height: e.height,
  }))
  console.log(slide.id, JSON.stringify(values))
}
