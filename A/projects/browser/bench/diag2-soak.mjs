#!/usr/bin/env node
/** 诊断②：spa 快照里那 1 个元素到底是什么 + 原生 CDP 小数坐标是否被 Blink 取整/影响命中 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const SPA = `<!doctype html><html><head><meta charset="utf-8"><title>SPA</title></head><body>
<h1>SPA</h1><div id="root"></div>
<script>setTimeout(() => { document.getElementById("root").innerHTML = '<button id="late">late btn</button>'; }, 250)</script>
</body></html>`
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(SPA)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

/* ① 引擎视角：spa 首帧快照全文 */
const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-diag2-'))
const engine = await createBrowserEngine({ hostDir, config: { headless: true, humanize: false, allowEvaluate: true, restoreTabs: false, reapOrphans: false, loginVault: false, polite: false } })
const nav = await engine.navigate({ url: base + '/' })
console.log('--- spa 首帧快照 text ---')
console.log(nav.snapshot.text)
console.log('elements =', nav.snapshot.elements)
await engine.close()
fs.rmSync(hostDir, { recursive: true, force: true })

/* ② 原生 Chromium：小数坐标派发，看 clientX 与命中 */
const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()
await page.setContent(`<!doctype html><html><body style="margin:0">
<div id="pad" style="height:40px"></div>
<button id="thin" style="display:block;width:200px;height:2px;padding:0;border:0;background:#36c"></button>
<div id="below" style="height:40px;background:#eee"></div>
<script>
window.__log = [];
for (const t of ['mousedown','click']) document.addEventListener(t, (e) => {
  window.__log.push({ t, x: e.clientX, y: e.clientY, id: e.target.id || e.target.tagName });
}, true);
</script></body></html>`)
const cdp = await page.context().newCDPSession(page)
const box = await page.evaluate(() => { const r = document.getElementById('thin').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })
console.log('thin rect:', JSON.stringify(box))
/* 派发 y = rect.y + 0.6（薄目标内偏下的小数点）：若 Blink 先取整再命中，round(y+0.6)=y+1 仍在 2px 内；
   再派发 y = rect.y + 1.6（取整后=+2 出界，小数命中则仍在界内）区分两种行为 */
for (const dy of [0.6, 1.6]) {
  await page.evaluate(() => { window.__log.length = 0 })
  const x = box.x + 100.37, y = box.y + dy
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  const log = await page.evaluate(() => JSON.stringify(window.__log))
  console.log(`dispatch (${x}, ${y}) →`, log)
}
await browser.close()
server.close()
