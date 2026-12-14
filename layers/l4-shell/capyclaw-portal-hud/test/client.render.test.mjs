/**
 * 浏览器半的渲染冒烟测试。
 *
 * 客户端插件是 `window.__ModuleLoader__.load({ id, factory })` 形态的 CJS bundle，
 * 正常只有 dsh 的 web 端会加载它。这里用最小宿主把它跑起来：喂一个假的
 * `__ModuleLoader__`、一个把 `react` / `react-dom` 映射过去的 `require`，再用
 * renderToStaticMarkup 证明「模块能装载、浮标与窗口层都注册上、页面能按记下的
 * 状态嵌进主区」——改 UI 后不必起整个 dsh 就能发现语法/结构倒退。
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
/** 几何底座：与 client.js require 的同一个 @capyclaw/window-kit。 */
const KIT_CLIENT = path.join(HERE, '..', '..', '..', '..', 'layers', 'l2-libraries', 'capyclaw-window-kit', 'client', 'client.js')
/** 与 client.js 里的 STORE_KEY 保持一致。 */
const STORE_KEY = 'capyclaw.portalHud.v5'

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

const PPT = {
  id: 'ppt-workbench',
  title: 'PPT 工作台',
  path: '/capyclaw/ppt/',
  lastAt: '2026-11-12T00:30:21.594Z',
}

