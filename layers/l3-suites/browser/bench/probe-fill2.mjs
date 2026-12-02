/* fill 拟人 vs 机器节奏对照：定位额外开销来自输入本身还是收尾（settle/observe）。
   跑法: node bench/probe-fill2.mjs */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

async function run(label, extra) {
  const hostDir = path.join('bench', 'tmp', `fill2-${label}`)
  fs.rmSync(hostDir, { recursive: true, force: true })
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><title>S</title></head><body><h1>S</h1><input id="name"></body></html>')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const port = server.address().port
  const engine = await createBrowserEngine({
    hostDir,
    config: { headless: true, channel: 'chromium', restoreTabs: false, reapOrphans: false, ...extra },
  })
  await engine.navigate({ url: `http://127.0.0.1:${port}/` })
  const snap = await engine.snapshot()
  const ref = /textbox[^\[]*\[ref=([^\]]+)\]/.exec(snap.text || '')?.[1]
  for (let i = 0; i < 3; i += 1) {
    const t0 = Date.now()
    const out = await engine.fill({ ref, text: 'hello world' })
    console.log(label, 'fill', Date.now() - t0, 'ms', JSON.stringify(out.typed || null))
  }
  await engine.close()
  server.close()
}

await run('human', {})
await run('machine', { humanize: false })
