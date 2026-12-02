/**
 * 一次性探针：把一次 click 拆成 Playwright 的各个环节，看还有多少可省。
 */
import http from 'node:http'
import { chromium } from 'playwright'

const HTML = `<!doctype html><html><body>
<h1>click probe</h1>
<button id="btn" onclick="this.textContent='done'">press me</button>
<input id="name" />
</body></html>`

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(HTML)
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const url = `http://127.0.0.1:${server.address().port}/`

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()
await page.goto(url, { waitUntil: 'domcontentloaded' })

const N = 25
async function time(label, fn) {
  const samples = []
  for (let i = 0; i < N; i += 1) {
    const t0 = performance.now()
    await fn()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  console.log(`${label.padEnd(34)} p50 ${samples[Math.floor(N / 2)].toFixed(2).padStart(6)}  p95 ${samples[Math.floor(N * 0.95)].toFixed(2).padStart(6)}`)
}

await time('locator.count()', () => page.locator('#btn').count())
await time('locator.click()', () => page.locator('#btn').click())
await time('locator.click(force)', () => page.locator('#btn').click({ force: true }))
await time('evaluate bbox', () => page.evaluate(() => { const r = document.getElementById('btn').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } }))
await time('mouse.click(bbox)', async () => {
  const box = await page.evaluate(() => { const r = document.getElementById('btn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })
  await page.mouse.click(box.x, box.y)
})
await time('evaluate rAF+timeout0', () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0)))))
await time('evaluate setTimeout0', () => page.evaluate(() => new Promise((done) => setTimeout(done, 0))))
await time('evaluate readyState', () => page.evaluate(() => document.readyState))
await time('locator.fill()', () => page.locator('#name').fill('abc'))

await browser.close()
server.close()
