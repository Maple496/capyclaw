/* fill 环节拆解：确认拟人输入的钱到底花在哪一步。
   跑法: node bench/probe-fill.mjs
   期望：输入本身 ~20-60ms；若远超，问题在 settle/observe 或多余的等待。 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const hostDir = path.join('bench', 'tmp', 'fill-probe')
fs.rmSync(hostDir, { recursive: true, force: true })

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><html><head><title>F</title></head><body><h1>Fill</h1><input id="name" placeholder="name"><textarea id="ta"></textarea></body></html>')
})
await new Promise((done) => server.listen(8933, '127.0.0.1', done))

const engine = await createBrowserEngine({
  hostDir,
  config: { headless: true, channel: 'chromium', restoreTabs: false, reapOrphans: false, allowEvaluate: true },
})

await engine.navigate({ url: 'http://127.0.0.1:8933/' })
const snap = await engine.snapshot()
const match = /textbox "name"[^\[]*\[ref=([^\]]+)\]/.exec(snap.text || '')
const ref = match ? match[1] : ''
console.log('ref', ref, 'humanize', engine.status().humanize)

for (let i = 0; i < 4; i += 1) {
  const t0 = Date.now()
  const out = await engine.fill({ ref, text: 'hello world' })
  console.log(`fill #${i + 1}`, Date.now() - t0, 'ms', JSON.stringify(out.typed))
}

/* 对照：机器节奏（同引擎临时关拟人做不到，直接用 evaluate 层面测一次纯键入成本）。 */
const t0 = Date.now()
await engine.evaluate({ expression: "(() => { const el = document.querySelector('#name'); el.focus(); })()" })
console.log('focus only', Date.now() - t0, 'ms')

await engine.close()
server.close()
