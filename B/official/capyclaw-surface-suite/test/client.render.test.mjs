/**
 * 浏览器半的渲染冒烟测试。
 *
 * 和 portal-hud 的同名测试一样：客户端插件是 `window.__ModuleLoader__.load({ id, factory })`
 * 形态的 CJS bundle，这里用最小宿主把它跑起来（假 `__ModuleLoader__`、react/react-dom、
 * localStorage、document），再渲染统一窗口外壳 `WindowFrame`，证明：
 *   - 模块能装载、插槽注册上、对外入口都在；
 *   - 外壳按「一圈描边 + 投影 + 圆角」画同一套窗（原生浮窗与 iframe 子窗共用）；
 *   - portal-hud 依赖的 `window.__CAPYCLAW_WINDOW_FRAME__` 真的挂出来了。
 *
 * SSR 不执行 effect、也不支持 portal，所以只断言静态标记；交互（拖拽/回主窗）不在这里测。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'

const require_ = createRequire(import.meta.url)
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const CLIENT = path.join(HERE, '..', 'client', 'client.js')
const STORE_KEY = 'capyclaw.surface.main.v1'

function loadPlugin(options = {}) {
  const React = require_('react')
  const ReactDOM = require_('react-dom')
  const server = require_('react-dom/server')
  const g = globalThis
  let captured = null

  const storage = {
    _v: new Map(),
    getItem(key) { return this._v.has(key) ? this._v.get(key) : null },
    setItem(key, value) { this._v.set(key, String(value)) },
    removeItem(key) { this._v.delete(key) },
  }
  if (options.mainId) storage.setItem(STORE_KEY, JSON.stringify({ id: options.mainId }))

  g.window = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { href: 'http://127.0.0.1:11757/' },
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  }
  g.localStorage = storage
  g.getComputedStyle = g.window.getComputedStyle
  g.CustomEvent = class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail } }
  g.document = {
    hidden: false,
    documentElement: {},
    body: { style: {}, backgroundColor: '#ffffff', appendChild() {}, removeChild() {} },
    querySelector() { return null },
    createElement() { return { attributes: {}, setAttribute(n, v) { this.attributes[n] = String(v) }, classList: { add() {} }, parentNode: null } },
    addEventListener() {},
    removeEventListener() {},
  }
  /* 互换位置要搬真实会话面板：给它一颗假节点，能记下被钉在哪儿。 */
  if (options.conversationRoot) {
    const root = options.conversationRoot
    g.document.querySelector = (selector) => (selector === '[data-conversation-content]' ? root.body : null)
    g.MutationObserver = class MutationObserver { observe() {} disconnect() {} }
    g.window.MutationObserver = g.MutationObserver
  }
  g.__ModuleLoader__ = { load({ id, factory }) { captured = { id, factory } } }
  g.window.__ModuleLoader__ = g.__ModuleLoader__
  g.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, surfaces: [] }) })

  const resolver = (name) => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    throw new Error(`未预期的依赖: ${name}`)
  }

  const source = fs.readFileSync(CLIENT, 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('require', 'window', 'document', 'localStorage', 'fetch', 'getComputedStyle', 'CustomEvent', source)(
    resolver,
    g.window,
    g.document,
    g.localStorage,
    g.fetch,
    g.getComputedStyle,
    g.CustomEvent,
  )

  assert.ok(captured, '宿主应收到 `__ModuleLoader__.load` 调用')
  const moduleExports = captured.factory(resolver)
  return { moduleExports, React, server, id: captured.id, window: g.window }
}

/** 跑 apply()，按插槽收集注册项，并返回 apply 期间挂出来的全局入口。 */
function mount(loaded) {
  const registered = {}
  loaded.moduleExports.apply({
    slots: {
      inject(slot, callback) { callback() },
      register(options, Component) {
        registered[options.name] = registered[options.name] || []
        registered[options.name].push({ options, Component })
        return () => {}
      },
    },
  })
  return registered
}

function boot(options = {}) {
  const loaded = loadPlugin(options)
  const registered = mount(loaded)
  const render = (element) => loaded.server.renderToStaticMarkup(element)
  return { loaded, registered, render, window: loaded.window }
}

