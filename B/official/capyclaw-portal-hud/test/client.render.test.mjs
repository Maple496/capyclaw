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
const STORE_KEY = 'capyclaw.portalHud.v5'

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

  const appended = []
  g.window = {
    innerWidth: options.width || 1280,
    innerHeight: options.height || 800,
    /* 真实宿主里 GUI 就跑在 10170 上；相对地址（网关的 /s/<会话id>/…）要靠它补绝对。 */
    location: { href: 'http://127.0.0.1:10170/' },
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

test('bundle 以 __ModuleLoader__ 协议装载并声明 name/inject', () => {
  const { moduleExports, id } = loadPlugin()
  assert.equal(id, '@capyclaw/portal-hud')
  assert.equal(moduleExports.name, 'portal-hud')
  assert.deepEqual(moduleExports.inject, ['slots'])
})

test('浮标、窗口层、会话浮窗都注册在整帧浮层，且是三条独立注册', () => {
  const { registered } = boot()
  const hud = entryOf(registered, HUD, 'capyclaw-portal-hud')
  const windows = entryOf(registered, WINDOWS, 'capyclaw-portal-windows')
  const native = entryOf(registered, HUD, 'capyclaw-portal-native')
  assert.equal(hud.options.order, 90)
  assert.equal(windows.options.order, 91, '窗口层压在浮标之上')
  assert.equal(native.options.order, 93, '会话浮窗压在最上面')
  assert.equal((registered[HUD] || []).length, 3, '同一插槽三条注册，不互相覆盖')
})

test('窗口不再画在插槽里：插槽渲染为空，只在 body 上画', () => {
  const { registered, render } = boot({ store: storeWith({ x: 120, y: 90, w: 560, h: 420 }) })
  const windows = entryOf(registered, WINDOWS, 'capyclaw-portal-windows')
  assert.equal(render(windows.Component), '', '插槽里渲染不出东西（否则就会回到插槽坐标系，卡在屏幕底部）')
})

test('浮标仍是整帧 fixed，徽标 99+ 封顶', () => {
  const { registered, render, internals } = boot()
  const html = render(entryOf(registered, HUD, 'capyclaw-portal-hud').Component)
  assert.match(html, /⤢/, '浮标图标应在')
  assert.doesNotMatch(html, /⧉/, '「一扇窗都没有」不再是独立一态（用户：只有两种形态）')
  assert.match(html, /position:fixed/)
  assert.equal(internals.badgeText(0), '0')
  assert.equal(internals.badgeText(99), '99')
  assert.equal(internals.badgeText(100), '99+')
})

test('只有两种形态：球的图标只有 ⤢ / ⇲，没有第三种（⧉）', () => {
  /* 一扇都没开（只可能是外部 close 之后）：图标仍然是 ⤢，标题说的也是「铺满主区」——
   * 因为点它就是把工作台直接开成主区那一态。不再是一枚「⧉ 一扇窗都没有」。 */
  const empty = boot({ store: { panels: {}, order: [], open: false } })
  const idle = empty.render(entryOf(empty.registered, HUD, 'capyclaw-portal-hud').Component)
  assert.match(idle, /data-capyclaw-hud-ball="window"/)
  assert.doesNotMatch(idle, /data-capyclaw-hud-stowed|data-capyclaw-hud-stow=/, '会话不再收进浮标')
  assert.doesNotMatch(idle, /收在浮标里/)
  assert.match(idle, /⤢/)
  assert.doesNotMatch(idle, /⧉/, '「一扇窗都没有」这一态已经删了')
  assert.match(idle, /铺满主区：这一页盖住对话/)
  assert.match(idle, /右键：换一页/)
  /* 列表默认不摊开：点球是「翻形态」，不是「打开清单」。 */
  assert.doesNotMatch(idle, /共 \d+ 个/)

  /* 有页面在右上角：球直接铺满主区（⤢），标题写明这一下做什么。 */
  const floated = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  const floatHtml = floated.render(entryOf(floated.registered, HUD, 'capyclaw-portal-hud').Component)
  assert.match(floatHtml, /data-capyclaw-hud-ball="window"/)
  assert.match(floatHtml, /⤢/)
  assert.match(floatHtml, /铺满主区：这一页盖住对话，只留底部输入框/)
  assert.match(floatHtml, /右键：换一页/)

  /* 有页面正铺满主区：球是唯一的回程（⇲），点它就是收回那扇窗。
   * 不能直接往 store 里塞 layer:'main'：readStored 会把「铺满」还原成 from（刷新语义），
   * 所以这里照真实路径走一次 placePanel。 */
  const full = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  full.internals.placePanel(PPT.id, { x: 600, y: 64, w: 560, h: 420 }, { layer: 'main' })
  const html = full.render(entryOf(full.registered, HUD, 'capyclaw-portal-hud').Component)
  assert.match(html, /data-capyclaw-hud-ball="main"/)
  assert.match(html, /⇲/)
  assert.match(html, /收回窗口：这一页回右上角，对话回到主区/)
})

test('默认就是浮窗：挑来先摆好的那一页只认工作台，没有工作台就不自己弹窗', () => {
  const { internals } = boot()
  const { stateView, defaultSurfaceRow } = internals
  /* 工作台探得通：默认挑它。 */
  const list = stateView({ ok: true, sessions: [], surfaces: [PPT] })
  const pick = defaultSurfaceRow(list, 'a1b2c3d4-0000-4000-8000-000000000000')
  assert.equal(pick.one.id, 'ppt-workbench')
  assert.equal(pick.surface, true, '按工作台开窗：地址要带会话段')

  /* 只有会话产物、没有工作台：不替用户开产物窗（产物是用户自己发布的东西）。 */
  const artifacts = stateView({
    ok: true,
    sessions: [{ sessionId: 's1', sessionShort: 's1', items: [{ id: 'x', name: 'x', url: '/s/s1/f/x' }] }],
    surfaces: [],
  })
  assert.equal(defaultSurfaceRow(artifacts, 's1'), null)

  /* 三个空态/错误态都不挑：没东西可摆就别开空窗。 */
  assert.equal(defaultSurfaceRow(stateView({ ok: true, sessions: [], surfaces: [] }), ''), null)
  assert.equal(defaultSurfaceRow(stateView({ ok: false, error: '挂了' }), ''), null)
  assert.equal(defaultSurfaceRow(null, ''), null)
})

test('装载后这一下自己摆窗的判定：一扇没开才摆，摆过一次 / 已有窗就不许再摆', () => {
  const { internals } = boot()
  const { autoOpenPlan, stateView } = internals
  const sid = 'a1b2c3d4-0000-4000-8000-000000000000'
  const empty = { panels: {}, order: [], open: false }
  const list = stateView({ ok: true, sessions: [], surfaces: [PPT] })

  /* 一扇没开 + 工作台探得通：摆，而且这一下之后不再试。 */
  const first = autoOpenPlan(empty, list, sid, false)
  assert.equal(first.pick.one.id, 'ppt-workbench')
  assert.equal(first.done, true)

  /* 已经摆过（外部 api.close(id) 关过）：不再自己弹回来。 */
  assert.deepEqual(autoOpenPlan(empty, list, sid, true), { done: true, pick: null })

  /* 账本里本来就有窗：那是用户/上次摆好的，别动。 */
  assert.deepEqual(autoOpenPlan({ panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false }, list, sid, false), { done: true, pick: null })

  /* 工作台还没探通：这一下不摆，但也别把「做过」记死 —— 下一次轮询再试。 */
  assert.deepEqual(autoOpenPlan(empty, stateView({ ok: true, sessions: [], surfaces: [] }), sid, false), { done: false, pick: null })
})

test('右键清单不跨刷新：刷新回来只看见那颗球，不看见上回摊开的清单', () => {
  /* 清单现在是右键叫出来的临时东西。上一次开着，刷新后不该自己浮出来挡住画面。 */
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: true } })
  assert.equal(booted.internals.readStored().open, false)
  assert.deepEqual(booted.internals.readStored().order, [PPT.id], '窗口本身照旧读回来')
  const html = booted.render(entryOf(booted.registered, HUD, 'capyclaw-portal-hud').Component)
  assert.doesNotMatch(html, /共 \d+ 个/)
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

