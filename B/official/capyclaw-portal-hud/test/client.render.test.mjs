/**
 * 浏览器半的渲染冒烟测试。
 *
 * 客户端插件是 `window.__ModuleLoader__.load({ id, factory })` 形态的 CJS bundle，
 * 正常只有 dsh 的 web 端会加载它。这里用最小宿主把它跑起来：喂一个假的
 * `__ModuleLoader__`、一个把 `react` / `react-dom` 映射过去的 `require`，再用
 * renderToStaticMarkup 证明「模块能装载、浮标与窗口层都注册上、窗口能按记下的
 * 状态渲染成视口浮窗」——改 UI 后不必起整个 dsh 就能发现语法/结构倒退。
 *
 * 窗口层走 createPortal，而 SSR 不执行 effect、也不支持 portal，所以窗口的
 * 标记断言直接渲染 `__internals.WindowsLayer`（portal 里面的那一层）；
 * 另外单独断言「插槽里渲染出来是空」——这正是修掉「窗口卡在屏幕底部」的关键：
 * 插槽不再自己画窗口，窗口只画在 document.body 上。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'

const require_ = createRequire(import.meta.url)
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const CLIENT = path.join(HERE, '..', 'client', 'client.js')
/** 与 client.js 里的 STORE_KEY 保持一致。 */
const STORE_KEY = 'capyclaw.portalHud.v4'

const PPT = {
  id: 'ppt-workbench',
  title: 'PPT 工作台',
  url: 'http://127.0.0.1:13209/',
  port: 13209,
  count: 7,
}

/** 最小宿主：捕获 factory，提供 react / react-dom 与 localStorage。 */
function loadPlugin(options = {}) {
  const stateResponse = options.stateResponse || { ok: true, total: 7, ports: [PPT] }
  const React = require_('react')
  const ReactDOM = require_('react-dom')
  const server = require_('react-dom/server')
  let captured = null

  const g = globalThis
  const storage = {
    _v: new Map(),
    getItem(key) { return this._v.has(key) ? this._v.get(key) : null },
    setItem(key, value) { this._v.set(key, String(value)) },
    removeItem(key) { this._v.delete(key) },
  }
  if (options.store) storage.setItem(STORE_KEY, JSON.stringify(options.store))

  const appended = []
  g.window = {
    innerWidth: options.width || 1280,
    innerHeight: options.height || 800,
    addEventListener() {},
    removeEventListener() {},
  }
  g.localStorage = storage
  g.getComputedStyle = () => ({ getPropertyValue: () => (options.clearance == null ? '' : String(options.clearance)) })
  g.document = {
    hidden: false,
    documentElement: {},
    body: {
      style: {},
      appendChild(el) { appended.push(el); el.parentNode = this },
      removeChild(el) { const at = appended.indexOf(el); if (at >= 0) appended.splice(at, 1) },
    },
    createElement() {
      return {
        attributes: {},
        setAttribute(name, value) { this.attributes[name] = String(value) },
        parentNode: null,
      }
    },
    addEventListener() {},
    removeEventListener() {},
  }
  g.__ModuleLoader__ = { load({ id, factory }) { captured = { id, factory } } }
  g.window.__ModuleLoader__ = g.__ModuleLoader__
  g.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(stateResponse) })

  const resolver = (name) => {
    if (name === 'react') return React
    if (name === 'react-dom') {
      if (options.withoutReactDom) throw new Error('未安装 react-dom')
      return ReactDOM
    }
    throw new Error(`未预期的依赖: ${name}`)
  }

  const source = fs.readFileSync(CLIENT, 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('require', 'window', 'document', 'localStorage', 'fetch', 'getComputedStyle', source)(
    resolver,
    g.window,
    g.document,
    g.localStorage,
    g.fetch,
    g.getComputedStyle,
  )

  assert.ok(captured, '宿主应收到 `__ModuleLoader__.load` 调用')
  const moduleExports = captured.factory(resolver)
  return { moduleExports, React, server, id: captured.id, storage, appended }
}

