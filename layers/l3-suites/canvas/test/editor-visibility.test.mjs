/**
 * 渲染面可见性 + 就地换会话（表面生命周期标准 §2/§5/§8）Canvas 线回归：
 *   1. 换会话 message（capyclaw:workbench:session）→ 回 ack（修复 post 必 600ms
 *      超时硬重载）：同 sid 直接 ack；异 sid 确定性停机旧 client → 按新 sid 重建
 *      transport/session → claim/activate → history.replaceState → ack。
 *   2. origin/类型/sid 校验：跨源、错类型、空 sid 一律不理会。
 *   3. session.js 的 applyRenderVisibility：hidden/detached 置挂起旗标并广播；
 *      onVisibility 已传给共享 client；foreground 广播 → main.js 补归属上报。
 *
 * 底座照 editor-pagehide.test.mjs：最小 DOM shim + fetch spy 直接 import main.js。
 * 不同处：CanvasApp 给身（boot 成功 → 租约/心跳/claimLoop 真跑起来），fetch 对
 * '/watch' 返回 abort-aware 永悬 Promise（长轮询无内容不空转，stop() 能排水）；
 * 定时器全部登记，after() 统一清掉，否则无限 claimLoop/心跳会让测试进程退不出去。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EDITOR = path.resolve(HERE, '..', 'src', 'editor')
const ORIGIN = 'http://127.0.0.1'
const BASE_A = '/capyclaw/canvas/s/sid-a/api/desktop/works/canvas-bridge'
const BASE_B = '/capyclaw/canvas/s/sid-b/api/desktop/works/canvas-bridge'

/* ---- 定时器登记（真实调度 + 记录 id，after() 全清） ---- */
const realSetTimeout = globalThis.setTimeout.bind(globalThis)
const realClearTimeout = globalThis.clearTimeout.bind(globalThis)
const realSetInterval = globalThis.setInterval.bind(globalThis)
const realClearInterval = globalThis.clearInterval.bind(globalThis)
const liveTimers = new Map()
globalThis.setTimeout = (fn, ms, ...a) => { const id = realSetTimeout(fn, ms, ...a); liveTimers.set(id, 'timeout'); return id }
globalThis.clearTimeout = (id) => { liveTimers.delete(id); return realClearTimeout(id) }
globalThis.setInterval = (fn, ms, ...a) => { const id = realSetInterval(fn, ms, ...a); liveTimers.set(id, 'interval'); return id }
globalThis.clearInterval = (id) => { liveTimers.delete(id); return realClearInterval(id) }

/* ---- 最小 DOM shim（必须在 import main.js 之前就位） ---- */
const listeners = {}
const docListeners = {}
const canvasApp = {
  isMounted: () => true,
  mount: async () => {},
  load: async () => {},
  dump: () => ({ data: { header: [], main: [], footer: [] } }),
  on: () => {},
  off: () => {},
  exec: async () => {},
}
globalThis.window = {
  addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn) },
  removeEventListener: (ev, fn) => {
    const arr = listeners[ev] || []
    const i = arr.indexOf(fn)
    if (i >= 0) arr.splice(i, 1)
  },
  CanvasApp: canvasApp,
}
globalThis.document = {
  baseURI: ORIGIN + '/capyclaw/canvas/s/sid-a/',
  querySelector: () => null,
  getElementById: () => null,
  addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn) },
  hidden: false,
}
globalThis.location = {
  pathname: '/capyclaw/canvas/s/sid-a/',
  search: '', hash: '', origin: ORIGIN,
  reload() {}, replace(url) { replacedUrls.push(url) },
}
const replacedUrls = []
const replacedState = []
globalThis.history = { replaceState: (s, t, url) => { replacedState.push(url) } }
try {
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true })
} catch { /* 依赖 node 现状（无 sendBeacon） */ }

const fetchCalls = []
globalThis.fetch = (url, init) => {
  const u = String(url)
  fetchCalls.push(u)
  const json = (body) => Promise.resolve({ ok: true, json: async () => body })
  /* 长轮询：无内容时永不 resolve；stop() 的 abort 必须能把它reject掉排水。 */
  if (u.includes('/watch')) {
    return new Promise((resolve, reject) => {
      const sig = init && init.signal
      if (sig) {
        if (sig.aborted) { reject(new Error('aborted')); return }
        sig.addEventListener('abort', () => reject(new Error('aborted')))
      }
    })
  }
  if (u.endsWith('/claim')) return json({ ok: true })
  if (u.endsWith('/status')) return json({ ok: true, shot_req: 0 })
  if (u.endsWith('/activate')) return json({ ok: true })
  if (u.endsWith('/release')) return json({ ok: true })
  if (u.endsWith('/state')) return json({ ok: true, state_seq: 1 })
  /* restore：GET 基端点 */
  return json({ doc: { header: [], main: [], footer: [] }, seq: 1, ui_seq: 0 })
}

await import('../src/editor/main.js')
const { applyRenderVisibility } = await import('../src/editor/session.js')

const flush = (ms = 60) => new Promise((r) => realSetTimeout(r, ms))
const acks = []
function postSessionMessage(data, origin = ORIGIN) {
  const ev = {
    origin, data,
    source: { postMessage: (msg, targetOrigin) => { acks.push({ msg, targetOrigin }) } },
  }
  for (const fn of listeners.message || []) fn(ev)
}
const countCalls = (pred) => fetchCalls.filter(pred).length

