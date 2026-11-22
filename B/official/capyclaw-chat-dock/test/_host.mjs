/**
 * 共享假宿主骨架（单一真源）：stress.test.mjs 与 stability.test.mjs 都用这一份。
 *
 * 与 native-chat.test.mjs 同一套假宿主契约，但这里换了三件更狠的道具：
 *   1. **会记账的 MutationObserver**：回调被收下来，测试手动敲，模拟宿主重挂载 / 改样式；
 *   2. **虚拟时钟**：rAF / setTimeout 排队 + 可推进的 Date.now，3s 兜底可以被确定性地敲到；
 *   3. **可换的会话面板**：host.conv 随时换成新节点（旧节点尺寸归 0 模拟隐藏副本），
 *      卡宽 / 载入态 / 座位高都可变，用来制造竞态。
 *
 * 为什么单独成文件：压力 / 稳定性两套测试共用同一副假 DOM 与时钟，绝不各写一份
 * （「多重实现」是本工程反复踩过的坑）。这里只导出骨架，不含任何 test()。
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'

const require_ = createRequire(import.meta.url)
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const CLIENT = path.join(HERE, '..', 'client', 'client.js')
/** 几何底座：与 client.js require 的同一个 @capyclaw/window-kit。 */
const KIT_CLIENT = path.join(HERE, '..', '..', '..', '..', 'C', 'packages', 'capyclaw-window-kit', 'client', 'client.js')
export const HUD_STORE_KEY = 'capyclaw.portalHud.v5'
export const NATIVE_KEY = 'capyclaw.surface.nativeRect.v1'
export const CHAT_WINDOW_ATTR = 'data-capyclaw-chat-window'
export const SETTLE_ATTR = 'data-capyclaw-settling'
export const PEEK_ATTR = 'data-capyclaw-peek'
export const SETTLE_W_VAR = '--capyclaw-settle-w'
export const STYLE_ID = 'capyclaw-chat-window-style'