test('窗口常量与 univer-office 的浮窗一致', () => {
  const { W } = loadPlugin().moduleExports.__internals
  assert.equal(W.gutter, 12)
  assert.equal(W.defaultWidth, 560)
  assert.equal(W.defaultHeight, 420)
  assert.equal(W.minWidth, 360)
  assert.equal(W.minHeight, 260)
  assert.equal(W.foldedHeight, undefined, '收起 / 展开整套删掉了，不再有折叠高度')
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
  const { paintedRect } = loadPlugin({ width: 1280, height: 800 }).moduleExports.__internals
  /* 大窗口时合法、小窗口时越界的那一扇。 */
  const box = { x: 700, y: 300, w: 500, h: 400 }
  const order = ['ppt']
  const bigVp = { width: 1280, height: 800, top: 44 }
  const smallVp = { width: 700, height: 500, top: 44 }

  assert.deepEqual(paintedRect(box, bigVp, order, 'ppt'), { x: 700, y: 300, w: 500, h: 400 }, '视口够大就原样画')

  const small = paintedRect(box, smallVp, order, 'ppt')
  assert.ok(small.x + small.w <= 700 - 12, `右边收进来了，实际 ${JSON.stringify(small)}`)
  assert.ok(small.y + small.h <= 500 - 12, `下边收进来了，实际 ${JSON.stringify(small)}`)

  /* 关键：状态里那份矩形一个字都没被改写。以前 resize 会把夹过的值写回 store，
   * 于是窗口一缩、窗被挤进来，再拉回原尺寸它就留在被挤过的位置 —— 回不到原位了。 */
  assert.deepEqual(box, { x: 700, y: 300, w: 500, h: 400 }, '记着的矩形不许被 resize 改写')
  assert.deepEqual(paintedRect(box, bigVp, order, 'ppt'), { x: 700, y: 300, w: 500, h: 400 }, '窗口拉回去就回到原位')
})

