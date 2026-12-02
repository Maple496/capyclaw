/**
 * Canvas 编辑器 main.js 回归（审计修复：pagehide bfcache 不释放租约 + 调试残留清除 + 画布不被窄窗压扁）。
 *
 * 功能层：在 node 里用最小 DOM shim 直接 import src/editor/main.js（88 行、无框架），
 * 捕获它注册的 pagehide handler，用 fetch spy 观测 session.release()（release 经
 * transport.api → fetch('/…/release')；node 无 navigator.sendBeacon，必走 fetch 路径）：
 *   - event.persisted=true（bfcache 冻结）→ 不得释放租约（0 次 release 请求）；
 *   - persisted=false / 无 event → 正常释放。
 * bootEditor 因 window.CanvasApp 未加载走 catch（note 为 null 有 guard），不产生请求。
 *
 * 静态守护层：__BOOT/__CANVAS_DEBUG/[canvas-wb] trace 调试残留必须已删；
 * index.html [data-editor] 必须 flex-shrink:0（794px 画布窄窗不被 flex 压缩）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MAIN_SRC = path.join(HERE, '..', 'src', 'editor', 'main.js')
const HTML_SRC = path.join(HERE, '..', 'src', 'editor', 'index.html')

/* ---- 最小 DOM shim（必须在 import main.js 之前就位） ---- */
const listeners = {}
globalThis.window = {
  addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn) },
  CanvasApp: undefined,
}
globalThis.document = {
  baseURI: 'http://127.0.0.1/capyclaw/canvas/',
  querySelector: () => null,
  getElementById: () => null,
  addEventListener: () => {},
}
globalThis.location = { pathname: '/', search: '', hash: '', reload() {} }
const fetchCalls = []
globalThis.fetch = (url) => {
  fetchCalls.push(String(url))
  return Promise.resolve({ json: async () => ({ ok: true }) })
}
/* 确保 release 走 fetch 路径而不是 sendBeacon（node 的 navigator 本就没有 sendBeacon，
   这里显式固定，防未来 node 版本补齐后测试悄悄失真）。 */
try {
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true })
} catch { /* 不可覆盖时依赖 node 现状（无 sendBeacon） */ }

await import('../src/editor/main.js')

const flush = () => new Promise((r) => setTimeout(r, 5))
const releaseCount = () => fetchCalls.filter((u) => u.endsWith('/release')).length

test('main.js 注册了唯一的 pagehide handler', () => {
  assert.ok(Array.isArray(listeners.pagehide), 'main.js 应注册 pagehide')
  assert.equal(listeners.pagehide.length, 1, '共享 client 不注册 pagehide，只有 main.js 这一个')
})

test('pagehide persisted=true（bfcache）不释放租约', async () => {
  const before = releaseCount()
  listeners.pagehide[0]({ persisted: true })
  await flush()
  assert.equal(releaseCount() - before, 0, 'bfcache 冻结不得触发 release')
})

test('pagehide persisted=false 正常释放租约', async () => {
  const before = releaseCount()
  listeners.pagehide[0]({ persisted: false })
  await flush()
  assert.equal(releaseCount() - before, 1, '真实卸载应释放租约')
})

test('pagehide 无 event / 空 event 也正常释放（兼容旧触发路径）', async () => {
  const before = releaseCount()
  listeners.pagehide[0](undefined)
  listeners.pagehide[0]({})
  await flush()
  assert.equal(releaseCount() - before, 2)
})

test('静态守护：调试残留 __BOOT/__CANVAS_DEBUG/[canvas-wb] trace 已删除', () => {
  const src = fs.readFileSync(MAIN_SRC, 'utf8')
  assert.doesNotMatch(src, /__BOOT/, 'window.__BOOT 调试残留应删除')
  assert.doesNotMatch(src, /__CANVAS_DEBUG/, 'window.__CANVAS_DEBUG 调试残留应删除')
  assert.doesNotMatch(src, /\[canvas-wb\]/, 'console.info 调试前缀应删除')
  assert.doesNotMatch(src, /\btrace\(/, 'trace() 调试调用应删除')
  /* bootEditor 主逻辑仍在（删残留不能误删启动流程）。 */
  assert.match(src, /bootEditor/, 'bootEditor 启动逻辑必须保留')
  assert.match(src, /claimLoop/, 'claimLoop 租约循环必须保留')
})

test('静态守护：pagehide handler 含 event.persisted 判断', () => {
  const src = fs.readFileSync(MAIN_SRC, 'utf8')
  const m = src.match(/addEventListener\('pagehide'[\s\S]*?\}\)/)
  assert.ok(m, '应能定位 pagehide 注册')
  assert.match(m[0], /event\.persisted/, '必须有 bfcache persisted 判断')
  assert.match(m[0], /session\.release\(\)/, '非 bfcache 路径仍释放租约')
})

test('静态守护：[data-editor] 794px 画布 flex-shrink:0（窄窗不被压缩）', () => {
  const html = fs.readFileSync(HTML_SRC, 'utf8')
  const m = html.match(/\[data-editor\]\s*\{[^}]*\}/)
  assert.ok(m, '应能定位 [data-editor] 规则')
  assert.match(m[0], /width:\s*794px/)
  assert.match(m[0], /flex-shrink:\s*0/, 'flex 子项必须禁止收缩')
})