/** 装载 window-kit（无 react 依赖的叶子模块），返回 WINDOW_KIT 对象。 */
export function loadWindowKit() {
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
export const WINDOW_KIT_MODULE = loadWindowKit()

/* ── 虚拟时钟：Date.now 也被接管，兜底时限可以确定性敲到 ── */
export const clock = {
  now: 1_000_000,
  rafSeq: 0,
  raf: new Map(),
  timerSeq: 0,
  timers: new Map(),
  rafSize() { return this.raf.size },
  frame() {
    this.now += 16
    this.runDueTimers()
    const batch = [...this.raf.values()]
    this.raf.clear()
    batch.forEach((cb) => cb(this.now))
  },
  frames(n) { for (let i = 0; i < n; i += 1) this.frame() },
  runDueTimers() {
    const due = [...this.timers.entries()].filter(([, t]) => t.at <= this.now)
    due.forEach(([id]) => this.timers.delete(id))
    due.forEach(([, t]) => t.cb())
  },
  advance(ms) {
    const target = this.now + ms
    while (this.now < target) {
      this.now = Math.min(target, this.now + 16)
      this.runDueTimers()
      const batch = [...this.raf.values()]
      this.raf.clear()
      batch.forEach((cb) => cb(this.now))
    }
  },
  /* 只推进定时器、**不敲 rAF**：模拟后台页 / 节流下 rAF 饥饿，验证兜底不依赖 rAF。 */
  advanceTimersOnly(ms) {
    const target = this.now + ms
    while (this.now < target) {
      this.now = Math.min(target, this.now + 16)
      this.runDueTimers()
    }
  },
  reset() { this.raf.clear(); this.timers.clear() },
}
export const realNow = Date.now
Date.now = () => clock.now

/* ── 视口 + 「CSS 即 DOM 状态」的测量模型 ──
 * 真浏览器里：卡宽 = min(内容自然宽, 座位可用宽)，且 mask 闸门期间被 CSS 变量锁住；
 * 座位宽随视口收缩。这些都不该靠「paint 之后再补一刀」来模拟（那会晚一帧、量到解锁宽），
 * 而应在 getBoundingClientRect 被调用的当下、按面板当前的掩码属性 / 锁宽变量 / 视口 declarative 地算出来。
 * 不变量与假 DOM 共用同一个 cardMetrics，保证「期望值」与「DOM 上报值」同源 ——
 * 于是几何不变量真正在查的是：生产代码有没有如实读到当前 DOM（抓到 stale / 解锁 / 不跟随）。 */
export const viewport = { w: 1440, h: 900 }
/* 假侧栏：几何真源。列宽 816 ⇒ 座位宽 800（与旧主区模型同数，卡宽期望不变）；
 * 底行高 48 ⇒ 座位顶 = 底行顶-8-64。collapsed 时列收 56、底行高 0（sidebarPanel 判 null）。 */
export const sidebarState = { width: 816, footH: 48, collapsed: false }
export function sidebarMetrics() {
  /* 列宽永远 ≤ 视口（真实侧栏responsive）：min(816,vw)。座位=列宽-16，右缘不越视口。 */
  const w = sidebarState.collapsed ? 56 : Math.min(sidebarState.width, viewport.w)
  const footH = sidebarState.collapsed ? 0 : sidebarState.footH
  return {
    col: { left: 0, top: 0, width: w, height: viewport.h },
    foot: { left: 0, top: viewport.h - footH, width: w, height: footH },
  }
}
export function seatMetrics() {
  const m = sidebarMetrics()
  /* 全出血：座位铺满整列（SIDEBAR_PAD=0），不再各留 8。 */
  const left = m.col.left
  const width = Math.max(120, m.col.width)
  return { left, top: m.foot.top - 8 - 64, width, height: 64, max: width }
}
export function cardMetrics(conv) {
  const sm = seatMetrics()
  /* 全出血：卡 max-width:none + margin0 ⇒ 铺满座位宽，与宿主自然宽无关。 */
  return { left: sm.left, top: sm.top, width: sm.width, height: 64 }
}
/* 假侧栏节点：col/foot/scroller 真树（col 含 scroller+foot），rect 随 sidebarState/viewport 现算。
 * col.querySelector 走假树通用匹配（'[data-sidebar-scrollport]' / '[data-capyclaw-dock-slot]'）。 */
export function makeSidebar() {
  const col = makeNode()
  const foot = makeNode()
  const scroller = makeNode()
  scroller.setAttribute('data-sidebar-scrollport', '')
  col.appendChild(scroller)
  col.appendChild(foot)
  col.getBoundingClientRect = () => sidebarMetrics().col
  foot.getBoundingClientRect = () => sidebarMetrics().foot
  scroller.getBoundingClientRect = () => { const m = sidebarMetrics(); return { left: 0, top: 0, width: m.col.width, height: m.foot.top } }
  return { col, foot, scroller }
}

/* ── 可变的假会话面板 ── */
/* 真实 DOM 里 style 属性与 CSSOM 是同一份内联样式：setAttribute('style', v) 会把 v 解析进
 * CSSOM，style.setProperty 也会反映回 getAttribute('style')。早先的 mock 把两者拆成 raw /
 * written 两个互不相通的 store，于是「壳比较 getAttribute('style') !== painted 决定要不要重画」
 * 这条自愈路径在假面板上失真（setProperty 改了 written 却不动 raw）。这里按真实语义把两者打通：
 * getAttribute('style') 序列化 written，setAttribute('style', v) 把 v 解析回 written。 */
function serializeStyle(w) {
  return Object.keys(w).map((k) => k + ': ' + w[k]).join('; ')
}
function parseStyle(s) {
  const w = {}
  String(s).split(';').forEach((part) => {
    const i = part.indexOf(':')
    if (i > 0) {
      const k = part.slice(0, i).trim()
      const v = part.slice(i + 1).trim()
      if (k) w[k] = v
    }
  })
  return w
}
/* 简单属性选择器匹配（'[attr]' / '[attr="v"]'），供假树 querySelector/closest 用。 */
function matchesSel(n, s) {
  if (!n || !n.attrs || typeof s !== 'string') return false
  if (s[0] === '[' && s[s.length - 1] === ']') {
    const inner = s.slice(1, -1)
    const eq = inner.indexOf('=')
    if (eq >= 0) {
      const attr = inner.slice(0, eq).trim()
      const val = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
      return n.attrs[attr] === val
    }
    return n.attrs[inner] !== undefined
  }
  return false
}
/* 真·同层假 DOM 节点：维护 children/_parent/nextSibling/contains，树操作是**可被覆盖的自有
 * function 字段**（patchParentTolerant 会替换 removeChild/insertBefore/replaceChild）。
 * style 与 getAttribute('style') 打通（serialize/parse），与真实 CSSOM 语义一致。 */
export function makeNode(tag = 'div') {
  const node = {
    tagName: tag,
    children: [],
    _parent: null,
    _box: { left: 0, top: 0, width: 0, height: 0 },
    written: {},
    attrs: {},
    style: {
      position: '',
      setProperty(k, v) { node.written[k] = String(v); if (k === 'position') node.style.position = String(v) },
      removeProperty(k) { delete node.written[k]; if (k === 'position') node.style.position = '' },
    },
    getAttribute(n) { return n === 'style' ? serializeStyle(node.written) : (node.attrs[n] === undefined ? null : node.attrs[n]) },
    setAttribute(n, v) { if (n === 'style') { node.written = parseStyle(v); node.style.position = node.written.position || '' } else node.attrs[n] = String(v) },
    removeAttribute(n) { if (n === 'style') { node.written = {}; node.style.position = '' } else delete node.attrs[n] },
    getBoundingClientRect: () => node._box,
    get parentElement() { return node._parent },
    get parentNode() { return node._parent },
    get nextSibling() {
      const p = node._parent
      if (!p) return null
      const i = p.children.indexOf(node)
      return i >= 0 && i + 1 < p.children.length ? p.children[i + 1] : null
    },
    contains(other) { let cur = other; while (cur) { if (cur === node) return true; cur = cur._parent } return false },
    appendChild(c) { if (c._parent) c._parent.removeChild(c); c._parent = node; node.children.push(c); return c },
    insertBefore(c, ref) {
      if (c._parent) c._parent.removeChild(c)
      c._parent = node
      const i = ref ? node.children.indexOf(ref) : -1
      if (i >= 0) node.children.splice(i, 0, c); else node.children.push(c)
      return c
    },
    removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) { node.children.splice(i, 1); c._parent = null } return c },
    replaceChild(n, old) {
      const i = node.children.indexOf(old)
      if (i >= 0) { if (n._parent) n._parent.removeChild(n); node.children[i] = n; n._parent = node; old._parent = null }
      return old
    },
    querySelector(s) { return node.querySelectorAll(s)[0] || null },
    querySelectorAll(s) {
      const out = []
      const walk = (n) => { n.children.forEach((c) => { if (matchesSel(c, s)) out.push(c); walk(c) }) }
      walk(node)
      return out
    },
    closest(s) { let cur = node; while (cur) { if (matchesSel(cur, s)) return cur; cur = cur._parent } return null },
  }
  return node
}
function styleNode(box) {
  const node = makeNode()
  node._box = box
  return node
}