test('窗口能拖到视口顶部：y 的最小值就是顶栏下沿，而不是某个容器的高度', () => {
  const { moveRect, viewport } = loadPlugin({ width: 1280, height: 800, clearance: 40 }).moduleExports.__internals
  const vp = viewport()
  const start = { x: 200, y: 400, w: 560, h: 420 }
  const up = moveRect(start, 0, -1000, vp)
  assert.equal(up.y, vp.top, '一直往上拖，停在顶栏下沿（52），不是停在屏幕底部')
  const down = moveRect(start, 0, 1000, vp)
  assert.equal(down.y, 800 - 12 - 420, '往下拖到底就贴视口下沿')
})

test('八向缩放：东/南扩、西/北移原点、触底钉住', () => {
  const { resizeRect, viewport } = loadPlugin().moduleExports.__internals
  const vp = viewport()
  const base = { x: 100, y: 100, w: 500, h: 400 }

  const east = resizeRect(base, 'e', 60, 0, vp)
  assert.equal(east.w, 560)
  assert.equal(east.x, 100)

  const west = resizeRect(base, 'w', -40, 0, vp)
  assert.equal(west.x, 60)
  assert.equal(west.w, 540)

  const north = resizeRect(base, 'n', 0, -30, vp)
  assert.equal(north.y, 70)
  assert.equal(north.h, 430)

  const tiny = resizeRect(base, 'e', -9999, 0, vp)
  assert.equal(tiny.w, 360, '不能小于 360')
})

