/**
 * 单形态的契约测试（拆分之后的**集成**测试）：**形态只有一种 —— 页面铺满主区，
 * 会话钉成输入框正上方的停泊副窗**。
 *
 * 用户的原话：「这个形态能不能改成只有一种，默认只有 ppt-suite 作为主窗口的那种形态，
 * 不再有原始形态，也不再支持切换，因为只有一种形态，切换也没必要了。」
 *
 * 拆分之后这条契约横跨两个包：@capyclaw/portal-hud（账本 + 浮标 + 主区页面）与
 * @capyclaw/chat-dock（会话副窗）。两包彼此不 require，只走两条 window CustomEvent：
 *   - 主→副 `capyclaw:stage` {topId,rect,count,sid}：顶层面板一变就发，副窗据此钉/放；
 *   - 副→主 `capyclaw:dock` {open,stowed,visible,rect,pinnedId}：副窗状态广播，浮标恢复行据此显隐。
 * 所以这里**同时装两份客户端**，用一条真的事件总线（dispatchEvent 派发给 addEventListener
 * 的监听者）把它们接起来，断言用户看得见的那部分：
 *   - 工作台窗是**同一扇**（键、标题、地址、会话段都没变 —— 没有重开、没有重载）；
 *   - 装载 / 刷新读回来就是主区（不再有右上角浮窗态）；
 *   - `swap()` 按多少次都是同一形态、同一停泊位，不会把会话赶回主区；
 *   - 关掉副窗只关会话，页面继续满屏；舞台没了才把会话放回主区；
 *   - **几何各归其主**：副窗的停泊矩形住在 chat-dock 的 NATIVE_KEY，不再回写主区账本。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import { makeNode } from './_host.mjs'

const require_ = createRequire(import.meta.url)
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
/** 两份客户端 + 共享底座，都从仓库里的真实路径读（不复制实现）。 */
const HUD_CLIENT = path.join(HERE, '..', '..', 'capyclaw-portal-hud', 'client', 'client.js')
const DOCK_CLIENT = path.join(HERE, '..', 'client', 'client.js')
const KIT_CLIENT = path.join(HERE, '..', '..', '..', '..', 'C', 'packages', 'capyclaw-window-kit', 'client', 'client.js')
const HUD_STORE_KEY = 'capyclaw.portalHud.v5'
const NATIVE_KEY = 'capyclaw.surface.nativeRect.v1'
const SURFACE_STORE_KEY = 'capyclaw.surface.main.v2'

const PPT_ROW = { id: 'ppt-workbench', title: 'PPT 工作台', path: '/capyclaw/ppt/' }
const PPT_WINDOW = {
  x: 820, y: 120, w: 560, h: 420,
  meta: { id: 'ppt-workbench', kind: 'surface', baseId: 'ppt-workbench', title: 'PPT 工作台', path: '/capyclaw/ppt/' },
}
/** 聊天区（主区）的矩形。 */
const CHAT_AREA = { x: 0, y: 0, w: 900, h: 600 }

