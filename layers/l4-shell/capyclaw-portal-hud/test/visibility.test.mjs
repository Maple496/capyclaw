/**
 * 表面生命周期信号接线回归（portal-hud · 阶段1 + 阶段2）。
 *
 * 钉住 EmbeddedPanel 把 WINDOW_KIT.visibility.createDriver 接进主区舞台的接线：
 *   - 被别页盖住 → 发 hidden；恢复 → 发 foreground（display 仍按 shown 切换）；
 *   - iframe onLoad / 换会话硬重载 → 补发当前 state；
 *   - window 'message' 收 ACK（校验 origin + type）→ driver.notifyAck；
 *   - 拆卸对称：driver.stop + 账本摘监听 + 无残留定时器；
 *   - 底座缺失（visibility 未落地）→ 退回原 200ms display 轮询，不崩。
 *
 * 阶段2（真 driver + 假时钟驱动预算）：
 *   - hidden 持续 detachAfterMs → detached 真卸载 iframe（host 容器与账本几何保留）；
 *   - 回可见 → 重建还原原 src（含会话段），onLoad 补发当前态；
 *   - ack 超时只记观测计数：任何状态/加载态都不得重载或重挂 iframe；
 *   - 降级路径长藏不卸载、不发信号，行为不变。
 *
 * WINDOW_KIT.visibility 由并行代理在 window-kit 实现；这里按契约注入一只最小 stub
 * driver 来测「本包自己的接线」，不依赖对方落地。假 DOM 配方与 effects.test.mjs 一致
 * （react-dom/client.createRoot + React.act 真跑 effect）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'

const require_ = createRequire(import.meta.url)
const React = require_('react')
const { createRoot } = require_('react-dom/client')
const act = React.act
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const CLIENT = path.join(HERE, '..', 'client', 'client.js')
const KIT_CLIENT = path.join(HERE, '..', '..', '..', '..', 'layers', 'l2-libraries', 'capyclaw-window-kit', 'client', 'client.js')

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const MESSAGE = 'capyclaw:workbench:visibility'
const ACK_MESSAGE = 'capyclaw:workbench:visibility-ack'

/* ── 几何底座 ─────────────────────────────────────────────────────────── */
function loadWindowKit() {
  let captured = null
  const prev = globalThis.__ModuleLoader__
  globalThis.__ModuleLoader__ = { load({ id, factory }) { captured = { id, factory } } }
  new Function('window', fs.readFileSync(KIT_CLIENT, 'utf8'))({ __ModuleLoader__: globalThis.__ModuleLoader__ })
  globalThis.__ModuleLoader__ = prev
  return captured.factory(() => { throw new Error('window-kit 不应有依赖') })
}
const WINDOW_KIT_MODULE = loadWindowKit()

/* ── visibility 契约 stub（按 m00001 契约形状，手动驱动）───────────────── */
function makeVisibilityStub() {
  const calls = { created: [], started: 0, stopped: 0, ticks: 0, acks: [] }
  const visibility = {
    MESSAGE,
    ACK_MESSAGE,
    STATES: ['foreground', 'background', 'hidden', 'detached'],
    DEFAULTS: { detachAfterMs: 120000, visibilityAckTimeoutMs: 1500, hiddenGraceMs: 250 },
    computeState(p) {
      if (p.tabHidden || !p.shown) return 'hidden'
      return p.focused ? 'foreground' : 'background'
    },
    createDriver(o) {
      let state = null
      const driver = {
        get state() { return state },
        tick() {
          calls.ticks++
          const next = visibility.computeState(o.probe())
          if (next !== state) { state = next; o.send(state) }
        },
        start() { calls.started++; driver.tick() },
        stop() { calls.stopped++ },
        notifyAck(s) { calls.acks.push(s) },
      }
      calls.created.push({ opts: o, driver })
      return driver
    },
  }
  return { visibility, calls }
}