test('记着的窗口渲染成视口浮窗：iframe + 地址 + 胶囊（只剩拖动）+ 一枚手柄', () => {
  const { html } = renderWindows({
    store: storeWith({ x: 120, y: 90, w: 560, h: 420 }),
  })
  assert.match(html, /data-capyclaw-portal-card="ppt-workbench"/)
  assert.match(html, /<iframe/)
  assert.match(html, /PPT 工作台/)
  assert.match(html, /\/capyclaw\/ppt\//, '地址是宿主源下的相对路径')
  /* 只看窗口上的文字：iframe 的 src 天生是绝对地址（浏览器要完整 URL），
   * 「不要把主机与端口露给用户」说的是窗口自己那层。 */
  assert.doesNotMatch(html.replace(/<iframe[\s\S]*?<\/iframe>/g, '<iframe/>'), /127\.0\.0\.1|:\d{2,5}\//, '窗口上不出现主机与端口')
  /* 窗口外壳只有一份（本包这份）：胶囊里只剩 ⠿ 拖动，右下角一枚手柄。
   * 互换按钮不在胶囊上（改形态用右下角那颗球）；关闭按钮也删了（用户：「这个按钮删除了」）。 */
  assert.match(html, /data-capyclaw-window-frame="frame"/)
  assert.doesNotMatch(html, /data-window-action="close"/, '胶囊上不再有关闭按钮')
  assert.doesNotMatch(html, /data-window-action="swap"/)
  assert.equal((html.match(/data-direction=/g) || []).length, 0, '旧的自绘八向手柄没了')
  assert.equal((html.match(/cursor:nwse-resize/g) || []).length, 1, '只剩外壳那一枚右下角手柄')
  assert.doesNotMatch(html, /title="关闭"/)
  assert.match(html, /⠿/, '拖动把手还在')
  assert.doesNotMatch(html, /title="折叠"|title="展开"|title="最大化"|title="还原大小"/, '收起与最大化整套删掉了')
  assert.match(html, /z-index:1200/, '根层 z-index 与 univer 一致')
  assert.match(html, /pointer-events:none/, '根层不吃指针')
  assert.match(html, /position:fixed/, '根层 fixed，坐标按视口算')
})

test('旧账本里留着的 folded / max 不再生效：窗还是整扇，也没有折叠按钮', () => {
  const { html } = renderWindows({
    store: storeWith({ x: 120, y: 90, w: 560, h: 420, folded: true, max: true }),
  })
  assert.match(html, /<iframe/, '折叠态已经不存在，iframe 照挂')
  assert.equal((html.match(/cursor:nwse-resize/g) || []).length, 1, '手柄还是那一枚')
  assert.doesNotMatch(html, /top:52px|left:12px;right:12px/, '也不会被当成最大化铺满')
  assert.match(html, /height:420px/, '几何按账本画的整扇窗，不是 48px 的标题条')
})

test('默认不再拉系统窗口：窗口上没有那个按钮', () => {
  const { html } = renderWindows({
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

test('宿主半报错时如实显示，不伪装成空列表', () => {
  const { stateView, surfaceCount } = loadPlugin().moduleExports.__internals
  const failed = stateView({ ok: false, error: '读不到界面清单' })
  assert.equal(failed.kind, 'error')
  assert.match(failed.error, /读不到界面清单/)
  assert.equal(stateView({ ok: true, sessions: [], surfaces: [] }).kind, 'empty')
  assert.equal(stateView({ ok: true, sessions: [], surfaces: [PPT] }).kind, 'list')
  assert.equal(
    stateView({ ok: true, sessions: [{ sessionId: 's', sessionShort: '6624299d', items: [] }], surfaces: [] }).kind,
    'empty',
    '只有会话、一个产物都没有 = 没有东西可点',
  )
  const one = stateView({
    ok: true,
    sessions: [{ sessionId: 's', sessionShort: '6624299d', itemCount: 2, items: [{ id: 'a' }, { id: 'b' }] }],
    surfaces: [PPT],
  })
  assert.equal(surfaceCount(one), 3, '两个产物 + 一扇工作台（会话本身不再单独算一行）')
})

/* ---------------- 面板分组：会话只列产物，不再有「这一页」 ---------------- */

const GROUP_SID = 'session-6624299d-89cb-4d9e-9a7c-bd5622eafef6'
const OTHER_GROUP_SID = 'session-11112222-aaaa-bbbb-cccc-333344445555'

test('会话分组里不再有「这一页」：只有真产物才成行，没产物连分组都不出现', () => {
  const { panelGroups } = loadPlugin().moduleExports.__internals
  const report = { id: GROUP_SID + '/f/report.html', name: 'report.html', title: '季度报告', url: '/s/' + GROUP_SID + '/f/report.html' }
  const view = {
    kind: 'list',
    error: '',
    surfaces: [PPT],
    sessions: [
      /* 当前会话：一个产物都没有（就是截图里那种「会话建过、但没发过页面」的工作区）。 */
      { sessionId: GROUP_SID, sessionShort: '6624299d', label: 'DSH 收敛：单端口', pageUrl: '/s/' + GROUP_SID + '/', items: [] },
      { sessionId: OTHER_GROUP_SID, sessionShort: '11112222', label: '别的会话', pageUrl: '/s/' + OTHER_GROUP_SID + '/', items: [report] },
    ],
  }
  const groups = panelGroups(view, GROUP_SID)
  assert.deepEqual(groups.map((group) => group.key), ['surface', 'session:' + OTHER_GROUP_SID], '空会话不占分组')
  assert.deepEqual(groups[0].rows, [PPT], '工作台仍排在最前')
  assert.deepEqual(groups[1].rows, [report], '组里只有会话产物这一行')
  assert.equal(groups[1].title, '11112222', '非当前会话不加「· 当前」')

  const current = panelGroups(view, OTHER_GROUP_SID)
  assert.equal(current[1].title, '11112222 · 当前')
  assert.ok(
    groups.every((group) => group.rows.every((one) => one.name !== '这一页')),
    '「这一页」那一行已经去掉',
  )
})

test('记忆键升级到 v5，且 store 能读回窗口几何', () => {
  const loaded = loadPlugin({ store: storeWith({ x: 42, y: 64, w: 600, h: 480, folded: false, max: false }) })
  const { store } = loaded.moduleExports.__internals
  assert.ok(loaded.storage.getItem(STORE_KEY), '读取 v5 记忆键')
  const state = store.get()
  assert.equal(state.panels[PPT.id].x, 42)
  assert.equal(state.panels[PPT.id].w, 600)
})

/* ---------------- 统一入口网关（/s/<会话id>/…）在面板里的表现 ---------------- */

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

test('面板上写的是相对路径：工作台给路径，会话产物给「短会话号 · 名字」', () => {
  const { endpointLabel } = loadPlugin().moduleExports.__internals
  assert.equal(endpointLabel(PPT), '/capyclaw/ppt/')
  assert.equal(endpointLabel(GW), '6624299d · report.html')
  assert.doesNotMatch(endpointLabel(GW), /127\.0\.0\.1|:\d{2,5}\//, '不该出现主机端口')
  assert.equal(endpointLabel({ sessionShort: '6624299d', pageUrl: '/s/s/' }), '6624299d')
  assert.equal(endpointLabel({ url: '/s/abc/f/x.html' }), '/s/abc/f/x.html')
  assert.equal(endpointLabel(null), '')
})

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

test('工作台窗口不套沙箱：套了它第一行读 localStorage 就崩', () => {
  // 真实故障：sandbox="allow-scripts" 让文档变 opaque origin，
  // 工作台启动时读自己的 localStorage 抛 SecurityError，页面永远停在「正在装载编辑器…」。
  const { html } = renderWindows({
    store: {
      panels: { [PPT.id]: Object.assign({ meta: PPT }, { x: 120, y: 90, w: 560, h: 420, folded: false, max: false }) },
      order: [PPT.id],
      open: false,
    },
  })
  assert.match(html, /<iframe/)
  assert.doesNotMatch(html, /sandbox=/, '工作台是同源自家页面，不要 sandbox')
})

test('网关窗口渲染时 iframe 用绝对地址并带 sandbox', () => {
  const { html, internals } = renderWindows({
    store: {
      panels: { [GW.id]: Object.assign({ meta: GW }, { x: 120, y: 90, w: 560, h: 420, folded: false, max: false }) },
      order: [GW.id],
      open: false,
    },
  })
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

test('舞台窗口：地址带会话段，标题写的就是它真正打开的地址', () => {
  const meta = {
    id: 'ppt-workbench', kind: 'surface', baseId: 'ppt-workbench', title: 'PPT 工作台',
    path: '/capyclaw/ppt/', url: '/capyclaw/ppt/s/' + SID + '/', sessionId: SID,
  }
  const { html, internals } = renderWindows({
    store: {
      panels: { 'ppt-workbench': { x: 120, y: 90, w: 560, h: 420, folded: false, max: false, meta } },
      order: ['ppt-workbench'],
      open: false,
    },
  })
  assert.equal(internals.endpointLabel(meta), '/capyclaw/ppt/s/' + SID + '/ · 会话 6624299d')
  assert.match(html, /会话 6624299d/, '窗口标题里能看出这扇窗属于哪个会话')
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

test('胶囊上不再有「⤢ 主区」：形态切换只留右下角那颗球（同一个动作，不重复一遍）', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  /* 会话原生浮窗那条路连同它的两个函数一起删了：会话始终留在主区，不需要变成一扇窗。 */
  assert.equal(booted.internals.nativeChatFor, undefined, 'nativeChatFor 删了')
  assert.equal(booted.internals.swapCarrier, undefined, 'swapCarrier 删了')
  assert.equal(typeof booted.internals.toggleSurfaceMain, 'function')

  const html = booted.render(booted.internals.WindowsLayer)
  assert.doesNotMatch(html, /⤢ 主区/, '胶囊上那枚动作撤了：它和右下角浮标重复')
  assert.doesNotMatch(html, /data-window-action="swap"/, '外壳也不再组装互换按钮')
  assert.doesNotMatch(html, /data-window-action="close"/, '关闭按钮也删了：窗只该在浮窗与主区之间翻')
  assert.match(html, /⠿/, '胶囊上只剩 ⠿ 拖动')
})

test('子窗用的是本包这一套外壳：描边 / 胶囊都在同一枚 WindowFrame 上', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  const html = booted.render(booted.internals.WindowsLayer)

  /* 真源就在本包：外用插件来取这两枚全局，取到的就是同一个函数/对象。 */
  assert.equal(globalThis.window.__CAPYCLAW_WINDOW_FRAME__, booted.internals.WindowFrame)
  assert.equal(globalThis.window.__CAPYCLAW_WINDOW_KIT__, booted.internals.WINDOW_KIT)

  assert.match(html, /data-capyclaw-window-frame="frame"/, '子窗走的就是这枚外壳')
  assert.doesNotMatch(html, /data-window-action="close"/, '表面窗没有关闭按钮（只有原生会话窗要它）')
  assert.match(html, /left:600px/, '位置来自账本里的矩形')
  assert.doesNotMatch(html, /title="折叠"|title="展开"|title="最大化"|title="还原大小"/, '收起 / 最大化删掉了')
  assert.match(html, /<iframe/, '内容仍是这条路径的 iframe，只是壳换了')
  assert.match(html, /data-capyclaw-portal-card="ppt-workbench"/, '换成统一外壳后，认窗用的标记还在')
})

test('place(layer: main)：这一页不再画成浮窗，而是交给主区去挂（真嵌入）', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  const before = booted.render(booted.internals.WindowsLayer)
  assert.match(before, /data-capyclaw-portal-card="ppt-workbench"/, '普通层：它是一扇浮窗')

  /* 走互换时真正用的入口把它标记成「嵌进聊天区」。 */
  booted.internals.placePanel(PPT.id, { x: 363, y: 44, w: 1200, h: 800 }, { layer: 'main' })
  const html = booted.render(booted.internals.WindowsLayer)

  /* SSR 不跑 effect，所以嵌入宿主还没挂上 —— 关键是它**没有**再被当成浮窗画出来：
   * 不进固定浮层、不套窗口外壳、也没有胶囊。 */
  assert.doesNotMatch(html, /data-capyclaw-portal-card="ppt-workbench"/, '也不该留在固定浮层里')
  assert.doesNotMatch(html, /data-capyclaw-window-frame/, '嵌进主区的那一页不套窗口外壳')
  assert.doesNotMatch(html, /<iframe/, '不是浮窗，就没有那一份 fixed 的 iframe')
})

/* ---------------- 把手的两件事：拖动与收起 ---------------- */

test('单击把手收起：收着的那一扇只画那枚 ⠿，几何一点没动；再点一下原样展开', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }) }, order: [PPT.id], open: false } })
  const before = booted.render(booted.internals.WindowsLayer)
  assert.match(before, /data-capyclaw-window-frame/, '没收起时它是一扇窗')
  assert.match(before, /<iframe/, '也有内容')

  booted.internals.setStowed(PPT.id, true)
  const stowed = booted.render(booted.internals.WindowsLayer)
  const box = booted.internals.store.get().panels[PPT.id]
  assert.equal(box.stowed, true, '收起记在账本里')
  assert.deepEqual({ x: box.x, y: box.y, w: box.w, h: box.h }, { x: 300, y: 90, w: 500, h: 380 }, '收起不碰几何')
  assert.match(stowed, /data-capyclaw-window-stowed="ppt-workbench"/, '屏幕上只剩那枚把手')
  assert.match(stowed, /⠿/)
  assert.doesNotMatch(stowed, /data-capyclaw-window-frame/, '不画窗壳')
  assert.doesNotMatch(stowed, /<iframe/, '收着的时候也不留那份 iframe')

  booted.internals.setStowed(PPT.id, false)
  const back = booted.render(booted.internals.WindowsLayer)
  assert.match(back, /data-capyclaw-window-frame/, '再点一下又是一扇窗')
  assert.match(back, /left:300px/, '展开还在原处')
})

test('铺满主区时一定展开：收着的一枚把手不该跟着去主区', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }) }, order: [PPT.id], open: false } })
  booted.internals.setStowed(PPT.id, true)
  assert.equal(booted.internals.store.get().panels[PPT.id].stowed, true)
  booted.internals.placePanel(PPT.id, { x: 300, y: 90, w: 500, h: 380 }, { layer: 'main' })
  /* 铺满主区时必须展开，但「用户本来是收着的」这件事记在 stowedBefore 里，收回右上角时还给他。 */
  const inMain = booted.render(booted.internals.EmbeddedPanel ? booted.internals.EmbeddedPanel : booted.internals.WindowsLayer)
  assert.ok(!/data-capyclaw-window-stowed/.test(inMain), '主区里不会画成把手：走的是嵌入那一份')
  const mainBox = booted.internals.store.get().panels[PPT.id]
  assert.equal(mainBox.stowed, undefined, '主区里它是展开的')
  assert.equal(mainBox.stowedBefore, true, '但账本记着「本来是收着的」')
})

