/**
 * 实时帧（screencast）资源回收回归（engine.mjs attachCast/stopCast/shutdown 加固）。
 *
 * 覆盖审计修复：
 *   1. stopCast 必须摘掉 attachCast 注册的 page.once('close', closeHandler)，
 *      否则每次切页/停播都遗留一个 once 闭包（监听器泄漏）。
 *   2. shutdown 必须 clearInterval(castTimer) + frameSubs.clear()，
 *      否则回收后轮询仍 attachCast、且残留观众计数让 status().watching 虚高。
 *
 * 注入自带假 playwright（不拉真浏览器），扩展了 off / newCDPSession / 监听计数。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createBrowserEngine } from '../src/mcp/engine.mjs'

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cast-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/* 假 CDP 会话：记录 send、可数监听、可 detach。 */
function makeCDPSession() {
  const handlers = {}
  const sent = []
  const session = {
    _sent: sent,
    _detached: false,
    on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
    removeAllListeners(ev) {
      if (ev) delete handlers[ev]
      else for (const k of Object.keys(handlers)) delete handlers[k]
    },
    async send(method, params) { sent.push({ method, params }); return {} },
    async detach() { session._detached = true },
    _listenerCount(ev) { return (handlers[ev] || []).length },
  }
  return session
}

/* 假 playwright：仿 engine-reclaim，另加 off / _listenerCount / newCDPSession。 */
function fakePlaywright() {
  const launched = []
  const cdpSessions = []
  function makePage(url = 'about:blank') {
    const handlers = {}
    const page = {
      _url: url,
      _closed: false,
      url() { return this._url },
      async goto(u) { this._url = u; return null },
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      once(ev, fn) {
        const wrap = (...a) => {
          const arr = handlers[ev] || []
          const i = arr.indexOf(wrap)
          if (i >= 0) arr.splice(i, 1)
          fn(...a)
        }
        wrap.listener = fn   /* 让 off(ev, 原函数) 能摘掉 once 包装 */
        ;(handlers[ev] = handlers[ev] || []).push(wrap)
      },
      off(ev, fn) {
        const arr = handlers[ev] || []
        for (let i = arr.length - 1; i >= 0; i -= 1) {
          if (arr[i] === fn || arr[i].listener === fn) arr.splice(i, 1)
        }
      },
      _listenerCount(ev) { return (handlers[ev] || []).length },
      async close() {
        if (this._closed) return
        this._closed = true
        for (const f of [...(handlers.close || [])]) f()
      },
      async waitForLoadState() {},
      async waitForTimeout() {},
      async evaluate(fn) {
        const src = typeof fn === 'function' ? fn.toString() : String(fn)
        if (src.includes('document.readyState')) return 'complete'
        return { entries: [], lines: ['- page'], url: this._url, title: 'T', total: 1 }
      },
      async screenshot() { return Buffer.from('png') },
    }
    return page
  }
  function makeContext() {
    const pages = [makePage()]
    const handlers = {}
    const ctx = {
      _closed: false,
      pages() { return pages.filter((p) => !p._closed) },
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      async newPage() { const p = makePage(); pages.push(p); for (const f of [...(handlers.page || [])]) f(p); return p },
      async addCookies() {},
      async addInitScript() {},
      async newCDPSession() { const s = makeCDPSession(); cdpSessions.push(s); return s },
      async cookies() { return [] },
    }
    ctx.close = async () => { ctx._closed = true; for (const p of pages) await p.close() }
    return ctx
  }
  const pw = {
    chromium: {
      launchPersistentContext() { const ctx = makeContext(); launched.push(ctx); return Promise.resolve(ctx) },
    },
  }
  return { pw, launched, cdpSessions }
}

function noopOps() {
  return { platform: process.platform, selfPid: 1, killed: [], list: async () => [], kill: async () => {} }
}

function makeEngine(home, pw) {
  return createBrowserEngine({
    hostDir: home,
    config: { headless: true, restoreTabs: true, reapOrphans: true, polite: false, loginVault: false, stealth: false },
    playwright: pw,
    processOps: noopOps(),
  })
}

/* 冲掉 attachCast/stopCast 的微任务链（fake 的 newCDPSession/send 都是已决 Promise）。 */
const settle = () => new Promise((r) => setTimeout(r, 20))