/** 最小宿主：捕获 factory，提供 react / react-dom 与 localStorage。 */
function loadPlugin(options = {}) {
  const stateResponse = options.stateResponse || { ok: true, sessions: [], surfaces: [PPT] }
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
  if (options.seed) for (const [key, value] of Object.entries(options.seed)) storage.setItem(key, value)

  const appended = []
  g.window = {
    innerWidth: options.width || 1280,
    innerHeight: options.height || 800,
    /* 真实宿主里 GUI 就跑在 10170 上；相对地址（网关的 /s/<会话id>/…）要靠它补绝对。 */
    location: { href: 'http://127.0.0.1:10170/' },
    addEventListener() {},
    removeEventListener() {},
    localStorage: storage,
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

  /* 会话浮窗那一路要真的摸 DOM：装一个可选的假会话面板（钉住 / 收放 / 输入框几何都记在它身上）。 */
  const rootVars = {}
  if (options.conversation) {
    const root = options.conversation
    g.document.querySelector = (selector) => {
      if (selector === '[data-conversation-content]') return root.body
      if (options.mainPanel && selector.indexOf('_mainPanel') >= 0) return options.mainPanel
      return null
    }
    g.document.querySelectorAll = (selector) => {
      if (selector === '[data-conversation-content]') return [root.body]
      if (options.mainPanel && selector.indexOf('_mainPanel') >= 0) return [options.mainPanel]
      return []
    }
    g.document.documentElement = {
      style: {
        setProperty(key, value) { rootVars[key] = String(value) },
        getPropertyValue(key) { return rootVars[key] || '' },
      },
    }
    const created = []
    g.document.getElementById = (id) => created.find((one) => one.id === id) || null
    g.document.head = { appendChild(node) { created.push(node) } }
    const makeElement = g.document.createElement
    g.document.createElement = () => {
      const node = makeElement()
      node.id = ''
      node.textContent = ''
      return node
    }
    g.window.MutationObserver = class MutationObserver { observe() {} disconnect() {} }
    g.MutationObserver = g.window.MutationObserver
    g.window.getComputedStyle = () => ({ backgroundColor: '#ffffff', getPropertyValue: () => '' })
  }

  const resolver = (name) => {
    if (name === 'react') return React
    if (name === 'react-dom') {
      if (options.withoutReactDom) throw new Error('未安装 react-dom')
      return ReactDOM
    }
    if (name === '@capyclaw/window-kit') return WINDOW_KIT_MODULE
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
  return { moduleExports, React, server, id: captured.id, storage, appended, rootVars }
}

/** 跑 apply()，按插槽收集注册项（同一个插槽可以有多个注册项）。 */
function mount(loaded, services = {}) {
  const registered = {}
  const slots = {
    inject(slot, callback) { callback() },
    register(options, Component) {
      if (!registered[options.name]) registered[options.name] = []
      registered[options.name].push({ options, Component })
      return () => {}
    },
  }
  /* 0.3 的客户端 ctx 只经 get 取服务；插槽是可选运行时能力，桩按同一入口给。
   * 其他宿主服务（如 layout）经第二参与 reflect 注入，供全局面板判据用例使用。 */
  const lookup = (name) => (name === 'slots' ? slots : services[name])
  loaded.moduleExports.apply({
    slots,
    get: lookup,
    reflect: { get: (name) => lookup(name) },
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
  return { loaded, registered, render, internals: loaded.moduleExports.__internals, rootVars: loaded.rootVars }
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

/** 直接渲染嵌进主区的那一页：SSR 不跑 effect，EmbeddedPanel 的宿主要等 effect
 * 才挂得上，所以页面内容（iframe / 沙箱 / 无地址文案）的断言走 PortalWindow 本体。 */
function renderPage(options = {}, one) {
  const booted = boot(options)
  const html = booted.loaded.server.renderToStaticMarkup(
    booted.loaded.React.createElement(booted.internals.PortalWindow, { one: one || PPT, box: { embedded: true } }))
  return { html, ...booted }
}

test('bundle 以 __ModuleLoader__ 协议装载并声明 name/inject', () => {
  const { moduleExports, id } = loadPlugin()
  assert.equal(id, '@capyclaw/portal-hud')
  assert.equal(moduleExports.name, 'portal-hud')
  /* 0.3 没有 slots 服务：写进 inject 会让整插件永久 pending（主区永远空）。
     插槽改成运行时 ctx.get('slots') 可选获取，缺席时降级自建根。 */
  assert.deepEqual(moduleExports.inject, [])
})

test('浮标、窗口层注册在整帧浮层，两条独立注册（会话副窗归 chat-dock）', () => {
  const { registered } = boot()
  const hud = entryOf(registered, HUD, 'capyclaw-portal-hud')
  const windows = entryOf(registered, WINDOWS, 'capyclaw-portal-windows')
  assert.equal(hud.options.order, 90)
  assert.equal(windows.options.order, 91, '窗口层压在浮标之上')
  assert.equal((registered[HUD] || []).length, 2, '同一插槽两条注册，不互相覆盖')
  assert.equal((registered[HUD] || []).find((one) => one.options.id === 'capyclaw-portal-native'), undefined, '会话副窗不在本包注册')
})

test('窗口不再画在插槽里：插槽渲染为空，只在 body 上画', () => {
  const { registered, render } = boot({ store: storeWith({ x: 120, y: 90, w: 560, h: 420 }) })
  const windows = entryOf(registered, WINDOWS, 'capyclaw-portal-windows')
  assert.equal(render(windows.Component), '', '插槽里渲染不出东西（否则就会回到插槽坐标系，卡在屏幕底部）')
})

test('舞台大脑无界面：注册仍在，但渲染返回空（浮标整套删了）', () => {
  const { registered, render } = boot()
  const html = render(entryOf(registered, HUD, 'capyclaw-portal-hud').Component)
  assert.equal(html, '', 'StageDriver 不画任何东西：界面只有窗口层')
  assert.doesNotMatch(html, /▦|data-capyclaw-hud-ball|页面清单/, '球 / 清单 / 徽标都不在了')
})

test('只有一种形态：没有球、没有清单，舞台大脑只管摆窗', () => {
  /* 一扇都没开（只可能是外部 close 之后）：不再有任何浮标 UI。 */
  const empty = boot({ store: { panels: {}, order: [] } })
  const idle = empty.render(entryOf(empty.registered, HUD, 'capyclaw-portal-hud').Component)
  assert.equal(idle, '')
  assert.doesNotMatch(idle, /data-capyclaw-hud-ball|data-capyclaw-hud-stowed|▦|⤢|⇲|⧉/)

  /* 有页面在主区：舞台大脑照样无界面（窗口由窗口层画）。 */
  const full = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id] } })
  const html = full.render(entryOf(full.registered, HUD, 'capyclaw-portal-hud').Component)
  assert.equal(html, '')
})

test('默认就是主窗：只认会话绑定模式对应、且注册了的工作台；没绑定/没注册就不自己弹窗', () => {
  const { internals } = boot()
  const { stateView, defaultSurfaceRow } = internals
  const sid = 'a1b2c3d4-0000-4000-8000-000000000000'
  /* 会话绑定 ppt + ppt 注册着：挑它。 */
  const list = stateView({ ok: true, mode: 'ppt', sessions: [], surfaces: [PPT] })
  const pick = defaultSurfaceRow(list, sid)
  assert.equal(pick.one.id, 'ppt-workbench')
  assert.equal(pick.surface, true, '按工作台开窗：地址要带会话段')

  /* **框架核心**：装了 browser（且 lastAt 最新排在 surfaces[0]），但会话绑定的是 ppt
   * → 仍挑 ppt，绝不被 browser 抢走。这正是「装 browser-suite 后所有主区变 browser」的病根。 */
  const both = stateView({
    ok: true, mode: 'ppt', sessions: [],
    surfaces: [
      { id: 'browser-workbench', title: '浏览器工作台', path: '/capyclaw/browser/', lastAt: '2026-11-17T09:00:00Z' },
      PPT,
    ],
  })
  assert.equal(defaultSurfaceRow(both, sid).one.id, 'ppt-workbench', '绑定 ppt 就挑 ppt，不认 lastAt 最新的 browser')

  /* 会话绑定 browser：即便 ppt 排前面，也挑 browser。 */
  const browserBound = stateView({
    ok: true, mode: 'browser', sessions: [],
    surfaces: [PPT, { id: 'browser-workbench', title: '浏览器工作台', path: '/capyclaw/browser/' }],
  })
  assert.equal(defaultSurfaceRow(browserBound, sid).one.id, 'browser-workbench')

  /* 会话没绑定模式（mode=''）：哪怕注册了一堆工作台，也露聊天窗，不自己摆。 */
  assert.equal(defaultSurfaceRow(stateView({ ok: true, mode: '', surfaces: [PPT] }), sid), null)
  assert.equal(defaultSurfaceRow(stateView({ ok: true, surfaces: [PPT] }), sid), null, '缺 mode 字段等同无绑定')

  /* 绑定的脚本没注册（surfaces 里没有同 slug 的）：露聊天窗。 */
  assert.equal(defaultSurfaceRow(stateView({ ok: true, mode: 'browser', surfaces: [PPT] }), sid), null)

  /* 只有会话产物、没有工作台：不替用户开产物窗（产物是用户自己发布的东西）。 */
  const artifacts = stateView({
    ok: true, mode: 'ppt',
    sessions: [{ sessionId: 's1', sessionShort: 's1', items: [{ id: 'x', name: 'x', url: '/s/s1/f/x' }] }],
    surfaces: [],
  })
  assert.equal(defaultSurfaceRow(artifacts, 's1'), null)

  /* 三个空态/错误态都不挑：没东西可摆就别开空窗。 */
  assert.equal(defaultSurfaceRow(stateView({ ok: true, mode: 'ppt', sessions: [], surfaces: [] }), ''), null)
  assert.equal(defaultSurfaceRow(stateView({ ok: false, error: '挂了' }), ''), null)
  assert.equal(defaultSurfaceRow(null, ''), null)

})

test('装载后这一下自己摆窗的判定：内容闸——有内容才摆，没内容露背景板；摆过 / 已有窗不再摆', () => {
  const { internals } = boot()
  const { autoOpenPlan, stateView } = internals
  const sid = 'a1b2c3d4-0000-4000-8000-000000000000'
  const empty = { panels: {}, order: [], open: false }
  const list = stateView({ ok: true, mode: 'ppt', sessions: [], surfaces: [PPT] })

  /* 这个会话绑定 ppt + 有内容（hasContent 非 false）+ 一扇没开 + 探得通：摆那扇，这一下之后不再试。 */
  const first = autoOpenPlan(empty, list, sid, false)
  assert.equal(first.pick.one.id, 'ppt-workbench')
  assert.equal(first.done, true)

  /* 没内容（hasContent:false）：不摆窗，露出主题背景板；deck 可能稍后建出，下轮再试。 */
  const noDeck = stateView({ ok: true, mode: 'ppt', sessions: [], surfaces: [Object.assign({}, PPT, { hasContent: false })] })
  assert.deepEqual(autoOpenPlan(empty, noDeck, sid, false), { done: false, pick: null })

  /* 没报 hasContent 的工作台（browser/canvas）默认放行：绑定 browser 仍自动摆。 */
  const plain = stateView({ ok: true, mode: 'browser', sessions: [], surfaces: [{ id: 'browser-workbench', title: '浏览器工作台', path: '/capyclaw/browser/' }] })
  assert.equal(autoOpenPlan(empty, plain, sid, false).pick.one.id, 'browser-workbench')

  /* 没绑定模式：这一下不摆，但**不烧机会** —— 模式锁是首次用工具时懒认领的，常晚于装载；
   * 烧掉 done 会让认领成功后本次装载永远不自动摆窗（订票会话主区无窗报障的根因）。 */
  assert.deepEqual(autoOpenPlan(empty, stateView({ ok: true, mode: '', surfaces: [PPT] }), sid, false), { done: false, pick: null })

  /* 模式锁随后认领到位：同一次装载下一轮仍能把窗摆出来。 */
  assert.equal(autoOpenPlan(empty, stateView({ ok: true, mode: 'ppt', surfaces: [PPT] }), sid, false).pick.one.id, 'ppt-workbench')

  /* 绑定的脚本没注册：露聊天窗（done:true）。 */
  assert.deepEqual(autoOpenPlan(empty, stateView({ ok: true, mode: 'browser', surfaces: [PPT] }), sid, false), { done: true, pick: null })

  /* 会话还没认出来：等下一轮，别拿空 sid 摆窗。 */
  assert.deepEqual(autoOpenPlan(empty, list, '', false), { done: false, pick: null })

  /* 已经摆过（外部 api.close(id) 关过）：不再自己弹回来。 */
  assert.deepEqual(autoOpenPlan(empty, list, sid, true), { done: true, pick: null })

  /* 账本里本来就有窗：那是用户/上次摆好的，别动。 */
  assert.deepEqual(autoOpenPlan({ panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false }, list, sid, false), { done: true, pick: null })

  /* 工作台还没探通：这一下不摆，但也别把「做过」记死 —— 下一次轮询再试。 */
  assert.deepEqual(autoOpenPlan(empty, stateView({ ok: true, sessions: [], surfaces: [] }), sid, false), { done: false, pick: null })
})

test('展示墙（idleDefault）：空态兜底摆选择器；真实模式一旦认领就让位给它', () => {
  const { internals } = boot()
  const { stateView, defaultSurfaceRow, autoOpenPlan } = internals
  const sid = 'a1b2c3d4-0000-4000-8000-000000000000'
  const empty = { panels: {}, order: [], open: false }
  const WALL = { id: 'example-workbench', title: '选择要做什么', path: '/capyclaw/example/', idleDefault: true }

  /* 空态（mode=''）+ 注册了展示墙：摆墙，而不是露背景板。墙排在普通工作台后面也认标记。 */
  const idle = stateView({ ok: true, mode: '', surfaces: [PPT, WALL] })
  const pick = defaultSurfaceRow(idle, sid)
  assert.equal(pick.one.id, 'example-workbench', '空态兜底挑 idleDefault 那扇')
  assert.equal(pick.surface, true)
  assert.equal(autoOpenPlan(empty, idle, sid, false).pick.one.id, 'example-workbench', '内容闸放行就自动摆墙')
  assert.equal(autoOpenPlan(empty, idle, sid, false).done, true)

  /* 空态但没注册展示墙：维持旧行为露背景板（不硬塞普通工作台）。 */
  assert.equal(defaultSurfaceRow(stateView({ ok: true, mode: '', surfaces: [PPT] }), sid), null)
  assert.deepEqual(autoOpenPlan(empty, stateView({ ok: true, mode: '', surfaces: [PPT] }), sid, false), { done: false, pick: null })

  /* 真实模式认领后：挑该模式的工作台，绝不挑墙——墙只是空态占位，必须让位。 */
  const claimed = stateView({ ok: true, mode: 'ppt', surfaces: [WALL, PPT] })
  assert.equal(defaultSurfaceRow(claimed, sid).one.id, 'ppt-workbench', 'mode=ppt 压过 idleDefault')
  assert.equal(autoOpenPlan(empty, claimed, sid, false).pick.one.id, 'ppt-workbench')

  /* 墙的内容闸：hasContent:false 时也不摆（等下一轮），与真实工作台同一条闸。 */
  const wallNoContent = stateView({ ok: true, mode: '', surfaces: [Object.assign({}, WALL, { hasContent: false })] })
  assert.deepEqual(autoOpenPlan(empty, wallNoContent, sid, false), { done: false, pick: null })

  /* 只注册了墙、没别的工作台：空态照样摆墙（选择器列出空清单也是合法空态）。 */
  const onlyWall = stateView({ ok: true, mode: '', surfaces: [WALL] })
  assert.equal(defaultSurfaceRow(onlyWall, sid).one.id, 'example-workbench')
})

test('dropSurfaceWindows：只收工作台窗、留会话产物窗；没有可删的返回 null', () => {
  const { internals } = boot()
  const { dropSurfaceWindows } = internals
  const surface = surfacePanel()
  const artifact = { x: 10, y: 10, w: 300, h: 200, meta: { kind: '', path: '/s/s1/f/x', url: '/s/s1/f/x', itemKind: 'file' } }
  const state = { panels: { [PPT.id]: surface, 'artifact-x': artifact }, order: [PPT.id, 'artifact-x'], open: false }

  /* 只删表面窗，产物窗不动，order 跟着过滤。 */
  const next = dropSurfaceWindows(state, [PPT])
  assert.ok(next, '有表面窗可删：应产生新状态')
  assert.equal(next.panels[PPT.id], undefined)
  assert.ok(next.panels['artifact-x'], '产物窗不动')
  assert.deepEqual(next.order, ['artifact-x'])

  /* 没有表面窗：返回 null（不产生新状态）。 */
  const onlyArtifact = { panels: { 'artifact-x': artifact }, order: ['artifact-x'], open: false }
  assert.equal(dropSurfaceWindows(onlyArtifact, [PPT]), null)

  /* 旧窗（meta 里没 kind）：按 path 对工作台行也认得出来、一并收掉。 */
  const legacy = { x: 0, y: 0, w: 100, h: 100, meta: { path: '/capyclaw/ppt/', url: '/capyclaw/ppt/' } }
  const legacyState = { panels: { 'ppt-workbench': legacy }, order: ['ppt-workbench'], open: false }
  const droppedLegacy = dropSurfaceWindows(legacyState, [PPT])
  assert.ok(droppedLegacy)
  assert.deepEqual(droppedLegacy.order, [])
})

test('刷新不复活清单：账本只记窗口几何，没有「清单摊开」这个状态', () => {
  /* 清单整套删了：落盘不再有 open 字段，刷新回来只有窗口本身，没有任何浮标 UI。 */
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: true } })
  assert.equal(booted.internals.readStored().open, undefined, 'open 字段不再落盘')
  assert.deepEqual(booted.internals.readStored().order, [PPT.id], '窗口本身照旧读回来')
  const html = booted.render(entryOf(booted.registered, HUD, 'capyclaw-portal-hud').Component)
  assert.equal(html, '')
})

test('窗口层用 createPortal 挂到 document.body（拿不到 react-dom 才退回原地）', () => {
  const { internals } = boot()
  assert.equal(internals.portalsToBody, true, '宿主提供 react-dom 时必须走 portal')
  assert.equal(typeof internals.PortalLayer, 'function')
  const fallback = boot({ withoutReactDom: true })
  assert.equal(fallback.internals.portalsToBody, false, '没有 react-dom 时退回原地渲染')
})

test('会话不在屏幕上，嵌进主区的那一页就该跟着藏起来', () => {
  const { conversationShown } = loadPlugin().moduleExports.__internals
  const doc = globalThis.document
  /* 一个正文节点都没有：dsh 把会话视图整块卸掉了（点了「插件」「自动化任务」）。 */
  delete doc.querySelectorAll
  assert.equal(conversationShown(), false, '没有会话正文 → 不显示')

  /* 切过会话之后 DOM 里会留尺寸 0 的隐藏副本：不能把它当成「会话还在」。 */
  doc.querySelectorAll = () => [{ getBoundingClientRect: () => ({ width: 0, height: 0 }) }]
  assert.equal(conversationShown(), false, '尺寸 0 的隐藏副本不算')

  doc.querySelectorAll = () => [
    { getBoundingClientRect: () => ({ width: 0, height: 0 }) },
    { getBoundingClientRect: () => ({ width: 900, height: 600 }) }
  ]
  assert.equal(conversationShown(), true, '有看得见的那份 → 显示')

  delete doc.querySelectorAll
})

