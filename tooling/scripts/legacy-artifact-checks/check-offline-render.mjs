/** 直接调用离线渲染模块（不经过 MCP）：用真实 deck 出 PNG。 */
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { renderDeckToPngs } from '../../layers/l3-suites/ppt/src/mcp/tools/domains/offline-render.mjs'

const HOME = join(process.env.USERPROFILE || '.', '.dsh-ppt-bridge')
const state = JSON.parse(readFileSync(join(HOME, 'state.json'), 'utf8'))
const deck = state.deck
const pages = (process.argv[2] || '1').split(',').map((n) => Number(n) - 1)

console.log(`deck: ${deck.title} / ${deck.slides.length} 页 · 渲染第 ${pages.map((n) => n + 1).join(',')} 页`)
const out = await renderDeckToPngs(deck, {
  indices: pages,
  width: Number(process.argv[3] || 1600),
  baseUrl: 'http://127.0.0.1:9/api/desktop/works/ppt-bridge',
})
console.log('engine:', out.engine, '· warnings:', out.warnings.join(' | ') || '无')
for (const f of out.files) console.log(`page ${f.index + 1}: ${f.file} (${statSync(f.file).size} bytes)`)
console.log('dir:', out.dir)