/** 装载 window-kit（无 react 依赖的叶子模块），返回 WINDOW_KIT 对象。 */
function loadWindowKit() {
  let kitCaptured = null
  const prevLoader = globalThis.__ModuleLoader__
  globalThis.__ModuleLoader__ = { load({ id, factory }) { kitCaptured = { id, factory } } }
  const src = fs.readFileSync(KIT_CLIENT, 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('window', src)({ __ModuleLoader__: globalThis.__ModuleLoader__ })
  globalThis.__ModuleLoader__ = prevLoader
  assert.ok(kitCaptured && kitCaptured.id === '@capyclaw/window-kit', 'window-kit 应经 __ModuleLoader__.load 注册')
  return kitCaptured.factory(() => { throw new Error('window-kit 不应有依赖') })
}
const WINDOW_KIT_MODULE = loadWindowKit()

/** 一颗假会话面板：真树（homeParent→panel→scroll→{column,seat→card}），
 *  同层 adopt/return 靠真实 parentElement/nextSibling/contains；style 与 getAttribute('style') 打通。 */
function conversationRoot() {
  const card = makeNode()
  card.setAttribute('data-composer-card', '')
  card._box = { left: 16, top: CHAT_AREA.y + CHAT_AREA.h - 64, width: 868, height: 64 }
  const seat = makeNode()
  seat.setAttribute('data-composer-seat', '')
  /* 副窗的停泊位要量输入框：座位贴在聊天区底边，高 64。
   * 视口 900、聊天区 600 ⇒ 输入框底边距视口底 300，座位顶 = 900-300-64 = 536。 */
  seat._box = { left: CHAT_AREA.x, top: CHAT_AREA.y + CHAT_AREA.h - 64, width: CHAT_AREA.w, height: 64 }
  seat.appendChild(card)
  const column = makeNode()
  column.setAttribute('data-chat-flow', '')
  column.textContent = '这是一段足够长的真实会话消息内容，不会被当成载入占位。'.repeat(2)
  const scroll = makeNode()
  scroll.setAttribute('data-conversation-scroll', '')
  scroll._box = { left: 0, top: 0, width: 868, height: 500 }
  scroll.appendChild(column)
  scroll.appendChild(seat)
  const panel = makeNode()
  panel._box = { left: CHAT_AREA.x, top: CHAT_AREA.y, width: CHAT_AREA.w, height: CHAT_AREA.h }
  panel.appendChild(scroll)
  const homeParent = makeNode()
  homeParent.appendChild(panel)
  const body = makeNode()
  body.setAttribute('data-conversation-content', '')
  body._box = { left: CHAT_AREA.x, top: CHAT_AREA.y, width: CHAT_AREA.w, height: CHAT_AREA.h }
  panel.appendChild(body)
  return { body, panel, seat, card, column, scroll, homeParent }
}

/** 同时装两份客户端（portal-hud + chat-dock），用一条真的事件总线接起来。 */
function boot(options = {}) {
  const React = require_('react')
  const ReactDOM = require_('react-dom')
  const server = require_('react-dom/server')
  const g = globalThis
  const captured = []

  const storage = {
    _v: new Map(),
    getItem(key) { return this._v.has(key) ? this._v.get(key) : null },
    setItem(key, value) { this._v.set(key, String(value)) },
    removeItem(key) { this._v.delete(key) },
  }
  storage.setItem(HUD_STORE_KEY, JSON.stringify({
    panels: { [PPT_ROW.id]: Object.assign({}, PPT_WINDOW, options.panelPatch || {}) },
    order: [PPT_ROW.id],
    open: false,
  }))
  if (options.mainId) storage.setItem(SURFACE_STORE_KEY, JSON.stringify({ id: options.mainId }))

  const root = options.conversationRoot || conversationRoot()
  const mainPanel = {
    getBoundingClientRect: () => ({ left: CHAT_AREA.x, top: CHAT_AREA.y, width: CHAT_AREA.w, height: CHAT_AREA.h }),
  }
  /* 假侧栏（真树 col{scroller,foot}）：列宽 916 全出血；底行高 48 ⇒ 座位顶 = vh-48-8-64，
   * 副窗顶 = 座位顶-8-h。rect 随 innerHeight 现算。 */
  const sidebar = (() => {
    const scroller = makeNode()
    scroller.setAttribute('data-sidebar-scrollport', '')
    scroller.getBoundingClientRect = () => ({ left: 0, top: 0, width: 916, height: g.window.innerHeight - 48 })
    const col = makeNode()
    col.getBoundingClientRect = () => ({ left: 0, top: 0, width: 916, height: g.window.innerHeight })
    const foot = makeNode()
    foot.getBoundingClientRect = () => ({ left: 0, top: g.window.innerHeight - 48, width: 916, height: 48 })
    col.appendChild(scroller)
    col.appendChild(foot)
    return { col, foot, scroller }
  })()

  /* 真的事件总线：dispatchEvent 把事件派发给所有 addEventListener 的监听者。
   * 两包的 capyclaw:stage / capyclaw:dock 就走这里，装载序两可（hello 会补发舞台）。 */
  const listeners = {}
  class FakeCustomEvent {
    constructor(type, init) { this.type = type; this.detail = (init && init.detail) || null }
  }
  g.window = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { href: 'http://127.0.0.1:12979/' },
    localStorage: storage,
    addEventListener(type, handler) { (listeners[type] = listeners[type] || []).push(handler) },
    removeEventListener(type, handler) { if (listeners[type]) listeners[type] = listeners[type].filter((one) => one !== handler) },
    dispatchEvent(ev) { (listeners[ev.type] || []).slice().forEach((handler) => handler(ev)); return true },
    getComputedStyle: () => ({ backgroundColor: '#0d1117', getPropertyValue: () => '' }),
    MutationObserver: class MutationObserver { observe() {} disconnect() {} },
  }
  g.localStorage = storage
  g.getComputedStyle = g.window.getComputedStyle
  g.CustomEvent = FakeCustomEvent
  g.MutationObserver = g.window.MutationObserver
  /* 真树文档：body 挂侧栏列 + 会话原父；createElement 给真节点（dockSlot 要写 slot.style）。
   * contains 沿 _parent 走到 body（同层守卫 / 容错补丁都靠它）。 */
  const bodyNode = makeNode('body')
  bodyNode.appendChild(sidebar.col)
  bodyNode.appendChild(root.homeParent)
  g.document = {
    hidden: false,
    documentElement: {},
    body: bodyNode,
    contains(n) { let cur = n; while (cur) { if (cur === bodyNode) return true; cur = cur._parent } return false },
    querySelector(selector) {
      if (selector === '[data-conversation-content]') return root.body
      if (selector.indexOf('_mainPanel') >= 0) return mainPanel
      if (selector.indexOf('_footArea') >= 0) return sidebar.foot
      return bodyNode.querySelector(selector)
    },
    querySelectorAll(selector) { return bodyNode.querySelectorAll(selector) },
    createElement(tag) { return makeNode(tag) },
    addEventListener() {},
    removeEventListener() {},
  }
  g.__ModuleLoader__ = { load(entry) { captured.push(entry) } }
  g.window.__ModuleLoader__ = g.__ModuleLoader__
  g.fetch = () => Promise.resolve({
    ok: true, status: 200,
    json: () => Promise.resolve({ ok: true, surfaces: [PPT_ROW], sessions: [] }),
  })

  const resolver = (name) => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    if (name === '@capyclaw/window-kit') return WINDOW_KIT_MODULE
    throw new Error(`未预期的依赖: ${name}`)
  }

  /* 先主区后副窗（真实 composition 里 provider 先于 consumer；hello 机制让反序也成立）。 */
  for (const file of [HUD_CLIENT, DOCK_CLIENT]) {
    const source = fs.readFileSync(file, 'utf8')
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
  }

  const modules = {}
  for (const entry of captured) {
    const exported = entry.factory(resolver)
    modules[entry.id] = exported
    /* 浮层靠插槽挂；这里不渲染 React，只让 apply 跑完、把全局入口挂出来。 */
    exported.apply({
      slots: {
        inject(slot, callback) { callback() },
        register() { return () => {} },
      },
    })
  }

  return {
    window: g.window,
    modules,
    React,
    render: (element) => server.renderToStaticMarkup(element),
    root,
    storage,
  }
}

