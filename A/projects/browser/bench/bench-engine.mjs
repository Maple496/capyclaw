#!/usr/bin/env node
/**
 * 引擎延迟基准：真实 Chromium + 本地静态站，逐动作计时（p50/p95/max）。
 *
 * 用法: node bench/bench-engine.mjs [--n=5] [--out=bench/last-run.json]
 * 说明: Playwright 要 spawn 浏览器进程，必须在无沙箱（可直接 spawn）的环境跑；
 *       沙箱里会报 spawn EPERM —— 那是环境边界，不是引擎的问题。
 * 输出: 控制台逐行 + JSON（供改前/改后对比）。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { chromium } from 'playwright'
import { createBrowserEngine, pageSnapshotFunction } from '../src/mcp/engine.mjs'

const argv = new Map(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=')
  return [k, v ?? 'true']
}))
const N = Math.max(2, Number(argv.get('n') || 5))
const OUT = argv.get('out') || path.join(import.meta.dirname, 'last-run.json')
const round = (v) => Math.round(v * 10) / 10

/* ---------------- 静态站点 ---------------- */
const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor. '.repeat(3)
const pageHtml = (title, body, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`

const ARTICLE = pageHtml('Article', '<h1>Long article</h1>' + Array.from({ length: 12 }, (_, i) => `<h2>Section ${i + 1}</h2><p>${filler}</p>`).join(''))
const SIMPLE = pageHtml('Simple', `<h1>Simple</h1><p>${filler}</p><p><a href="#one">First link</a> <a href="#two">Second link</a></p><button id="btn" aria-label="toggle">Toggle</button><input id="name" placeholder="Your name">`)
const FORM = pageHtml('Form', '<h1>Form</h1><form>' + Array.from({ length: 8 }, (_, i) => `<label for="f${i}">Field ${i}</label><input id="f${i}" name="f${i}" placeholder="field ${i}">`).join('') + '<select id="sel" aria-label="pick"><option>One</option><option>Two</option></select><textarea id="ta" placeholder="notes"></textarea><button id="go" type="button">Go</button></form>')
const LIST = pageHtml('List', '<h1>List</h1><ul>' + Array.from({ length: 300 }, (_, i) => `<li><button aria-label="item ${i}">item ${i}</button></li>`).join('') + '</ul>')
const HEAVY = pageHtml('Heavy', '<h1>Heavy</h1>' + Array.from({ length: 6 }, (_, s) => `<section id="s${s}"><h2>Block ${s}</h2>` + Array.from({ length: 100 }, (_, i) => `<button aria-label="b${s}-${i}">b${s}-${i}</button>`).join('') + Array.from({ length: 50 }, (_, i) => `<a href="#l${s}-${i}">l${s}-${i}</a>`).join('') + '</section>').join(''))
const SPA = pageHtml('SPA', `<h1>SPA</h1><div id="root"></div><script>setTimeout(function(){var r=document.getElementById('root');var h='';for(var i=0;i<40;i++){h+='<button aria-label="spa '+i+'">spa '+i+'</button>'}r.innerHTML=h},250)</script>`)
const BLANK = pageHtml('Blank', `<div id="root"></div><script>setTimeout(function(){var r=document.getElementById('root');var h='';for(var i=0;i<40;i++){h+='<button aria-label="late '+i+'">late '+i+'</button>'}r.innerHTML=h},300)</script>`)

const ROUTES = { '/article': ARTICLE, '/simple': SIMPLE, '/form': FORM, '/list': LIST, '/heavy': HEAVY, '/spa': SPA, '/blank': BLANK }
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(ROUTES[p] || SIMPLE)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

/* ---------------- 计时工具 ---------------- */
const rows = []
const print = (s) => console.log(`${s.label.padEnd(34)} p50 ${String(s.p50).padStart(8)}  p95 ${String(s.p95).padStart(8)}  max ${String(s.max).padStart(8)}  n=${s.n}${s.note ? `  ${s.note}` : ''}`)

async function measure(fn, n) {
  const out = []
  for (let i = 0; i < n; i += 1) {
    const t0 = performance.now()
    await fn(i)
    out.push(performance.now() - t0)
  }
  return out
}
function summarize(label, samples, note = '') {
  const kept = samples.length > 1 ? samples.slice(1) : samples /* 首轮含冷路径，丢弃 */
  const sorted = [...kept].sort((a, b) => a - b)
  const q = (f) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(f * (sorted.length - 1))))]
  return { label, n: sorted.length, p50: round(q(0.5)), p95: round(q(0.95)), min: round(sorted[0]), max: round(sorted[sorted.length - 1]), note }
}
async function bench(label, fn, n = N, note = '') {
  const s = summarize(label, await measure(fn, n), note)
  rows.push(s)
  print(s)
  return s
}
const refOf = (text, label) => {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = String(text).match(new RegExp(`${esc}[^\\n]*\\[ref=(e\\d+)\\]`))
  return m ? m[1] : ''
}

/* ---------------- 1) 页内快照分阶段（无引擎开销） ---------------- */
console.log(`\n== 页内快照分阶段（raw page.evaluate，单位 ms）==`)
const raw = []
const rawBrowser = await chromium.launch({ headless: true })
try {
  const rawPage = await rawBrowser.newPage()
  for (const [route, label] of [['/article', 'article'], ['/simple', 'simple'], ['/list', 'list'], ['/heavy', 'heavy'], ['/spa', 'spa'], ['/blank', 'blank']]) {
    await rawPage.goto(base + route, { waitUntil: 'domcontentloaded' })
    await rawPage.waitForTimeout(route === '/spa' ? 400 : 60)
    const t0 = performance.now()
    const r = await rawPage.evaluate(pageSnapshotFunction, { profile: true })
    const wall = performance.now() - t0
    const t = r.timings
    const item = { page: label, wall: round(wall), total: round(t.total), query: round(t.query), style: round(t.style), name: round(t.name), path: round(t.path), entries: r.total, visited: t.stats.visited, hidden: t.stats.hidden, chars: (r.text || '').length, payload: (r.entriesPacked || '').length }
    raw.push(item)
    console.log(`${label.padEnd(8)} wall ${String(item.wall).padStart(7)} | js ${String(item.total).padStart(7)} | query ${String(item.query).padStart(6)} | style ${String(item.style).padStart(7)} | name ${String(item.name).padStart(7)} | path ${String(item.path).padStart(8)} | entries ${String(item.entries).padStart(4)} | visited ${String(item.visited).padStart(4)} | chars ${item.chars}`)
  }
} finally {
  await rawBrowser.close()
}

/* ---------------- 2) 引擎层动作 ---------------- */
console.log(`\n== 引擎层动作延迟 ==`)
const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-bench-'))
const engine = await createBrowserEngine({
  hostDir,
  config: { headless: true, restoreTabs: false, reapOrphans: false, navigationTimeoutMs: 20000, actionTimeoutMs: 10000 },
})

const tCold = performance.now()
await engine.navigate({ url: base + '/simple' })
const cold = round(performance.now() - tCold)
console.log(`冷启动（launch + navigate /simple） ${cold} ms`)

await bench('navigate /simple', () => engine.navigate({ url: base + '/simple' }))
await bench('snapshot /simple', () => engine.snapshot())
await bench('click #btn (selector)', () => engine.click({ selector: '#btn' }))
const s1 = await engine.snapshot()
const btnRef = refOf(s1.text, 'button "toggle"')
if (btnRef) await bench(`click ref ${btnRef}`, () => engine.click({ ref: btnRef }))
await bench('press Tab', () => engine.press({ key: 'Tab' }))
await bench('screenshot', () => engine.screenshot({}))

await bench('navigate /form', () => engine.navigate({ url: base + '/form' }))
const sForm = await engine.snapshot()
const f0 = refOf(sForm.text, 'textbox "Field 0"')
const f1 = refOf(sForm.text, 'textbox "Field 1"')
const go = refOf(sForm.text, 'button "Go"')
if (f0) await bench(`fill ref ${f0}`, () => engine.fill({ ref: f0, text: 'hello world' }))
if (f0 && f1 && go) await bench('act 3 步 (fill,fill,click)', () => engine.act({ steps: [{ op: 'fill', ref: f0, text: 'a' }, { op: 'fill', ref: f1, text: 'b' }, { op: 'click', ref: go }] }))

await bench('navigate /list', () => engine.navigate({ url: base + '/list' }))
await bench('snapshot /list (300)', () => engine.snapshot())
await bench('scroll /list', () => engine.scroll({ amount: 400 }))

await bench('navigate /heavy', () => engine.navigate({ url: base + '/heavy' }), 3)
await bench('snapshot /heavy (900)', () => engine.snapshot(), 3)

await bench('navigate /article (0 交互)', () => engine.navigate({ url: base + '/article' }), 3)
await bench('snapshot /article (0 交互)', () => engine.snapshot(), 3)

await bench('navigate /spa (250ms 后渲染)', () => engine.navigate({ url: base + '/spa' }), 3)
await bench('navigate /blank (0 元素/300ms)', () => engine.navigate({ url: base + '/blank' }), 3)
await bench('snapshot /blank (0 元素)', () => engine.snapshot(), 3)

/* ---------------- 3) 孤儿清扫成本（Windows 枚举一次进程） ---------------- */
console.log(`\n== 进程清扫成本 ==`)
let sweep = null
try {
  const { createProcessOps, reapOrphanBrowsers } = await import('../src/mcp/orphans.mjs')
  const ops = createProcessOps()
  let t0 = performance.now()
  const procs = await ops.list()
  const listMs = round(performance.now() - t0)
  t0 = performance.now()
  await reapOrphanBrowsers({ profileDirs: [], processOps: ops })
  const emptyMs = round(performance.now() - t0)
  t0 = performance.now()
  const swept = await reapOrphanBrowsers({ profileDirs: [path.join(hostDir, 'profile')], processOps: ops })
  const oneMs = round(performance.now() - t0)
  sweep = { listMs, procs: procs.length, emptyMs, oneMs, killed: swept.killed.length }
  console.log(`list ${listMs} ms（${procs.length} 进程）| 空目录 ${emptyMs} ms | 单 profile ${oneMs} ms | killed ${swept.killed.length}`)
} catch (error) {
  console.log(`清扫成本测量跳过：${error?.message || error}`)
}

await bench('tabs new (带 url)', () => engine.tabsAction({ action: 'new', url: base + '/simple' }), 3)
await bench('tabs list', () => engine.tabsAction({ action: 'list' }), 3)

const status = engine.status()
await engine.close()
server.close()

const payload = { at: new Date().toISOString(), node: process.version, config: engine.config, cold, raw, rows, sweep, counters: status.counters, tabs: status.tabs.length }
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(payload, null, 2))
console.log(`\n结果已写入 ${OUT}`)
console.log(`counters: ${JSON.stringify(status.counters)}`)