test('收起 / 展开 与位置都记得住：铺满主区再收回来，还是收着的、还在原处，刷新也照样记得', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }) }, order: [PPT.id], open: false } })
  const api = booted.internals

  api.setStowed(PPT.id, true)
  const saved = JSON.parse(globalThis.localStorage.getItem('capyclaw.portalHud.v5'))
  assert.equal(saved.panels[PPT.id].stowed, true, '收起状态要落盘：换形态、切会话、刷新都得记得')

  api.placePanel(PPT.id, { x: 300, y: 90, w: 500, h: 380 }, { layer: 'main' })
  assert.equal(api.store.get().panels[PPT.id].stowedBefore, true, '在主区里它也只是「暂时画成那一页」，账没丢')

  api.placePanel(PPT.id, { x: 300, y: 90, w: 500, h: 380 }, { layer: 'normal' })
  const back = api.store.get().panels[PPT.id]
  assert.equal(back.stowed, true, '收回右上角，原样还给他：还是收着的')
  assert.deepEqual({ x: back.x, y: back.y, w: back.w, h: back.h }, { x: 300, y: 90, w: 500, h: 380 }, '位置也一点没变')

  const html = booted.render(api.WindowsLayer)
  assert.match(html, /data-capyclaw-window-stowed="ppt-workbench"/, '屏幕上还是那枚把手')
  assert.match(html, /left:308px/, '把手就在原处（窗的 x+8）')
})