/* ── 最小假 DOM（与 effects.test.mjs 同配方）───────────────────────────── */
function makeText(t) {
  return { nodeType: 3, nodeName: '#text', tagName: undefined, textContent: String(t), parentNode: null, childNodes: [], nextSibling: null, ownerDocument: null }
}
function makeNode(tag, doc) {
  const node = {
    nodeType: 1, nodeName: String(tag).toUpperCase(), tagName: String(tag).toUpperCase(),
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    childNodes: [], parentNode: null, ownerDocument: doc, attributes: {}, style: {}, dataset: {}, listeners: {},
    setAttribute(k, v) { this.attributes[k] = String(v) },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null },
    removeAttribute(k) { delete this.attributes[k] },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
    addEventListener(t, fn) { (this.listeners[t] || (this.listeners[t] = [])).push(fn) },
    removeEventListener(t, fn) { const a = this.listeners[t] || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1) },
    appendChild(child) { if (child.parentNode) child.parentNode.removeChild(child); child.parentNode = this; this.childNodes.push(child); return child },
    insertBefore(child, ref) { if (child.parentNode) child.parentNode.removeChild(child); child.parentNode = this; const i = ref ? this.childNodes.indexOf(ref) : -1; if (i >= 0) this.childNodes.splice(i, 0, child); else this.childNodes.push(child); return child },
    removeChild(child) { const i = this.childNodes.indexOf(child); if (i >= 0) this.childNodes.splice(i, 1); child.parentNode = null; return child },
    get firstChild() { return this.childNodes[0] || null },
    get nextSibling() { if (!this.parentNode) return null; const s = this.parentNode.childNodes; return s[s.indexOf(this) + 1] || null },
    get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === doc || n === doc.documentElement },
    get textContent() { return this.childNodes.map((c) => c.textContent || '').join('') },
    set textContent(v) { this.childNodes.length = 0; if (v !== '' && v != null) this.appendChild(makeText(v)) },
  }
  if (String(tag).toLowerCase() === 'iframe') node.contentWindow = { postMessage(...args) { (node._posted || (node._posted = [])).push(args) } }
  return node
}
function makeDoc() {
  const doc = {
    nodeType: 9, nodeName: '#document', childNodes: [], attributes: {}, style: {}, dataset: {}, listeners: {},
    createElement(tag) { return makeNode(tag, doc) },
    createTextNode(t) { const n = makeText(t); n.ownerDocument = doc; return n },
    createComment(t) { const n = makeText(t); n.nodeType = 8; n.nodeName = '#comment'; return n },
    createDocumentFragment() { const n = makeNode('#fragment', doc); n.nodeType = 11; return n },
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null }, querySelectorAll() { return [] }, getElementById() { return null },
    setAttribute(k, v) { this.attributes[k] = String(v) }, getAttribute(k) { return this.attributes[k] ?? null },
    removeAttribute(k) { delete this.attributes[k] }, hasAttribute(k) { return k in this.attributes },
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c },
    removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c },
    get firstChild() { return this.childNodes[0] || null },
  }
  doc.documentElement = makeNode('html', doc)
  doc.body = makeNode('body', doc)
  doc.head = makeNode('head', doc)
  doc.documentElement.appendChild(doc.head)
  doc.documentElement.appendChild(doc.body)
  doc.appendChild(doc.documentElement)
  doc.defaultView = null
  doc.activeElement = doc.body
  return doc
}
function installDom() {
  const doc = makeDoc()
  const win = {
    document: doc, innerWidth: 1280, innerHeight: 800,
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true },
    getComputedStyle: () => ({ position: 'static', getPropertyValue: () => '' }),
    location: { href: 'http://x/', origin: 'http://x' },
    navigator: { userAgent: 'node' },
    setInterval() { return 0 }, clearInterval() {}, setTimeout() { return 0 }, clearTimeout() {},
    HTMLIFrameElement: class {}, HTMLInputElement: class {}, HTMLTextAreaElement: class {},
    HTMLSelectElement: class {}, HTMLElement: class {}, Element: class {}, Node: class {}, SVGElement: class {},
  }
  doc.defaultView = win
  const prev = { window: globalThis.window, document: globalThis.document, navigator: globalThis.navigator, location: globalThis.location }
  globalThis.window = win
  globalThis.document = doc
  globalThis.location = win.location
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true })
  return { doc, win, restore() { globalThis.window = prev.window; globalThis.document = prev.document; globalThis.location = prev.location; Object.defineProperty(globalThis, 'navigator', { value: prev.navigator, configurable: true }) } }
}

/* 舞台容器桩：宿主只挂在主区容器 [class*="_mainPanel"] 下；[data-global-panel] 是可开关的显式让位信号。 */
function installStage(dom) {
  const frame = makeNode('div', dom.doc)
  frame.style.position = 'relative'
  frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 })
  dom.doc.body.appendChild(frame)
  const state = { frame, globalPanel: false, panelReads: 0, collapsed: false, drawer: false }
  dom.doc.querySelector = (selector) => {
    if (selector.indexOf('_mainPanel') >= 0) return state.frame
    if (selector === '[data-global-panel]') {
      state.panelReads++
      return state.globalPanel ? { nodeType: 1 } : null
    }
    if (selector.indexOf('data-sidebar-collapsed') >= 0 || selector.indexOf('data-sidebar-drawer') >= 0) {
      return (state.collapsed || state.drawer) ? { nodeType: 1 } : null
    }
    return null
  }
  dom.doc.querySelectorAll = (selector) => {
    const one = dom.doc.querySelector(selector)
    return one ? [one] : []
  }
  return state
}

/* ── 装载浏览器半 bundle（可注入自定义 kit）───────────────────────────── */
function loadClient(kitOverride) {
  const ReactDOM = require_('react-dom')
  const storage = { _v: new Map(), getItem(k) { return this._v.has(k) ? this._v.get(k) : null }, setItem(k, v) { this._v.set(k, String(v)) }, removeItem(k) { this._v.delete(k) } }
  const resolver = (name) => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    if (name === '@capyclaw/window-kit') return kitOverride || WINDOW_KIT_MODULE
    throw new Error(`未预期的依赖: ${name}`)
  }
  let captured = null
  const prevLoader = globalThis.__ModuleLoader__
  globalThis.__ModuleLoader__ = { load({ id, factory }) { captured = { id, factory } } }
  const win = globalThis.window
  win.__ModuleLoader__ = globalThis.__ModuleLoader__
  new Function('require', 'window', 'document', 'localStorage', 'fetch', 'getComputedStyle', fs.readFileSync(CLIENT, 'utf8'))(
    resolver, win, globalThis.document, storage,
    () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, surfaces: [] }) }),
    () => ({ position: 'static', getPropertyValue: () => '' }),
  )
  globalThis.__ModuleLoader__ = prevLoader
  return captured.factory(resolver).__internals
}

