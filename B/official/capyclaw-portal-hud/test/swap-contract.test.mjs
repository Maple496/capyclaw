/**
 * 互换的契约测试（合并之后的**集成**测试）：**互换就是两扇窗交换矩形**。
 *
 * 用户的原话：「只有两个窗口，一个是聊天窗口，一个是这个 ppt 外部窗口。我按一下互换，
 * 就把聊天窗口放到这个小窗口，而原本在小窗口的内容放到现在聊天窗口在的这个位置；
 * 再按一下他们又回到最初的状态。」
 *
 * 以前会话浮窗在另一个包里，这条契约要靠两份客户端互相喊话（`__CAPYCLAW_SURFACE_UI__`）
 * 来履行，所以得在同一个假宿主里装两份文件。现在会话浮窗与窗口层在同一个客户端条目里，
 * 这里只装一份文件，断言的东西不变 —— 而且断言的是**用户看得见的**那部分：
 *   - 工作台窗是**同一扇**（键、标题、地址、会话段都没变 —— 没有重开、没有重载）；
 *   - 按一下：它挪到聊天区那块矩形；会话缩到它原来的矩形；
 *   - 再按一下：两边各自回到原来的矩形；
 *   - 全程没有「铺到主区」那一步（`current()` 始终是空）。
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
const SURFACE_STORE_KEY = 'capyclaw.surface.main.v2'

const PPT_ROW = { id: 'ppt-workbench', title: 'PPT 工作台', path: '/capyclaw/ppt/' }
const PPT_WINDOW = {
  x: 820, y: 120, w: 560, h: 420,
  meta: { id: 'ppt-workbench', kind: 'surface', baseId: 'ppt-workbench', title: 'PPT 工作台', path: '/capyclaw/ppt/' },
}
/** 聊天区（主区）的矩形。 */
const CHAT_AREA = { x: 0, y: 0, w: 900, h: 600 }

/** 一颗假会话面板：记下被钉在哪儿、原始 style 是什么。 */
function conversationRoot() {
  const panel = {
    raw: '',
    style: {
      setProperty() {},
      removeProperty() {},
    },
    getAttribute(name) { return name === 'style' ? panel.raw : null },
    setAttribute(name, value) { if (name === 'style') panel.raw = String(value) },
    removeAttribute(name) { if (name === 'style') panel.raw = '' },
    getBoundingClientRect: () => ({ left: CHAT_AREA.x, top: CHAT_AREA.y, width: CHAT_AREA.w, height: CHAT_AREA.h }),
    parentElement: null,
  }
  return { body: { parentElement: panel }, panel }
}

