/**
 * 卸载对称性回归（portal-hud）。
 *
 * 钉住「装载时挂上的东西，卸载时全部摘掉」，并守住 cordis ctx.effect 的真实契约：
 *   ctx.effect(cb) **立即**执行 cb，把 cb 的**返回值**（函数）登记成卸载清理；
 *   cb 返回 undefined 则不登记任何清理（见 @deepseek-ai/cordis lib/index.js:436-438）。
 * 因此「在 cb 里直接摘监听」会在装载当场就摘掉（监听根本没生效）——本文件的
 * 「装载后监听仍在」断言专门防这种倒退。
 *
 * 覆盖：
 *   - capyclaw:dock 死契约已清：装载不挂 dock 监听、internals 不再暴露 onDock（PH-Leak-1 回归）；
 *   - click 链接拦截监听装载挂 / 卸载摘（旧实现 cb 里直接摘 ⇒ 拦截永不生效，已修）；
 *   - 独占全局 __CAPYCLAW_SURFACE_UI__ / __CAPYCLAW_PORTAL_HUD__ 卸载归还，
 *     共享的 __CAPYCLAW_WINDOW_KIT__ 不动；身份校验只滚自己那份（PH-Leak-2）；
 *   - 浮层 entry 卸载撤（PH-Leak-3，防御性，cordis slots.inject 本会自动撤）；
 *   - 宿主半 __DSH_PORTAL_HUD__ 诊断出口卸载归还（PH-host-1）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { writeProfile, suiteRows } from './_profile.mjs'

const require_ = createRequire(import.meta.url)
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const CLIENT = path.join(HERE, '..', '..', 'capyclaw-portal-hud', 'client', 'client.js')
const KIT_CLIENT = path.join(HERE, '..', '..', '..', '..', 'layers', 'l2-libraries', 'capyclaw-window-kit', 'client', 'client.js')
const STORE_KEY = 'capyclaw.portalHud.v5'

/* ── 几何底座（与 client.js require 的同一份）───────────────────────────── */
function loadWindowKit() {
  let captured = null
  const prev = globalThis.__ModuleLoader__
  globalThis.__ModuleLoader__ = { load({ id, factory }) { captured = { id, factory } } }
  const src = fs.readFileSync(KIT_CLIENT, 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('window', src)({ __ModuleLoader__: globalThis.__ModuleLoader__ })
  globalThis.__ModuleLoader__ = prev
  return captured.factory(() => { throw new Error('window-kit 不应有依赖') })
}
const WINDOW_KIT_MODULE = loadWindowKit()

/* ── 录音式 window / document：监听挂没挂、摘没摘都记下来 ───────────────── */
function makeRecorder() {
  const map = {}
  return {
    map,
    addEventListener(type, fn, capture) { (map[type] || (map[type] = [])).push({ fn, capture: !!capture }) },
    removeEventListener(type, fn) {
      const list = map[type] || []
      const at = list.findIndex((one) => one.fn === fn)
      if (at >= 0) list.splice(at, 1)
    },
    count(type) { return (map[type] || []).length },
    has(type, fn) { return (map[type] || []).some((one) => one.fn === fn) },
  }
}

/** 装载浏览器半 bundle，window/document 用录音器。 */
function loadClient() {
  const React = require_('react')
  const ReactDOM = require_('react-dom')
  const storage = {
    _v: new Map(),
    getItem(k) { return this._v.has(k) ? this._v.get(k) : null },
    setItem(k, v) { this._v.set(k, String(v)) },
    removeItem(k) { this._v.delete(k) },
  }
  const winRec = makeRecorder()
  const docRec = makeRecorder()
  const window = {
    innerWidth: 1280, innerHeight: 800,
    location: { href: 'http://127.0.0.1:10170/' },
    localStorage: storage,
    addEventListener: winRec.addEventListener.bind(winRec),
    removeEventListener: winRec.removeEventListener.bind(winRec),
    dispatchEvent() { return true },
    setInterval() { return 0 }, clearInterval() {},
    setTimeout() { return 0 }, clearTimeout() {},
  }
  const document = {
    hidden: false,
    documentElement: { style: {} },
    body: { style: {}, appendChild() {}, removeChild() {} },
    createElement() { return { style: {}, setAttribute() {}, attributes: {} } },
    addEventListener: docRec.addEventListener.bind(docRec),
    removeEventListener: docRec.removeEventListener.bind(docRec),
    querySelector() { return null },
    querySelectorAll() { return [] },
    getElementById() { return null },
  }
  const resolver = (name) => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    if (name === '@capyclaw/window-kit') return WINDOW_KIT_MODULE
    throw new Error(`未预期的依赖: ${name}`)
  }
  let captured = null
  const prevLoader = globalThis.__ModuleLoader__
  globalThis.__ModuleLoader__ = { load({ id, factory }) { captured = { id, factory } } }
  window.__ModuleLoader__ = globalThis.__ModuleLoader__
  const source = fs.readFileSync(CLIENT, 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('require', 'window', 'document', 'localStorage', 'fetch', 'getComputedStyle', source)(
    resolver, window, document, storage,
    () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, surfaces: [] }) }),
    () => ({ position: 'static', getPropertyValue: () => '' }),
  )
  globalThis.__ModuleLoader__ = prevLoader
  const moduleExports = captured.factory(resolver)
  return { moduleExports, window, document, winRec, docRec, internals: moduleExports.__internals }
}