/** 跑 apply()，按插槽收集注册项（同一个插槽可以有多个注册项）。 */
function mount(loaded) {
  const registered = {}
  loaded.moduleExports.apply({
    slots: {
      inject(slot, callback) { callback() },
      register(options, Component) {
        if (!registered[options.name]) registered[options.name] = []
        registered[options.name].push({ options, Component })
        return () => {}
      },
    },
  })
  return registered
}

/** 按插槽 + id 找到注册项。 */
function entryOf(registered, slot, id) {
  const list = registered[slot] || []
  const hit = list.find((one) => one.options.id === id)
  assert.ok(hit, `${slot} 应注册 ${id}`)
  return hit
}

/** 装载 + 挂载，返回渲染工具。 */
function boot(options = {}) {
  const loaded = loadPlugin(options)
  const registered = mount(loaded)
  const render = (Component) => loaded.server.renderToStaticMarkup(loaded.React.createElement(Component))
  return { loaded, registered, render, internals: loaded.moduleExports.__internals }
}

const HUD = 'shell.overlay'
const WINDOWS = 'shell.overlay'

/** 面板里记着一扇窗口时的 store。 */
function storeWith(panel) {
  return {
    panels: { [PPT.id]: Object.assign({ meta: PPT }, panel) },
    order: [PPT.id],
    open: false,
  }
}

/** 直接渲染窗口层本体（SSR 里 portal 不渲染）。 */
function renderWindows(options = {}) {
  const booted = boot(options)
  return { html: booted.render(booted.internals.WindowsLayer), ...booted }
}

test('bundle 以 __ModuleLoader__ 协议装载并声明 name/inject', () => {
  const { moduleExports, id } = loadPlugin()
  assert.equal(id, '@capyclaw/portal-hud')
  assert.equal(moduleExports.name, 'portal-hud')
  assert.deepEqual(moduleExports.inject, ['slots'])
})

test('浮标与窗口层都注册在整帧浮层，且是两条独立注册', () => {
  const { registered } = boot()
  const hud = entryOf(registered, HUD, 'capyclaw-portal-hud')
  const windows = entryOf(registered, WINDOWS, 'capyclaw-portal-windows')
  assert.equal(hud.options.order, 90)
  assert.equal(windows.options.order, 91, '窗口层压在浮标之上')
  assert.equal((registered[HUD] || []).length, 2, '同一插槽两条注册，不互相覆盖')
})

test('窗口不再画在插槽里：插槽渲染为空，只在 body 上画', () => {
  const { registered, render } = boot({ store: storeWith({ x: 120, y: 90, w: 560, h: 420 }) })
  const windows = entryOf(registered, WINDOWS, 'capyclaw-portal-windows')
  assert.equal(render(windows.Component), '', '插槽里渲染不出东西（否则就会回到插槽坐标系，卡在屏幕底部）')
})

test('浮标仍是整帧 fixed，徽标 99+ 封顶', () => {
  const { registered, render, internals } = boot()
  const html = render(entryOf(registered, HUD, 'capyclaw-portal-hud').Component)
  assert.match(html, /⧉/, '浮标图标应在')
  assert.match(html, /position:fixed/)
  assert.equal(internals.badgeText(0), '0')
  assert.equal(internals.badgeText(99), '99')
  assert.equal(internals.badgeText(100), '99+')
})

test('窗口层用 createPortal 挂到 document.body（拿不到 react-dom 才退回原地）', () => {
  const { internals } = boot()
  assert.equal(internals.portalsToBody, true, '宿主提供 react-dom 时必须走 portal')
  assert.equal(typeof internals.PortalLayer, 'function')
  const fallback = boot({ withoutReactDom: true })
  assert.equal(fallback.internals.portalsToBody, false, '没有 react-dom 时退回原地渲染')
})