/* ---------------- 主窗 ↔ 副窗互换 ---------------- */

/** 一颗假会话面板：记下被钉在哪儿、原始 style 是什么，并报出聊天区的矩形。 */
function fakeConversation() {
  const panel = {
    written: {},
    raw: '',
    attrs: {},
    style: {
      setProperty(key, value) { panel.written[key] = String(value) },
      removeProperty(key) { delete panel.written[key] },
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
    querySelector() { return null },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 900, height: 600 }),
    parentElement: null,
  }
  return { body: { parentElement: panel }, panel }
}

test('进主区：会话钉成那扇副窗（互换就在本文件里），没有会话面板时只挪工作台', () => {
  const conv = fakeConversation()
  const booted = boot({
    store: { panels: { [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }) }, order: [PPT.id], open: false },
    conversation: conv,
  })

  /* 浮窗 → 主区：工作台挂进主区，会话立起来钉在它刚才那块地方。 */
  booted.internals.toggleSurfaceMain(PPT.id)
  assert.equal(booted.internals.store.get().panels[PPT.id].layer, 'main', '工作台进主区')
  assert.equal(booted.internals.nativeChat.isOpen(), true, '会话变成副窗')
  assert.deepEqual(
    {
      left: conv.panel.written.left,
      top: conv.panel.written.top,
      width: conv.panel.written.width,
      height: conv.panel.written.height,
    },
    { left: '300px', top: '90px', width: '500px', height: '380px' },
    '会话钉在工作台刚才那块地方',
  )

  /* 主区 → 收回：会话回聊天区，工作台回到浮窗。 */
  booted.internals.toggleSurfaceMain(PPT.id)
  assert.ok(!booted.internals.store.get().panels[PPT.id].layer, '互换把它放回了浮窗')
  assert.equal(booted.internals.nativeChat.isOpen(), false, '会话回聊天区')

  /* 没有会话面板（宿主没渲染会话区）：互换做不成，那就只把工作台铺进主区 —— 点了必须有反应。 */
  const solo = boot({ store: { panels: { [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }) }, order: [PPT.id], open: false } })
  solo.internals.toggleSurfaceMain(PPT.id)
  assert.equal(solo.internals.store.get().panels[PPT.id].layer, 'main', '没有会话小窗时也照样能铺满主区')
})