/**
 * 假节点：只够 mainShowingOtherPage 用 —— 盒子、子节点、属性，以及「里面有没有会话正文」。
 * box 传 [width, height]。
 */
function fakeEl(box, extra = {}) {
  const attrs = new Set(extra.attrs || [])
  return {
    nodeType: 1,
    children: extra.children || [],
    getBoundingClientRect: () => ({ x: 0, y: 0, width: box[0], height: box[1] }),
    hasAttribute: (name) => attrs.has(name),
    querySelector: (selector) =>
      extra.conversation && selector === '[data-conversation-content]' ? { nodeType: 1 } : null
  }
}

test('主区被别页占着：看得见的盒子在 display:contents 壳下面也算（插件市场 / 离线 ddr0）', () => {
  const { mainShowingOtherPage } = loadPlugin().moduleExports.__internals
  const doc = globalThis.document

  /* dsh 把切过来的那一页套在一层 display:contents 的壳里：壳自己量出 0×0，
   * 真正的页面（.panelHost → .root）在壳下面铺满主区。只量直接子节点会判成
   * 「没占着」，嵌入的工作台就一直压着那一页 —— 用户第三次报的那个 bug。 */
  const page = fakeEl([1000, 772])
  const shell = fakeEl([0, 0], { children: [page] })
  const panel = fakeEl([1000, 800], { children: [shell] })
  doc.querySelectorAll = (selector) => (selector.indexOf('_mainPanel') >= 0 ? [panel] : [])
  assert.equal(mainShowingOtherPage(), true, '壳下面有够大的盒子 → 主区被别页占着')

  /* 空壳（会话还没开 / 会话被 chat-dock 搬去侧栏后留下的空壳）不算。 */
  panel.children = [fakeEl([0, 0], { children: [fakeEl([0, 0])] })]
  assert.equal(mainShowingOtherPage(), false, '空壳不算别页')

  /* 我们自己的嵌入宿主不算：它是被让位的那一方。 */
  panel.children = [fakeEl([1000, 800], { attrs: ['data-capyclaw-embedded-host'] })]
  assert.equal(mainShowingOtherPage(), false, '自己的宿主不算别页')

  /* 会话正文（以及包着它的壳）也不算：主区本来就该显示它。 */
  panel.children = [fakeEl([0, 0], { children: [fakeEl([900, 600], { attrs: ['data-conversation-content'] })] })]
  assert.equal(mainShowingOtherPage(), false, '会话正文不算别页')

  const wrapper = fakeEl([0, 0], { children: [fakeEl([900, 600])], conversation: true })
  panel.children = [wrapper]
  assert.equal(mainShowingOtherPage(), false, '包着会话正文的容器整体不算别页')

  delete doc.querySelectorAll
})

test('全局面板显式判据：layout.panelInfo 快照 activePanelId 非空即让位，不依赖几何', () => {
  let snapshot = { activePanelId: 'plugins' }
  const loaded = loadPlugin()
  mount(loaded, { layout: { panelInfo: { getSnapshot: () => snapshot } } })
  const { mainShowingOtherPage, globalPanelActive } = loaded.moduleExports.__internals
  const doc = globalThis.document
  /* 面板子节点全是量不出大盒子的空壳；只有全局面板判据能判出「被占着」。 */
  const panel = fakeEl([1000, 800], { children: [fakeEl([0, 0], { children: [fakeEl([0, 0])] })] })
  doc.querySelectorAll = (selector) => (selector.indexOf('_mainPanel') >= 0 ? [panel] : [])
  assert.equal(globalPanelActive(), true, 'activePanelId 非空 → 全局面板激活')
  assert.equal(mainShowingOtherPage(), true, '全局面板激活 → 让位，不等子节点几何')

  snapshot = { activePanelId: null }
  assert.equal(globalPanelActive(), false, 'activePanelId 为 null → 未激活')
  assert.equal(mainShowingOtherPage(), false, '没有全局面板、几何也量不出别页 → 不让位')

  snapshot = { activePanelId: undefined }
  assert.equal(globalPanelActive(), false, 'activePanelId 为 undefined 也算未激活')
  delete doc.querySelectorAll
})

test('全局面板显式判据：读不到 layout 服务时退回 DOM 的 [data-global-panel]', () => {
  const loaded = loadPlugin()
  mount(loaded)
  const { mainShowingOtherPage, globalPanelActive } = loaded.moduleExports.__internals
  const doc = globalThis.document
  const panel = fakeEl([1000, 800], { children: [] })
  doc.querySelectorAll = (selector) => (selector.indexOf('_mainPanel') >= 0 ? [panel] : [])
  doc.querySelector = (selector) => (selector === '[data-global-panel]' ? { nodeType: 1 } : null)
  assert.equal(globalPanelActive(), true, 'AppFrame 的 MainPanel 带 data-global-panel → 激活')
  assert.equal(mainShowingOtherPage(), true, '面板子节点为空也判被占')

  doc.querySelector = () => null
  assert.equal(globalPanelActive(), false, '没有 data-global-panel → 未激活')
  assert.equal(mainShowingOtherPage(), false, '主区子节点为空 → 不让位')
  delete doc.querySelectorAll
  delete doc.querySelector
})

/**
 * 给原生兜底墙用例装一套够用的假 DOM：可增删子节点、带 style/属性，fake body 记账。
 * 只覆盖 ensureImperativeWall 会走到的 API；测试结束调用 cleanup() 还原到极简夹具。
 */
function installImperativeStageDom(options = {}) {
  const doc = globalThis.document
  const body = doc.body
  const WALL_ID = 'capyclaw-imperative-wall'
  const bodyChildren = []
  const created = []
  let globalPanel = !!options.globalPanel
  let hostNode = null
  if (options.emptyHost) {
    hostNode = { nodeType: 1, childNodes: [], children: [] }
  }

  const makeNode = (tag) => {
    const node = {
      nodeType: 1,
      tagName: String(tag || 'div').toUpperCase(),
      id: '',
      attributes: {},
      style: { cssText: '' },
      textContent: '',
      childNodes: [],
      children: [],
      parentNode: null,
      setAttribute(name, value) {
        this.attributes[name] = String(value)
        if (name === 'id') this.id = String(value)
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null
      },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) },
      appendChild(child) {
        if (child.parentNode && child.parentNode !== this && typeof child.parentNode.removeChild === 'function') {
          child.parentNode.removeChild(child)
        }
        child.parentNode = this
        this.childNodes.push(child)
        this.children.push(child)
        return child
      },
      removeChild(child) {
        const at = this.childNodes.indexOf(child)
        if (at >= 0) {
          this.childNodes.splice(at, 1)
          const bi = this.children.indexOf(child)
          if (bi >= 0) this.children.splice(bi, 1)
          child.parentNode = null
        }
        return child
      },
      get firstChild() { return this.childNodes[0] || null },
      getBoundingClientRect() { return { x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 } },
    }
    created.push(node)
    return node
  }

  doc.createElement = (tag) => makeNode(tag)
  body.appendChild = function (el) {
    if (el.parentNode && el.parentNode !== body && typeof el.parentNode.removeChild === 'function') {
      el.parentNode.removeChild(el)
    }
    el.parentNode = body
    bodyChildren.push(el)
    return el
  }
  body.removeChild = function (el) {
    const at = bodyChildren.indexOf(el)
    if (at >= 0) bodyChildren.splice(at, 1)
    el.parentNode = null
    return el
  }
  body.childNodes = bodyChildren

  doc.getElementById = (id) => bodyChildren.find((one) => one.id === id) || null
  doc.querySelectorAll = (selector) => {
    if (selector === '[class*="_mainPanel"]') return []
    if (selector === '[data-conversation-content]') return []
    return []
  }
  doc.querySelector = (selector) => {
    if (selector === '[data-global-panel]') return globalPanel ? { nodeType: 1 } : null
    if (selector === '[data-capyclaw-embedded-host]') return hostNode
    if (selector === '[data-capyclaw-portal-fallback]') return null
    if (selector === '[data-conversation-content]') return null
    if (selector === '[class*="_frame"]') return null
    return null
  }

  let wall = null
  if (options.precreateWall) {
    wall = makeNode('div')
    wall.id = WALL_ID
    wall.setAttribute('data-capyclaw-imperative-wall', '')
    body.appendChild(wall)
  }

  return {
    bodyChildren,
    wall: () => bodyChildren.find((one) => one.id === WALL_ID) || null,
    makeNode,
    setGlobalPanel(value) { globalPanel = !!value },
    cleanup() {
      delete doc.getElementById
      delete doc.querySelectorAll
      delete doc.querySelector
      delete doc.createElement
      delete body.appendChild
      delete body.removeChild
      delete body.childNodes
      doc.createElement = () => ({ attributes: {}, setAttribute(name, value) { this.attributes[name] = String(value) }, parentNode: null })
      body.appendChild = function (el) { el.parentNode = this }
      body.removeChild = function () {}
    },
  }
}

test('全局面板激活且没有可用 React 宿主：原生兜底墙不创建、已有则移除', () => {
  const loaded = loadPlugin()
  const dom = installImperativeStageDom({ globalPanel: true, precreateWall: true })
  mount(loaded)
  const { ensureImperativeWall } = loaded.moduleExports.__internals
  ensureImperativeWall()
  assert.equal(dom.wall(), null, '全局面板激活时已有的 #capyclaw-imperative-wall 必须被移除')
  assert.equal(dom.bodyChildren.length, 0, '不再往 body 里挂兜底墙')
  dom.cleanup()

  /* 无宿主 + 没有旧墙：直接不创建。 */
  const loaded2 = loadPlugin()
  const dom2 = installImperativeStageDom({ globalPanel: true, precreateWall: false })
  mount(loaded2)
  loaded2.moduleExports.__internals.ensureImperativeWall()
  assert.equal(dom2.wall(), null, '全局面板激活时不得创建 #capyclaw-imperative-wall')
  assert.equal(dom2.bodyChildren.length, 0, 'body 保持干净')
  dom2.cleanup()

  /* 宿主节点存在但没有子节点（空壳）不算可用宿主，同样要让位移除旧墙。 */
  const loaded3 = loadPlugin()
  const dom3 = installImperativeStageDom({ globalPanel: true, precreateWall: true, emptyHost: true })
  mount(loaded3)
  loaded3.moduleExports.__internals.ensureImperativeWall()
  assert.equal(dom3.wall(), null, '空壳宿主 + 全局面板激活 → 旧墙被移除')
  assert.equal(dom3.bodyChildren.length, 0)
  dom3.cleanup()
})