function findTag(node, tag) {
  if (node.tagName === tag) return node
  for (const c of node.childNodes || []) { const hit = findTag(c, tag); if (hit) return hit }
  return null
}
function fireLoad(iframe) {
  const ev = { type: 'load', target: iframe, currentTarget: iframe, srcElement: iframe, preventDefault() {}, stopPropagation() {}, defaultPrevented: false, isDefaultPrevented: () => false, isPropagationStopped: () => false }
  for (const fn of (iframe.listeners.load || [])) fn(ev)
}
function postedStates(iframe) {
  return (iframe._posted || []).filter((a) => a[0] && a[0].type === MESSAGE).map((a) => a[0])
}

/* 捕获 interval / message / visibilitychange，便于手动驱动与拆卸断言。 */
function instrument(dom) {
  const timers = []
  dom.win.setInterval = (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length }
  dom.win.clearInterval = (id) => { if (timers[id - 1]) timers[id - 1].cleared = true }
  const msgHandlers = []
  dom.win.addEventListener = (t, fn) => { if (t === 'message') msgHandlers.push(fn) }
  dom.win.removeEventListener = (t, fn) => { if (t !== 'message') return; const i = msgHandlers.indexOf(fn); if (i >= 0) msgHandlers.splice(i, 1) }
  const visHandlers = []
  dom.doc.hidden = false
  dom.doc.addEventListener = (t, fn) => { if (t === 'visibilitychange') visHandlers.push(fn) }
  dom.doc.removeEventListener = (t, fn) => { if (t !== 'visibilitychange') return; const i = visHandlers.indexOf(fn); if (i >= 0) visHandlers.splice(i, 1) }
  return { timers, msgHandlers, visHandlers }
}
const ONE = { id: 'ppt-workbench', path: '/capyclaw/ppt/s/AAA/', title: 'PPT' }

/* ── 1. 盖住 → hidden；恢复 → foreground（display 跟着 shown）──────────── */
test('visibility：被别页盖住发 hidden，恢复发 foreground，display 仍按 shown 切换', () => {
  const dom = installDom()
  const ins = instrument(dom)
  try {
    const stage = installStage(dom)
    stage.globalPanel = true
    const frame = stage.frame
    const stub = makeVisibilityStub()
    const internals = loadClient({ ...WINDOW_KIT_MODULE, visibility: stub.visibility })
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement(internals.PortalWindow, { one: ONE }))) })
    assert.equal(stub.calls.created.length, 1, '应建一只 driver')
    assert.equal(stub.calls.started, 1, '应 start')
    /* iframe 经 createPortal 画进 host（挂在 frame 下），不在 React container 里。 */
    const iframe = findStageTag(dom, 'IFRAME')
    assert.ok(iframe, '应渲染 iframe')
    const host = hostOf(frame)
    /* iframe 首次加载（真浏览器会自动触发 load）→ 补发当前 state；初始 hidden 由此进 iframe。 */
    act(() => { fireLoad(iframe) })
    /* 初始被盖住 → hidden，且带对 sid。 */
    let states = postedStates(iframe)
    assert.ok(states.some((m) => m.state === 'hidden'), '盖住应发 hidden')
    assert.ok(states.every((m) => m.sid === 'AAA'), '信号应带 iframe 会话 sid=AAA')
    assert.ok(states.every((m) => m.type === MESSAGE), '信号 type 应为 visibility 通道')
    assert.equal(host.style.display, 'none', '盖住时 display:none')
    /* 恢复（全局面板关掉）→ 驱动两拍（让位降频隔拍量）→ foreground。 */
    stage.globalPanel = false
    const driver = stub.calls.created[0].driver
    act(() => { driver.tick(); driver.tick() })
    states = postedStates(iframe)
    assert.ok(states.some((m) => m.state === 'foreground'), '恢复应发 foreground')
    assert.equal(host.style.display, 'block', '恢复时 display:block')
    act(() => { root.unmount() })
  } finally { dom.restore() }
})

/* ── 2. ACK：校验 origin + type 后转 driver.notifyAck ─────────────────── */
test('visibility：同源同型 ACK 转 notifyAck，异源/异型忽略', () => {
  const dom = installDom()
  const ins = instrument(dom)
  try {
    const stage = installStage(dom)
    const stub = makeVisibilityStub()
    const internals = loadClient({ ...WINDOW_KIT_MODULE, visibility: stub.visibility })
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement(internals.PortalWindow, { one: ONE }))) })
    assert.ok(ins.msgHandlers.length >= 1, '应登记 message 监听收 ACK')
    const dispatch = (ev) => act(() => { ins.msgHandlers.forEach((fn) => fn(ev)) })
    /* 异源：忽略。 */
    dispatch({ origin: 'http://evil', data: { type: ACK_MESSAGE, state: 'hidden', sid: 'AAA' } })
    assert.equal(stub.calls.acks.length, 0, '异源 ACK 不应转发')
    /* 异型：忽略。 */
    dispatch({ origin: 'http://x', data: { type: '别的消息', state: 'hidden' } })
    assert.equal(stub.calls.acks.length, 0, '异型消息不应转发')
    /* 同源同型：转发 state。 */
    dispatch({ origin: 'http://x', data: { type: ACK_MESSAGE, state: 'hidden', sid: 'AAA' } })
    assert.deepEqual(stub.calls.acks, ['hidden'], '同源同型 ACK 应转 driver.notifyAck(state)')
    act(() => { root.unmount() })
  } finally { dom.restore() }
})

