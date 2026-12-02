/**
 * Browser UI 线回归（gate:ui）：仪表盘壳渲染保真 + 冷引擎诚实快速失败。
 *
 * browser 不是文档编辑器桥（declareBridge model:null，没有租约/EDITOR_OFFLINE 语义）；
 * 它的「编辑器」是 Playwright 引擎，UI 是轮询仪表盘。所以 UI 线不变量是
 * 「编辑器离线快速失败」的 browser 形态：引擎未启动时——
 *   1. 仪表盘壳必须能加载（人打开工作台不是白屏）；
 *   2. 状态必须诚实（running:false 如实上报，不装作有画面）；
 *   3. 只读视图（screenshot）必须秒失败并给可读原因与启动提示，不让人白等。
 *
 * mock 引擎不拉浏览器（与 relay.test.mjs 同形）；本测试聚焦 UI 面，
 * MCP 握手/指标/关停由 relay.test.mjs（MCP 线）覆盖。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKBENCH = path.resolve(HERE, '..', 'artifacts', 'plugin', 'capyclaw-browser-workbench')
const { startRelay } = await import(pathToFileURL(path.join(WORKBENCH, 'server', 'relay.mjs')).href)

function randomPort() {
  return 20000 + Math.floor(Math.random() * 18000)
}

/* 冷引擎：running:false，永不自行启动（本测试不拉浏览器）。 */
function mockEngine() {
  return {
    config: { headless: false, allowEvaluate: false },
    status: () => ({
      running: false, launching: false, headless: false, channel: '',
      tabs: [], activeTab: null, counters: { actions: 0, errors: 0, snapshots: 0 }, evaluateEnabled: false,
    }),
    actionLog: () => [],
    close: async () => ({ closed: true }),
  }
}

let relay = null
let base = ''
let hostDir = ''

test.before(async () => {
  hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-ui-offline-'))
  const port = randomPort()
  relay = await startRelay({ port, hostDir, engine: mockEngine() })
  base = `http://127.0.0.1:${port}`
})

test.after(async () => {
  if (relay) await relay.stop()
  if (hostDir) fs.rmSync(hostDir, { recursive: true, force: true })
})

test('仪表盘壳渲染保真：页面/脚本/样式按白名单 served 且内容对得上源头', async () => {
  for (const [file, expect] of [
    /* 标题断言跟着源头走（ui/index.html 的 <title>，2026-11-07 缩写为「DSH 浏览器」）。 */
    ['/', 'DSH 浏览器'],
    ['/app.js', 'pollStatus'],
    ['/style.css', '--accent'],
  ]) {
    const r = await fetch(base + file, { signal: AbortSignal.timeout(5000) })
    assert.equal(r.status, 200, file)
    assert.ok((await r.text()).includes(expect), file)
  }
})

test('嵌入式挂载：资源引用必须相对，会话前缀下页面与资源都 served（根绝对路径回归）', async () => {
  /* 回归 2026-11-17：index.html 曾把 style.css/app.js 写成根绝对路径（/style.css）。
   * 嵌入式页面 URL 是 /capyclaw/browser/s/<sid>/，根绝对路径会解析到 GUI origin 根
   * → DSH web server → 404 → 整页无样式、JS 不加载（实时画面/按钮全死）。
   * 不变量：本地资源引用必须相对，才能在任何挂载前缀 + 会话段下解析到同目录。 */
  const sid = 'regress-mount-sid'
  const pageUrl = `${base}/s/${sid}/`
  const page = await fetch(pageUrl, { signal: AbortSignal.timeout(5000) })
  assert.equal(page.status, 200, '会话前缀下的工作台页要能加载')
  const html = await page.text()
  assert.ok(!/(?:href|src)="\/[^"]*\.(?:css|js)"/.test(html),
    '本地 css/js 不能用根绝对路径（挂载前缀下会 404）')
  /* 按浏览器规则把相对引用解析到页面同目录，再经会话段请求 → 必须命中白名单且内容对。 */
  for (const [ref, expect] of [['style.css', '--accent'], ['app.js', 'pollStatus']]) {
    const assetUrl = new URL(ref, pageUrl).href
    assert.ok(assetUrl.startsWith(`${base}/s/${sid}/`), `${ref} 应解析到会话同目录`)
    const r = await fetch(assetUrl, { signal: AbortSignal.timeout(5000) })
    assert.equal(r.status, 200, `${ref} 在会话前缀下要 served`)
    assert.ok((await r.text()).includes(expect), ref)
  }
})

test('冷引擎状态诚实：/api/status 与 healthz 都如实报 running:false', async () => {
  const status = await (await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(5000) })).json()
  assert.equal(status.ok, true)
  assert.equal(status.status.running, false)
  const health = await (await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5000) })).json()
  assert.equal(health.ok, true)
  assert.equal(health.engine.running, false)
})

test('冷引擎 screenshot 秒失败（<3s）：503 + ENGINE_NOT_RUNNING + 可读启动提示', async () => {
  const startedAt = Date.now()
  const r = await fetch(`${base}/api/screenshot`, { signal: AbortSignal.timeout(5000) })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 3000, `应在 3s 内失败，实际 ${elapsed}ms`)
  assert.equal(r.status, 503)
  const body = await r.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'ENGINE_NOT_RUNNING')
  assert.ok(body.error.hint.length > 0, '要告诉人怎么启动（navigate 后自动拉起）')
})