export function makeConv(opts = {}) {
  const conv = {
    panelBox: { left: 0, top: 0, width: 900, height: 600 },
    seatBox: { left: 0, top: 500, width: 800, height: 64 },
    cardBox: { left: 16, top: 500, width: opts.cardWidth ?? 868, height: 64 },
    hasCard: opts.card !== false,
    loading: !!opts.loading,
  }
  const card = makeNode()
  if (conv.hasCard) card.setAttribute('data-composer-card', '')
  card.getBoundingClientRect = () => cardMetrics(conv)
  const seat = makeNode()
  seat.setAttribute('data-composer-seat', '')
  seat.getBoundingClientRect = () => { const sm = seatMetrics(); return { left: sm.left, top: sm.top, width: sm.width, height: sm.height } }
  const column = makeNode()
  column.setAttribute('data-chat-flow', '')
  Object.defineProperty(column, 'textContent', {
    get() { return conv.loading ? '载入历史…' : '这是一段足够长的真实会话消息内容，不会被当成载入占位。'.repeat(2) },
    set(v) { conv.loading = /载入历史|loading/i.test(String(v)) && String(v).length <= 48 },
  })
  const scroll = makeNode()
  scroll.setAttribute('data-conversation-scroll', '')
  const panel = makeNode()
  panel.getBoundingClientRect = () => conv.panelBox
  /* 真树 wiring：homeParent(主区)→panel→scroll→{column,seat→card}；panel→body 标记。
   * adopt/return 靠真实 parentElement/nextSibling/contains。 */
  const homeParent = makeNode()
  homeParent.appendChild(panel)
  panel.appendChild(scroll)
  scroll.appendChild(column)
  scroll.appendChild(seat)
  seat.appendChild(card)
  const body = makeNode()
  body.setAttribute('data-conversation-content', '')
  panel.appendChild(body)
  conv.card = card
  conv.seat = seat
  conv.column = column
  conv.scroll = scroll
  conv.panel = panel
  conv.homeParent = homeParent
  conv.body = body
  return conv
}