/* ── 3. onLoad / 硬重载补发当前 state ─────────────────────────────────── */
test('visibility：iframe onLoad 补发当前 state（新窗需要初始状态）', () => {
  const dom = installDom()
  const ins = instrument(dom)
  try {
    const stage = installStage(dom)
    const frame = stage.frame  /* 无全局面板：一开始就 foreground */
    const stub = makeVisibilityStub()
    const internals = loadClient({ ...WINDOW_KIT_MODULE, visibility: stub.visibility })
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement(internals.PortalWindow, { one: ONE }))) })
    const iframe = findStageTag(dom, 'IFRAME')
    /* 首次加载补发当前 state（真浏览器 iframe 挂载即触发 load）。 */
    act(() => { fireLoad(iframe) })
    const before = postedStates(iframe).length
    assert.ok(before >= 1, '初始应已发一份 state')
    /* 再次触发 onLoad（模拟硬重载后的新文档）→ 补发当前 state。 */
    act(() => { fireLoad(iframe) })
    const after = postedStates(iframe)
    assert.equal(after.length, before + 1, 'onLoad 应补发一份当前 state')
    assert.equal(after[after.length - 1].state, 'foreground', '补发的应是当前 foreground')
    act(() => { root.unmount() })
  } finally { dom.restore() }
})

/* ── 4. 拆卸对称：stop + 摘监听 + 无残留定时器 ────────────────────────── */
test('visibility：卸载 stop driver、账本摘监听、清全部定时器', () => {
  const dom = installDom()
  const ins = instrument(dom)
  try {
    const stage = installStage(dom)
    const stub = makeVisibilityStub()
    const internals = loadClient({ ...WINDOW_KIT_MODULE, visibility: stub.visibility })
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement(internals.PortalWindow, { one: ONE }))) })
    assert.ok(ins.msgHandlers.length >= 1, '装配登记 message 监听')
    assert.equal(ins.visHandlers.length, 1, '装配登记 visibilitychange 监听')
    assert.ok(ins.timers.length >= 1, '应有重挂轮询定时器')
    act(() => { root.unmount() })
    assert.equal(stub.calls.stopped, 1, '卸载应 stop driver')
    assert.equal(ins.msgHandlers.length, 0, '卸载对称摘除 message 监听')
    assert.equal(ins.visHandlers.length, 0, '卸载对称摘除 visibilitychange 监听')
    assert.ok(ins.timers.every((t) => t.cleared), '卸载清除全部定时器')
  } finally { dom.restore() }
})

/* ── 5. probe 优化：整页隐藏跳布局、让位降频（driver 模式）────────────── */
test('visibility：driver 模式整页隐藏跳过布局、让位时降频', () => {
  const dom = installDom()
  const ins = instrument(dom)
  try {
    const stage = installStage(dom)
    stage.globalPanel = true
    const stub = makeVisibilityStub()
    const internals = loadClient({ ...WINDOW_KIT_MODULE, visibility: stub.visibility })
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement(internals.PortalWindow, { one: ONE }))) })
    const driver = stub.calls.created[0].driver
    /* 已让位：每 2 拍量一次（4 拍 ⇒ 2 次信号读）。 */
    const before = stage.panelReads
    act(() => { for (let i = 0; i < 4; i++) driver.tick() })
    assert.equal(stage.panelReads - before, 2, '让位时降频：4 拍只量 2 次')
    /* 整页隐藏：拍再多也不读信号。 */
    dom.doc.hidden = true
    const hiddenBefore = stage.panelReads
    act(() => { for (let i = 0; i < 6; i++) driver.tick() })
    assert.equal(stage.panelReads, hiddenBefore, '整页隐藏跳过信号判读')
    /* 回可见：visibilitychange 立即补判一次。 */
    dom.doc.hidden = false
    act(() => { ins.visHandlers.forEach((fn) => fn()) })
    assert.equal(stage.panelReads, hiddenBefore + 1, '回可见立即补判一次')
    act(() => { root.unmount() })
  } finally { dom.restore() }
})

/* ── 6. 底座缺失：退回原 200ms display 轮询，不崩 ─────────────────────── */
test('visibility：WINDOW_KIT.visibility 缺失时退回原 display 轮询（不建 driver）', () => {
  const dom = installDom()
  const ins = instrument(dom)
  try {
    const stage = installStage(dom)
    stage.globalPanel = true
    const frame = stage.frame
    /* 不注入 visibility：模拟并行底座未落地（真实 kit 现已含 visibility，须显式剥掉）。 */
    const fallbackKit = { ...WINDOW_KIT_MODULE }
    delete fallbackKit.visibility
    const internals = loadClient(fallbackKit)
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement(internals.PortalWindow, { one: ONE }))) })
    const host = hostOf(frame)
    const tick = ins.timers.find((t) => t.ms === 200)
    assert.ok(tick, '缺失时应保留原 200ms display 轮询')
    assert.equal(host.style.display, 'none', '盖住时仍 display:none')
    stage.globalPanel = false
    /* 回可见补判走 visibilitychange（旧 onVis 立即 check，不受降频摆布）。 */
    act(() => { ins.visHandlers.forEach((fn) => fn()) })
    assert.equal(host.style.display, 'block', '恢复后 display:block')
    const iframe = findStageTag(dom, 'IFRAME')
    assert.equal(postedStates(iframe).length, 0, '缺失时不发 visibility 信号')
    act(() => { root.unmount() })
    assert.ok(ins.timers.every((t) => t.cleared), '卸载清全部定时器')
  } finally { dom.restore() }
})