test('bundle 以 __ModuleLoader__ 协议装载并声明 name/inject', () => {
  const { moduleExports, id } = loadPlugin()
  assert.equal(id, '@capyclaw/surface-suite')
  assert.equal(moduleExports.name, 'surface-suite')
  assert.deepEqual(moduleExports.inject, ['slots'])
})

test('两个浮层都注册到 shell.overlay（主窗画布 92、原生浮窗 93）', () => {
  const { registered } = boot()
  const list = registered['shell.overlay'] || []
  const ids = list.map((one) => one.options.id).sort()
  assert.deepEqual(ids, ['capyclaw-surface-main', 'capyclaw-surface-native'])
  const orders = list.map((one) => one.options.order).sort((a, b) => a - b)
  assert.deepEqual(orders, [92, 93])
})

test('apply 之后对外挂出统一窗口外壳、原生会话入口与表面路由', () => {
  const { window } = boot()
  assert.equal(typeof window.__CAPYCLAW_WINDOW_FRAME__, 'function', 'portal-hud 要靠它画同一套窗')
  assert.equal(typeof window.__CAPYCLAW_NATIVE_CHAT__.open, 'function')
  assert.equal(typeof window.__CAPYCLAW_NATIVE_CHAT__.close, 'function')
  assert.equal(typeof window.__CAPYCLAW_SURFACE_UI__.promote, 'function')
  assert.equal(typeof window.__CAPYCLAW_SURFACE_UI__.demote, 'function')
})

test('iframe 子窗的外壳：同一圈描边 + 投影 + 圆角，内容整块交给它', () => {
  const { render, window, loaded } = boot()
  const React = loaded.React
  const html = render(React.createElement(window.__CAPYCLAW_WINDOW_FRAME__, {
    variant: 'frame',
    rect: { x: 120, y: 96, w: 560, h: 420 },
    title: 'PPT 工作台',
    z: 1200,
    children: React.createElement('iframe', { src: '/capyclaw/ppt/', title: 'PPT' }),
  }))
  assert.match(html, /data-capyclaw-window-frame="frame"/)
  assert.match(html, /left:120px/)
  assert.match(html, /top:96px/)
  assert.match(html, /width:560px/)
  assert.match(html, /height:420px/)
  /* 与原生浮窗完全同一套外观参数，别再各画一套标题栏。 */
  assert.match(html, /border:1px solid rgba\(127,127,127,0\.22\)/)
  assert.match(html, /box-shadow:0 18px 48px rgba\(0,0,0,0\.22\)/)
  assert.match(html, /border-radius:10px/)
  assert.match(html, /<iframe src="\/capyclaw\/ppt\/"/)
})

test('原生浮窗的外壳：透明、不吃指针，内容在下面那层 DOM 里', () => {
  const { render, window, loaded } = boot()
  const React = loaded.React
  const html = render(React.createElement(window.__CAPYCLAW_WINDOW_FRAME__, {
    variant: 'native',
    rect: { x: 700, y: 120, w: 600, h: 520 },
    title: '原生会话',
    children: React.createElement('div', { 'data-hint': '1' }, '会话在浮窗里'),
  }))
  assert.match(html, /data-capyclaw-window-frame="native"/)
  assert.match(html, /background:transparent/)
  assert.match(html, /pointer-events:none/)
  assert.match(html, /会话在浮窗里/)
})

test('外壳自己不吃溢出：胶囊挂在窗口上沿外面，不能被裁掉', () => {
  const { render, window, loaded } = boot()
  const React = loaded.React
  const html = render(React.createElement(window.__CAPYCLAW_WINDOW_FRAME__, {
    variant: 'frame',
    rect: { x: 40, y: 60, w: 500, h: 400 },
    title: 'PPT 工作台',
    subtitle: '/capyclaw/ppt/s/session-68ef8bf6/ · 会话 68ef8bf6',
    children: React.createElement('iframe', { src: '/capyclaw/ppt/' }),
  }))
  assert.match(html, /overflow:visible/, '外壳不裁，否则 top:-13 的胶囊连同按钮一起消失')
  assert.match(html, /inset:0;overflow:hidden/, '内容层自己收边，圆角不外溢')
})