/** 窗口层现在把工作台窗放在哪儿（从它自己落盘的状态里读，跟用户看到的是同一份）。 */
function windowBox(booted) {
  const state = JSON.parse(booted.storage.getItem(HUD_STORE_KEY))
  return state.panels['ppt-workbench']
}

function rectOf(box) {
  return { x: box.x, y: box.y, w: box.w, h: box.h }
}

test('单形态：读回来就是主区；swap 幂等地「确保主区 + 钉会话」，没有换回浮窗的方向', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__
  assert.ok(hud && ui, '客户端的入口都挂出来了')

  const metaBefore = JSON.stringify(windowBox(booted).meta)
  /* 装载即主区：账本里那扇窗读回来就是「主区里的一页」，没有浮窗态。 */
  assert.equal(hud.current().layer, 'main', '唯一形态：铺满主区')
  assert.equal(hud.current().from, null, '没有「铺满之前它在哪儿」—— 不存在浮窗落点')

  /* 一、按一下：会话钉成停泊副窗，工作台那一页还是主区里的那一页。 */
  assert.equal(ui.swap(), true)
  assert.equal(booted.window.__CAPYCLAW_NATIVE_CHAT__.isOpen(), true, '会话进了副窗')
  assert.deepEqual(hud.list(), ['ppt-workbench'], '还是那一页，没多没少')
  assert.equal(hud.current().layer, 'main', '它现在的身份是「主区里的一页」')
  assert.equal(
    JSON.stringify(windowBox(booted).meta),
    metaBefore,
    '同一份内容：标题/地址/会话段都没变（没有重开、没有重载）',
  )

  /* 嵌入的那一页不占固定浮层：铺层里没有它，层号也不用为它让步。 */
  const WindowsLayer = booted.modules['@capyclaw/portal-hud'].__internals.WindowsLayer
  const layerHtml = booted.render(booted.React.createElement(WindowsLayer))
  assert.doesNotMatch(layerHtml, /data-capyclaw-portal-card/, '不画成浮窗')
  assert.match(layerHtml, /z-index:1200/, '固定浮层仍在自己的层号上')

  /* 二、再按一下：还是同一形态 —— 会话不会被赶回主区，页面不会变回浮窗。 */
  assert.equal(ui.swap(), true)
  assert.equal(booted.window.__CAPYCLAW_NATIVE_CHAT__.isOpen(), true, '会话还在副窗（幂等）')
  assert.equal(hud.current().layer, 'main', '没有「换回浮窗」这个方向')
  assert.equal(JSON.stringify(windowBox(booted).meta), metaBefore, '内容还是原来那份')
  const againHtml = booted.render(booted.React.createElement(WindowsLayer))
  assert.doesNotMatch(againHtml, /data-capyclaw-portal-card/, '按多少次都不画成浮窗')
})