/* ── 6b. 折叠侧栏：主区舞台让位给原生聊天；展开且重新停靠后恢复 ─────────── */
test('visibility：折叠侧栏时舞台直接隐藏并撤掉输入框底色属性，展开停靠回来后恢复（iframe 不重载）', () => {
  const dom = installDom()
  const ins = instrument(dom)
  try {
    const stage = installStage(dom)
    /* chat-slot 在场：初始已停靠。 */
    dom.win.__CAPYCLAW_CHAT_DOCK_OWNER__ = '@capyclaw/chat-slot'
    dom.doc.documentElement.setAttribute('data-capyclaw-chat-docked', '')
    const stub = makeVisibilityStub()
    const internals = loadClient({ ...WINDOW_KIT_MODULE, visibility: stub.visibility })
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement(internals.PortalWindow, { one: ONE }))) })
    const frame = stage.frame
    const iframe = findStageTag(dom, 'IFRAME')
    const host = hostOf(frame)
    const driver = stub.calls.created[0].driver
    assert.equal(internals.stageVisibleNow(), true, '停靠态舞台可用')
    assert.equal(host.style.display, 'block', '默认显示')
    assert.equal(dom.doc.documentElement.hasAttribute('data-capyclaw-page-under-composer'), true, '显示时摘掉输入框底座底色')

    /* 点「折叠侧栏」：DSH 立 data-sidebar-collapsed，chat-slot 撤掉停靠标记并还原原生聊天。 */
    stage.collapsed = true
    dom.doc.documentElement.removeAttribute('data-capyclaw-chat-docked')
    act(() => { driver.tick() })
    assert.equal(host.style.display, 'none', '折叠后舞台直接隐藏，不再按 45% 叠在聊天上')
    assert.equal(dom.doc.documentElement.hasAttribute('data-capyclaw-page-under-composer'), false, '隐藏后把输入框底座底色还给原生聊天')
    assert.equal(findStageTag(dom, 'IFRAME'), iframe, '藏起来不卸载 iframe，展开不丢页面状态')

    /* 展开：侧栏动作已撤销，但 chat-slot 停靠标记还没回来 → 继续等，不闪 45%。 */
    stage.collapsed = false
    act(() => { driver.tick(); driver.tick() })
    assert.equal(host.style.display, 'none', '停靠标记未回来前仍不显示')

    /* chat-slot 重新停靠 → 舞台恢复。 */
    dom.doc.documentElement.setAttribute('data-capyclaw-chat-docked', '')
    act(() => { driver.tick(); driver.tick() })
    assert.equal(host.style.display, 'block', '重新停靠后舞台恢复')
    assert.equal(dom.doc.documentElement.hasAttribute('data-capyclaw-page-under-composer'), true, '恢复后再摘底座底色')
    assert.equal(findStageTag(dom, 'IFRAME'), iframe, '同一 iframe 节点，不重载')
    act(() => { root.unmount() })
  } finally { dom.restore() }
})

/* ── 阶段2 工具：假时钟 + 真 driver（注入小预算）+ 桥截获 ─────────────── */

/*
 * 假时钟：钉住 Date.now（client 的 now=()=>Date.now()），并把 win 的
 * 四件套换成可推进的账本。advance(ms) 按时间顺序触发到期的 timeout/interval，
 * 让 detachAfterMs / visibilityAckTimeoutMs 都能确定性驱动。
 * 必须在 instrument 之后装（覆盖 instrument 的 setInterval 记录器）。
 */
function installClock(dom) {
  const clock = { now: 1000000, timeouts: [], intervals: [] }
  const realNow = Date.now
  Date.now = () => clock.now
  dom.win.setTimeout = (fn, ms) => { clock.timeouts.push({ fn, at: clock.now + (ms || 0), cleared: false, fired: false }); return clock.timeouts.length }
  dom.win.clearTimeout = (id) => { const t = clock.timeouts[id - 1]; if (t) t.cleared = true }
  dom.win.setInterval = (fn, ms) => { clock.intervals.push({ fn, ms, next: clock.now + ms, cleared: false }); return clock.intervals.length }
  dom.win.clearInterval = (id) => { const iv = clock.intervals[id - 1]; if (iv) iv.cleared = true }
  clock.advance = (ms) => {
    const target = clock.now + ms
    for (;;) {
      let best = null
      for (const t of clock.timeouts) {
        if (t.cleared || t.fired || t.at > target) continue
        if (!best || t.at < best.at) best = { at: t.at, fire() { t.fired = true; t.fn() } }
      }
      for (const iv of clock.intervals) {
        if (iv.cleared || iv.next > target) continue
        if (!best || iv.next < best.at) best = { at: iv.next, fire() { iv.next += iv.ms; iv.fn() } }
      }
      if (!best) break
      clock.now = best.at
      best.fire()
    }
    clock.now = target
  }
  clock.restore = () => { Date.now = realNow }
  return clock
}

