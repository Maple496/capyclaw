/**
 * 冷启动 + 标签恢复计时：日志里有 5 个页时，第一次动作要等多久。
 * 跑法：node bench/bench-restore.mjs
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const PAGES = ['/simple', '/form', '/list', '/heavy', '/article']
const html = (title) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<h1>${title}</h1><button id="btn">go</button><input id="name">${'<p>filler text</p>'.repeat(40)}`

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(html(req.url.split('/')[1] || 'page'))
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const base = `http://127.0.0.1:${server.address().port}`

const run = async (label, tabCount) => {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-restore-'))
  const journal = {
    tabs: PAGES.slice(0, tabCount).map((p) => ({ url: base + p })),
    activeUrl: base + PAGES[0],
    at: new Date().toISOString(),
  }
  fs.writeFileSync(path.join(hostDir, 'tabs.json'), JSON.stringify(journal))
  const engine = await createBrowserEngine({
    hostDir,
    config: { headless: true, humanize: true, humanizeProfile: 'fast', stealth: true, restoreTabs: true, reapOrphans: false },
  })
  const t0 = performance.now()
  await engine.navigate({ url: base + PAGES[0] })
  const first = +(performance.now() - t0).toFixed(1)
  const status = engine.status()
  const restored = status.lastRestore?.restored ?? -1
  const tabs = status.tabs.length
  console.log(`${label}: 首次 navigate ${first} ms | 恢复 ${restored} 页 | 标签页 ${tabs} 个`)
  await engine.close()
  fs.rmSync(hostDir, { recursive: true, force: true })
  return first
}

const cold = await run('无日志（纯净冷启动）', 0)
const one = await run('日志 1 页', 1)
const five = await run('日志 5 页', 5)
console.log(`\n恢复成本：1 页 +${(one - cold).toFixed(1)} ms；5 页 +${(five - cold).toFixed(1)} ms`)
server.close()