test('窗口常量与 univer-office 的浮窗一致', () => {
  const { W } = loadPlugin().moduleExports.__internals
  assert.equal(W.gutter, 12)
  assert.equal(W.defaultWidth, 560)
  assert.equal(W.defaultHeight, 420)
  assert.equal(W.minWidth, 360)
  assert.equal(W.minHeight, 260)
  assert.equal(W.foldedHeight, 48)
  assert.equal(W.cascade, 24)
  assert.equal(W.zBase, 1200)
})

test('新窗口从右下角层叠落位，并让出顶栏高度', () => {
  const { initialRect, viewport } = loadPlugin({ width: 1280, height: 800, clearance: 40 }).moduleExports.__internals
  const vp = viewport()
  assert.equal(vp.top, 12 + 40, '顶部要加上 --dsh-frame-top-clearance')

  const first = initialRect(0, vp)
  const third = initialRect(2, vp)
  assert.equal(first.w, 560)
  assert.equal(first.h, 420)
  assert.equal(third.x, first.x - 48, '每层错开 24px × 2')
  assert.equal(third.y, first.y + 48)
  assert.ok(first.y >= vp.top, '不能压到 dsh 顶栏')
  assert.ok(first.x + first.w <= 1280 - 12)
})

test('几何夹取：越界回视口，折叠按标题条高度算', () => {
  const { fitRect, viewport } = loadPlugin({ width: 1280, height: 800 }).moduleExports.__internals
  const vp = viewport()
  const off = fitRect({ x: 9999, y: 9999, w: 200, h: 100 }, vp, false)
  assert.ok(off.x <= 1280 - 12 - off.w)
  assert.ok(off.y <= 800 - 12 - off.h)
  assert.equal(off.w, 360, '小于最小宽度要抬到 360')
  assert.equal(off.h, 260, '小于最小高度要抬到 260')

  const folded = fitRect({ x: 100, y: 2000, w: 500, h: 500 }, vp, true)
  assert.ok(folded.y + 48 <= 800 - 12, '折叠后只占 48px 标题条')
})

test('窗口能拖到视口顶部：y 的最小值就是顶栏下沿，而不是某个容器的高度', () => {
  const { moveRect, viewport } = loadPlugin({ width: 1280, height: 800, clearance: 40 }).moduleExports.__internals
  const vp = viewport()
  const start = { x: 200, y: 400, w: 560, h: 420 }
  const up = moveRect(start, 0, -1000, vp, false)
  assert.equal(up.y, vp.top, '一直往上拖，停在顶栏下沿（52），不是停在屏幕底部')
  const down = moveRect(start, 0, 1000, vp, false)
  assert.equal(down.y, 800 - 12 - 420, '往下拖到底就贴视口下沿')
})

test('八向缩放：东/南扩、西/北移原点、触底钉住', () => {
  const { resizeRect, viewport } = loadPlugin().moduleExports.__internals
  const vp = viewport()
  const base = { x: 100, y: 100, w: 500, h: 400 }

  const east = resizeRect(base, 'e', 60, 0, vp, false)
  assert.equal(east.w, 560)
  assert.equal(east.x, 100)

  const west = resizeRect(base, 'w', -40, 0, vp, false)
  assert.equal(west.x, 60)
  assert.equal(west.w, 540)

  const north = resizeRect(base, 'n', 0, -30, vp, false)
  assert.equal(north.y, 70)
  assert.equal(north.h, 430)

  const tiny = resizeRect(base, 'e', -9999, 0, vp, false)
  assert.equal(tiny.w, 360, '不能小于 360')
})

