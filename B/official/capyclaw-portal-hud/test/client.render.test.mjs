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
  assert.match(html, /\/capyclaw\/ppt\//, '地址是宿主源下的相对路径')
  assert.doesNotMatch(html, /127\.0\.0\.1|:\d{2,5}\//, '窗口上不出现主机与端口')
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
  const { stateView, surfaceCount } = loadPlugin().moduleExports.__internals
  const failed = stateView({ ok: false, error: '读不到界面清单' })
  assert.equal(failed.kind, 'error')
  assert.match(failed.error, /读不到界面清单/)
  assert.equal(stateView({ ok: true, sessions: [], surfaces: [] }).kind, 'empty')
  assert.equal(stateView({ ok: true, sessions: [], surfaces: [PPT] }).kind, 'list')
  const one = stateView({
    ok: true,
    sessions: [{ sessionId: 's', sessionShort: '6624299d', pageUrl: '/s/s/', itemCount: 2, items: [{ id: 'a' }, { id: 'b' }] }],
    surfaces: [PPT],
  })
  assert.equal(surfaceCount(one), 4, '会话页 + 两个产物 + 一扇工作台')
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

test('非表面窗的原顺序保留，只把表面窗合并掉', () => {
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
  assert.deepEqual(next.order, [gw, 'chatbox'])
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

test('会话行走原生浮窗：认得会话表面与 __CAPYCLAW_NATIVE_CHAT__，不认得工作台', () => {
  const booted = boot()
  const api = { open: () => true, close: () => true, toggle: () => true, isOpen: () => false }
  globalThis.window.__CAPYCLAW_NATIVE_CHAT__ = api
  const { nativeChatFor } = booted.internals
  assert.equal(nativeChatFor(CHAT, CHAT_SURFACE), api)
  assert.equal(nativeChatFor({ id: 'ppt-workbench', path: '/capyclaw/ppt/' }, { kind: 'workbench' }), null)
  assert.equal(nativeChatFor(CHAT, null), null, '只有表面行才走原生')
  delete globalThis.window.__CAPYCLAW_NATIVE_CHAT__
  assert.equal(nativeChatFor(CHAT, CHAT_SURFACE), null, '宿主没装 surface-suite 时退回 iframe 窗')
})

test('装了统一窗口外壳时，子窗交给同一套窗：描边/胶囊/回主窗都由外壳负责', () => {
  const booted = boot({ store: { panels: { [PPT.id]: surfacePanel() }, order: [PPT.id], open: false } })
  const React = booted.loaded.React
  let captured = null
  globalThis.window.__CAPYCLAW_WINDOW_FRAME__ = function Frame(next) {
    captured = next
    return React.createElement('div', { 'data-test-frame': '1' }, next.children)
  }
  const html = booted.render(booted.internals.WindowsLayer)
  delete globalThis.window.__CAPYCLAW_WINDOW_FRAME__

  assert.match(html, /data-test-frame="1"/, '装了统一外壳就必须走它，不该再画自己那套标题栏')
  assert.equal(captured.variant, 'frame')
  assert.deepEqual(captured.rect, { x: 600, y: 120, w: 560, h: 420 })
  assert.equal(captured.title, 'PPT 工作台')
  assert.ok(captured.actions.some((one) => one.key === 'swap'), '表面窗要能「⇄ 互换」位置')
  assert.equal(typeof captured.onClose, 'function')
  assert.match(html, /<iframe/, '内容仍是这条路径的 iframe，只是壳换了')
  assert.match(html, /data-capyclaw-portal-card="ppt-workbench"/, '换成统一外壳后，认窗用的标记还在')
})

/* ---------------- 主窗 ↔ 副窗互换 ---------------- */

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
  assert.equal(one.id, PPT.id)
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