/** cordis  faithful 的 ctx：effect 立即跑 cb、收返回值当卸载清理；dispose 倒序跑。 */
function makeCtx() {
  const disposers = []
  const registered = {}
  const ctx = {
    name: 'portal-hud-test',
    /* 0.3 的 ctx 是 Cordis Proxy：slots 只能运行时 ctx.get 拿，不能直接 ctx.slots。
     * 这里用 get() 模拟同一契约，mountOverlay 才会走真实登记路径。 */
    get(name) {
      return name === 'slots' ? ctx.slots : undefined
    },
    slots: {
      inject(slot, cb) {
        const undo = cb()
        let done = false
        return () => { if (!done && typeof undo === 'function') { done = true; undo() } }
      },
      register(spec, Comp) {
        const list = registered[spec.name] || (registered[spec.name] = [])
        const item = { spec, Comp }
        list.push(item)
        return () => { const at = list.indexOf(item); if (at >= 0) list.splice(at, 1) }
      },
    },
    effect(cb) {
      const dispose = cb()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  let disposed = false
  ctx.dispose = () => {
    if (disposed) return
    disposed = true
    for (const fn of disposers.splice(0).reverse()) { try { fn() } catch (error) { /* 忽略 */ } }
  }
  return { ctx, registered }
}

function bootClient() {
  const loaded = loadClient()
  const { ctx, registered } = makeCtx()
  loaded.moduleExports.apply(ctx)
  return { ...loaded, ctx, registered }
}

/* ── PH-Leak-1（回归）：dock 死契约已清——装载不挂监听、不再暴露 onDock ────── */
test('capyclaw:dock 监听：装载不挂、internals 不再暴露 onDock', () => {
  const b = bootClient()
  assert.equal(b.winRec.count('capyclaw:dock'), 0, '装载不应再挂 dock 监听（死契约已清）')
  assert.equal(b.internals.onDock, undefined, 'internals 不应再暴露 onDock')
  b.ctx.dispose()
  assert.equal(b.winRec.count('capyclaw:dock'), 0, '卸载后仍无 dock 监听')
})

/* ── click 链接拦截：旧实现在 cb 里直接摘 ⇒ 装载当场就没了。修后装载仍在 ── */
test('click 链接拦截监听：装载后仍在（拦截真生效），卸载摘掉', () => {
  const b = bootClient()
  const onClick = b.internals.onStageLinkClick
  assert.equal(b.docRec.count('click'), 1, '装载应挂一条 click 捕获监听')
  assert.ok(b.docRec.has('click', onClick), '挂的应是 onStageLinkClick 本体')
  assert.ok(b.docRec.map.click[0].capture === true, '应是捕获阶段')
  b.ctx.dispose()
  assert.equal(b.docRec.count('click'), 0, '卸载应摘掉 click 监听')
})

/* ── PH-Leak-2：独占全局卸载归还，共享 kit 全局不动 ─────────────────────── */
test('独占全局卸载归还，共享 __CAPYCLAW_WINDOW_KIT__ 保留', () => {
  const b = bootClient()
  assert.ok(b.window.__CAPYCLAW_SURFACE_UI__, '装载应发 __CAPYCLAW_SURFACE_UI__')
  assert.ok(b.window.__CAPYCLAW_PORTAL_HUD__, '装载应发 __CAPYCLAW_PORTAL_HUD__')
  assert.ok(b.window.__CAPYCLAW_WINDOW_KIT__, '装载应发几何底座全局')
  b.ctx.dispose()
  assert.equal(b.window.__CAPYCLAW_SURFACE_UI__, undefined, '卸载应归还 __CAPYCLAW_SURFACE_UI__')
  assert.equal(b.window.__CAPYCLAW_PORTAL_HUD__, undefined, '卸载应归还 __CAPYCLAW_PORTAL_HUD__')
  assert.ok(b.window.__CAPYCLAW_WINDOW_KIT__, '共享 kit 全局归 chat-dock 账本管，本包卸载不动它')
})

test('全局归还按身份校验：二次装载的新实例不被旧卸载误删', () => {
  const b = bootClient()
  const sentinel = { marker: 'second-instance' }
  b.window.__CAPYCLAW_PORTAL_HUD__ = sentinel
  b.window.__CAPYCLAW_SURFACE_UI__ = sentinel
  b.ctx.dispose()
  assert.equal(b.window.__CAPYCLAW_PORTAL_HUD__, sentinel, '身份不符就不删，保住新实例')
  assert.equal(b.window.__CAPYCLAW_SURFACE_UI__, sentinel, '身份不符就不删，保住新实例')
})

/* ── PH-Leak-3：浮层 entry 卸载撤（防御性）──────────────────────────────── */
test('浮层两条 entry 装载登记、卸载撤掉', () => {
  const b = bootClient()
  const list = b.registered['shell.overlay'] || []
  assert.equal(list.length, 2, 'StageDriver + PortalWindows 两条')
  assert.ok(list.some((one) => one.spec.id === 'capyclaw-portal-hud'))
  assert.ok(list.some((one) => one.spec.id === 'capyclaw-portal-windows'))
  b.ctx.dispose()
  assert.equal((b.registered['shell.overlay'] || []).length, 0, '卸载应撤掉浮层 entry')
})

test('重复卸载幂等：不抛错、监听保持已摘', () => {
  const b = bootClient()
  b.ctx.dispose()
  b.ctx.dispose()
  assert.equal(b.winRec.count('capyclaw:dock'), 0)
  assert.equal(b.docRec.count('click'), 0)
})

/* ── PH-host-1：宿主半诊断出口卸载归还 ─────────────────────────────────── */
test('宿主半 __DSH_PORTAL_HUD__ 装载设置、卸载归还（身份校验）', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'portal-hud-teardown-'))
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'test'
  writeProfile(home, 'test', ['@capyclaw/ppt-suite'], {
    '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
  })
  const { __hudInternals } = await import('../index.js')
  const disposers = []
  const ctx = {
    effect(cb) { const d = cb(); if (typeof d === 'function') disposers.push(d) },
  }
  __hudInternals.activate(ctx)
  assert.ok(globalThis.__DSH_PORTAL_HUD__, '装载应设诊断出口')
  assert.equal(typeof __hudInternals.route, 'function', '单一前缀分发器存在（state/wall/claim 由它分派）')
  const mine = globalThis.__DSH_PORTAL_HUD__
  for (const fn of disposers.splice(0).reverse()) fn()
  assert.equal(globalThis.__DSH_PORTAL_HUD__, undefined, '卸载应归还诊断出口')
  /* 身份校验：换了新实例就不删。 */
  __hudInternals.activate(ctx)
  const sentinel = { marker: 'second' }
  globalThis.__DSH_PORTAL_HUD__ = sentinel
  for (const fn of disposers.splice(0).reverse()) fn()
  assert.equal(globalThis.__DSH_PORTAL_HUD__, sentinel, '身份不符保住新实例')
  delete globalThis.__DSH_PORTAL_HUD__
})