test('折叠成一条时胶囊常驻：标题与按钮还看得见', () => {
  const { render, window, loaded } = boot()
  const React = loaded.React
  const html = render(React.createElement(window.__CAPYCLAW_WINDOW_FRAME__, {
    variant: 'frame',
    rect: { x: 40, y: 60, w: 500, h: 400 },
    title: 'PPT 工作台',
    folded: true,
    foldedHeight: 48,
    pinned: true,
    onClose: () => {},
  }))
  assert.match(html, /data-capyclaw-window-chrome="1"/, '折叠时胶囊不再等悬停')
  assert.match(html, /PPT 工作台/)
  assert.match(html, /height:48px/)
})

test('外壳接受 portal-hud 的几何规则与动作列表（回主窗 / 收起 / 最大化 / 关闭）', () => {
  const { render, window, loaded } = boot()
  const React = loaded.React
  const seen = []
  const html = render(React.createElement(window.__CAPYCLAW_WINDOW_FRAME__, {
    variant: 'frame',
    rect: { x: 40, y: 60, w: 500, h: 400 },
    title: 'PPT 工作台',
    actions: [
      { key: 'main', label: '回主窗', onClick: () => seen.push('main') },
      { key: 'fold', label: '收起', onClick: () => seen.push('fold') },
    ],
    onClose: () => seen.push('close'),
  }))
  /* 胶囊默认不渲染（指针贴上沿才浮出），所以只断言几何与外壳参数被吃进去了。 */
  assert.match(html, /left:40px/)
  assert.match(html, /border-radius:10px/)
  assert.equal(seen.length, 0)
})

/* ---------------- 主窗 ↔ 副窗互换（那个只有一个功能的按钮） ---------------- */

/** 一颗假会话面板：记下被钉在哪儿、原始 style 是什么。 */
function conversationRoot() {
  const panel = {
    written: {},
    raw: '',
    style: {
      setProperty(key, value) { panel.written[key] = String(value) },
      removeProperty(key) { delete panel.written[key] },
    },
    getAttribute(name) { return name === 'style' ? panel.raw : null },
    setAttribute(name, value) { if (name === 'style') panel.raw = String(value) },
    removeAttribute(name) { if (name === 'style') panel.raw = '' },
    parentElement: null,
  }
  return { body: { parentElement: panel }, panel }
}

test('互换：会话搬到副窗那块矩形上，副窗内容提到主区', () => {
  const root = conversationRoot()
  const { window } = boot({ conversationRoot: root })
  let closed = null
  let opened = null
  window.__CAPYCLAW_PORTAL_HUD__ = {
    current: () => ({
      id: 'ppt-workbench',
      title: 'PPT 工作台',
      route: '/capyclaw/ppt/',
      rect: { x: 900, y: 120, w: 560, h: 420 },
    }),
    close: (id) => { closed = id },
    open: (arg) => { opened = arg; return true },
  }

  assert.equal(window.__CAPYCLAW_SURFACE_UI__.swap(), true)
  assert.equal(window.__CAPYCLAW_NATIVE_CHAT__.isOpen(), true, '会话进浮窗')
  assert.equal(root.panel.written.left, '900px', '就落在副窗原来的位置上')
  assert.equal(root.panel.written.top, '120px')
  assert.equal(closed, 'ppt-workbench', '副窗让位')
  assert.equal(window.__CAPYCLAW_SURFACE_UI__.current(), 'ppt-workbench', '副窗内容提到主区')
  assert.equal(opened, null, '这一趟不开新窗')

  assert.equal(window.__CAPYCLAW_SURFACE_UI__.swap(), true)
  assert.equal(window.__CAPYCLAW_NATIVE_CHAT__.isOpen(), false, '会话回聊天区')
  assert.equal(opened && opened.id, 'ppt-workbench', '副窗在工作台腾出的地方重新开出来')
  assert.deepEqual(opened.rect, { x: 900, y: 120, w: 560, h: 420 })
})

test('互换：没有可搬的会话面板时返回 false，不炸也不假装成功', () => {
  const { window } = boot()
  assert.equal(typeof window.__CAPYCLAW_SURFACE_UI__.swap, 'function')
  assert.equal(window.__CAPYCLAW_SURFACE_UI__.swap(), false)
  assert.equal(window.__CAPYCLAW_NATIVE_CHAT__.isOpen(), false)
})