test('按三个来回也不漂：每一趟都是同一扇窗、同一个停泊位', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__
  const chat = booted.window.__CAPYCLAW_NATIVE_CHAT__
  const metaBefore = JSON.stringify(windowBox(booted).meta)

  for (let round = 0; round < 3; round += 1) {
    assert.equal(ui.swap(), true)
    assert.deepEqual(hud.list(), ['ppt-workbench'])
    assert.equal(hud.current().layer, 'main')
    assert.equal(JSON.stringify(windowBox(booted).meta), metaBefore)
    assert.equal(chat.isOpen(), true)
    /* 停泊位由侧栏现推（全出血）：座位顶 780，高 420 ⇒ 顶 780-8-420 = 352，宽 = 列宽 916、左 0。 */
    assert.deepEqual(chat.rect(), { x: 0, y: 352, w: 916, h: 420 })
    /* 几何各归其主：账本记的是页面自己那份落点，副窗的停泊矩形住在 NATIVE_KEY，不回写。 */
    assert.deepEqual(rectOf(windowBox(booted)), { x: 820, y: 120, w: 560, h: 420 }, '账本不被副窗矩形改写')
    assert.deepEqual(JSON.parse(booted.storage.getItem(NATIVE_KEY)), { x: 0, y: 352, w: 916, h: 420 }, '副窗几何的真源在 NATIVE_KEY')
  }
})

