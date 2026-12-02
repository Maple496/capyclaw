/**
 * 一次性探针：量「回传体积/形状」本身花多少钱。
 * 目的：判断快照慢在页内计算、CDP 传输、还是 JSON/结构化克隆。
 */
import http from 'node:http'
import { chromium } from 'playwright'

const HEAVY = `<!doctype html><html><body>${Array.from({ length: 6 }, (_, s) => `<section><h2>section ${s}</h2>${Array.from({ length: 100 }, (_, i) => `<button aria-label="btn ${s}-${i}">btn ${s}-${i}</button>`).join('')}</section>`).join('')}</body></html>`

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(HEAVY)
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const url = `http://127.0.0.1:${server.address().port}/heavy`

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(300)

const N = 20
async function time(fn) {
  const samples = []
  let last
  for (let i = 0; i < N; i += 1) {
    const t0 = performance.now()
    last = await fn()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return { p50: +samples[Math.floor(N / 2)].toFixed(2), bytes: typeof last === 'string' ? last.length : JSON.stringify(last).length }
}

const objects = await time(() => page.evaluate(() => Array.from({ length: 907 }, (_, i) => ({
  ref: `e${i}`, role: 'button', name: `btn ${i}`, css: `body > section:nth-of-type(${Math.ceil(i / 100)}) > button:nth-of-type(${i % 100})`,
}))))

const packed = await time(() => page.evaluate(() => Array.from({ length: 907 }, (_, i) => [
  `e${i}`, 'button', `btn ${i}`, `body > section:nth-of-type(${Math.ceil(i / 100)}) > button:nth-of-type(${i % 100})`,
].join('\u0001')).join('\u0002')))

const tuples = await time(() => page.evaluate(() => Array.from({ length: 907 }, (_, i) => [
  `e${i}`, 'button', `btn ${i}`, `body > section:nth-of-type(${Math.ceil(i / 100)}) > button:nth-of-type(${i % 100})`,
])))

const bigString = await time(() => page.evaluate(() => 'x'.repeat(60000)))

console.log(JSON.stringify({ objects, tuples, packed, bigString }, null, 2))
await browser.close()
server.close()
