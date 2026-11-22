/**
 * 主站同步按钮（宿主注入层 UI）验收。
 *
 * syncButtonShim 产出的是要插进首页 <head> 的 <script>。这里不靠字符串匹配猜行为，
 * 而是把脚本放进 node:vm 沙箱、配一套最小 fake DOM + mock fetch 真正执行它：
 *   - 探测 GET 200 → 挂出按钮、标题带台账信息；
 *   - 探测 GET 501（JSON 回滚/降级）→ 隐藏按钮；
 *   - 点击 → POST {} → 成功 toast 带报告摘要，有更新时给「刷新查看」动作；
 *   - 409 → 「已有同步在进行」；ok:false → 失败提示；
 *   - 前缀注入（var P）与幂等守卫（重复注入不挂第二个按钮）。
 * 另含纯函数契约（端点/方法/前缀字面量）与 plugin.mjs 接线源码扫描。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { syncButtonShim } from '../lib/sync-ui.mjs'

const BTN = 'offline-ddr0-sync-btn'
const TOAST = 'offline-ddr0-sync-toast'

/** 从 <script>…</script> 取出脚本体。 */
function scriptBody(shim) {
  const m = /^<script>([\s\S]*)<\/script>$/.exec(shim)
  assert.ok(m, 'shim 应是单个 <script> 块')
  return m[1]
}

/** 最小 DOM：够脚本创建/挂载/点击按钮与 toast。 */
function makeDom() {
  class El {
    constructor(tag) {
      this.tagName = tag; this.children = []; this.style = {}; this.attrs = {}
      this.listeners = {}; this.textContent = ''; this.firstChild = null
      this.disabled = false; this.id = ''; this.type = ''; this.title = ''
    }
    setAttribute(k, v) { this.attrs[k] = v }
    appendChild(c) { this.children.push(c); this.firstChild = this.children[0]; return c }
    removeChild(c) {
      const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1)
      this.firstChild = this.children[0] || null; return c
    }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn) }
    dispatch(t, ev) { (this.listeners[t] || []).forEach((fn) => fn(ev || {})) }
  }
  const byId = {}
  const body = new El('body')
  const append = body.appendChild.bind(body)
  body.appendChild = (c) => { if (c.id) byId[c.id] = c; return append(c) }
  const document = {
    readyState: 'complete', body,
    createElement: (t) => new El(t),
    getElementById: (id) => byId[id] || null,
    addEventListener: () => {},
  }
  return { document, byId }
}

/** 执行 shim，返回 {byId, calls, reloads}；fetch 按 (method) 路由到给定响应。 */
async function run(shim, { get, post } = {}) {
  const { document, byId } = makeDom()
  const calls = []
  const reloads = { n: 0 }
  const fetch = (u, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase()
    calls.push({ url: u, method, body: opts.body })
    const r = method === 'POST' ? (post || { status: 200, data: { ok: true } }) : (get || { status: 200, data: { status: 'ok' } })
    return Promise.resolve({ status: r.status, json: () => Promise.resolve(r.data) })
  }
  const sandbox = {
    document, fetch,
    location: { reload: () => { reloads.n += 1 } },
    // 假定时器：避免 8s/3s 真实定时器拖住测试进程。
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    Date, console,
  }
  vm.createContext(sandbox)
  vm.runInContext(scriptBody(shim), sandbox)
  await new Promise((r) => setImmediate(r)) //  flush 探测的 .then 链
  return { byId, calls, reloads, document }
}

test('纯函数契约：单 <script>、端点/方法/幂等守卫/前缀字面量', () => {
  const shim = syncButtonShim('/plugins/x/offline-ddr0')
  const body = scriptBody(shim)
  assert.ok(body.includes('/api/local/sync'), '指向同步端点')
  assert.ok(body.includes("method:'POST'"), '点击走 POST')
  assert.ok(body.includes("method:'GET'"), '加载探测走 GET')
  assert.ok(body.includes('getElementById'), '幂等守卫')
  assert.ok(body.includes('var P="/plugins/x/offline-ddr0"'), '前缀按字面量注入')
  assert.ok(syncButtonShim('').includes('var P=""'), '空前缀=根挂载')
  // 语法可编译（执行测试已隐含，这里再显式 compile 一次兜底）。
  assert.doesNotThrow(() => new vm.Script(body))
})

test('探测 200：挂出按钮，标题带台账/上次同步信息', async () => {
  const { byId, calls } = await run(syncButtonShim(''), {
    get: { status: 200, data: { status: 'ok', lastSyncAt: '2026-11-17T00:00:00.000Z', tracked: 37, running: false } },
  })
  const btn = byId[BTN]
  assert.ok(btn, '按钮已挂载')
  assert.ok(btn.textContent.includes('同步主站'))
  assert.ok(btn.title.includes('37'), '标题带台账件数')
  assert.equal(calls[0].method, 'GET')
  assert.equal(btn.style.display, undefined, '可用时不隐藏')
})