/* 真 driver 包一层：注入小预算 defaults，并记下 opts 以便直接调 onAckTimeout 做防御断言。 */
function makeTimedVisibility(budgets) {
  const base = WINDOW_KIT_MODULE.visibility
  const created = []
  const visibility = Object.assign({}, base, {
    createDriver(o) {
      const driver = base.createDriver(Object.assign({}, o, { defaults: Object.assign({}, base.DEFAULTS, budgets) }))
      created.push({ opts: o, driver })
      return driver
    },
  })
  return { visibility, created }
}

/* 截获 visibilityBridge：EmbeddedPanel 经 cloneElement 注入函数型子节点，Spy 转发给 PortalWindow。 */
function spyPortal(internals, one) {
  const holder = { bridge: null }
  function Spy(props) {
    holder.bridge = props.visibilityBridge
    return React.createElement(internals.PortalWindow, { one, visibilityBridge: props.visibilityBridge })
  }
  return { holder, Spy }
}

/* 挂载 EmbeddedPanel(Spy) 进主区；panel 必须 append 进 body，host 才 isConnected（否则 500ms 重挂）。 */
function mountStage(dom, internals, Spy) {
  const container = dom.doc.createElement('div')
  dom.doc.body.appendChild(container)
  const root = createRoot(container)
  act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement(Spy))) })
  return root
}
/* 2026-12-16 方案 B：舞台宿主住 CapyClaw 自有舞台层（body 下 div[data-capyclaw-stage-layer]），
   不再挂 DSH 的主区容器 —— 切会话重建主区子树碰不到它，iframe 不重载。 */
function stageLayerOf(doc) {
  return doc.body.childNodes.find((c) => c.getAttribute && c.getAttribute('data-capyclaw-stage-layer') !== null) || null
}
function hostOf(frame) {
  const doc = (frame && frame.ownerDocument) || globalThis.document
  const layer = doc && doc.body ? stageLayerOf(doc) : null
  return layer ? (layer.childNodes.find((c) => c.getAttribute && c.getAttribute('data-capyclaw-embedded-host') !== null) || null) : null
}
function findStageTag(dom, tag) {
  const layer = stageLayerOf(dom.doc)
  return layer ? findTag(layer, tag) : null
}
function ackOf(ins, state) {
  act(() => { ins.msgHandlers.forEach((fn) => fn({ origin: 'http://x', data: { type: ACK_MESSAGE, state, sid: 'AAA' } })) })
}
function assertNoTimerLeak(clock) {
  assert.ok(clock.intervals.every((iv) => iv.cleared), '卸载应清全部 interval')
  assert.ok(clock.timeouts.every((t) => t.cleared || t.fired), '卸载应无悬挂 timeout')
}