test('记着的窗口渲染成视口浮窗：iframe + 标题 + 控制按钮 + 八向手柄', () => {
  const { html } = renderWindows({
    store: storeWith({ x: 120, y: 90, w: 560, h: 420, folded: false, max: false }),
  })
  assert.match(html, /data-capyclaw-portal-card="ppt-workbench"/)
  assert.match(html, /<iframe/)
  assert.match(html, /PPT 工作台/)
  assert.match(html, /127\.0\.0\.1:13209/)
  assert.equal((html.match(/data-direction=/g) || []).length, 8, '八向手柄')
  assert.match(html, /title="折叠"/)
  assert.match(html, /title="最大化"/)
  assert.match(html, /title="关闭"/)
  assert.match(html, /z-index:1200/, '根层 z-index 与 univer 一致')
  assert.match(html, /pointer-events:none/, '根层不吃指针')
  assert.match(html, /position:fixed/, '根层 fixed，坐标按视口算')
})

test('折叠的窗口只留标题条与左右手柄', () => {
  const { html } = renderWindows({
    store: storeWith({ x: 120, y: 90, w: 560, h: 420, folded: true, max: false }),
  })
  assert.doesNotMatch(html, /<iframe/, '折叠不挂 iframe')
  assert.match(html, /height:48px/, '折叠后 48px')
  assert.equal((html.match(/data-direction=/g) || []).length, 2, '折叠后只留左右')
})

test('默认不再拉系统窗口：窗口上没有那个按钮', () => {
  const { html } = renderWindows({
    store: storeWith({ x: 120, y: 90, w: 560, h: 420, folded: false, max: false }),
  })
  assert.doesNotMatch(html, /在系统窗口打开/)
})

test('最大化只吃顶栏以下：dsh 自己的窗口按钮不被盖住', () => {
  const { html } = renderWindows({
    clearance: 40,
    store: storeWith({ max: true, prev: { x: 120, y: 90, w: 560, h: 420 } }),
  })
  // top = gutter(12) + clearance(40)
  assert.match(html, /top:52px/, '最大化窗口从 dsh 顶栏下方开始')
  assert.match(html, /bottom:12px/)
  assert.match(html, /left:12px/)
  assert.match(html, /right:12px/)
  assert.match(html, /z-index:1310/, '最大化压在其他窗口之上')
  assert.match(html, /title="还原大小"/, '最大化后仍有还原入口')
})

test('宿主没发布顶栏高度时也不当 0：按平台标记兜底', () => {
  const loaded = loadPlugin({ store: storeWith({ x: 1, y: 1, w: 560, h: 420 }) })
  // 有 data-windows-titlebar 但拿不到 CSS 变量 → viewport.top 至少 gutter + 32
  globalThis.document.documentElement = {
    getAttribute: (name) => (name === 'data-platform' ? 'win32' : null),
    hasAttribute: (name) => name === 'data-windows-titlebar',
  }
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' })
  const vp = loaded.moduleExports.__internals.viewport()
  assert.equal(vp.top, 12 + 32, 'Windows 有标题栏时必须留出 32px 兜底')
})

test('宿主半报错时如实显示，不伪装成空列表', () => {
  const { stateView } = loadPlugin().moduleExports.__internals
  const failed = stateView({ ok: false, error: 'portal 模块未装载' })
  assert.equal(failed.kind, 'error')
  assert.match(failed.error, /portal 模块未装载/)
  assert.equal(stateView({ ok: true, total: 0, ports: [] }).kind, 'empty')
  assert.equal(stateView({ ok: true, total: 1, ports: [PPT] }).kind, 'list')
})

test('记忆键升级到 v4，且 store 能读回窗口几何', () => {
  const loaded = loadPlugin({ store: storeWith({ x: 42, y: 64, w: 600, h: 480, folded: false, max: false }) })
  const { store } = loaded.moduleExports.__internals
  assert.ok(loaded.storage.getItem(STORE_KEY), '读取 v4 记忆键')
  const state = store.get()
  assert.equal(state.panels[PPT.id].x, 42)
  assert.equal(state.panels[PPT.id].w, 600)
})