test('账本只认矩形与 meta：folded / max 这些字段不参与，落盘也不留 layer 残留', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__

  /* 老代码会在这里传 folded / max / layer:'normal'；新代码只认矩形，多给的字段一概不理，
   * 落点一律主区。 */
  hud.place('ppt-workbench', { x: 820, y: 120, w: 560, h: 420 }, { layer: 'normal', folded: true, max: true })
  assert.equal(windowBox(booted).folded, undefined, '不再记折叠态')
  assert.equal(windowBox(booted).max, undefined, '不再记最大化态')
  assert.equal(hud.current().layer, 'main', 'place 递 normal 也照样进主区')
  assert.deepEqual(rectOf(windowBox(booted)), { x: 820, y: 120, w: 560, h: 420 })

  /* 确保主区 + 钉会话：账本里始终只有矩形与 meta（layer 不落盘，读回统一升 main）。 */
  assert.equal(ui.swap(), true)
  assert.equal(hud.current().layer, 'main')
  assert.equal(ui.swap(), true)
  assert.equal(hud.current().layer, 'main', '幂等：还是主区')
  const back = windowBox(booted)
  assert.deepEqual(Object.keys(back).sort(), ['h', 'meta', 'w', 'x', 'y'], '账本里没有 folded / max / layer 这些残留')
})

test('停泊态也只有一份真源：会话只有高度作数，停泊矩形记在 NATIVE_KEY，不写主区账本', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__
  const chat = booted.window.__CAPYCLAW_NATIVE_CHAT__
  const dockInternals = booted.modules['@capyclaw/chat-dock'].__internals

  /* 工作台窗被摆到 (300, 90, 500×380) —— 确保主区，会话**不落在那块地方**：
   * 用户要它「固定在底部、和文本输入框齐平宽、不能随便移动」。所以只有高度 380 这份偏好
   * 传了过去，落点由停泊算式现推（全出血）：左 0、宽 916（= 列宽）、顶 780-8-380 = 392。 */
  hud.place('ppt-workbench', { x: 300, y: 90, w: 500, h: 380 }, { layer: 'normal' })
  assert.equal(ui.swap(), true)
  assert.deepEqual(chat.rect(), { x: 0, y: 392, w: 916, h: 380 }, '会话停泊在输入框正上方、同宽，只沿用高度')

  /* 别处递一个完全不同的矩形过来（x/y/w 一律不作数，只有高度 360 是偏好）。
   * 副窗此刻真正画在哪儿，记在它自己的 NATIVE_KEY —— 主区账本一个字都不改。 */
  dockInternals.setRect({ x: 100, y: 200, w: 480, h: 360 })
  assert.deepEqual(chat.rect(), { x: 0, y: 412, w: 916, h: 360 }, '停泊位现推（780-8-360=412），不是递进来的 100/200')
  assert.deepEqual(JSON.parse(booted.storage.getItem(NATIVE_KEY)), { x: 0, y: 412, w: 916, h: 360 }, '副窗几何真源在 NATIVE_KEY')
  assert.deepEqual(rectOf(windowBox(booted)), { x: 300, y: 90, w: 500, h: 380 }, '主区账本不被副窗改写')
  assert.equal(hud.current().layer, 'main', '还在主区')

  /* 再按 swap：幂等，还是那一组矩形，谁也不多记一份。 */
  assert.equal(ui.swap(), true)
  assert.equal(chat.isOpen(), true, '会话不会被赶回主区')
  assert.equal(hud.current().layer, 'main')
  assert.deepEqual(chat.rect(), { x: 0, y: 412, w: 916, h: 360 })
  assert.deepEqual(Object.keys(windowBox(booted)).sort(), ['h', 'meta', 'w', 'x', 'y'], '账本里没有第二份落点')
})

