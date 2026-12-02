#!/usr/bin/env node
/** 一次性诊断：① /spa 为何 observe 没兜住 250ms 延迟渲染 ② 亚像素坐标是否被 Chromium 取整 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const SPA = `<!doctype html><html><head><meta charset="utf-8"><title>SPA</title></head><body>
<h1>SPA</h1><div id="root"></div>
<script>setTimeout(() => { document.getElementById("root").innerHTML = '<button id="late" style="width:130px;height:36px">late btn</button>'; }, 250)</script>
</body></html>`
const SUB = `<!doctype html><html><body><button id="b" style="width:200px;height:60px">sub</button>
<script>
window.__ev = [];
for (const t of ['mousemove','mousedown','mouseup']) document.addEventListener(t, (e) => {
  window.__ev.push({ t, x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY });
}, true);
</script></body></html>`
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(req.url.startsWith('/spa') ? SPA : SUB)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-diag-'))
const engine = await createBrowserEngine({
  hostDir,
  config: { headless: true, humanize: false, allowEvaluate: true, restoreTabs: false, reapOrphans: false, loginVault: false, polite: false },
})

/* ① SPA：逐段计时 */
for (let i = 0; i < 3; i += 1) {
  const t0 = performance.now()
  const nav = await engine.navigate({ url: base + '/spa' })
  const t1 = performance.now()
  const html = await engine.evaluate({ script: 'document.getElementById("root").innerHTML' })
  const snap = await engine.snapshot()
  const t2 = performance.now()
  console.log(`spa#${i}: navigate ${Math.round(t1 - t0)}ms elements=${nav.snapshot.elements} | root="${html.result}" | snapshot ${Math.round(t2 - t1)}ms elements=${snap.elements} late=${/late btn/.test(snap.text)}`)
}

/* ② 亚像素：直接 CDP 派发小数坐标，看站点收到什么 */
await engine.navigate({ url: base + '/sub' })
const st = engine.status()
console.log('sub page tabs:', JSON.stringify(st.tabs))
/* 用引擎 click（humanize:false 走直线）点按钮，落点应含小数 */
await engine.click({ selector: '#b' })
const ev = await engine.evaluate({ script: 'JSON.stringify(window.__ev)' })
console.log('engine click events:', ev.result)
/* 再手工 CDP 派发已知小数坐标对照 */
const ev2 = await engine.evaluate({ script: `
  (async () => {
    const before = window.__ev.length;
    return before;
  })()
` })
console.log('ev count before raw:', ev2.result)

await engine.close()
server.close()
fs.rmSync(hostDir, { recursive: true, force: true })
