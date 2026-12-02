/**
 * 用真实 deck 离线导出 PPTX（只读 state.json，不碰桥）。
 * 目的：拿到一个能被 LibreOffice 渲染成图片的文件，从而「看见」某一页。
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const HOME = join(process.env.USERPROFILE || '.', '.dsh-ppt-bridge')
const ROOT = resolve('artifacts/suites/ppt/package/node_modules/@capyclaw/ppt-workbench')
const load = (rel) => import(pathToFileURL(resolve(ROOT, rel)).href)

const state = JSON.parse(readFileSync(join(HOME, 'state.json'), 'utf8'))
const deck = state.deck
if (!deck || !Array.isArray(deck.slides) || !deck.slides.length) throw new Error('state.json 里没有 deck')
console.log(`deck: ${deck.title} / ${deck.slides.length} 页`)

const outDir = resolve(process.argv[2] || join(process.env.TEMP || '.', 'ppt-render'))
mkdirSync(outDir, { recursive: true })

const { renderDeckToPptx } = await load('server/tools/domains/pptx-export.mjs')
const result = await renderDeckToPptx(deck, {})
const name = 'deck.pptx'
const file = join(outDir, name)
const data = result.buffer || result.data || result
if (typeof data === 'string') writeFileSync(file, Buffer.from(data, 'base64'))
else if (Buffer.isBuffer(data)) writeFileSync(file, data)
else if (data instanceof Uint8Array) writeFileSync(file, Buffer.from(data))
else throw new Error('未拿到 pptx 字节：' + Object.keys(result || {}).join(','))
console.log('写出:', file, readFileSync(file).length, 'bytes')
console.log('降级/统计:', JSON.stringify(result.stats || {}).slice(0, 400))
const missing = (deck.slides || []).flatMap((s, i) => (s.elements || [])
  .filter((e) => e.type === 'image' && !e.src)
  .map(() => i + 1))
if (missing.length) console.log('缺图页:', missing.join(','))
