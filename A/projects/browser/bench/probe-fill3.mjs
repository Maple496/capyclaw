/**
 * fill 路径分段计时：确认「拟人填表」的钱到底花在哪一段。
 * 跑法：node bench/probe-fill3.mjs
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { createBrowserEngine } from '../src/mcp/engine.mjs'
import { openInput } from '../src/mcp/input.mjs'

const FORM = `<!doctype html><meta charset="utf-8"><title>Form</title>
<h1>Form</h1><form>${Array.from({ length: 6 }, (_, i) => `<label>Field ${i}<input name="f${i}" placeholder="f${i}"></label>`).join('')}</form>`

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(FORM)
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const base = `http://127.0.0.1:${server.address().port}/`

const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-fill3-'))
const engine = await createBrowserEngine({
  hostDir,
  config: { headless: true, humanize: true, humanizeProfile: 'fast', stealth: false, restoreTabs: false, reapOrphans: false },
})
await engine.navigate({ url: base })
const snap = await engine.snapshot()
const fieldRefs = [...snap.text.matchAll(/textbox[^\n]*\[ref=(e\d+)\]/g)].map((m) => m[1])
if (!fieldRefs.length) {
  console.log(snap.text.split('\n').slice(0, 20).join('\n'))
  throw new Error('快照里没找到 textbox')
}

const rows = []
for (const ref of fieldRefs.slice(0, 5)) {
  const t0 = performance.now()
  await engine.fill({ ref, text: 'hello world' })
  rows.push(+(performance.now() - t0).toFixed(2))
}
rows.shift()
rows.sort((a, b) => a - b)
console.log(`engine.fill(11 chars, fast) p50=${rows[Math.floor(rows.length / 2)]}  样本=${rows.join('/')}`)

/* 直接对同一类页面用裸 Playwright 分段 */
const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()
await page.goto(base)
const locator = page.locator('input[name=f0]')
const t = async (label, fn) => {
  const t0 = performance.now()
  const out = await fn()
  console.log(`${label.padEnd(28)} ${(performance.now() - t0).toFixed(2)} ms`)
  return out
}
await t('openInput(首次，建 CDP 会话)', () => openInput(page))
const input = await openInput(page)
await t('openInput(命中缓存)', () => openInput(page))
await t('locator.fill("")', () => locator.fill(''))
await t('locator.focus()', () => locator.focus())
await t('page.keyboard.type(11 chars)', () => page.keyboard.type('hello world'))
await t('input.type(11 chars) via cdp', () => input.type('hello world'))

await browser.close()
await engine.close()
server.close()
fs.rmSync(hostDir, { recursive: true, force: true })