/** 装一份客户端（现在窗口层与会话浮窗都在里面），返回入口与渲染工具。 */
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
    panels: { [PPT_ROW.id]: PPT_WINDOW },
    order: [PPT_ROW.id],
    open: false,
  }))
  if (options.mainId) storage.setItem(SURFACE_STORE_KEY, JSON.stringify({ id: options.mainId }))

  const root = options.conversationRoot || conversationRoot()
  const mainPanel = {
    getBoundingClientRect: () => ({ left: CHAT_AREA.x, top: CHAT_AREA.y, width: CHAT_AREA.w, height: CHAT_AREA.h }),
  }

  g.window = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { href: 'http://127.0.0.1:12979/' },
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    getComputedStyle: () => ({ backgroundColor: '#0d1117', getPropertyValue: () => '' }),
    MutationObserver: class MutationObserver { observe() {} disconnect() {} },
  }
  g.localStorage = storage
  g.getComputedStyle = g.window.getComputedStyle
  g.CustomEvent = class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail } }
  g.MutationObserver = g.window.MutationObserver
  g.document = {
    hidden: false,
    documentElement: {},
    body: { style: {}, backgroundColor: '#0d1117', appendChild() {}, removeChild() {} },
    querySelector(selector) {
      if (selector === '[data-conversation-content]') return root.body
      if (selector.indexOf('_mainPanel') >= 0) return mainPanel
      return null
    },
    querySelectorAll() { return [] },
    createElement() { return { attributes: {}, setAttribute() {}, classList: { add() {} }, parentNode: null } },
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
    throw new Error(`未预期的依赖: ${name}`)
  }

  for (const file of [CLIENT]) {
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

test('互换：会话进小窗口，工作台那一页交给主区去挂（真嵌入，不再是浮层）', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__
  assert.ok(hud && ui, '客户端的入口都挂出来了')

  const metaBefore = JSON.stringify(windowBox(booted).meta)
  assert.deepEqual(rectOf(windowBox(booted)), { x: 820, y: 120, w: 560, h: 420 }, '起点：小窗口在右下角')

  /* 一、按一下：会话进小窗口那块矩形，工作台那一页被标记成「嵌进聊天区」。 */
  assert.equal(ui.swap(), true)
  assert.equal(booted.window.__CAPYCLAW_NATIVE_CHAT__.isOpen(), true, '会话进了小窗口')
  assert.deepEqual(hud.list(), ['ppt-workbench'], '还是那一页，没多没少')
  assert.equal(hud.current().layer, 'main', '它现在的身份是「主区里的一页」，不是浮窗')
  assert.equal(
    JSON.stringify(windowBox(booted).meta),
    metaBefore,
    '同一份内容：标题/地址/会话段都没变（没有重开、没有重载）',
  )
  assert.equal(ui.current, undefined, '互换全程没有「铺到主区」这个中间态')

  /* 嵌入的那一页不占固定浮层：铺层里没有它，层号也不用为它让步。 */
  const WindowsLayer = booted.modules['@capyclaw/portal-hud'].__internals.WindowsLayer
  const layerHtml = booted.render(booted.React.createElement(WindowsLayer))
  assert.doesNotMatch(layerHtml, /data-capyclaw-portal-card/, '不画成浮窗')
  assert.match(layerHtml, /z-index:1200/, '固定浮层仍在自己的层号上')

  /* 二、再按一下：会话回聊天区，那一页重新是一扇浮窗、回到原矩形。 */
  assert.equal(ui.swap(), true)
  assert.equal(booted.window.__CAPYCLAW_NATIVE_CHAT__.isOpen(), false, '会话回了聊天区')
  assert.equal(hud.current().layer, '', '重新是一扇浮窗')
  assert.deepEqual(rectOf(windowBox(booted)), { x: 820, y: 120, w: 560, h: 420 }, '工作台窗回到原来的矩形')
  assert.equal(JSON.stringify(windowBox(booted).meta), metaBefore, '内容还是原来那份')
  assert.equal(ui.current, undefined)
  const backHtml = booted.render(booted.React.createElement(WindowsLayer))
  assert.match(backHtml, /data-capyclaw-portal-card="ppt-workbench"/, '换回来之后又是一扇浮窗')
})

test('换三个来回也不漂：每一趟都是同一组矩形、同一扇窗', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__
  const metaBefore = JSON.stringify(windowBox(booted).meta)

  for (let round = 0; round < 3; round += 1) {
    assert.equal(ui.swap(), true)
    assert.deepEqual(hud.list(), ['ppt-workbench'])
    assert.equal(hud.current().layer, 'main')
    assert.equal(JSON.stringify(windowBox(booted).meta), metaBefore)

    assert.equal(ui.swap(), true)
    assert.equal(hud.current().layer, '')
    assert.deepEqual(rectOf(windowBox(booted)), { x: 820, y: 120, w: 560, h: 420 })
    assert.equal(JSON.stringify(windowBox(booted).meta), metaBefore)
  }
})

test('互换只换矩形：收起 / 最大化这套状态不再参与，也不留在账本里', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__

  /* 老代码会在这里传 folded / max；新代码只认矩形与 layer，多给的字段一概不理。 */
  hud.place('ppt-workbench', { x: 820, y: 120, w: 560, h: 420 }, { layer: 'normal', folded: true, max: true })
  assert.equal(windowBox(booted).folded, undefined, '不再记折叠态')
  assert.equal(windowBox(booted).max, undefined, '不再记最大化态')
  assert.deepEqual(rectOf(windowBox(booted)), { x: 820, y: 120, w: 560, h: 420 })

  /* 换过去再换回来：账本里始终只有矩形与 meta。 */
  assert.equal(ui.swap(), true)
  assert.equal(hud.current().layer, 'main')
  assert.equal(ui.swap(), true)
  assert.equal(hud.current().layer, '', '重新是一扇浮窗')
  const back = windowBox(booted)
  assert.deepEqual(Object.keys(back).sort(), ['h', 'meta', 'w', 'x', 'y'], '账本里没有 folded / max / layer 这些残留')
  assert.deepEqual(rectOf(back), { x: 820, y: 120, w: 560, h: 420 })
})