test('互换做不成时不装作做成：工作台照样铺进主区，再点一下收回浮窗', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel({ x: 300, y: 90, w: 500, h: 380 }) }, order: [PPT.id], open: false } })
  /* 没有会话面板 ⇒ `swapCarriers()` 老老实实返回 false，不会「说做完了」。 */
  assert.equal(booted.internals.swapCarriers(), false)

  /* 用户的原话：「为什么在这个形态下 我这个按钮直接失效了」—— 点了必须真的变。 */
  booted.internals.toggleSurfaceMain(PPT.id)
  assert.equal(booted.internals.store.get().panels[PPT.id].layer, 'main', '没换成就自己铺进主区')

  booted.internals.toggleSurfaceMain(PPT.id)
  assert.ok(!booted.internals.store.get().panels[PPT.id].layer, '再点一下自己收回浮窗')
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
  assert.equal(one.surfaceId, 'workbench:ppt', '表面 id：铺到主区、再从主区换回来用它')
  assert.equal(one.route, PPT.path)
  assert.deepEqual(one.rect, { x: 300, y: 90, w: 500, h: 380 })
})

test('open({ rect })：互换时按指定的落点开窗，不用自己另挑位置', () => {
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

test('open({ id: 表面 id })：换回来的那一趟按表面 id 也能认出窗口键', () => {
  const booted = boot()
  const rect = { x: 120, y: 80, w: 640, h: 480 }
  booted.internals.openSurfaceWindow({ id: 'workbench:ppt', label: PPT.title, route: PPT.path, kind: 'workbench', rect })
  const box = booted.internals.store.get().panels[PPT.id]
  assert.ok(box, '窗口键还是 ppt-workbench，不是 workbench:ppt')
  assert.equal(box.meta.title, PPT.title, '标题不能退化成窗口键')
  assert.equal(box.meta.path, PPT.path)
  assert.deepEqual({ x: box.x, y: box.y, w: box.w, h: box.h }, rect)
})

test('open({ id }) 只给 id 时，用 /state 那一行补回标题与地址：换回来不该是空白窗', () => {
  const booted = boot()
  booted.internals.rememberSurfaces([PPT])
  booted.internals.openSurfaceWindow({ id: 'workbench:ppt' })
  const box = booted.internals.store.get().panels[PPT.id]
  assert.equal(box.meta.title, PPT.title, '标题从表面行补回来')
  assert.equal(box.meta.path, PPT.path, '地址从表面行补回来 —— 少了它就是空 iframe')
})

test('没有地址的窗口把话说明白，而不是一扇 src="" 的黑窗', () => {
  const booted = boot()
  booted.internals.openSurfaceWindow({ id: 'ghost-workbench', label: '幽灵工作台' })
  const html = booted.render(booted.internals.WindowsLayer)
  assert.doesNotMatch(html, /<iframe/, '没有地址就不画 iframe（src="" 会解析成当前页，整块黑）')
  assert.match(html, /这扇窗没有地址/, '把缺地址这件事写在窗里')
  assert.match(html, /幽灵工作台/, '标题还在，用户知道是哪一扇')
})

/* ---------------- 挪窗：互换只换矩形，不重开 ---------------- */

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
  const next = booted.internals.placePanel(PPT.id, { x: 900, y: 120, w: 560, h: 420 }, { max: true, folded: true })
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

test('place(layer: main)：固定浮层不受影响，回到普通层后又是一扇窗', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  booted.internals.placePanel(PPT.id, { x: 0, y: 0, w: 900, h: 600 }, { layer: 'main' })
  const inMain = booted.render(booted.internals.WindowsLayer)
  /* 嵌进主区的那一页不占固定浮层，所以这一层的层号始终是 1200（不再为它降层）。 */
  assert.match(
    inMain,
    /data-capyclaw-portal-layer="" style="position:fixed;inset:0;z-index:1200/,
    '固定浮层的层号不再为嵌入的那一页让步',
  )
  assert.doesNotMatch(inMain, /data-capyclaw-portal-card/, '它不在这层里')

  booted.internals.placePanel(PPT.id, { x: 900, y: 120, w: 560, h: 420 }, { layer: 'normal' })
  const back = booted.render(booted.internals.WindowsLayer)
  assert.match(back, /data-capyclaw-portal-card="ppt-workbench"/, '换回来之后重新是一扇浮窗')
})

test('刷新发生在互换中间：窗回到换过去之前的位置，不留在聊天区', () => {
  /* 落盘的形状：一扇被挪到聊天区的窗（layer: 'main'），记着原来的位置。 */
  const moved = Object.assign({}, surfacePanel(), {
    x: 0, y: 0, w: 900, h: 600, layer: 'main',
    from: { x: 900, y: 120, w: 560, h: 420 },
  })
  const booted = boot({ store: { panels: { [PPT.id]: moved }, order: [PPT.id], open: false } })
  const box = booted.internals.readStored().panels[PPT.id]
  assert.deepEqual({ x: box.x, y: box.y, w: box.w, h: box.h }, { x: 900, y: 120, w: 560, h: 420 })
  assert.equal(box.layer, undefined, '回到普通窗口层')
  assert.equal(box.meta.title, 'PPT 工作台', '内容还是那一页')
})
