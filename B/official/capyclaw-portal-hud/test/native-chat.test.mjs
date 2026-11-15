/**
 * 会话浮窗单测：把 dsh 自己的会话面板钉到副窗矩形上。
 *
 * 这一段现在就在 `client/client.js` 里 —— 和窗口外壳、几何、互换同一份文件、
 * 同一个 `apply`。所以这里只装**一份**客户端，不需要像以前那样先把另一个包的
 * 全局（`window.__CAPYCLAW_WINDOW_KIT__` / `__CAPYCLAW_SURFACE_UI__`）假装搭好。
 *
 * SSR 不执行 effect、也不支持 portal，所以这里断言的是「钉/DOM 上发生了什么」与
 * 「静态标记长什么样」；拖拽这类交互在 swap-contract 与实机探针里覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'

const require_ = createRequire(import.meta.url)
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const CLIENT = path.join(HERE, '..', 'client', 'client.js')
const HUD_STORE_KEY = 'capyclaw.portalHud.v5'
const NATIVE_KEY = 'capyclaw.surface.nativeRect.v1'
const LEGACY_KEY = 'capyclaw.surface.main.v2'
const CHAT_WINDOW_ATTR = 'data-capyclaw-chat-window'
const CHAT_WINDOW_SAVED_ATTR = 'data-capyclaw-chat-window-saved'
const CHAT_WINDOW_STYLE_ID = 'capyclaw-chat-window-style'

const MAIN = { left: 0, top: 0, width: 900, height: 600 }

/** 一颗假会话面板：记下被钉在哪儿、原始 style 是什么，带一只能记住写入的输入框座位。 */
function conversation() {
  const seat = {
    written: {},
    raw: '',
    style: {
      setProperty(key, value) { seat.written[key] = String(value) },
      removeProperty(key) { delete seat.written[key] },
    },
    getAttribute(name) { return name === 'style' ? seat.raw : null },
    setAttribute(name, value) { if (name === 'style') seat.raw = String(value) },
    removeAttribute(name) { if (name === 'style') seat.raw = '' },
    getBoundingClientRect: () => ({ left: 0, top: 500, width: 800, height: 64 }),
  }
  const panel = {
    written: {},
    raw: '',
    attrs: {},
    style: {
      position: '',
      setProperty(key, value) {
        panel.written[key] = String(value)
        if (key === 'position') panel.style.position = String(value)
      },
      removeProperty(key) {
        delete panel.written[key]
        if (key === 'position') panel.style.position = ''
      },
    },
    getAttribute(name) {
      if (name === 'style') return panel.raw
      return panel.attrs[name] === undefined ? null : panel.attrs[name]
    },
    setAttribute(name, value) {
      if (name === 'style') { panel.raw = String(value); panel.written = {} }
      else panel.attrs[name] = String(value)
    },
    removeAttribute(name) {
      if (name === 'style') { panel.raw = ''; panel.written = {} }
      else delete panel.attrs[name]
    },
    querySelector(selector) { return selector === '[data-composer-seat]' ? seat : null },
    getBoundingClientRect: () => ({ left: MAIN.left, top: MAIN.top, width: MAIN.width, height: MAIN.height }),
    parentElement: null,
  }
  return { body: { parentElement: panel }, panel, seat }
}