test('探测 501（JSON 回滚/降级）：隐藏按钮', async () => {
  const { byId } = await run(syncButtonShim(''), {
    get: { status: 501, data: { status: 'error', detail: '仅 workstore 模式可用' } },
  })
  assert.equal(byId[BTN].style.display, 'none', '501 收起按钮')
})

test('点击成功（有更新）：POST {} → 报告 toast + 刷新查看动作', async () => {
  const { byId, calls } = await run(syncButtonShim('/p'), {
    get: { status: 200, data: { status: 'ok', running: false } },
    post: { status: 200, data: { ok: true, checked: 40, updated: 2, seeded: 1, skipped: 37, failed: 0, lastSyncAt: '2026-11-17T01:00:00.000Z' } },
  })
  const btn = byId[BTN]
  btn.dispatch('click')
  await new Promise((r) => setImmediate(r))
  const post = calls.find((c) => c.method === 'POST')
  assert.ok(post, '发出了 POST')
  assert.equal(post.url, '/p/api/local/sync', 'POST 带前缀')
  assert.equal(post.body, '{}')
  const toast = byId[TOAST]
  assert.equal(toast.style.display, 'block', 'toast 显示')
  const text = toast.children.map((c) => c.textContent).join('')
  assert.ok(text.includes('更新 2') && text.includes('新增 1'), 'toast 带报告摘要')
  assert.ok(text.includes('刷新查看'), '有更新时给刷新动作')
  assert.equal(btn.disabled, false, '完成后按钮恢复')
  // 点「刷新查看」→ location.reload。
  const action = toast.children.find((c) => c.tagName === 'button')
  action.dispatch('click')
})

test('点击 409：提示已有同步在进行', async () => {
  const { byId } = await run(syncButtonShim(''), {
    get: { status: 200, data: { status: 'ok', running: false } },
    post: { status: 409, data: { status: 'error', detail: 'busy' } },
  })
  byId[BTN].dispatch('click')
  await new Promise((r) => setImmediate(r))
  const text = byId[TOAST].children.map((c) => c.textContent).join('')
  assert.ok(text.includes('已有同步在进行'), '409 文案')
})

test('点击 ok:false（离线/上游不可达）：失败提示，不给刷新动作', async () => {
  const { byId } = await run(syncButtonShim(''), {
    get: { status: 200, data: { status: 'ok', running: false } },
    post: { status: 200, data: { ok: false, detail: '上游列表不可达' } },
  })
  byId[BTN].dispatch('click')
  await new Promise((r) => setImmediate(r))
  const toast = byId[TOAST]
  const text = toast.children.map((c) => c.textContent).join('')
  assert.ok(text.includes('同步失败'), 'ok:false 报失败')
  assert.ok(!toast.children.some((c) => c.tagName === 'button'), '失败不给刷新动作')
})

test('幂等：同一页面重复注入不挂第二个按钮', async () => {
  const { document, byId } = makeDom()
  const sandbox = {
    document, fetch: () => Promise.resolve({ status: 200, json: () => Promise.resolve({ status: 'ok', running: false }) }),
    location: { reload: () => {} }, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    Date, console,
  }
  vm.createContext(sandbox)
  vm.runInContext(scriptBody(syncButtonShim('')), sandbox)
  vm.runInContext(scriptBody(syncButtonShim('')), sandbox) // 第二次应被守卫挡下
  await new Promise((r) => setImmediate(r))
  assert.equal(document.body.children.filter((c) => c.id === BTN).length, 1, '只有一个按钮')
  assert.ok(byId[BTN])
})

test('plugin.mjs 接线：renderIndex 注入 syncButtonShim（源码扫描）', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const src = fs.readFileSync(path.join(root, 'plugin.mjs'), 'utf8')
  assert.ok(/import\s+\{\s*syncButtonShim\s*\}\s+from\s+'\.\/lib\/sync-ui\.mjs'/.test(src), '导入 syncButtonShim')
  assert.ok(src.includes('prefixShim(prefix) + syncButtonShim(prefix)'), 'renderIndex 同时注入前缀 shim 与同步按钮')
  // 按钮不在 SPA 源文件里（重新同步前端不丢）。
  const index = fs.readFileSync(path.join(root, 'static', 'index.html'), 'utf8')
  assert.ok(!index.includes(BTN), 'static/index.html 不含按钮（走宿主注入）')
})