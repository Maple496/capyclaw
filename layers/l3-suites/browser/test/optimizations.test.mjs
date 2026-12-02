/**
 * 六项优化的永久回归（真实引擎、无头、快场景）：
 * 标签标题 / 紧凑 capabilities / NAV_FAILED 人话 / TAB_MISMATCH 跨标签 / UI 无 alert。
 * 慢导航阻塞控制队列的量化证明见 .tmp/bench/bench.mjs（before/after），此处不跑 30s 挂起。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SAVED_HEADLESS_ENV = process.env.DSH_BROWSER_HEADLESS
process.env.DSH_BROWSER_HEADLESS = 'true'
/* 本文件是模块级设 env，恢复它以免污染同进程其它用例（headless 裁决类）。 */
test.after(() => {
  if (SAVED_HEADLESS_ENV === undefined) delete process.env.DSH_BROWSER_HEADLESS
  else process.env.DSH_BROWSER_HEADLESS = SAVED_HEADLESS_ENV
})
const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKBENCH = path.resolve(HERE, '..', 'artifacts', 'plugin', 'capyclaw-browser-workbench')
const { startRelay } = await import(pathToFileURL(path.join(WORKBENCH, 'server', 'relay.mjs')).href)

const rpc = async (port, name, args = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(30000),
  })
  const j = await r.json()
  return { isError: !!j?.result?.isError, text: j?.result?.content?.[0]?.text ?? '' }
}
const parse = (t) => { try { return JSON.parse(t) } catch { return null } }

async function withRelay(fn) {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-test-'))
  const port = 20000 + Math.floor(Math.random() * 18000)
  const relay = await startRelay({ port, hostDir })
  try { await fn(port) } finally { await relay.stop(); fs.rmSync(hostDir, { recursive: true, force: true }) }
}

test('优化1：status().tabs 带真实标题', () => withRelay(async (port) => {
  await rpc(port, 'browser_navigate', { url: `http://127.0.0.1:${port}/` })
  const st = parse((await rpc(port, 'browser_status')).text)
  const t = (st.tabs || []).find(x => x.active)
  assert.equal(t.title, 'DSH 浏览器', '标签标题应来自 document.title')
}))

test('优化5：capabilities 默认紧凑（<2500B）且保留契约/状态字段', () => withRelay(async (port) => {
  const cap = await rpc(port, 'browser_capabilities', {})
  assert.ok(Buffer.byteLength(cap.text, 'utf8') < 2500, '紧凑报告应显著小于全量')
  const j = parse(cap.text)
  assert.equal(j.toolCount, 18)
  assert.ok(Array.isArray(j.tools) && typeof j.tools[0] === 'string')
  const full = parse((await rpc(port, 'browser_capabilities', { detail: 'full' })).text)
  assert.ok(full.capabilities[0].description !== undefined, 'full 模式仍给能力描述')
}))

test('优化3：不可达域名给 NAV_FAILED + 人话，而非裸 net::ERR', () => withRelay(async (port) => {
  const nav = await rpc(port, 'browser_navigate', { url: 'http://nonexistent.invalid/' })
  assert.equal(nav.isError, true)
  assert.match(nav.text, /NAV_FAILED/)
  assert.match(nav.text, /域名解析失败/)
}))

test('优化6：跨标签 ref 报 TAB_MISMATCH 并指明切回方式；同名按钮当前标签可点', () => withRelay(async (port) => {
  await rpc(port, 'browser_navigate', { url: `http://127.0.0.1:${port}/` })
  const snapA = await rpc(port, 'browser_snapshot', {})
  const refA = (snapA.text.match(/后退[^\n]*\[ref=(e\d+)\]/) || [])[1]
  assert.ok(refA, '快照应含后退按钮 ref')
  /* 先验跨标签：此时 T1 registry 仍是 snapA，refA 只属于 T1 → 应 TAB_MISMATCH。 */
  await rpc(port, 'browser_tabs', { action: 'new', url: `http://127.0.0.1:${port}/demo/form.html` })
  const cross = await rpc(port, 'browser_click', { ref: refA })
  assert.equal(cross.isError, true)
  assert.match(cross.text, /TAB_MISMATCH/, 'cross-tab: ' + cross.text.slice(0, 200))
  assert.match(cross.text, /select/)
  /* 再验当前标签可点：切回 T1 重新快照（click 自带后置快照会重编号，旧 ref 失效属正常）。 */
  await rpc(port, 'browser_tabs', { action: 'select', tab: 'T1' })
  const snapB = await rpc(port, 'browser_snapshot', {})
  const refB = (snapB.text.match(/后退[^\n]*\[ref=(e\d+)\]/) || [])[1]
  const same = await rpc(port, 'browser_click', { ref: refB })
  assert.equal(same.isError, false, '当前标签内 ref 点击应成功: ' + same.text.slice(0, 200))
}))

test('优化2：UI 源码无真实 alert(（注释除外），有 toast 载体', () => {
  const app = fs.readFileSync(path.join(WORKBENCH, 'ui', 'app.js'), 'utf8')
  const noComments = app.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  assert.equal((noComments.match(/\balert\s*\(/g) || []).length, 0, '不应再有阻塞式 alert')
  assert.match(app, /function toast/)
  const html = fs.readFileSync(path.join(WORKBENCH, 'ui', 'index.html'), 'utf8')
  assert.match(html, /id="toast"/)
})