/** 装客户端：一个假宿主 + 一颗可选的假会话面板。 */
function boot(options = {}) {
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
  if (options.rect) storage.setItem(NATIVE_KEY, JSON.stringify(options.rect))
  if (options.legacy) storage.setItem(LEGACY_KEY, JSON.stringify({ id: options.legacy }))
  storage.setItem(HUD_STORE_KEY, JSON.stringify({ panels: {}, order: [], open: false }))

  const conv = options.conversation || conversation()
  const headNodes = []
  const rootVars = {}
  const windows = { innerWidth: options.width || 1440, innerHeight: options.height || 900 }
  const listeners = {}

  g.window = {
    get innerWidth() { return windows.innerWidth },
    get innerHeight() { return windows.innerHeight },
    location: { href: 'http://127.0.0.1:12979/' },
    localStorage: storage,
    addEventListener(type, handler) { (listeners[type] = listeners[type] || []).push(handler) },
    removeEventListener(type, handler) {
      if (listeners[type]) listeners[type] = listeners[type].filter((one) => one !== handler)
    },
    dispatchEvent() {},
    /* 测试用：改完 innerWidth/innerHeight 再敲一下，等价于 dsh 窗口被拖大拖小。 */
    __setSize(width, height) { windows.innerWidth = width; windows.innerHeight = height },
    __fire(type) { (listeners[type] || []).forEach((handler) => handler({ type })) },
    getComputedStyle: () => ({ backgroundColor: '#ffffff', getPropertyValue: () => '' }),
    MutationObserver: class MutationObserver { observe() {} disconnect() {} },
  }
  g.localStorage = storage
  g.getComputedStyle = g.window.getComputedStyle
  g.MutationObserver = g.window.MutationObserver
  g.document = {
    hidden: false,
    documentElement: {
      style: {
        setProperty(key, value) { rootVars[key] = String(value) },
        getPropertyValue(key) { return rootVars[key] || '' },
      },
    },
    body: { style: {}, backgroundColor: '#ffffff', appendChild() {}, removeChild() {} },
    head: { appendChild(node) { headNodes.push(node) } },
    getElementById(id) { return headNodes.find((one) => one.id === id) || null },
    querySelector(selector) {
      if (selector === '[data-conversation-content]') return conv.body
      if (selector === '[data-composer-seat]') return conv.seat
      if (selector.indexOf('_mainPanel') >= 0) return conv.body.parentElement
      return null
    },
    querySelectorAll(selector) { return selector === `[${CHAT_WINDOW_ATTR}]` ? options.stale || [] : [] },
    createElement() { return { id: '', textContent: '', attributes: {}, setAttribute(n, v) { this.attributes[n] = String(v) }, parentNode: null } },
    addEventListener() {},
    removeEventListener() {},
  }
  g.__ModuleLoader__ = { load(entry) { captured = entry } }
  g.window.__ModuleLoader__ = g.__ModuleLoader__
  g.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, surfaces: [], sessions: [] }) })

  const resolver = (name) => {
    if (name === 'react') return React
    /* SSR 不支持 portal：要断言「会话浮窗画出来长什么样」时把 createPortal 换成直通，
     * 结构不变、只是没了传送门。 */
    if (name === 'react-dom') return Object.assign({}, ReactDOM, { createPortal: (node) => node })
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
  const registered = {}
  moduleExports.apply({
    slots: {
      inject(slot, callback) { callback() },
      register(spec, Component) {
        const key = (spec && (spec.name || spec.spec && spec.spec.name)) || 'shell.overlay'
        if (!registered[key]) registered[key] = []
        registered[key].push({ options: spec, Component })
        return () => {}
      },
    },
  })

  const native = (registered['shell.overlay'] || []).find((one) => {
    const id = (one.options && one.options.id) || (one.options && one.options.spec && one.options.spec.id)
    return id === 'capyclaw-portal-native'
  })

  return {
    window: g.window,
    internals: moduleExports.__internals,
    chat: g.window.__CAPYCLAW_NATIVE_CHAT__,
    ui: g.window.__CAPYCLAW_SURFACE_UI__,
    conv,
    headNodes,
    rootVars,
    storage,
    React,
    native,
    render: (element) => server.renderToStaticMarkup(element),
  }
}

test('钉住会话：面板改成 fixed、钉在窗口矩形上，并留下「原样」的存根', () => {
  const booted = boot()
  assert.equal(booted.chat.open({ x: 300, y: 90, w: 500, h: 380 }), true)

  const panel = booted.conv.panel
  assert.equal(panel.written.position, 'fixed', '钉住的是面板本身')
  assert.equal(panel.written.left, '300px')
  assert.equal(panel.written.top, '90px')
  assert.equal(panel.written.width, '500px')
  assert.equal(panel.written.height, '380px')
  assert.equal(panel.attrs[CHAT_WINDOW_ATTR], '', '打上标记，输入框那条规则才认得出它')
  assert.equal(typeof panel.attrs[CHAT_WINDOW_SAVED_ATTR], 'string', '原样存在元素上：换一版代码再重载也还得出')
})