/* ── 假宿主：会记账的 MutationObserver + 可换面板 + 虚拟时钟 ── */
export function bootStress(options = {}) {
  /* 每个 boot 自带干净时钟：上一套测试遗留的 rAF/定时器不得敲进新宿主（跨测试串扰）。 */
  clock.reset()
  const React = require_('react')
  const ReactDOM = require_('react-dom')
  const server = require_('react-dom/server')
  const g = globalThis
  let captured = null
  const observers = []

  const storage = {
    _v: new Map(),
    getItem(k) { return this._v.has(k) ? this._v.get(k) : null },
    setItem(k, v) { this._v.set(k, String(v)) },
    removeItem(k) { this._v.delete(k) },
  }
  /* 单形态：账本里常驻一扇铺满主区的表面窗 —— swap/sync 走的是真路径，不是空账本上的 no-op。 */
  storage.setItem(HUD_STORE_KEY, JSON.stringify({
    panels: {
      'ppt-workbench': {
        x: 0, y: 0, w: 900, h: 600,
        meta: { id: 'ppt-workbench', kind: 'surface', baseId: 'ppt-workbench', title: 'PPT 工作台', path: '/capyclaw/ppt/', url: '/capyclaw/ppt/' },
      },
    },
    order: ['ppt-workbench'],
    open: false,
  }))
  if (options.rect) storage.setItem(NATIVE_KEY, JSON.stringify(options.rect))
  /* 对抗性存储：getItem / setItem 抛错（隐私模式 / 配额满），或落盘内容是坏 JSON。 */
  if (options.storageGetThrows) storage.getItem = () => { throw new Error('SecurityError: storage denied') }
  if (options.storageSetThrows) storage.setItem = () => { throw new Error('QuotaExceededError') }
  if (options.corruptRect) storage._v.set(NATIVE_KEY, options.corruptRect)

  sidebarState.collapsed = false
  sidebarState.width = 816
  sidebarState.footH = 48
  const host = {
    conv: makeConv(options),
    sidebar: makeSidebar(),
    hidden: [],
    observers,
    resizeObservers: [],
    /* 换会话：旧面板尺寸归 0（隐藏副本），新面板挂上；敲 observer 模拟宿主重挂载。 */
    switchSession(opts) {
      const old = host.conv
      old.panelBox = { left: 0, top: 0, width: 0, height: 0 }
      host.hidden.push(old)
      if (host.hidden.length > 4) host.hidden.shift()
      host.conv = makeConv(opts)
      g.document.body.appendChild(host.conv.homeParent)
      host.mutate()
      host.fireResize() // 新卡 / 座位的 ResizeObserver 初次通知（真浏览器 observe 后会发一帧）
      return host.conv
    },
    mutate() { observers.forEach((o) => { try { o.cb([]) } catch (e) { host.errors.push(String(e && e.message || e)) } }) },
    /* 敲所有 ResizeObserver 回调（= applyComposerGeometry），模拟卡 / 座位 / 主区尺寸变化。 */
    fireResize() { host.resizeObservers.forEach((o) => { try { o.cb([]) } catch (e) { host.errors.push(String(e && e.message || e)) } }) },
    /* peek 道具：灌文档级事件 / 设焦点 / 设命中测试落点（elementFromPoint 返回它）。
     * peek 退役后 fireDoc 应为空操作（无监听）；docListeners 暴露供退役断言。 */
    get docListeners() { return docListeners },
    fireDoc(t, ev) { (docListeners[t] || []).slice().forEach((h) => h(ev || { type: t })) },
    setFocus(node) { g.document.activeElement = node || null },
    point(node) { g.__peekPoint = node || null },
    errors: [],
  }

  const headNodes = []
  const rootVars = {}
  const size = { w: options.width || 1440, h: options.height || 900 }
  viewport.w = size.w; viewport.h = size.h
  const listeners = {}
  const docListeners = {}
  class MO {
    constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this) }
    observe() {}
    /* 真实语义：disconnect 之后不再收到回调。从账本移除，mutate() 只敲活着的 observer，
     * 于是「关窗后 observer 归零」才是可断言的泄漏指标（旧 no-op 会让死 observer 继续被敲）。 */
    disconnect() { this.disconnected = true; const i = observers.indexOf(this); if (i >= 0) observers.splice(i, 1) }
  }
  class RO {
    constructor(cb) { this.cb = cb; this.targets = new Set(); host.resizeObservers.push(this) }
    observe(t) { this.targets.add(t) }
    unobserve(t) { this.targets.delete(t) }
    disconnect() { this.targets.clear(); const i = host.resizeObservers.indexOf(this); if (i >= 0) host.resizeObservers.splice(i, 1) }
  }
  g.window = {
    get innerWidth() { return size.w },
    get innerHeight() { return size.h },
    location: { href: 'http://127.0.0.1:13611/' },
    localStorage: storage,
    addEventListener(t, h) { (listeners[t] = listeners[t] || []).push(h) },
    removeEventListener(t, h) { if (listeners[t]) listeners[t] = listeners[t].filter((x) => x !== h) },
    dispatchEvent() {},
    __setSize(w, h) { size.w = w; size.h = h; viewport.w = w; viewport.h = h },
    __fire(t) { (listeners[t] || []).forEach((h) => h({ type: t })) },
    getComputedStyle: () => ({ backgroundColor: '#ffffff', getPropertyValue: () => '' }),
    MutationObserver: MO,
    ResizeObserver: RO,
    requestAnimationFrame: (cb) => { const id = ++clock.rafSeq; clock.raf.set(id, cb); return id },
    cancelAnimationFrame: (id) => { clock.raf.delete(id) },
    setTimeout: (cb, ms) => { const id = ++clock.timerSeq; clock.timers.set(id, { at: clock.now + (ms || 0), cb }); return id },
    clearTimeout: (id) => { clock.timers.delete(id) },
  }
  g.localStorage = storage
  g.getComputedStyle = g.window.getComputedStyle
  g.MutationObserver = MO
  const bodyNode = makeNode('body')
  /* <head> 真树化：window-kit 的页面账本用 head.removeChild 撤掉注入的样式，
   * 旧桩只有 appendChild，会让「卸载摘掉 <style>」这件事测不出来。 */
  const headStub = {
    children: headNodes,
    appendChild(n) {
      if (n._parent) n._parent.removeChild(n)
      if (!headNodes.includes(n)) headNodes.push(n)
      n._parent = headStub
      return n
    },
    removeChild(n) {
      const i = headNodes.indexOf(n)
      if (i >= 0) headNodes.splice(i, 1)
      n._parent = null
      return n
    },
    contains(n) { return headNodes.includes(n) },
  }
  g.document = {
    hidden: false,
    activeElement: null,
    elementFromPoint: () => g.__peekPoint || null,
    documentElement: { style: { setProperty(k, v) { rootVars[k] = String(v) }, getPropertyValue(k) { return rootVars[k] || '' } } },
    body: bodyNode,
    head: headStub,
    getElementById(id) { return headNodes.find((n) => n.id === id) || null },
    contains(n) { let cur = n; while (cur) { if (cur === bodyNode) return true; cur = cur._parent } return false },
    querySelector(s) {
      if (s === '[data-conversation-content]') return host.conv.body
      if (s === '[data-composer-seat]') return host.conv.seat
      if (s === '[data-chat-flow]') return host.conv.column
      if (s.indexOf('_mainPanel') >= 0) return host.conv.body.parentElement
      if (s.indexOf('_footArea') >= 0) return host.sidebar.foot
      return bodyNode.querySelector(s)
    },
    querySelectorAll(s) {
      if (s === '[data-conversation-content]') return [host.conv.body, ...host.hidden.map((c) => c.body)]
      if (s === `[${CHAT_WINDOW_ATTR}]`) return options.stale || []
      return []
    },
    createElement(tag) { return makeNode(tag) },
    addEventListener(t, h) { (docListeners[t] = docListeners[t] || []).push(h) },
    removeEventListener(t, h) { if (docListeners[t]) docListeners[t] = docListeners[t].filter((x) => x !== h) },
  }
  /* 真·同层：侧栏列与主区 homeParent 挂进 document.body，adopt/return/contains 才有真树可走。 */
  bodyNode.appendChild(host.sidebar.col)
  bodyNode.appendChild(host.conv.homeParent)
  g.__ModuleLoader__ = { load(e) { captured = e } }
  g.window.__ModuleLoader__ = g.__ModuleLoader__
  g.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, surfaces: [], sessions: [] }) })

  const resolver = (name) => {
    if (name === 'react') return React
    if (name === 'react-dom') return Object.assign({}, ReactDOM, { createPortal: (n) => n })
    if (name === '@capyclaw/window-kit') return WINDOW_KIT_MODULE
    throw new Error(`未预期的依赖: ${name}`)
  }
  const source = fs.readFileSync(CLIENT, 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('require', 'window', 'document', 'localStorage', 'fetch', 'getComputedStyle', source)(
    resolver, g.window, g.document, g.localStorage, g.fetch, g.getComputedStyle,
  )
  const moduleExports = captured.factory(resolver)
  const registered = {}
  /* cordis 的 ctx.effect：装填回调当场跑，返回的 disposer 收集起来，测试可以整组倒序卸。 */
  const effects = []
  moduleExports.apply({
    slots: {
      inject(slot, cb) { cb() },
      register(spec, Component) {
        const key = (spec && (spec.name || spec.spec && spec.spec.name)) || 'shell.overlay'
        ;(registered[key] = registered[key] || []).push({ options: spec, Component })
        return () => {}
      },
    },
    effect(cb) {
      const undo = cb()
      if (typeof undo === 'function') effects.push(undo)
      return undo
    },
  })
  return {
    window: g.window,
    internals: moduleExports.__internals,
    effects,
    /* 模拟宿主停用插件：按 cordis 的规则倒序跑每个 effect 的 disposer。 */
    dispose() {
      for (let i = effects.length - 1; i >= 0; i -= 1) {
        const undo = effects[i]
        effects[i] = null
        if (typeof undo === 'function') undo()
      }
    },
    chat: g.window.__CAPYCLAW_NATIVE_CHAT__,
    /* 单形态同步现在走舞台契约：直接灌一份「主区有一扇窗」的舞台快照，
     * 等价于 portal-hud 发 capyclaw:stage（集成路径见 swap-contract）。 */
    ui: { swap: () => moduleExports.__internals.applyStage({ topId: 'ppt-workbench', rect: { x: 0, y: 0, w: 900, h: 600 }, count: 1, sid: null }) },
    host,
    clock,
    listeners,
    headNodes,
    rootVars,
    React,
    storage,
    render: (el) => server.renderToStaticMarkup(el),
    frameHtml: () => server.renderToStaticMarkup(React.createElement(moduleExports.__internals.NativeLayer)),
  }
}

