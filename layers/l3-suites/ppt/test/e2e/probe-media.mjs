/* 媒体引用 E2E：写稿时图片应变成 @media/<sha>（稿件）与 <base>/media/<sha>（deck），
 * 字节只在 GET /media/<sha> 时出现——读稿/改稿的文本里不能有 base64。 */
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const PORT = 39414
const BASE = `http://127.0.0.1:${PORT}/api/desktop/works/ppt-bridge`
const DIR = join(root, 'artifacts', 'tmp-media-e2e')
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })
const pngFile = join(DIR, 'dot.png')
writeFileSync(pngFile, PNG)

const relay = spawn(process.execPath, [join(root, 'artifacts', 'plugin', 'capyclaw-ppt-workbench', 'server', 'relay.mjs'), '--port', String(PORT), '--dir', DIR], { stdio: 'ignore' })
process.on('exit', () => relay.kill())
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
for (let i = 0; i < 60; i++) {
  try { await fetch(`${BASE}/ms`); break } catch { await sleep(100) }
}

const post = async (body) => (await fetch(`${BASE}/ms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()

const SRC = `---
title: 媒体引用
---
## 封面 {#p1 layout=cover}
title: 图片只留引用
subtitle: 字节不进文本
![圆点](${pngFile})

## 要点 {#p2 layout=bullets}
title: 一张图也不内联
- 第一条
`
const w = await post({ src: SRC })
console.log('write:', JSON.stringify({ ok: w.ok, wrote: w.wrote, pages: w.pages, findings: (w.findings || []).map((f) => f.kind) }))

const ms = await (await fetch(`${BASE}/ms`)).json()
const refs = [...String(ms.src).matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1])
console.log('稿件里的图片引用:', refs, '| 含 base64:', String(ms.src).includes('base64'))

const deck = await (await fetch(`${BASE}/deck`)).json()
const d = deck.deck || deck
const el = d.slides[0].elements.find((e) => e.type === 'image')
console.log('deck 元素 src:', el && el.src, '| 含 base64:', JSON.stringify(d).includes('base64'))

if (el && el.src) {
  const r = await fetch(new URL(el.src, `http://127.0.0.1:${PORT}`).href)
  const buf = Buffer.from(await r.arrayBuffer())
  console.log('GET media:', r.status, r.headers.get('content-type'), buf.length, 'bytes', '| 与原图一致:', buf.equals(PNG))
  const miss = await fetch(`${BASE}/media/${'f'.repeat(64)}`)
  console.log('GET 不存在的 sha:', miss.status)
}
relay.kill()
process.exit(0)
