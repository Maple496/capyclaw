/**
 * 探针：把拟人点击拆成单步计时，找出 266ms 到底花在哪。
 * 跑法：node bench/probe-pointer.mjs
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { chromium } from 'playwright'

const outDir = path.join(process.cwd(), 'bench', 'out')
fs.mkdirSync(outDir, { recursive: true })
const profile = path.join(outDir, `tmp-pointer-${Date.now()}`)

const HTML = `<!doctype html><meta charset="utf-8"><title>p</title>
<h1>t</h1><button id="btn" style="width:120px;height:40px">go</button><input id="name">`

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(HTML)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${server.address().port}/`

const ctx = await chromium.launchPersistentContext(profile, { viewport: { width: 1280, height: 800 }, channel: 'chromium', headless: true })
const page = ctx.pages()[0] || (await ctx.newPage())
await page.goto(url, { waitUntil: 'domcontentloaded' })

const loc = page.locator('#btn')
const t = async (label, fn, n = 5) => {
  const xs = []
  for (let i = 0; i < n; i += 1) {
    const s = process.hrtime.bigint()
    await fn(i)
    xs.push(Number(process.hrtime.bigint() - s) / 1e6)
  }
  xs.sort((a, b) => a - b)
  console.log(`${label.padEnd(28)} p50 ${xs[Math.floor(xs.length / 2)].toFixed(2)} ms`)
}

await t('locator.count()', () => loc.count())
await t('scrollIntoViewIfNeeded', () => loc.scrollIntoViewIfNeeded())
const box = await loc.boundingBox()
await t('boundingBox', () => loc.boundingBox())
await t('evaluate elementFromPoint', () => loc.evaluate((el, pt) => document.elementFromPoint(pt.x, pt.y) === el, { x: box.x + 20, y: box.y + 10 }))
await t('mouse.move x1', () => page.mouse.move(box.x + 20, box.y + 10))
await t('mouse.move x8 (loop)', async () => {
  for (let i = 0; i < 8; i += 1) await page.mouse.move(box.x + 10 + i, box.y + 10 + i)
})
await t('mouse.down/up', async () => { await page.mouse.down(); await page.mouse.up() })
await t('waitForTimeout(17)', () => page.waitForTimeout(17))
await t('locator.click()', () => loc.click())
await t('locator.click({force:true})', () => loc.click({ force: true }))
await t('locator.fill()', () => page.locator('#name').fill('hello'))
await t('keyboard.type("hello")', async () => { await page.locator('#name').fill(''); await page.locator('#name').focus(); await page.keyboard.type('hello') })
await t('keyboard.type + 26ms x5', async () => {
  await page.locator('#name').fill('')
  await page.locator('#name').focus()
  for (const ch of 'hello') { await page.waitForTimeout(26); await page.keyboard.type(ch) }
})
await t('mouse.wheel x1', () => page.mouse.wheel(0, 200))
await t('mouse.move steps:8 (one call)', () => page.mouse.move(box.x + 40, box.y + 30, { steps: 8 }))

const cdp = await ctx.newCDPSession(page)
await t('CDP dispatchMouseEvent x8', async () => {
  for (let i = 0; i < 8; i += 1) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + 10 + i, y: box.y + 10 + i, button: 'none', clickCount: 0 })
  }
})
await t('CDP dispatchMouseEvent x1', () => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + 30, y: box.y + 20, button: 'none', clickCount: 0 }))
await t('CDP mousePressed+Released', async () => {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x + 30, y: box.y + 20, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x + 30, y: box.y + 20, button: 'left', clickCount: 1 })
})
await t('CDP insertText', () => cdp.send('Input.insertText', { text: 'hello' }))

await ctx.close()
server.close()