test('回归：没有全局面板时，原生兜底墙仍然会出现', () => {
  const loaded = loadPlugin()
  const dom = installImperativeStageDom({ globalPanel: false, precreateWall: false })
  mount(loaded)
  loaded.moduleExports.__internals.ensureImperativeWall()
  const wall = dom.wall()
  assert.ok(wall, '没有全局面板、没有 React 宿主 → 原生兜底墙应创建')
  assert.equal(wall.id, 'capyclaw-imperative-wall')
  assert.equal(wall.parentNode, globalThis.document.body)
  assert.ok(wall.firstChild, '墙里应有 iframe')
  assert.equal(wall.firstChild.tagName, 'IFRAME')
  dom.cleanup()
})

test('窗口常量与 univer-office 的浮窗一致（只有 WINDOW_KIT 这一份表）', () => {
  const { WINDOW_KIT } = loadPlugin().moduleExports.__internals
  assert.equal(WINDOW_KIT.GUTTER, 12)
  assert.equal(WINDOW_KIT.DEFAULT_WIDTH, 560)
  assert.equal(WINDOW_KIT.DEFAULT_HEIGHT, 420)
  assert.equal(WINDOW_KIT.MIN_WIDTH, 360)
  assert.equal(WINDOW_KIT.MIN_HEIGHT, 260)
  assert.equal(WINDOW_KIT.FOLDED_HEIGHT, undefined, '收起 / 展开整套删掉了，不再有折叠高度')
  assert.equal(WINDOW_KIT.CASCADE, 24)
  assert.equal(WINDOW_KIT.zBase, 1200)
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

test('几何夹取：越界回视口，比视口还小就先抬到最小尺寸', () => {
  const { fitRect, viewport } = loadPlugin({ width: 1280, height: 800 }).moduleExports.__internals
  const vp = viewport()
  const off = fitRect({ x: 9999, y: 9999, w: 200, h: 100 }, vp)
  assert.ok(off.x <= 1280 - 12 - off.w)
  assert.ok(off.y <= 800 - 12 - off.h)
  assert.equal(off.w, 360, '小于最小宽度要抬到 360')
  assert.equal(off.h, 260, '小于最小高度要抬到 260')
})

test('夹取只剩一份：本包的 fitRect 就是 kit.fitRect，而且 kit 挂出去给表面层取', () => {
  const loaded = loadPlugin({ width: 1280, height: 800 })
  const { fitRect, viewport, WINDOW_KIT } = loaded.moduleExports.__internals
  const asked = { x: 100, y: 100, w: 400, h: 300 }
  assert.deepEqual(fitRect(asked, viewport()), WINDOW_KIT.fitRect(asked, viewport()), '两处算出来一个字都不差')

  /* apply 之后这两枚同名的全局就是本包这两枚：表面层读到的不会是新算的一份。 */
  const booted = boot({ width: 1280, height: 800 })
  assert.equal(globalThis.window.__CAPYCLAW_WINDOW_KIT__, booted.internals.WINDOW_KIT)
  assert.equal(globalThis.window.__CAPYCLAW_WINDOW_FRAME__, booted.internals.WindowFrame)
})

test('视口变小只夹「画出来的那份」：拉回原尺寸，窗自己回到原位', () => {
  const { fitRect } = loadPlugin({ width: 1280, height: 800 }).moduleExports.__internals
  /* 大窗口时合法、小窗口时越界的那一扇。 */
  const box = { x: 700, y: 300, w: 500, h: 400 }
  const bigVp = { width: 1280, height: 800, top: 44 }
  const smallVp = { width: 700, height: 500, top: 44 }

  assert.deepEqual(fitRect(box, bigVp), { x: 700, y: 300, w: 500, h: 400 }, '视口够大就原样画')

  const small = fitRect(box, smallVp)
  assert.ok(small.x + small.w <= 700 - 12, `右边收进来了，实际 ${JSON.stringify(small)}`)
  assert.ok(small.y + small.h <= 500 - 12, `下边收进来了，实际 ${JSON.stringify(small)}`)

  /* 关键：状态里那份矩形一个字都没被改写。以前 resize 会把夹过的值写回 store，
   * 于是窗口一缩、窗被挤进来，再拉回原尺寸它就留在被挤过的位置 —— 回不到原位了。 */
  assert.deepEqual(box, { x: 700, y: 300, w: 500, h: 400 }, '记着的矩形不许被 resize 改写')
  assert.deepEqual(fitRect(box, bigVp), { x: 700, y: 300, w: 500, h: 400 }, '窗口拉回去就回到原位')
})

test('记着的页面嵌进主区：iframe + 地址，没有外框 / 胶囊 / 手柄', () => {
  const { html } = renderPage({
    store: storeWith({ x: 120, y: 90, w: 560, h: 420 }),
  })
  assert.match(html, /data-capyclaw-embedded-card="ppt-workbench"/)
  assert.match(html, /<iframe/)
  assert.match(html, /\/capyclaw\/ppt\//, '地址是宿主源下的相对路径')
  /* 只看页面卡片上的文字：iframe 的 src 天生是绝对地址（浏览器要完整 URL），
   * 「不要把主机与端口露给用户」说的是卡片自己那层。 */
  assert.doesNotMatch(html.replace(/<iframe[\s\S]*?<\/iframe>/g, '<iframe/>'), /127\.0\.0\.1|:\d{2,5}\//, '卡片上不出现主机与端口')
  /* 唯一形态就是嵌进主区：不套窗口外壳，没有胶囊、没有手柄、没有任何窗口动作按钮。 */
  assert.doesNotMatch(html, /data-capyclaw-window-frame/, '嵌进主区的页面不套窗口外壳')
  assert.doesNotMatch(html, /data-window-action=/)
  assert.doesNotMatch(html, /⠿/, '单形态：哪扇窗都不画胶囊把手')
  assert.equal((html.match(/data-direction=/g) || []).length, 0, '旧的自绘八向手柄没了')
  assert.equal((html.match(/cursor:nwse-resize/g) || []).length, 0, '没有缩放手柄')
  assert.doesNotMatch(html, /title="折叠"|title="展开"|title="最大化"|title="还原大小"/, '收起与最大化整套删掉了')
})

test('窗口层只剩结构：固定浮层还在自己的层号上，页面不在浮层里画', () => {
  const { html } = renderWindows({
    store: storeWith({ x: 120, y: 90, w: 560, h: 420 }),
  })
  assert.match(html, /data-capyclaw-portal-layer/)
  assert.match(html, /z-index:1200/, '根层 z-index 与 univer 一致')
  assert.match(html, /pointer-events:none/, '根层不吃指针')
  assert.match(html, /position:fixed/, '根层 fixed，坐标按视口算')
  assert.doesNotMatch(html, /<iframe/, 'SSR 里 EmbeddedPanel 宿主未挂，页面不画在浮层里')
  assert.doesNotMatch(html, /data-capyclaw-window-frame/, '浮窗壳不再出现')
})

test('旧账本里留着的 folded / max 不再生效：页面还是整页嵌进主区', () => {
  const { html } = renderPage({
    store: storeWith({ x: 120, y: 90, w: 560, h: 420, folded: true, max: true }),
  })
  assert.match(html, /<iframe/, '折叠态已经不存在，iframe 照挂')
  assert.equal((html.match(/cursor:nwse-resize/g) || []).length, 0, '没有手柄')
  assert.doesNotMatch(html, /top:52px|left:12px;right:12px/, '也不会被当成最大化铺满')
  assert.doesNotMatch(html, /height:420px/, '主区形态不按账本矩形画固定尺寸')
})

test('默认不再拉系统窗口：页面上没有那个按钮', () => {
  const { html } = renderPage({
    store: storeWith({ x: 120, y: 90, w: 560, h: 420 }),
  })
  assert.doesNotMatch(html, /在系统窗口打开/)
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

test('宿主半报错时如实归类，不伪装成空列表（surfaces-only）', () => {
  const { stateView } = loadPlugin().moduleExports.__internals
  const failed = stateView({ ok: false, error: '读不到界面清单' })
  assert.equal(failed.kind, 'error')
  assert.match(failed.error, /读不到界面清单/)
  assert.equal(stateView({ ok: true, surfaces: [] }).kind, 'empty')
  assert.equal(stateView({ ok: true, surfaces: [PPT] }).kind, 'list')
  assert.deepEqual(stateView({ ok: true, surfaces: [PPT] }).surfaces, [PPT])
  /* 会话产物不再由 /state 列：stateView 只看 surfaces，sessions 字段即便来了也不影响判定。 */
  assert.equal(stateView({ ok: true, sessions: [{ sessionId: 's', items: [{ id: 'a' }] }], surfaces: [] }).kind, 'empty')
  /* mode 透传到三种视图：选择由它驱动，缺省 ''（无绑定）。 */
  assert.equal(stateView({ ok: true, mode: 'browser', surfaces: [PPT] }).mode, 'browser')
  assert.equal(stateView({ ok: true, mode: 'ppt', surfaces: [] }).mode, 'ppt')
  assert.equal(stateView({ ok: false, error: 'x', mode: 'ppt' }).mode, 'ppt')
  assert.equal(stateView({ ok: true, surfaces: [PPT] }).mode, '')
})

test('surfaceSlug：认不透明 slug，不硬编码具体工作台类型', () => {
  const { surfaceSlug } = loadPlugin().moduleExports.__internals
  assert.equal(surfaceSlug({ id: 'ppt-workbench', slug: 'ppt' }), 'ppt')
  assert.equal(surfaceSlug({ id: 'browser-workbench' }), 'browser', '缺 slug 用 id 去 -workbench 后缀兜底')
  assert.equal(surfaceSlug({ id: 'canvas-workbench' }), 'canvas')
  assert.equal(surfaceSlug({ id: 'whiteboard-workbench' }), 'whiteboard', '新类型免改码')
  assert.equal(surfaceSlug(null), '')
})

/* ---------------- 通用链接拦截：产物页 / 工作台链接 → 主区舞台 ---------------- */

test('parseStagePath：认出会话产物 / 会话页，认不出返回 null', () => {
  const { parseStagePath } = loadPlugin().moduleExports.__internals
  const file = parseStagePath('/s/abc/f/report.html')
  assert.equal(file.kind, 'artifact')
  assert.equal(file.one.id, 'abc/f/report.html')
  assert.equal(file.one.itemKind, 'file')
  assert.equal(file.one.sessionId, 'abc')
  assert.equal(file.one.url, '/s/abc/f/report.html')

  const app = parseStagePath('/s/abc/app/demo')
  assert.equal(app.one.itemKind, 'app')
  assert.equal(app.one.id, 'abc/app/demo')

  const page = parseStagePath('/s/abc/')
  assert.equal(page.one.itemKind, 'dir')
  assert.equal(page.one.id, 'abc/page')
  assert.equal(parseStagePath('/s/abc').one.id, 'abc/page')

  assert.equal(parseStagePath('/capyclaw/ppt/'), null)
  assert.equal(parseStagePath('/s/abc/other/x'), null)
  assert.equal(parseStagePath('/'), null)
  assert.equal(parseStagePath(''), null)
})

test('matchStageSurface：已注册工作台的挂载路径前缀才认', () => {
  const loaded = loadPlugin()
  const { matchStageSurface, rememberSurfaces } = loaded.moduleExports.__internals
  rememberSurfaces([PPT])
  assert.equal(matchStageSurface('/capyclaw/ppt/').id, 'ppt-workbench')
  assert.equal(matchStageSurface('/capyclaw/ppt/s/abc/').id, 'ppt-workbench')
  assert.equal(matchStageSurface('/capyclaw/canvas/'), null)
  assert.equal(matchStageSurface('/capyclaw/pptx/'), null, '前缀要带边界，pptx 不是 ppt')
})

test('onStageLinkClick：命中产物链接就开进主区舞台，阻止默认跳转', () => {
  const booted = boot()
  const { onStageLinkClick, store } = booted.internals
  let prevented = false
  let stopped = false
  const anchor = {
    getAttribute: (name) => (name === 'href' ? '/s/abc/f/report.html' : null),
    hasAttribute: () => false,
    closest: (sel) => (sel === 'a[href]' ? anchor : null),
  }
  onStageLinkClick({
    defaultPrevented: false, button: 0, target: anchor,
    preventDefault: () => { prevented = true }, stopPropagation: () => { stopped = true },
  })
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  assert.ok(store.get().panels['abc/f/report.html'], '产物窗已开进账本')
  assert.equal(store.get().panels['abc/f/report.html'].meta.itemKind, 'file')
})

test('onStageLinkClick：修饰键 / 中键 / download / 跨源 / 非链接一律放行', () => {
  const booted = boot()
  const { onStageLinkClick, store } = booted.internals
  const anchor = {
    getAttribute: (name) => (name === 'href' ? '/s/abc/f/report.html' : null),
    hasAttribute: (name) => name === 'download',
    closest: (sel) => (sel === 'a[href]' ? anchor : null),
  }
  const plain = { getAttribute: () => '/s/abc/f/report.html', hasAttribute: () => false, closest: (sel) => (sel === 'a[href]' ? plain : null) }
  const cross = { getAttribute: () => 'http://other.example/s/abc/f/x', hasAttribute: () => false, closest: (sel) => (sel === 'a[href]' ? cross : null) }
  const base = { defaultPrevented: false, button: 0, preventDefault: () => { throw new Error('不该拦') }, stopPropagation: () => {} }
  onStageLinkClick(Object.assign({}, base, { target: plain, ctrlKey: true }))
  onStageLinkClick(Object.assign({}, base, { target: plain, metaKey: true }))
  onStageLinkClick(Object.assign({}, base, { target: plain, button: 1 }))
  onStageLinkClick(Object.assign({}, base, { target: anchor }))           /* download */
  onStageLinkClick(Object.assign({}, base, { target: cross }))           /* 跨源 */
  onStageLinkClick(Object.assign({}, base, { target: { closest: () => null } })) /* 非 anchor */
  assert.deepEqual(store.get().order, [], '放行的点击一扇窗都不开')
})

test('记忆键升级到 v5，且 store 能读回窗口几何', () => {
  const loaded = loadPlugin({ store: storeWith({ x: 42, y: 64, w: 600, h: 480, folded: false, max: false }) })
  const { store } = loaded.moduleExports.__internals
  assert.ok(loaded.storage.getItem(STORE_KEY), '读取 v5 记忆键')
  const state = store.get()
  assert.equal(state.panels[PPT.id].x, 42)
  assert.equal(state.panels[PPT.id].w, 600)
})

/* ---------------- 统一入口网关（/s/<会话id>/…）在舞台窗口里的表现 ---------------- */

const GW = {
  id: 'session-6624299d-89cb-4d9e-9a7c-bd5622eafef6/f/report.html',
  title: '季度报告',
  url: '/s/session-6624299d-89cb-4d9e-9a7c-bd5622eafef6/f/report.html',
  port: 0,
  count: 0,
  lastAt: '',
  gateway: true,
  sessionId: 'session-6624299d-89cb-4d9e-9a7c-bd5622eafef6',
  sessionShort: '6624299d',
  itemKind: 'file',
  name: 'report.html',
}

test('相对地址补成绝对地址，已经是绝对地址的原样返回', () => {
  const { absoluteUrl } = loadPlugin().moduleExports.__internals
  const base = globalThis.window.location.href
  assert.equal(absoluteUrl('/s/abc/f/x.html'), new URL('/s/abc/f/x.html', base).href)
  assert.equal(absoluteUrl('http://127.0.0.1:13209/a'), 'http://127.0.0.1:13209/a')
  assert.equal(absoluteUrl(''), '')
})

test('同源之后靠 sandbox 把隔离要回来：静态产物绝不给 allow-same-origin', () => {
  const { sandboxFor } = loadPlugin().moduleExports.__internals
  for (const kind of ['file', 'dir', '']) {
    const value = sandboxFor({ itemKind: kind })
    assert.match(value, /allow-scripts/)
    assert.doesNotMatch(value, /allow-same-origin/, `${kind} 条目不能带 allow-same-origin`)
  }
  const app = sandboxFor({ itemKind: 'app' })
  assert.match(app, /allow-same-origin/, '自家工作台需要自己的存储与 cookie')
  assert.equal(sandboxFor({ path: '/capyclaw/ppt/' }), '', '工作台索性不套沙箱')
  assert.equal(sandboxFor(null), '')
})

test('工作台页面不套沙箱：套了它第一行读 localStorage 就崩', () => {
  // 真实故障：sandbox="allow-scripts" 让文档变 opaque origin，
  // 工作台启动时读自己的 localStorage 抛 SecurityError，页面永远停在「正在装载编辑器…」。
  const { html } = renderPage({
    store: {
      panels: { [PPT.id]: Object.assign({ meta: PPT }, { x: 120, y: 90, w: 560, h: 420, folded: false, max: false }) },
      order: [PPT.id],
      open: false,
    },
  })
  assert.match(html, /<iframe/)
  assert.doesNotMatch(html, /sandbox=/, '工作台是同源自家页面，不要 sandbox')
})

test('网关页面渲染时 iframe 用绝对地址并带 sandbox', () => {
  const { html, internals } = renderPage({
    store: {
      panels: { [GW.id]: Object.assign({ meta: GW }, { x: 120, y: 90, w: 560, h: 420, folded: false, max: false }) },
      order: [GW.id],
      open: false,
    },
  }, GW)
  assert.match(html, /<iframe/)
  assert.match(html, /sandbox="allow-scripts /, '静态产物要有 sandbox')
  assert.doesNotMatch(html, /sandbox="[^"]*allow-same-origin/)
  assert.match(html, new RegExp('src="' + internals.absoluteUrl(GW.url).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/&/g, '&amp;') + '"'))
})

/* ---------------- 一扇窗 = 当前会话的舞台（窗口跟着会话走，内容按会话持久化） ---------------- */

const SID = 'session-6624299d-89cb-4d9e-9a7c-bd5622eafef6'
const OTHER_SID = 'session-11112222-aaaa-bbbb-cccc-333344445555'

test('舞台的键不含会话，地址含会话：换会话只换地址，不多出一扇窗', () => {
  const { surfaceWindowId, surfaceWindowUrl, shortSessionId } = loadPlugin().moduleExports.__internals
  assert.equal(shortSessionId(SID), '6624299d')
  assert.equal(shortSessionId('abc'), 'abc')
  assert.equal(shortSessionId(''), '')

  assert.equal(surfaceWindowId(PPT, ''), 'ppt-workbench')
  assert.equal(surfaceWindowId(PPT, SID), 'ppt-workbench', '键不带会话：舞台永远只有一扇')
  assert.equal(surfaceWindowId(null, SID), '')

  assert.equal(surfaceWindowUrl(PPT, ''), '/capyclaw/ppt/')
  assert.equal(surfaceWindowUrl(PPT, SID), '/capyclaw/ppt/s/' + SID + '/', '会话写在地址里，不写在 query 里')
  assert.equal(
    surfaceWindowUrl({ path: '/capyclaw/x/?a=1#top' }, SID),
    '/capyclaw/x/s/' + SID + '/?a=1#top',
    '会话段插在 path 之后，原 query 与 hash 保持原位',
  )
  assert.equal(surfaceWindowUrl({ path: '/capyclaw/x' }, SID), '/capyclaw/x/s/' + SID + '/', '没有尾斜杠时补上')
  assert.equal(
    surfaceWindowUrl({ path: '/capyclaw/ppt/s/' + OTHER_SID + '/' }, SID),
    '/capyclaw/ppt/s/' + SID + '/',
    '已经有会话段时换成新的，不叠加成 /s/A/s/B/',
  )
})

/* ---------------- 切换提速：同一工作台只换会话 → 就地换，不整页重载 ---------------- */

test('surfaceBaseAndSession：拆出基路径与会话段，query/hash 归基路径', () => {
  const { surfaceBaseAndSession } = loadPlugin().moduleExports.__internals
  assert.deepEqual(surfaceBaseAndSession('/capyclaw/ppt/s/' + SID + '/'), { base: '/capyclaw/ppt', sid: SID })
  assert.deepEqual(surfaceBaseAndSession('/capyclaw/ppt/'), { base: '/capyclaw/ppt', sid: '' })
  assert.deepEqual(surfaceBaseAndSession('/capyclaw/ppt/s/' + SID + '/?a=1#t'), { base: '/capyclaw/ppt/?a=1#t', sid: SID })
  assert.deepEqual(surfaceBaseAndSession(''), { base: '', sid: '' })
})

test('sessionSwitchPlan：同源已装载且只换会话段 → 就地（post），其余一律硬重载', () => {
  const { sessionSwitchPlan } = loadPlugin().moduleExports.__internals
  const a = '/capyclaw/ppt/s/' + SID + '/'
  const b = '/capyclaw/ppt/s/' + OTHER_SID + '/'
  assert.deepEqual(sessionSwitchPlan(a, a, true, null), { mode: 'none', sid: '' }, '地址没变不动')
  assert.deepEqual(sessionSwitchPlan(a, b, true, null), { mode: 'post', sid: OTHER_SID }, '同一工作台只换会话：就地')
  assert.deepEqual(sessionSwitchPlan(a, b, false, null), { mode: 'reload', sid: OTHER_SID }, '还没装载：只能硬重载')
  assert.deepEqual(sessionSwitchPlan(a, b, true, 'allow-scripts'), { mode: 'reload', sid: OTHER_SID }, '套沙箱的静态页不就地')
  assert.deepEqual(sessionSwitchPlan(a, '/capyclaw/canvas/s/' + OTHER_SID + '/', true, null), { mode: 'reload', sid: OTHER_SID }, '换了工作台：硬重载')
  assert.deepEqual(sessionSwitchPlan('/capyclaw/ppt/', b, true, null), { mode: 'reload', sid: OTHER_SID }, '旧地址无会话段：硬重载')
  assert.deepEqual(sessionSwitchPlan(a, '/capyclaw/ppt/', true, null), { mode: 'reload', sid: '' }, '新地址无会话段：硬重载')
})

test('换会话：同一扇窗指向新会话，几何、顺序、其它窗口都不动', () => {
  const { retargetSurfaces } = loadPlugin().moduleExports.__internals
  const key = 'ppt-workbench'
  const gw = 'gw-item'
  const panel = {
    x: 120, y: 90, w: 560, h: 420, folded: false, max: false,
    meta: {
      id: key, kind: 'surface', baseId: 'ppt-workbench', title: 'PPT 工作台',
      path: '/capyclaw/ppt/', url: '/capyclaw/ppt/s/' + SID + '/', sessionId: SID,
    },
  }
  const state = {
    panels: {
      [key]: panel,
      [gw]: { x: 10, y: 10, w: 300, h: 200, folded: false, max: false, meta: { id: gw, url: '/s/x/f/a.txt' } },
    },
    order: [gw, key],
    open: true,
  }
  const next = retargetSurfaces(state, OTHER_SID, [PPT])
  assert.ok(next, '换会话应当产生新状态')
  assert.deepEqual(Object.keys(next.panels).sort(), [gw, key].sort(), '窗口还是那一扇，没有多出来')
  const moved = next.panels[key]
  assert.equal(moved.x, 120, '几何原样保留')
  assert.equal(moved.meta.sessionId, OTHER_SID)
  assert.equal(moved.meta.url, '/capyclaw/ppt/s/' + OTHER_SID + '/')
  assert.ok(next.panels[gw], '会话产物窗口不受影响')
  assert.deepEqual(next.order, [gw, key], '顺序不动')
  assert.equal(next.open, true, '面板开合状态不动')

  assert.equal(retargetSurfaces(state, SID, [PPT]), null, '同一个会话不产生新状态')
  assert.equal(retargetSurfaces(state, '', [PPT]), null, '读不到会话 id 时不动')
})

test('改动前打开的旧工作台窗（meta 里没有会话）也会被指到当前会话', () => {
  const { retargetSurfaces } = loadPlugin().moduleExports.__internals
  const legacy = {
    x: 40, y: 60, w: 560, h: 420, folded: false, max: false,
    meta: { id: 'ppt-workbench', title: 'PPT 工作台', url: '/capyclaw/ppt/', path: '/capyclaw/ppt/' },
  }
  const next = retargetSurfaces({ panels: { 'ppt-workbench': legacy }, order: ['ppt-workbench'], open: false }, SID, [PPT])
  assert.ok(next)
  assert.equal(next.panels['ppt-workbench'].meta.sessionId, SID)
  assert.equal(next.panels['ppt-workbench'].meta.url, '/capyclaw/ppt/s/' + SID + '/')
})

test('舞台窗口的地址就是它真正打开的地址（带会话段、不套沙箱）', () => {
  const meta = {
    id: 'ppt-workbench', kind: 'surface', baseId: 'ppt-workbench', title: 'PPT 工作台',
    path: '/capyclaw/ppt/', url: '/capyclaw/ppt/s/' + SID + '/', sessionId: SID,
  }
  const { html } = renderPage({
    store: {
      panels: { 'ppt-workbench': { x: 120, y: 90, w: 560, h: 420, folded: false, max: false, meta } },
      order: ['ppt-workbench'],
      open: false,
    },
  }, meta)
  assert.match(html, /src="http:\/\/127\.0\.0\.1:10170\/capyclaw\/ppt\/s\/session-6624299d-/)
  assert.doesNotMatch(html, /sandbox=/, '自家工作台不套沙箱')
})

test('「当前会话」的两种快照形状都要认：侧栏给字符串，聊天视图给 { key }', () => {
  const { sessionIdOfSnapshot } = loadPlugin().moduleExports.__internals
  assert.equal(sessionIdOfSnapshot(SID), SID)
  assert.equal(sessionIdOfSnapshot({ key: SID }), SID, 'uiSession 的 Session 绑定对象')
  assert.equal(sessionIdOfSnapshot({ key: undefined }), '', 'absent 绑定没有 key')
  assert.equal(sessionIdOfSnapshot(undefined), '')
  assert.equal(sessionIdOfSnapshot(null), '')
  assert.equal(sessionIdOfSnapshot({}), '')
  assert.equal(sessionIdOfSnapshot({ key: 42 }), '', 'key 不是字符串就当没有')
})

test('换会话时舞台跟着换，会话产物窗不被误指（两者地址形状不同）', () => {
  const { retargetSurfaces } = loadPlugin().moduleExports.__internals
  const gw = '/s/' + SID + '/f/report.html'
  const state = {
    panels: {
      'ppt-workbench': {
        x: 707, y: 52, w: 560, h: 420, folded: false, max: false,
        meta: { id: 'ppt-workbench', kind: 'surface', baseId: 'ppt-workbench', title: 'PPT 工作台',
          path: '/capyclaw/ppt/', url: '/capyclaw/ppt/s/' + SID + '/', sessionId: SID },
      },
      [gw]: { x: 10, y: 10, w: 300, h: 200, folded: false, max: false, meta: { id: gw, url: gw } },
    },
    order: [gw, 'ppt-workbench'],
    open: false,
  }
  const next = retargetSurfaces(state, OTHER_SID, [PPT])
  assert.ok(next)
  assert.equal(next.panels['ppt-workbench'].meta.sessionId, OTHER_SID)
  assert.equal(next.panels[gw].meta.url, gw, '网关产物窗还是自己的地址')
})

/* ---------------- 0.1.12 左上角回归：几何继承的字段名写错 ---------------- */

const CHAT = { id: 'chatbox', title: '会话小窗', path: '/capyclaw/chatbox/' }
const CHAT_SURFACE = { id: 'chatbox', label: '会话小窗', route: '/capyclaw/chatbox/', kind: 'surface' }

/** 一扇正常的表面窗（600/120/560/420）。 */
function surfacePanel(extra) {
  return Object.assign({
    x: 600, y: 120, w: 560, h: 420, folded: false, max: false,
    meta: Object.assign({ id: PPT.id, kind: 'surface', baseId: PPT.id, title: PPT.title, path: PPT.path }, (extra && extra.meta) || {}),
  }, extra || {})
}

/** 坏面板的形状：旧版 openPanel 落盘后只剩这些（undefined 的 x/y/w/h 被 JSON 丢掉）。 */
function geometrylessPanel(meta) {
  return { folded: false, max: false, meta: Object.assign({ id: 'chatbox', kind: 'surface', title: '会话小窗', path: '/capyclaw/chatbox/' }, meta || {}) }
}

test('几何不全的面板不认：四个数必须都是有限数', () => {
  const { finiteRect } = loadPlugin().moduleExports.__internals
  assert.deepEqual(finiteRect({ x: 1, y: 2, w: 3, h: 4 }), { x: 1, y: 2, w: 3, h: 4 })
  assert.equal(finiteRect(geometrylessPanel()), null)
  assert.equal(finiteRect({ x: NaN, y: 2, w: 3, h: 4 }), null)
  assert.equal(finiteRect(null), null)
})

test('共用一扇窗：第二扇表面真的继承第一扇的几何（以前继承到四个 undefined）', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  const next = booted.internals.openPanel(CHAT, CHAT_SURFACE, SID)
  assert.ok(next)
  assert.deepEqual(next.order, ['chatbox'], '表面共用一扇窗，旧那扇让位')
  assert.deepEqual(
    { x: next.panels.chatbox.x, y: next.panels.chatbox.y, w: next.panels.chatbox.w, h: next.panels.chatbox.h },
    { x: 600, y: 120, w: 560, h: 420 },
  )
})

test('上一扇表面自己的几何是坏的，新窗也必须退回默认落位，而不是 NaN 掉到左上角', () => {
  const broken = geometrylessPanel({ id: PPT.id, baseId: PPT.id, title: PPT.title, path: PPT.path })
  const booted = boot({ store: { panels: { [PPT.id]: broken }, order: [PPT.id], open: false } })
  const next = booted.internals.openPanel(CHAT, CHAT_SURFACE, SID)
  const box = next.panels.chatbox
  for (const key of ['x', 'y', 'w', 'h']) assert.ok(Number.isFinite(box[key]), `${key} 必须是有限数`)
  assert.ok(box.y >= booted.internals.viewport().top - 1, '让出顶栏，别压住 dsh 自己的拖拽条')
  assert.ok(box.x + box.w <= 1280 + 1)
})

test('只有一扇窗：换一页 = 这扇窗换内容，别的窗全收掉（不再并排）', () => {
  const gw = '/s/' + SID + '/f/report.html'
  const store = {
    panels: {
      [gw]: { x: 10, y: 10, w: 300, h: 200, folded: false, max: false, meta: { id: gw, url: gw } },
      [PPT.id]: surfacePanel(),
    },
    order: [gw, PPT.id],
    open: false,
  }
  const next = boot({ store }).internals.openPanel(CHAT, CHAT_SURFACE, SID)
  assert.deepEqual(next.order, ['chatbox'], '只剩刚点的那一页')
  assert.equal(next.panels[gw], undefined, '别的窗收掉了')
})

test('读回旧版本写坏的落盘面板时自愈：补回几何，刷新不再粘在左上角', () => {
  /* 用 canvas 而不是 chatbox：chatbox 的旧 iframe 面板另有一条「读回来就丢掉」的规则。 */
  const broken = { folded: false, max: false, meta: { id: 'canvas-workbench', kind: 'surface', title: '画布', path: '/capyclaw/canvas/' } }
  const booted = boot({ store: { panels: { 'canvas-workbench': broken }, order: ['canvas-workbench'], open: false } })
  const state = booted.internals.readStored()
  const box = state.panels['canvas-workbench']
  for (const key of ['x', 'y', 'w', 'h']) assert.ok(Number.isFinite(box[key]), `${key} 读回来要补上`)
  assert.ok(box.y >= booted.internals.viewport().top - 1)
})

test('渲染层兜底：几何不全的面板画出来也不出 NaNpx', () => {
  const { html } = renderWindows({ store: { panels: { chatbox: geometrylessPanel() }, order: ['chatbox'], open: false } })
  assert.doesNotMatch(html, /NaNpx/)
  assert.match(html, /position:fixed/)
})

test('旧版本落盘的 chatbox iframe 窗读回来时丢掉：别再每次刷新都张一扇复刻页', () => {
  const seeded = {
    panels: {
      chatbox: surfacePanel({
        meta: { id: 'chatbox', kind: 'surface', title: '会话小窗', path: '/capyclaw/chatbox/', url: '/capyclaw/chatbox/s/' + SID + '/' },
      }),
      [PPT.id]: surfacePanel(),
    },
    order: ['chatbox', PPT.id],
    open: false,
  }
  const state = boot({ store: seeded }).internals.readStored()
  assert.deepEqual(state.order, [PPT.id], '只丢会话复刻页，工作台窗留着')
  assert.equal(state.panels.chatbox, undefined)
})

test('形态切换整套删了：toggleSurfaceMain 不在，只剩发舞台的同步', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  assert.equal(booted.internals.nativeChatFor, undefined, 'nativeChatFor 删了')
  assert.equal(booted.internals.swapCarrier, undefined, 'swapCarrier 删了')
  assert.equal(booted.internals.toggleSurfaceMain, undefined, '两形态切换函数删了：只有一种形态')
  assert.equal(typeof booted.internals.emitStage, 'function', '单形态同步：发舞台给 chat-dock')
  assert.equal(typeof booted.internals.ensureMainForm, 'function', '确保主区（重发舞台）还在')
  assert.equal(booted.internals.syncMainForm, undefined, '钉副窗那半截搬去 chat-dock 了')

  const html = booted.render(booted.internals.WindowsLayer)
  assert.doesNotMatch(html, /data-capyclaw-window-frame/, '表面窗一律嵌主区，不画外壳')
  assert.doesNotMatch(html, /data-window-action=/, '没有任何窗口动作按钮')
  assert.doesNotMatch(html, /⠿/, '单形态：表面窗不画胶囊把手')
})

test('底座真源在 window-kit：全局 __KIT__ 与 require 的是同一份；外壳归 chat-dock', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  const html = booted.render(booted.internals.WindowsLayer)

  /* 底座唯一真源：外用插件取全局 __KIT__，取到的就是 require 来的那个对象。 */
  assert.equal(globalThis.window.__CAPYCLAW_WINDOW_KIT__, booted.internals.WINDOW_KIT)
  assert.equal(booted.internals.WINDOW_KIT, WINDOW_KIT_MODULE)
  /* 外壳（WindowFrame）与它的 global 归 chat-dock，本包不再发。 */
  assert.equal(booted.internals.WindowFrame, undefined)
  assert.equal(globalThis.window.__CAPYCLAW_WINDOW_FRAME__, undefined)

  assert.doesNotMatch(html, /data-capyclaw-window-frame/, '表面窗不走外壳（外壳只服务会话副窗）')
  assert.doesNotMatch(html, /left:600px/, '不再按账本矩形画浮窗位置')
  const page = booted.loaded.server.renderToStaticMarkup(
    booted.loaded.React.createElement(booted.internals.PortalWindow, { one: PPT, box: { embedded: true } }))
  assert.match(page, /<iframe/, '页面本体仍是 iframe')
  assert.match(page, /data-capyclaw-embedded-card="ppt-workbench"/, '认窗用的标记换成嵌入卡片')
})

test('读回来就是主区：place 之后也不画成浮窗（真嵌入）', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  assert.equal(booted.internals.store.get().panels[PPT.id].layer, 'main', '读回即主区')

  booted.internals.placePanel(PPT.id, { x: 363, y: 44, w: 1200, h: 800 })
  const html = booted.render(booted.internals.WindowsLayer)

  /* SSR 不跑 effect，所以嵌入宿主还没挂上 —— 关键是它**没有**被当成浮窗画出来：
   * 不套窗口外壳、也没有胶囊、没有 fixed 的 iframe。 */
  assert.doesNotMatch(html, /data-capyclaw-portal-card="ppt-workbench"/, '不该留在固定浮层里')
  assert.doesNotMatch(html, /data-capyclaw-window-frame/, '嵌进主区的那一页不套窗口外壳')
  assert.doesNotMatch(html, /<iframe/, '不是浮窗，就没有那一份 fixed 的 iframe')
  assert.equal(booted.internals.store.get().panels[PPT.id].layer, 'main')
})

/* ---------------- 表面窗只有一种形态：铺满主区 ---------------- */

test('旧账本里的 stowed 标记读回来就丢：落盘也不再带 stowed', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel({ stowed: true, stowedBefore: true }) }, order: [PPT.id], open: false } })
  const panel = booted.internals.store.get().panels[PPT.id]
  assert.equal(panel.stowed, undefined, '没有「收起成把手」这一态')
  assert.equal(panel.stowedBefore, undefined)
  assert.equal(panel.layer, 'main', '读回即主区')
  const html = booted.render(booted.internals.WindowsLayer)
  assert.doesNotMatch(html, /data-capyclaw-window-stowed="ppt-workbench"/, '表面窗不再画成 ⠿ 把手')

  /* 走一次真实落盘：stowed / stowedBefore 不该再被写进去。 */
  booted.internals.placePanel(PPT.id, { x: 300, y: 90, w: 500, h: 380 })
  const saved = JSON.parse(globalThis.localStorage.getItem('capyclaw.portalHud.v5'))
  assert.equal(saved.panels[PPT.id].stowed, undefined)
  assert.equal(saved.panels[PPT.id].stowedBefore, undefined)
})