test('关掉会话：面板回到流程里，标记与存根都摘干净', () => {
  const booted = boot()
  booted.chat.open({ x: 300, y: 90, w: 500, h: 380 })
  booted.chat.close()
  assert.equal(booted.chat.isOpen(), false)

  const panel = booted.conv.panel
  assert.equal(panel.written.position, undefined, '不再固定定位')
  assert.equal(panel.attrs[CHAT_WINDOW_ATTR], undefined)
  assert.equal(panel.attrs[CHAT_WINDOW_SAVED_ATTR], undefined)
})

test('输入框：一条全局规则 + 三个 CSS 变量，座位自己一笔都不写', () => {
  const booted = boot()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })

  const style = booted.headNodes.find((one) => one.id === CHAT_WINDOW_STYLE_ID)
  assert.ok(style, '钉住时要注入那条全局规则')
  const css = style.textContent
  assert.match(css, new RegExp(`\\[${CHAT_WINDOW_ATTR}\\] \\[data-composer-seat\\]`), '规则挂在钉住的标记上')
  assert.match(css, /position:fixed/)
  assert.match(css, /--capyclaw-chat-composer-left/)
  assert.match(css, /--capyclaw-chat-composer-right/)
  assert.match(css, /--capyclaw-chat-composer-bottom/)
  assert.doesNotMatch(css, /display:\s*none/, '不许藏掉：那是唯一一套输入框')
  assert.equal(css.match(/\{/g).length, 1, '一条规则，不做两层')

  /* 面板占 900×600、视口 1440×900 ⇒ 左 0、右 540、下 300。 */
  assert.equal(booted.rootVars['--capyclaw-chat-composer-left'], '0px')
  assert.equal(booted.rootVars['--capyclaw-chat-composer-right'], '540px')
  assert.equal(booted.rootVars['--capyclaw-chat-composer-bottom'], '300px')
  assert.deepEqual(booted.conv.seat.written, {}, '座位自己一笔都不写：几何只有一个出口')
})

test('收起 / 展开：收起时放开面板、只剩那枚 ⠿；展开又钉回原来的矩形', () => {
  const booted = boot()
  booted.chat.open({ x: 100, y: 100, w: 500, h: 400 })
  const panel = booted.conv.panel
  assert.equal(panel.written.position, 'fixed')

  assert.equal(booted.chat.collapse(), true)
  assert.equal(booted.chat.collapsed(), true)
  assert.equal(booted.chat.isOpen(), true, '收起不是关掉：窗还在')
  assert.equal(panel.written.position, undefined, '收起要把面板放开，不然它还占着那块屏幕')
  assert.equal(panel.attrs[CHAT_WINDOW_ATTR], undefined, '标记也一起摘掉')

  const html = booted.render(booted.React.createElement(booted.native.Component))
  assert.match(html, /data-capyclaw-window-stowed="native-chat"/, '收起态只有那枚把手')
  assert.match(html, /⠿/)
  assert.doesNotMatch(html, /data-capyclaw-window-frame/, '窗壳不画了')

  assert.equal(booted.chat.expand(), true)
  assert.equal(booted.chat.collapsed(), false)
  assert.equal(panel.written.position, 'fixed', '展开又钉回去')
  const restored = booted.render(booted.React.createElement(booted.native.Component))
  assert.match(restored, /data-capyclaw-window-frame="native"/)
})