/* ── 7. detached 真卸载 + 回可见重建（账本几何保留）───────────────────── */
test('visibility 阶段2：久藏真卸载 iframe（host/账本保留），回可见重建原 src 并补发', () => {
  const dom = installDom()
  const ins = instrument(dom)
  const clock = installClock(dom)
  try {
    const stage = installStage(dom)
    stage.globalPanel = true
    const frame = stage.frame  /* frame 已 append 进 body：host 保持 isConnected，避免 500ms 重挂干扰 */
    const timed = makeTimedVisibility({ detachAfterMs: 1000, visibilityAckTimeoutMs: 300, hiddenGraceMs: 50 })
    const internals = loadClient({ ...WINDOW_KIT_MODULE, visibility: timed.visibility })
    /* 预置账本几何：detach 不得动它（位置/尺寸是几何真源）。 */
    const geometry = { x: 10, y: 20, w: 300, h: 400, meta: { kind: 'surface', path: ONE.path, sessionId: 'AAA', url: ONE.path } }
    internals.store.set({ panels: { 'ppt-workbench': geometry }, order: ['ppt-workbench'] })
    const { holder, Spy } = spyPortal(internals, ONE)
    const root = mountStage(dom, internals, Spy)
    const iframe = findStageTag(dom, 'IFRAME')
    const host = hostOf(frame)
    assert.ok(iframe && host, '初始应有 iframe 与 host')
    act(() => { fireLoad(iframe) })
    ackOf(ins, 'hidden')  /* 回执 hidden，避免 ack 兜底干扰久藏卸载 */
    /* 久藏 ≥ detachAfterMs → detached：真卸载 iframe。 */
    act(() => { clock.advance(1400) })
    assert.equal(findStageTag(dom, 'IFRAME'), null, 'detached 应摘除 iframe')
    assert.ok(stageLayerOf(dom.doc).childNodes.includes(host), 'host 容器保留（在舞台层里）')
    assert.equal(holder.bridge.detached, true, '桥标记 detached')
    assert.equal(holder.bridge.frame, null, '卸载后 contentWindow 置空')
    assert.ok(postedStates(iframe).some((m) => m.state === 'detached'), '卸载前发一次 detached')
    assert.deepEqual(internals.store.get().panels['ppt-workbench'], geometry, '账本几何不动')
    /* detached 后继续藏：不再向旧 iframe 发信号。 */
    const detachedCount = postedStates(iframe).length
    act(() => { clock.advance(2000) })
    assert.equal(postedStates(iframe).length, detachedCount, 'detached 后不再发信号')
    assert.equal(findStageTag(dom, 'IFRAME'), null, '仍卸载')
    /* 防御：detached 期间的 ack 超时只计数，不重载/不重建。 */
    const timeoutsBefore = holder.bridge.ackTimeouts
    act(() => { timed.created[0].opts.onAckTimeout('foreground') })
    assert.equal(holder.bridge.ackTimeouts, timeoutsBefore + 1, 'detached 兜底计数照旧')
    assert.equal(findStageTag(dom, 'IFRAME'), null, 'detached 兜底不重建')
    /* 回可见 → 重建还原原 src（含会话段），onLoad 补发当前态。 */
    stage.globalPanel = false
    act(() => { clock.advance(600) })
    const rebuilt = findStageTag(dom, 'IFRAME')
    assert.ok(rebuilt, '回可见应重建 iframe')
    assert.notEqual(rebuilt, iframe, '重建是新节点')
    assert.ok(rebuilt.getAttribute('src').indexOf('/capyclaw/ppt/s/AAA/') >= 0, '重建还原原 src（含会话段）')
    assert.equal(holder.bridge.detached, false, '回可见清 detached')
    assert.equal(postedStates(rebuilt).length, 0, '重建未 onLoad 前不发空窗信号')
    ackOf(ins, 'foreground')  /* 回执重建后的当前态，避免后续推进触发合法兜底干扰本用例 */
    act(() => { fireLoad(rebuilt) })
    assert.ok(postedStates(rebuilt).some((m) => m.state === 'foreground' && m.sid === 'AAA'), 'onLoad 补发当前 foreground')
    assert.equal(host.style.display, 'block', '回可见 display:block')
    act(() => { root.unmount() })
    assertNoTimerLeak(clock)
    assert.equal(ins.msgHandlers.length, 0, '卸载摘 message 监听')
  } finally { clock.restore(); dom.restore() }
})

/* ── 8. ack 超时只计数，不重载 iframe ─────────────────────────────────── */
test('visibility 阶段2：ack 超时只计数，不重载/不重挂 iframe（跨态也一样）', () => {
  const dom = installDom()
  const ins = instrument(dom)
  const clock = installClock(dom)
  try {
    const stage = installStage(dom)
    const frame = stage.frame  /* 无全局面板：一开始就 foreground */
    const timed = makeTimedVisibility({ visibilityAckTimeoutMs: 300, detachAfterMs: 120000 })
    const internals = loadClient({ ...WINDOW_KIT_MODULE, visibility: timed.visibility })
    const { holder, Spy } = spyPortal(internals, ONE)
    const root = mountStage(dom, internals, Spy)
    const iframe = findStageTag(dom, 'IFRAME')
    act(() => { fireLoad(iframe) })  /* 已加载，无 ack */
    /* 300ms 无 ack → 只记计数，iframe 原样保留。 */
    act(() => { clock.advance(300) })
    assert.equal(holder.bridge.ackTimeouts, 1, '兜底计数 1')
    assert.equal(findStageTag(dom, 'IFRAME'), iframe, 'ack 超时不得重载 iframe')
    assert.ok(iframe.getAttribute('src').indexOf('/capyclaw/ppt/s/AAA/') >= 0, 'iframe src 保持不动')
    /* 同态 foreground 仍未 ack：只计数，不重载。 */
    act(() => { clock.advance(5200) })
    dom.doc.hasFocus = () => false
    act(() => { clock.advance(200) })  /* commit background */
    ackOf(ins, 'background')
    dom.doc.hasFocus = () => true
    act(() => { clock.advance(200) })  /* 重新 commit foreground，挂新 ack 等待 */
    const beforeNode = findStageTag(dom, 'IFRAME')
    act(() => { clock.advance(300) })  /* foreground 再次超时 */
    assert.equal(holder.bridge.ackTimeouts, 2, '同态再超时计数照旧')
    assert.equal(findStageTag(dom, 'IFRAME'), beforeNode, 'ack 超时不重载 iframe')
    /* 再离开/回来超时 → 仍只计数。 */
    ackOf(ins, 'foreground')
    dom.doc.hasFocus = () => false
    act(() => { clock.advance(200) })
    ackOf(ins, 'background')
    dom.doc.hasFocus = () => true
    act(() => { clock.advance(200) })
    act(() => { clock.advance(300) })
    assert.equal(holder.bridge.ackTimeouts, 3, 'ack 复位后再超时计数 3')
    assert.equal(findStageTag(dom, 'IFRAME'), beforeNode, 'ack 复位后仍不重载 iframe')
    act(() => { root.unmount() })
    assertNoTimerLeak(clock)
  } finally { clock.restore(); dom.restore() }
})