test('place 一律主区：只有一种形态，几何记得住', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }) }, order: [PPT.id], open: false } })
  const api = booted.internals

  api.placePanel(PPT.id, { x: 300, y: 90, w: 500, h: 380 })
  const inMain = api.store.get().panels[PPT.id]
  assert.equal(inMain.layer, 'main')
  assert.equal(inMain.stowed, undefined)
  assert.equal(inMain.stowedBefore, undefined)

  /* 再落一次也一律主区，矩形原样。 */
  api.placePanel(PPT.id, { x: 300, y: 90, w: 500, h: 380 })
  const back = api.store.get().panels[PPT.id]
  assert.equal(back.layer, 'main', '没有浮窗形态可回')
  assert.deepEqual({ x: back.x, y: back.y, w: back.w, h: back.h }, { x: 300, y: 90, w: 500, h: 380 }, '位置一点没变')
  const html = booted.render(api.WindowsLayer)
  assert.doesNotMatch(html, /data-capyclaw-window-frame/, '不画浮窗壳')
  assert.doesNotMatch(html, /data-capyclaw-window-stowed="ppt-workbench"/)
})

/* ---------------- 主窗铺满 + 发舞台给 chat-dock ---------------- */
/* 会话副窗的钉放/停泊几何测试已随那半截搬去 @capyclaw/chat-dock（native-chat / swap-contract）。
 * 本包只验证：账本顶层面板一变就发 capyclaw:stage，以及 ensureMainForm 的幂等重发。 */