/* ── 不变量：每一步操作后都查 ── */
export function invariants(b, tag, defects, opts = {}) {
  const N = b.internals.NATIVE
  const panel = b.host.conv.panel
  const push = (msg) => defects.push(`[${tag}] ${msg}`)
  const open = N.open
  if (!N.open) {
    if (N.geomRaf || N.hideTimer) push('closed but geom/hide handle leak')
    if (panel.attrs[SETTLE_ATTR] !== undefined) push('closed but mask attr left')
    if (panel.attrs[PEEK_ATTR] !== undefined) push('closed but peek attr left')
    if (N.awake !== undefined || N.peekTimer !== undefined || N.peekEvalTimer !== undefined) push('retired peek fields resurrected')
    return
  }
  /* 闸门整体退役：不再有 settling/mask/hide 档。open 分支恒跑（上面 !open 已 return）。 */
  if (open) {
    if (panel.attrs[SETTLE_ATTR] !== undefined) push('not settling but mask attr left')
    if (panel.written[SETTLE_W_VAR] !== undefined) push('not settling but width lock var left')
    if (panel.written.visibility === 'hidden' && !N.sidebarLost) push('not settling but panel hidden')
    /* peek 整体退役：无焦点/光标追踪、无 awake 状态；PEEK_ATTR 永不置 off（面板常显）。 */
    if (panel.attrs[PEEK_ATTR] === 'off') push('retired peek but off attr set')
    if (N.awake !== undefined || N.peekFocus !== undefined || N.peekHover !== undefined) push('retired peek state resurrected')
    /* 几何追帧 rAF 不许叠（settleComposerGeometry 单循环）。 */
    if (clock.rafSize() > 2) push('rAF loop stacking: ' + clock.rafSize())
    /* 真·同层：面板要么已被采纳进侧栏槽（relative 子节点、z auto、100%），要么安全留在
     * 原父（折叠期重钉采纳失败的那一拍）——绝不允许悬在第三方/双重父节点。
     * 槽存在时：absolute 贴列底（bottom=footH+8）、高=max(120,h)、列 relative。 */
    if (!N.sidebarLost && N.el) {
      if (panel.written.position !== 'relative') push('same-layer panel not relative: ' + panel.written.position)
      if (panel.written.left !== 'auto' || panel.written.top !== 'auto') push('same-layer panel left/top not auto')
      if (panel.written.width !== '100%' || panel.written.height !== '100%') push('same-layer panel not 100%')
      if (panel.written['z-index'] !== 'auto') push('same-layer panel z not auto: ' + panel.written['z-index'])
      const inSlot = panel.parentElement && panel.parentElement.attrs['data-capyclaw-dock-slot'] !== undefined
      if (panel.__capyclawDockHome) {
        if (!inSlot) push('adopted (home recorded) but panel not in dock slot')
      } else {
        if (inSlot) push('in dock slot but no adopt home recorded')
        if (panel.parentElement !== b.host.conv.homeParent) push('unadopted panel not at home parent')
      }
      const slot = inSlot ? panel.parentElement : globalThis.document.body.querySelector('[data-capyclaw-dock-slot]')
      if (slot) {
        /* 槽底/槽高由 paint 写下，paint 由「dock 矩形变化 / 折叠态变化」驱动；footH 单独
         * 变化不改变 dock 矩形（座位在槽里随槽走）⇒ 不重画、槽底保持上次值。故：
         * 触发 repaint 的那一拍对照 live footH；其余拍对照上一次核对过的槽底（不许漂）。
         * 折叠/lost 期间也要推进追踪器（否则展开那拍的 collapsed 变化被漏记）。 */
        const dockNow = JSON.stringify(N.paintRect)
        const colNow = sidebarState.collapsed
        const shouldRepaint = dockNow !== b.host._prevDock || colNow !== b.host._prevCollapsed
        const liveBottom = Math.round(sidebarMetrics().foot.height + 8) + 'px'
        const wantBottom = shouldRepaint ? liveBottom : (b.host._prevSlotBottom || liveBottom)
        if (slot.written.bottom !== wantBottom) push('slot bottom != footH+8: ' + slot.written.bottom + ' != ' + wantBottom)
        const wantH = Math.max(120, N.paintRect ? N.paintRect.h : 120) + 'px'
        if (slot.written.height !== wantH) push('slot height != max(120,h): ' + slot.written.height + ' != ' + wantH)
        const col = slot.parentElement
        if (!col || col.style.position !== 'relative') push('col not relative while slot present')
        b.host._prevDock = dockNow
        b.host._prevCollapsed = colNow
        b.host._prevSlotBottom = slot.written.bottom
      }
    }
    /* lost 期间不比对（槽不重画），但追踪器必须推进，展开那拍才认得 collapsed 变化。 */
    if (N.sidebarLost && N.el) {
      b.host._prevDock = JSON.stringify(N.paintRect)
      b.host._prevCollapsed = sidebarState.collapsed
      const lostSlot = globalThis.document.body.querySelector('[data-capyclaw-dock-slot]')
      b.host._prevSlotBottom = lostSlot ? lostSlot.written.bottom : undefined
    }
    // 全出血：窗宽恒=侧栏列宽（闸门/宽度采纳退役后卡宽不再牵动几何）。
    // 小视口下窗被夹进视口，不比精确宽。
    if (N.sidebarLost) {
      /* 折叠态：面板/壳都藏，几何不比对。 */
    } else if (b.window.innerWidth >= 800 && N.paintRect) {
      /* 全出血宽=列宽，但生产会把越界宽收进视口（左缘不动）⇒ 期望=min(列宽, 视口-左)。 */
      const want = Math.min(seatMetrics().width, b.window.innerWidth - N.paintRect.x)
      if (N.paintRect.w !== want) push(`full-bleed width != column: ${N.paintRect.w} != ${want}`)
    }
  }
  if (open && N.paintRect && !N.sidebarLost) {
    const r = N.paintRect
    const fr = b.internals.nativeFrameRect()
    if (!fr || fr.x !== r.x || fr.y !== r.y || fr.w !== r.w || fr.h !== r.h) push('shell rect drifted from panel rect (transparent bands)')
    if (!Number.isFinite(r.x) || !Number.isFinite(r.y) || !Number.isFinite(r.w) || !Number.isFinite(r.h)) push(`non-finite rect ${JSON.stringify(r)}`)
    if (r.x < 0 || r.w < 1 || r.h < 1) push(`degenerate rect ${JSON.stringify(r)}`)
    if (r.x + r.w > b.window.innerWidth + 1) push(`rect exceeds viewport right: ${r.x + r.w} > ${b.window.innerWidth}`)
  }
  if (b.host.errors.length) push('observer threw: ' + b.host.errors.join('; '))
}

/* 锁宽现在是 declarative 的（cardMetrics 在测量当下按面板掩码属性算），不需要也不应该
 * 在 paint 之后再去改卡盒 —— 那会污染「自然宽」。保留空函数以兼容各处调用点。 */
export function emulateLock(b) { /* no-op：CSS 锁宽已在 cardMetrics 里于测量时生效 */ }

export function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const CARD_WIDTHS = [672, 748, 868, 1197, 500, 900]