/* ── 9. 跨态 ack 超时只计数 ──────────────────────────────────────────── */
test('visibility 阶段2：跨态 ack 超时都只计数，iframe 始终同一节点', () => {
  const dom = installDom()
  const ins = instrument(dom)
  const clock = installClock(dom)
  try {
    const stage = installStage(dom)
    const frame = stage.frame
    const timed = makeTimedVisibility({ visibilityAckTimeoutMs: 300, detachAfterMs: 120000 })
    const internals = loadClient({ ...WINDOW_KIT_MODULE, visibility: timed.visibility })
    const { holder, Spy } = spyPortal(internals, ONE)
    const root = mountStage(dom, internals, Spy)
    const iframe = findStageTag(dom, 'IFRAME')
    act(() => { fireLoad(iframe) })
    act(() => { clock.advance(300) })  /* 超时 #1（foreground） */
    assert.equal(holder.bridge.ackTimeouts, 1)
    assert.equal(findStageTag(dom, 'IFRAME'), iframe, '超时 #1 不重载')
    ackOf(ins, 'foreground')
    /* 切 background 并超时：仍不重载。 */
    dom.doc.hasFocus = () => false
    act(() => { clock.advance(200) })
    act(() => { clock.advance(300) })
    assert.equal(holder.bridge.ackTimeouts, 2, '冷却内超时计数照旧')
    assert.equal(findStageTag(dom, 'IFRAME'), iframe, 'background 超时不重载')
    /* 回 foreground 超时 → 仍只计数。 */
    act(() => { clock.advance(4600) })
    dom.doc.hasFocus = () => true
    act(() => { clock.advance(200) })
    act(() => { clock.advance(300) })
    assert.equal(holder.bridge.ackTimeouts, 3, '冷却后超时计数 3')
    assert.equal(findStageTag(dom, 'IFRAME'), iframe, 'foreground 超时仍不重载')
    act(() => { root.unmount() })
    assertNoTimerLeak(clock)
  } finally { clock.restore(); dom.restore() }
})

/* ── 10. 加载前后 ack 超时都只计数 ────────────────────────────────────── */
test('visibility 阶段2：加载前后 ack 超时都只计数，不重载 iframe', () => {
  const dom = installDom()
  const ins = instrument(dom)
  const clock = installClock(dom)
  try {
    const stage = installStage(dom)
    const frame = stage.frame
    const timed = makeTimedVisibility({ visibilityAckTimeoutMs: 300, detachAfterMs: 120000 })
    const internals = loadClient({ ...WINDOW_KIT_MODULE, visibility: timed.visibility })
    const { holder, Spy } = spyPortal(internals, ONE)
    const root = mountStage(dom, internals, Spy)
    const iframe = findStageTag(dom, 'IFRAME')
    /* 未 fireLoad（loaded=false）：超时只计数，不重载。 */
    act(() => { clock.advance(300) })
    assert.equal(holder.bridge.ackTimeouts, 1, '未加载超时计数照旧')
    assert.equal(findStageTag(dom, 'IFRAME'), iframe, '未加载不重载')
    /* 加载后切 background 超时 → 仍只计数，不重载。 */
    act(() => { fireLoad(iframe) })
    dom.doc.hasFocus = () => false
    act(() => { clock.advance(200) })
    act(() => { clock.advance(300) })
    assert.equal(holder.bridge.ackTimeouts, 2, '加载后超时计数 2')
    assert.equal(findStageTag(dom, 'IFRAME'), iframe, '加载后也不重载')
    act(() => { root.unmount() })
    assertNoTimerLeak(clock)
  } finally { clock.restore(); dom.restore() }
})

/* ── 11. 降级路径长藏不卸载、不发信号（行为不变）──────────────────────── */
test('visibility 阶段2：底座缺失时长藏不卸载 iframe、不发信号（降级行为不变）', () => {
  const dom = installDom()
  const ins = instrument(dom)
  try {
    const stage = installStage(dom)
    stage.globalPanel = true
    const frame = stage.frame
    const fallbackKit = { ...WINDOW_KIT_MODULE }
    delete fallbackKit.visibility
    const internals = loadClient(fallbackKit)
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement(internals.PortalWindow, { one: ONE }))) })
    const iframe = findStageTag(dom, 'IFRAME')
    const host = hostOf(frame)
    assert.ok(iframe, '降级仍渲染 iframe')
    assert.equal(host.style.display, 'none', '盖住 display:none')
    /* 手动驱动 200ms 轮询很多拍（模拟长藏）：iframe 不卸载、不发信号。 */
    const tick = ins.timers.find((t) => t.ms === 200)
    assert.ok(tick, '降级保留 200ms display 轮询')
    act(() => { for (let i = 0; i < 80; i++) tick.fn() })
    assert.equal(findStageTag(dom, 'IFRAME'), iframe, '降级长藏不卸载 iframe')
    assert.equal(postedStates(iframe).length, 0, '降级不发 visibility 信号')
    assert.equal(host.style.display, 'none', '长藏仍 display:none')
    /* 回可见：display 恢复，iframe 仍是原节点（无重建）。 */
    stage.globalPanel = false
    act(() => { ins.visHandlers.forEach((fn) => fn()) })
    assert.equal(host.style.display, 'block', '回可见 display:block')
    assert.equal(findStageTag(dom, 'IFRAME'), iframe, '降级回可见不重建')
    act(() => { root.unmount() })
    assert.ok(ins.timers.every((t) => t.cleared), '卸载清全部定时器')
  } finally { dom.restore() }
})