test('emitStage：账本顶层面板一变就发 capyclaw:stage（topId/rect/count/sid）', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }) }, order: [PPT.id], open: false } })
  const sent = []
  globalThis.window.dispatchEvent = (ev) => { sent.push(ev); return true }
  globalThis.CustomEvent = class CustomEvent { constructor(type, init) { this.type = type; this.detail = (init && init.detail) || null } }

  booted.internals.emitStage()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'capyclaw:stage')
  assert.equal(sent[0].detail.topId, PPT.id)
  assert.deepEqual(sent[0].detail.rect, { x: 300, y: 90, w: 500, h: 380 })
  assert.equal(sent[0].detail.count, 1)

  /* 收掉唯一那扇窗：发 topId:null，副窗据此把会话放回主区。 */
  booted.internals.store.set({ panels: {}, order: [], open: false })
  booted.internals.emitStage()
  assert.equal(sent[1].detail.topId, null)
  assert.equal(sent[1].detail.rect, null)
  assert.equal(sent[1].detail.count, 0)
})

test('dock 死契约已清：internals 不再暴露 onDock，capyclaw:dock 事件无人消费', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }) }, order: [PPT.id], open: false } })
  const sent = []
  globalThis.window.dispatchEvent = (ev) => { sent.push(ev); return true }
  globalThis.CustomEvent = class CustomEvent { constructor(type, init) { this.type = type; this.detail = (init && init.detail) || null } }

  /* 2026-12-03：chat-dock 退役后的 dock 死契约已从本包删除——没有 onDock，也没有监听器。 */
  assert.equal(booted.internals.onDock, undefined, 'internals 不应再暴露 onDock')
  assert.equal(booted.internals.dockState, undefined, 'dockState 整套删了')

  /* 旧对端若仍广播 hello，本包没有监听器、不会重发舞台；winRec 在 teardown 测试里断言「装载不挂监听」。 */
  assert.equal(sent.length, 0, '没有对端招呼时不应有舞台广播')
})