test('主区形态按关闭（固定存在）：close 是 no-op，副窗常驻内嵌；聊天区那页继续满屏（ppt 不被赶走）', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__
  const chat = booted.window.__CAPYCLAW_NATIVE_CHAT__
  ui.swap()
  assert.equal(chat.isOpen(), true)
  assert.equal(hud.current().layer, 'main')

  /* 固定存在契约：关 = no-op。副窗永远内嵌侧栏，旧「收起→浮标召回」语义退役；
   * 主区那页原地不动：不 place、不 close，还是 layer 'main'，聊天区继续是 ppt。 */
  const before = rectOf(windowBox(booted))
  const dockBefore = chat.rect()
  chat.close()
  assert.equal(chat.isOpen(), true, 'PERMANENT：close 不关副窗')
  assert.equal(chat.stowed(), false, '没有「收进浮标」这个状态了')
  assert.deepEqual(chat.rect(), dockBefore, '停泊位一个字都没动')
  assert.deepEqual(hud.list(), ['ppt-workbench'], '工作台那页还在')
  assert.equal(hud.current().layer, 'main', '还嵌在主区，没有被打回浮窗')
  assert.deepEqual(rectOf(windowBox(booted)), before, '矩形也没被改写')

  /* restore 在固定存在下也是幂等入口：不重钉、不改停泊位。 */
  chat.restore()
  assert.equal(chat.isOpen(), true)
  assert.equal(chat.stowed(), false)
  assert.deepEqual(chat.rect(), { x: 0, y: 352, w: 916, h: 420 }, '常驻停泊位不变')
  assert.equal(hud.current().layer, 'main', '页面始终满屏')

  /* 幂等的 swap 不会把常驻副窗关掉。 */
  assert.equal(ui.swap(), true)
  assert.equal(chat.isOpen(), true)
  assert.equal(hud.current().layer, 'main')
})

test('刷新不降级：旧账本里的浮窗落点 / 收起标记读回来一律是主区', () => {
  /* 旧版本落盘过 layer:'normal' + from（浮窗落点）+ stowed（收起态）。
   * 单形态之后这些都不再是一种形态：读回来统一升 main，浮窗落点与收起标记丢掉。 */
  const booted = boot({
    panelPatch: {
      layer: 'normal',
      from: { x: 820, y: 120, w: 560, h: 420 },
      stowed: true,
      stowedBefore: { x: 820, y: 120, w: 560, h: 420 },
    },
  })
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  assert.equal(hud.current().layer, 'main', '刷新后还是唯一形态：主区')
  assert.equal(hud.current().from, null, '浮窗落点不再保留')
  const internals = booted.modules['@capyclaw/portal-hud'].__internals
  const box = internals.store.get().panels['ppt-workbench']
  assert.equal(box.stowed, undefined, '收起标记不再保留')
  assert.equal(box.stowedBefore, undefined)
})

test('舞台没了（固定存在）：副窗不释放、仍内嵌侧栏槽；swap 无事可做', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__
  const chat = booted.window.__CAPYCLAW_NATIVE_CHAT__
  const dockInternals = booted.modules['@capyclaw/chat-dock'].__internals
  ui.swap()
  assert.equal(chat.isOpen(), true)

  /* 页面被外部关掉（api.close 是唯一关窗路）：主区没有窗了。固定存在契约下
   * releaseChatIfOrphaned 是 no-op —— 副窗不跟着释放，仍钉在侧栏槽里（空舞台也常驻）。 */
  hud.close('ppt-workbench')
  assert.deepEqual(hud.list(), [], '窗收掉了')
  assert.equal(chat.isOpen(), true, 'PERMANENT：空舞台不释放副窗')
  assert.equal(chat.stowed(), false, '没有收起态')
  assert.ok(dockInternals.NATIVE.el, '面板节点还在')
  assert.notEqual(dockInternals.NATIVE.el.parentElement.attrs['data-capyclaw-dock-slot'], undefined, '仍内嵌在侧栏槽里')
  assert.equal(ui.swap(), false, '没有表面窗时 swap 无事可做')
})

test('装载序两可：副窗先发 hello，主区听到重发舞台，谁先谁后都能钉上', () => {
  /* boot 里先装主区后装副窗；这里验证 hello 回路真的通了：
   * chat-dock apply 时发 capyclaw:dock{hello:true}，主区 onDock 听到重发当前舞台，
   * 副窗 applyStage 据此钉住 —— 不需要主区「恰好先装载」。 */
  const booted = boot()
  const chat = booted.window.__CAPYCLAW_NATIVE_CHAT__
  assert.equal(chat.isOpen(), true, 'hello 回路让副窗在装载时就钉上了')
  const dockInternals = booted.modules['@capyclaw/chat-dock'].__internals
  assert.equal(dockInternals.pinnedId(), 'ppt-workbench', '钉的是主区顶层那扇窗')
  assert.ok(dockInternals.lastStage(), '副窗手里有最近一次舞台快照')
})