test('谁拖都是同一份真源：两个方向的 ⋮⋮ 都传到对面，来回不漂', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__
  const chat = booted.window.__CAPYCLAW_NATIVE_CHAT__
  const internals = booted.modules['@capyclaw/portal-hud'].__internals

  /* 方向一：工作台在浮窗里被拖到 (300, 90) —— 换过去，会话就落在那块地方。
   * 这条以前就通：换过去时读的是账本里那扇窗**此刻**的矩形。 */
  hud.place('ppt-workbench', { x: 300, y: 90, w: 500, h: 380 }, { layer: 'normal' })
  assert.equal(ui.swap(), true)
  assert.deepEqual(chat.rect(), { x: 300, y: 90, w: 500, h: 380 }, '工作台的 ⋮⋮ 把会话带到了自己这儿')

  /* 方向二：会话在浮窗里被拖到 (100, 200) —— 这就是同一份真源被改写，
   * 不是另存一份快照；换回来时工作台读到的就是它。 */
  internals.setRect({ x: 100, y: 200, w: 480, h: 360 })
  assert.deepEqual(rectOf(windowBox(booted)), { x: 100, y: 200, w: 480, h: 360 }, '拖动当场写进账本（唯一真源）')
  assert.equal(hud.current().layer, 'main', '还在聊天区，只是落点变了')

  assert.equal(ui.swap(), true)
  assert.equal(chat.isOpen(), false, '会话回聊天区')
  assert.equal(hud.current().layer, '', '工作台重新是一扇浮窗')
  assert.deepEqual(rectOf(windowBox(booted)), { x: 100, y: 200, w: 480, h: 360 }, '会话的 ⋮⋮ 把工作台带到了自己这儿')

  /* 再换过去、再换回来：还是那一组矩形，谁也不多记一份。 */
  assert.equal(ui.swap(), true)
  assert.deepEqual(chat.rect(), { x: 100, y: 200, w: 480, h: 360 })
  assert.equal(ui.swap(), true)
  assert.deepEqual(rectOf(windowBox(booted)), { x: 100, y: 200, w: 480, h: 360 })
  assert.deepEqual(Object.keys(windowBox(booted)).sort(), ['h', 'meta', 'w', 'x', 'y'], '账本里没有第二份落点')
})

test('互换态按关闭：只关会话小窗，聊天区那页继续满屏（ppt 不被赶走）', () => {
  const booted = boot()
  const hud = booted.window.__CAPYCLAW_PORTAL_HUD__
  const ui = booted.window.__CAPYCLAW_SURFACE_UI__
  const chat = booted.window.__CAPYCLAW_NATIVE_CHAT__
  ui.swap()
  assert.equal(chat.isOpen(), true)
  assert.equal(hud.current().layer, 'main')

  /* 用户的原话：「比如我现在正在展示 ppt，子窗口是那个对话窗口，我需要关掉这个子窗口、
   * 完全呈现 ppt，难道不行吗?」—— 点 ✕ 之后那一页必须原地不动：不 place、不 close，
   * 还是 layer 'main'，聊天区继续是 ppt。 */
  const before = rectOf(windowBox(booted))
  chat.close()
  assert.equal(chat.isOpen(), false, '会话小窗收起来了')
  assert.deepEqual(hud.list(), ['ppt-workbench'], '工作台那页还在')
  assert.equal(hud.current().layer, 'main', '还嵌在聊天区，没有被打回浮窗')
  assert.deepEqual(rectOf(windowBox(booted)), before, '矩形也没被改写')

  /* 还能走回来：重新打开会话小窗（开在别处也算移动），按 ⇄ 互换，那一页落到会话此刻那块地方。 */
  booted.window.__CAPYCLAW_NATIVE_CHAT__.open({ x: 700, y: 120, w: 560, h: 420 })
  assert.equal(chat.isOpen(), true)
  assert.equal(ui.swap(), true)
  assert.equal(hud.current().layer, '', '换回来：重新是一扇浮窗')
  assert.deepEqual(rectOf(windowBox(booted)), { x: 700, y: 120, w: 560, h: 420 }, '落点是会话此刻的位置')
  assert.equal(chat.isOpen(), false, '会话回聊天区')
})