test('ensureMainForm 单向幂等：没有表面窗就 false；有窗就重发舞台、照样主区', () => {
  const empty = boot()
  assert.equal(empty.internals.ensureMainForm(), false, '没有表面窗，没什么可同步的')

  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }) }, order: [PPT.id], open: false } })
  assert.equal(booted.internals.ensureMainForm(), true)
  assert.equal(booted.internals.store.get().panels[PPT.id].layer, 'main')

  /* 再调一次还是 true、还是主区：没有换回去的分支。 */
  assert.equal(booted.internals.ensureMainForm(), true)
  assert.equal(booted.internals.store.get().panels[PPT.id].layer, 'main')
})

test('current()：报出最上面那扇表面窗和它现在占的矩形', () => {
  const gw = '/s/' + SID + '/f/report.html'
  const booted = boot({
    store: {
      panels: {
        [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }),
        [gw]: { x: 10, y: 10, w: 200, h: 150, folded: false, max: false, meta: { id: gw, url: gw } },
      },
      order: [gw, PPT.id],
      open: false,
    },
  })
  const one = booted.internals.currentSurfaceWindow()
  assert.equal(one.id, PPT.id, '窗口键：开/关这扇窗用它')
  assert.equal(one.surfaceId, 'workbench:ppt', '表面 id：对外报告用它')
  assert.equal(one.route, PPT.path)
  assert.deepEqual(one.rect, { x: 300, y: 90, w: 500, h: 380 })
})