test('收起是想记住的选择：关掉再开，还是收着的', () => {
  const booted = boot()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })
  assert.equal(booted.chat.collapse(), true)

  booted.chat.close()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })
  assert.equal(booted.chat.collapsed(), true, '这是用户的选择，不是这一下的默认')
  assert.ok(!booted.conv.panel.written.position, '收着的窗口不钉面板')

  assert.equal(booted.chat.expand(), true)
  assert.equal(booted.conv.panel.written.position, 'fixed')
})

test('记着的矩形与画出来的矩形分开：窗口缩小时只挤画面，不改写记着的位置', () => {
  const booted = boot({ width: 1440, height: 900 })
  booted.chat.open({ x: 200, y: 120, w: 560, h: 420 })
  assert.deepEqual(booted.internals.NATIVE.rect, { x: 200, y: 120, w: 560, h: 420 }, '开窗时记下用户摆的位置')

  /* dsh 窗口缩到 700×500：右边放不下了，画的时候往左收（200 → 128）。 */
  booted.window.__setSize(700, 500)
  booted.window.__fire('resize')
  const squeezed = booted.chat.rect()
  assert.ok(squeezed.x < 200, `画的时候往里收，实际 ${JSON.stringify(squeezed)}`)
  assert.equal(booted.conv.panel.written.left, `${squeezed.x}px`, 'DOM 上写的是收过的值')
  assert.deepEqual(booted.internals.NATIVE.rect, { x: 200, y: 120, w: 560, h: 420 }, '记着的那份一个字都没改')

  /* 拉回 1440×900：原样回到 200/120 —— 以前这里会把收过的值写回去，位置一去不回。 */
  booted.window.__setSize(1440, 900)
  booted.window.__fire('resize')
  assert.deepEqual(booted.chat.rect(), { x: 200, y: 120, w: 560, h: 420 }, '回到原位')
  assert.equal(booted.conv.panel.written.left, '200px')
})

test('会话窗壳：就是本包那一枚 WindowFrame，胶囊上只有 ⠿', () => {
  const booted = boot()
  booted.chat.open({ x: 100, y: 100, w: 500, h: 400 })
  const html = booted.render(booted.React.createElement(booted.native.Component))
  assert.match(html, /data-capyclaw-window-frame="native"/, '统一外壳')
  assert.match(html, /⠿/)
  assert.doesNotMatch(html, /⇄ 互换|✕|data-window-action="(swap|close)"/, '互换与关闭都不在胶囊上')
  assert.match(html, /单击：收起/, '把手自己会说它有两个作用')
})

test('收拾上一次留下的钉子：原样还回去，标记摘掉', () => {
  const stale = []
  const booted = boot({ stale })
  const old = {
    raw: 'position: fixed; left: 20px; width: 560px',
    written: {},
    attrs: { [CHAT_WINDOW_ATTR]: '', [CHAT_WINDOW_SAVED_ATTR]: 'color: red' },
    style: { removeProperty() {} },
    getAttribute(name) { if (name === 'style') return old.raw; return old.attrs[name] === undefined ? null : old.attrs[name] },
    setAttribute(name, value) { if (name === 'style') { old.raw = String(value) } else old.attrs[name] = String(value) },
    removeAttribute(name) { if (name === 'style') { old.raw = '' } else delete old.attrs[name] },
    querySelector() { return null },
  }
  stale.push(old)

  /* apply 已经跑过（boot 里），但那时 stale 还是空的 —— 这里直接调一次收拾。 */
  booted.internals.healStalePin()
  assert.equal(old.attrs[CHAT_WINDOW_ATTR], undefined, '标记摘掉')
  assert.equal(old.attrs[CHAT_WINDOW_SAVED_ATTR], undefined, '存根也清掉')
  assert.equal(old.raw, 'color: red', '原文还回去（不是删光了事）')
})

test('已经删掉的那个「主区画布」的账本键：启动就清掉', () => {
  const booted = boot({ legacy: 'ppt-workbench' })
  assert.equal(booted.storage.getItem(LEGACY_KEY), null, '读都不读了，直接删掉')
  assert.deepEqual(Object.keys(booted.ui).sort(), ['catalog', 'swap'], '对外只有表面目录与互换两件事')
})