test.after(() => {
  /* 无限 claimLoop/心跳/长轮询定时器全清，测试进程才能自然退出。 */
  for (const [id, kind] of liveTimers) {
    if (kind === 'interval') realClearInterval(id)
    else realClearTimeout(id)
  }
  liveTimers.clear()
})

/* ---- 1. 换会话 message → ack ---- */

test('同 sid 换会话消息：直接回 ack，不重建会话', async () => {
  await flush() /* 等 boot 的 restore/claim/activate 落定 */
  const before = acks.length
  postSessionMessage({ type: 'capyclaw:workbench:session', sid: 'sid-a' })
  await flush()
  assert.equal(acks.length, before + 1)
  assert.deepEqual(acks[acks.length - 1].msg, { type: 'capyclaw:workbench:session-ack', sid: 'sid-a' })
  assert.equal(acks[acks.length - 1].targetOrigin, ORIGIN)
  assert.equal(countCalls((u) => u.includes('/s/sid-b/')), 0, '同 sid 不应触新会话端点')
})

test('异 sid 换会话消息：停旧租约 → 新 sid claim/activate → 改地址 → 回 ack', async () => {
  const before = acks.length
  postSessionMessage({ type: 'capyclaw:workbench:session', sid: 'sid-b' })
  await flush(120)
  /* 旧会话确定性停机：release 落在旧 sid 端点 */
  assert.ok(countCalls((u) => u.startsWith(BASE_A) && u.endsWith('/release')) >= 1, '旧租约应释放')
  /* 新会话按新 sid 端点 claim + activate */
  assert.ok(countCalls((u) => u.startsWith(BASE_B) && u.endsWith('/claim')) >= 1, '新 sid 应 claim')
  assert.ok(countCalls((u) => u.startsWith(BASE_B) && u.endsWith('/activate')) >= 1, '新 sid 应 activate/归属上报')
  /* 地址就地更新（不整页重载） */
  assert.ok(replacedState.some((u) => u.includes('/s/sid-b/')), 'history.replaceState 应指向新会话')
  assert.equal(replacedUrls.length, 0, '成功路径不得整页重载')
  /* ack 回给 event.source */
  assert.equal(acks.length, before + 1)
  assert.deepEqual(acks[acks.length - 1].msg, { type: 'capyclaw:workbench:session-ack', sid: 'sid-b' })
})

test('换会话消息校验：跨源 / 错类型 / 空 sid 一律不理会', async () => {
  const before = acks.length
  postSessionMessage({ type: 'capyclaw:workbench:session', sid: 'sid-c' }, 'http://evil.example')
  postSessionMessage({ type: 'capyclaw:workbench:visibility', state: 'hidden' })
  postSessionMessage({ type: 'capyclaw:workbench:session', sid: '   ' })
  postSessionMessage(null)
  await flush()
  assert.equal(acks.length, before, '非法消息不得回 ack')
  assert.equal(countCalls((u) => u.includes('/s/sid-c/')), 0)
})

/* ---- 2. 渲染面可见性 ---- */

test('applyRenderVisibility：hidden/detached 挂起，foreground/background 恢复，均广播状态', () => {
  for (const [state, suspended] of [
    ['hidden', true], ['detached', true], ['foreground', false], ['background', false],
  ]) {
    const events = []
    const win = {
      CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts && opts.detail } },
      dispatchEvent(ev) { events.push(ev); return true },
    }
    assert.equal(applyRenderVisibility(state, win), suspended, state)
    assert.equal(win.__CAPYCLAW_RENDER_SUSPENDED__, suspended, state)
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'capyclaw:render-visibility')
    assert.deepEqual(events[0].detail, { state })
  }
})

test('render-visibility foreground → 补归属上报；hidden/background 不报', async () => {
  const fns = listeners['capyclaw:render-visibility'] || []
  assert.ok(fns.length >= 1, 'main.js 应监听渲染面可见性广播')
  const activateB = () => countCalls((u) => u.startsWith(BASE_B) && u.endsWith('/activate'))
  const before = activateB()
  for (const fn of fns) fn({ detail: { state: 'hidden' } })
  for (const fn of fns) fn({ detail: { state: 'background' } })
  await flush()
  assert.equal(activateB(), before, 'hidden/background 不应触发归属上报')
  for (const fn of fns) fn({ detail: { state: 'foreground' } })
  await flush()
  assert.equal(activateB(), before + 1, 'foreground 应补一次 /activate（当前 sid-b）')
})

/* ---- 3. 接线守护（静态） ---- */

test('接线：session.js 传 onVisibility 且单例键按 sid；main.js 保留 visibilitychange', () => {
  const session = fs.readFileSync(path.join(EDITOR, 'session.js'), 'utf8')
  assert.ok(session.includes('onVisibility: (state) => applyRenderVisibility(state)'),
    'createEditorClient 必须收到 onVisibility')
  assert.ok(session.includes("'canvas-workbench-singleton@' + sid"),
    '单例键必须按 sid（就地换会话/多窗不能共用一把键）')
  const main = fs.readFileSync(path.join(EDITOR, 'main.js'), 'utf8')
  assert.ok(main.includes("document.addEventListener('visibilitychange'"),
    'visibilitychange 归属上报应在')
  assert.ok(main.includes("data.type !== 'capyclaw:workbench:session'"),
    'message 监听只认换会话类型')
  assert.ok(main.includes("ev.origin !== location.origin"), 'message 必须校验同源')
})