test('stopCast 摘掉 close 监听：unwatch 后活动页 close 监听数回到基线', async (t) => {
  const home = tmpHome(t)
  const { pw, launched } = fakePlaywright()
  const engine = await makeEngine(home, pw)
  await engine.navigate({ url: 'https://a.example/' })
  const page = launched[0].pages()[0]
  /* 基线含 tab 追踪的 page.on('close')，故用增量隔离 cast 的 once 监听。 */
  const baseline = page._listenerCount('close')

  const unwatch = engine.watchFrames(() => {})
  await settle()
  assert.equal(page._listenerCount('close'), baseline + 1, 'attachCast 应注册一个 close 监听')

  unwatch()
  await settle()
  assert.equal(page._listenerCount('close'), baseline, 'stopCast 必须摘掉 close 监听（修复前会遗留 +1）')
  await engine.close()
})

test('切标签页：旧页 close 监听被摘、新页挂上（不累积泄漏）', async (t) => {
  const home = tmpHome(t)
  const { pw, launched } = fakePlaywright()
  const engine = await makeEngine(home, pw)
  await engine.navigate({ url: 'https://a.example/' })
  const ctx = launched[0]
  const pageA = ctx.pages()[0]
  const baseA = pageA._listenerCount('close')

  const unwatch = engine.watchFrames(() => {})
  await settle()
  assert.equal(pageA._listenerCount('close'), baseA + 1)

  await engine.tabsAction({ action: 'new', url: 'https://b.example/' })
  const pageB = ctx.pages().at(-1)
  assert.notEqual(pageB, pageA, '新标签应是另一个页面对象')
  /* 此刻 cast 轮询尚未切页：pageB 只有 tab 追踪基线，先记下来。 */
  const baseB = pageB._listenerCount('close')
  /* castTimer 500ms 轮询跟随 activeTabId，等一轮让它切到新页。 */
  await new Promise((r) => setTimeout(r, 700))
  assert.equal(pageA._listenerCount('close'), baseA, '旧页 cast close 监听应被摘掉')
  assert.equal(pageB._listenerCount('close'), baseB + 1, '新页应挂上 cast close 监听')

  unwatch()
  await settle()
  assert.equal(pageB._listenerCount('close'), baseB, '停播后新页 cast close 监听也摘净')
  await engine.close()
})

test('watch/unwatch 反复 churn：close 监听不累积', async (t) => {
  const home = tmpHome(t)
  const { pw, launched } = fakePlaywright()
  const engine = await makeEngine(home, pw)
  await engine.navigate({ url: 'https://a.example/' })
  const page = launched[0].pages()[0]
  const baseline = page._listenerCount('close')
  for (let i = 0; i < 4; i += 1) {
    const unwatch = engine.watchFrames(() => {})
    await settle()
    assert.equal(page._listenerCount('close'), baseline + 1, `第 ${i} 轮挂上`)
    unwatch()
    await settle()
    assert.equal(page._listenerCount('close'), baseline, `第 ${i} 轮摘净`)
  }
  await engine.close()
})

test('shutdown 清 castTimer 与 frameSubs：watching 归零、500ms 轮询被 clearInterval', async (t) => {
  const home = tmpHome(t)
  const { pw } = fakePlaywright()
  const engine = await makeEngine(home, pw)

  /* 记录 setInterval/clearInterval，定位 castTimer（500ms）并验证回收时被清。 */
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const created = []
  const cleared = new Set()
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...rest) => {
    const h = realSetInterval(fn, ms, ...rest)
    created.push({ h, ms })
    return h
  })
  t.mock.method(globalThis, 'clearInterval', (h) => { cleared.add(h); return realClearInterval(h) })

  await engine.navigate({ url: 'https://a.example/' })
  engine.watchFrames(() => {})
  await settle()
  assert.equal(engine.status().watching, 1, '有观众')
  const castHandles = created.filter((e) => e.ms === 500).map((e) => e.h)
  assert.ok(castHandles.length >= 1, 'watchFrames 应起了 500ms castTimer')

  await engine.close()   /* shutdown */
  assert.equal(engine.status().watching, 0, 'shutdown 必须 frameSubs.clear()（修复前残留 1）')
  for (const h of castHandles) assert.ok(cleared.has(h), 'shutdown 必须 clearInterval(castTimer)')
})