test('open({ rect })：按指定的落点开窗（记账参考），一律铺满主区', () => {
  const booted = boot()
  const rect = { x: 120, y: 80, w: 640, h: 480 }
  booted.internals.openSurfaceWindow({ id: PPT.id, label: PPT.title, route: PPT.path, kind: 'workbench', rect })
  const box = booted.internals.store.get().panels[PPT.id]
  assert.ok(box, '窗口开出来了')
  assert.deepEqual({ x: box.x, y: box.y, w: box.w, h: box.h }, rect)
})

test('open({ rect }) 给的是坏矩形就退回常规落位，不出 NaN', () => {
  const booted = boot()
  booted.internals.openSurfaceWindow({ id: PPT.id, label: PPT.title, route: PPT.path, rect: { x: NaN, y: 80, w: 640, h: 480 } })
  const box = booted.internals.store.get().panels[PPT.id]
  for (const key of ['x', 'y', 'w', 'h']) assert.ok(Number.isFinite(box[key]), `${key} 必须是有限数`)
})

test('open({ id: 表面 id })：按表面 id 也能认出窗口键', () => {
  const booted = boot()
  const rect = { x: 120, y: 80, w: 640, h: 480 }
  booted.internals.openSurfaceWindow({ id: 'workbench:ppt', label: PPT.title, route: PPT.path, kind: 'workbench', rect })
  const box = booted.internals.store.get().panels[PPT.id]
  assert.ok(box, '窗口键还是 ppt-workbench，不是 workbench:ppt')
  assert.equal(box.meta.title, PPT.title, '标题不能退化成窗口键')
  assert.equal(box.meta.path, PPT.path)
  assert.deepEqual({ x: box.x, y: box.y, w: box.w, h: box.h }, rect)
})

test('open({ id }) 只给 id 时，用 /state 那一行补回标题与地址：开出来不该是空白窗', () => {
  const booted = boot()
  booted.internals.rememberSurfaces([PPT])
  booted.internals.openSurfaceWindow({ id: 'workbench:ppt' })
  const box = booted.internals.store.get().panels[PPT.id]
  assert.equal(box.meta.title, PPT.title, '标题从表面行补回来')
  assert.equal(box.meta.path, PPT.path, '地址从表面行补回来 —— 少了它就是空 iframe')
})

test('没有地址的页面把话说明白，而不是一扇 src="" 的黑窗', () => {
  const booted = boot()
  booted.internals.openSurfaceWindow({ id: 'ghost-workbench', label: '幽灵工作台' })
  const box = booted.internals.store.get().panels['ghost-workbench']
  const html = booted.loaded.server.renderToStaticMarkup(
    booted.loaded.React.createElement(booted.internals.PortalWindow, { one: box.meta, box: { embedded: true } }))
  assert.doesNotMatch(html, /<iframe/, '没有地址就不画 iframe（src="" 会解析成当前页，整块黑）')
  assert.match(html, /这扇窗没有地址/, '把缺地址这件事写在页面里')
  assert.match(html, /幽灵工作台/, '标题还在，用户知道是哪一扇')
})

/* ---------------- 挪窗：只换矩形，不重开 ---------------- */

test('place()：同一扇窗换个矩形，键/标题/地址都不动，并提到最上面', () => {
  const gw = '/s/' + SID + '/f/report.html'
  const booted = boot({
    store: {
      panels: {
        [gw]: { x: 10, y: 10, w: 300, h: 200, folded: false, max: false, meta: { id: gw, url: gw } },
        [PPT.id]: surfacePanel(),
      },
      order: [PPT.id, gw],
      open: false,
    },
  })
  const next = booted.internals.placePanel(PPT.id, { x: 0, y: 0, w: 900, h: 600 })
  const box = next.panels[PPT.id]
  /* 落点也过 fitRect：0 会被抬到边距 12（默认视口 1280×800 放得下 900×600，尺寸不变）。 */
  assert.deepEqual({ x: box.x, y: box.y, w: box.w, h: box.h }, { x: 12, y: 12, w: 900, h: 600 })
  assert.deepEqual(box.meta, next.panels[PPT.id].meta, 'meta 原样不动 —— 不重开就没有新地址')
  assert.deepEqual(box.meta, surfacePanel().meta)
  assert.deepEqual(next.order, [gw, PPT.id], '挪过去的那扇在最上面')
})

test('place()：只认矩形与 layer，收起 / 最大化这些字段一概不落地', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  /* 矩形里塞 max/folded 也不落地：place 只取 x/y/w/h。 */
  const next = booted.internals.placePanel(PPT.id, { x: 900, y: 120, w: 560, h: 420, max: true, folded: true })
  const box = next.panels[PPT.id]
  assert.equal(box.max, false, '传了 max: true 也不落地（这套实现已经删了）')
  assert.equal(box.folded, false, '传了 folded: true 也不落地')
  assert.equal(box.prev, undefined, '也不记「最大化之前在哪」')
  /* 900+560 越界，落点被夹到 1280−12−560 = 708。 */
  assert.deepEqual({ x: box.x, y: box.y, w: box.w, h: box.h }, { x: 708, y: 120, w: 560, h: 420 })
})

test('place()：坏矩形不接（不出 NaN、不把窗挪到天上）', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  assert.equal(booted.internals.placePanel(PPT.id, { x: NaN, y: 0, w: 100, h: 100 }), null)
  assert.equal(booted.internals.placePanel('nope', { x: 0, y: 0, w: 100, h: 100 }), null)
  const box = booted.internals.store.get().panels[PPT.id]
  assert.deepEqual({ x: box.x, y: box.y, w: box.w, h: box.h }, { x: 600, y: 120, w: 560, h: 420 })
})

test('place()：固定浮层的层号不变；一律主区，没有浮窗可回', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  booted.internals.placePanel(PPT.id, { x: 0, y: 0, w: 900, h: 600 })
  const inMain = booted.render(booted.internals.WindowsLayer)
  /* 嵌进主区的那一页不占固定浮层，所以这一层的层号始终是 1200。 */
  assert.match(
    inMain,
    /data-capyclaw-portal-layer="" style="position:fixed;inset:0;z-index:1200/,
    '固定浮层的层号不变',
  )
  assert.doesNotMatch(inMain, /data-capyclaw-portal-card/, '它不在这层里')

  /* 只有一种形态：再落一次也一律主区，不会再画成浮窗。 */
  booted.internals.placePanel(PPT.id, { x: 900, y: 120, w: 560, h: 420 })
  assert.equal(booted.internals.store.get().panels[PPT.id].layer, 'main')
  const back = booted.render(booted.internals.WindowsLayer)
  assert.doesNotMatch(back, /data-capyclaw-portal-card/, '没有浮窗形态可回')
  assert.doesNotMatch(back, /data-capyclaw-window-frame/)
})

test('刷新不降级：读回来还是主区，矩形与内容原样', () => {
  /* 落盘的形状：一扇铺满主区的窗（layer: 'main'），还记着旧版留下的 from。 */
  const moved = Object.assign({}, surfacePanel(), {
    x: 0, y: 0, w: 900, h: 600, layer: 'main',
    from: { x: 900, y: 120, w: 560, h: 420 },
  })
  const booted = boot({ store: { panels: { [PPT.id]: moved }, order: [PPT.id], open: false } })
  const box = booted.internals.readStored().panels[PPT.id]
  assert.deepEqual({ x: box.x, y: box.y, w: box.w, h: box.h }, { x: 0, y: 0, w: 900, h: 600 }, '矩形原样，不按 from 降级')
  assert.equal(box.layer, 'main', '读回即主区')
  assert.equal(box.from, undefined, '旧版的回程记账不再有意义')
  assert.equal(box.meta.title, 'PPT 工作台', '内容还是那一页')
})

test('已经删掉的那个「主区画布」的账本键：启动就清掉；对外只有表面目录与单形态同步', () => {
  /* 拆分后这半截（账本清理 + __CAPYCLAW_SURFACE_UI__）归本包；会话副窗在 chat-dock。 */
  const booted = boot({ seed: { 'capyclaw.surface.main.v2': JSON.stringify({ id: 'ppt-workbench' }) } })
  assert.equal(booted.loaded.storage.getItem('capyclaw.surface.main.v2'), null, '读都不读了，直接删掉')
  assert.deepEqual(Object.keys(globalThis.window.__CAPYCLAW_SURFACE_UI__).sort(), ['catalog', 'swap'], '对外只有表面目录与单形态同步两件事')
  /* 会话副窗的全局不在本包发：那是 chat-dock 的 __CAPYCLAW_NATIVE_CHAT__。 */
  assert.equal(globalThis.window.__CAPYCLAW_NATIVE_CHAT__, undefined)
})
