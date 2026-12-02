/**
 * React effect 卸载对称性回归（portal-hud）。
 *
 * 用最小假 DOM + react-dom/client.createRoot + React.act 真跑 effect，钉住三处
 * 「装载时改了东西、卸载必须还回去」的修复：
 *   - PH-Leak-4 EmbeddedPanel：补 position:relative + dataset 标记，卸载快照还原；
 *   - PH-Leak-5 PortalWindow：换会话 post 分支的 600ms 兜底 timer，卸载清掉；
 *   - PH-Leak-6 StageDriver：立即探 fetch 的 cancelled 守卫，卸载后不再 setState。
 *
 * 假 DOM 配方与 _domprobe 验证过的一致：react-dom 18 需要 window.HTMLIFrameElement
 * 等空类做 instanceof、document.activeElement、IS_REACT_ACT_ENVIRONMENT。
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

/* ── 最小假 DOM ───────────────────────────────────────────────────────── */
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

/* ── 装载浏览器半 bundle（可注入自定义 kit）───────────────────────────── */
function loadClient(kitOverride, fetchImpl) {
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
    fetchImpl || (() => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, surfaces: [] }) })),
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

/* ── PH-Leak-4：EmbeddedPanel 补 relative + 标记，卸载快照还原 ─────────── */
test('PH-Leak-4 EmbeddedPanel：卸载还原 position 并清掉 dataset 标记（原值为空）', () => {
  const dom = installDom()
  try {
    const panel = makeNode('div', dom.doc)
    panel.style.position = ''
    const internals = loadClient({ ...WINDOW_KIT_MODULE, mainPanel: () => panel })
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement('div', null, 'x'))) })
    assert.equal(panel.style.position, 'relative', 'static 主区应被补成 relative')
    assert.equal(panel.dataset.capyclawPosition, '1', '应打上接管标记')
    const host = panel.childNodes.find((c) => c.getAttribute && c.getAttribute('data-capyclaw-embedded-host') !== null)
    assert.ok(host, 'host 应挂进主区')
    act(() => { root.unmount() })
    assert.equal(panel.style.position, '', '卸载应还原原 position（空）')
    assert.equal(panel.dataset.capyclawPosition, undefined, '卸载应清掉接管标记')
    assert.equal(host.parentNode, null, 'host 应脱挂')
  } finally { dom.restore() }
})

test('PH-Leak-4 EmbeddedPanel：卸载还原非空原 position（快照还原而非清空）', () => {
  const dom = installDom()
  try {
    const panel = makeNode('div', dom.doc)
    panel.style.position = 'absolute'
    const internals = loadClient({ ...WINDOW_KIT_MODULE, mainPanel: () => panel })
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, null)) })
    assert.equal(panel.style.position, 'relative')
    act(() => { root.unmount() })
    assert.equal(panel.style.position, 'absolute', '应还原成原来的 absolute，不是清空')
    assert.equal(panel.dataset.capyclawPosition, undefined)
  } finally { dom.restore() }
})

/* ── PH-Leak-5：PortalWindow 换会话 post 分支的 600ms 兜底 timer 卸载清掉 ─ */
test('PH-Leak-5 PortalWindow：卸载清掉换会话兜底 timer', () => {
  const dom = installDom()
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const setLog = []
  const cleared = new Set()
  globalThis.setTimeout = (fn, ms, ...rest) => { const id = realSet(fn, ms, ...rest); setLog.push({ id, ms }); return id }
  globalThis.clearTimeout = (id) => { cleared.add(id); return realClear(id) }
  try {
    const internals = loadClient()
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    const oneA = { id: 'ppt-workbench', path: '/capyclaw/ppt/s/AAA/', title: 'PPT' }
    act(() => { root.render(React.createElement(internals.PortalWindow, { one: oneA })) })
    const iframe = findTag(container, 'IFRAME')
    assert.ok(iframe, '应渲染 iframe')
    /* 触发 onLoad 置 loadedRef=true（react-dom 把 onLoad 挂成 'load' 监听，
     * 回调是 react-dom 的事件分发器，须给带 target 的原生事件形状）。 */
    const loadEvent = { type: 'load', target: iframe, currentTarget: iframe, srcElement: iframe, preventDefault() {}, stopPropagation() {}, defaultPrevented: false, isDefaultPrevented: () => false, isPropagationStopped: () => false }
    for (const fn of (iframe.listeners.load || [])) fn(loadEvent)
    /* 换同工作台异会话地址 → sessionSwitchPlan 判 post → 起 600ms 兜底 timer。 */
    const oneB = { id: 'ppt-workbench', path: '/capyclaw/ppt/s/BBB/', title: 'PPT' }
    act(() => { root.render(React.createElement(internals.PortalWindow, { one: oneB })) })
    const pending = setLog.filter((t) => t.ms === 600)
    assert.equal(pending.length, 1, '换会话 post 分支应起一个 600ms 兜底 timer')
    assert.ok(iframe._posted && iframe._posted.some((a) => a[0] && a[0].sid === 'BBB'), '应 postMessage 通知换会话 BBB')
    act(() => { root.unmount() })
    assert.ok(cleared.has(pending[0].id), '卸载应清掉兜底 timer（否则卸载后仍可能硬重载已脱挂的 iframe）')
  } finally {
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
    dom.restore()
  }
})

/* ── PH-Leak-6：StageDriver 立即探 fetch 的 cancelled 守卫 ─────────────── */
function sessionCtx(sid) {
  return {
    get(name) {
      if (name === 'uiSession') return { adapter: { current: { getSnapshot: () => sid, subscribe: () => () => {} } } }
      return null
    },
  }
}
function deferredFetch() {
  const calls = []
  const fn = () => {
    let resolve
    const promise = new Promise((r) => { resolve = r })
    const entry = { promise, resolve: (body) => resolve({ ok: true, json: () => Promise.resolve(body) }) }
    calls.push(entry)
    return promise
  }
  fn.calls = calls
  return fn
}
async function flushMicrotasks() { for (let i = 0; i < 8; i++) await Promise.resolve() }

test('PH-Leak-6 StageDriver：卸载后晚到的 /state 不再写 knownSurfaces', async () => {
  const dom = installDom()
  try {
    const fetchMock = deferredFetch()
    const internals = loadClient(null, fetchMock)
    internals.rememberSurfaces([{ id: 'ppt-workbench', title: 'OLD', path: '/old/' }])
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.StageDriver, { ctx: sessionCtx('S1') })) })
    assert.ok(fetchMock.calls.length >= 1, '换会话应立即探一次 /state')
    const probe = fetchMock.calls[0]
    act(() => { root.unmount() })
    /* 卸载之后才解析这一探：cancelled 守卫应挡住 setData / knownSurfaces 写入。 */
    await act(async () => { probe.resolve({ sid: 'S1', surfaces: [{ id: 'ppt-workbench', title: 'NEW', path: '/new/' }] }); await flushMicrotasks() })
    const rows = internals.knownSurfaces()
    assert.equal(rows[0].title, 'OLD', '卸载后晚到的 /state 不应污染 knownSurfaces')
  } finally { dom.restore() }
})

test('PH-Leak-6 StageDriver：未卸载时 /state 正常写入（对照，防守卫过度）', async () => {
  const dom = installDom()
  try {
    const fetchMock = deferredFetch()
    const internals = loadClient(null, fetchMock)
    internals.rememberSurfaces([{ id: 'ppt-workbench', title: 'OLD', path: '/old/' }])
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.StageDriver, { ctx: sessionCtx('S1') })) })
    const probe = fetchMock.calls[0]
    await act(async () => { probe.resolve({ sid: 'S1', surfaces: [{ id: 'ppt-workbench', title: 'NEW', path: '/new/' }] }); await flushMicrotasks() })
    assert.equal(internals.knownSurfaces()[0].title, 'NEW', '活着时这一探应正常写入')
    act(() => { root.unmount() })
  } finally { dom.restore() }
})

/* ── P1：EmbeddedPanel 让位判定降频 + 整页隐藏跳过布局遍历 ─────────────── */
test('P1 EmbeddedPanel：隐藏跳过 getBoundingClientRect，让位时降频，回可见立即补判', () => {
  const dom = installDom()
  /* 捕获 interval 回调以便手动驱动（默认 mock 永不触发）。 */
  const timers = []
  dom.win.setInterval = (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length }
  dom.win.clearInterval = (id) => { if (timers[id - 1]) timers[id - 1].cleared = true }
  const visHandlers = []
  dom.doc.hidden = false
  dom.doc.addEventListener = (t, fn) => { if (t === 'visibilitychange') visHandlers.push(fn) }
  dom.doc.removeEventListener = (t, fn) => { if (t !== 'visibilitychange') return; const i = visHandlers.indexOf(fn); if (i >= 0) visHandlers.splice(i, 1) }
  try {
    /* 一块「别页」大盒子：mainShowingOtherPage 命中它 ⇒ 让位(yielded)。
       每次让位判定读一次 getBoundingClientRect，用计数验证降频/隐藏跳过。 */
    let layoutReads = 0
    const panel = makeNode('div', dom.doc)
    panel.style.position = 'relative'
    const otherPage = makeNode('div', dom.doc)
    otherPage.getBoundingClientRect = () => { layoutReads++; return { width: 1000, height: 772 } }
    otherPage.children = []
    panel.children = [otherPage]
    /* 本用例专测「底座无 visibility」时的原 display 轮询降级路径：剥掉 visibility，
       让 EmbeddedPanel 走 effect1 旧轮询（driver 模式由 test/visibility.test.mjs 覆盖）。 */
    const fallbackKit = { ...WINDOW_KIT_MODULE, mainPanel: () => panel }
    delete fallbackKit.visibility
    const internals = loadClient(fallbackKit)
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement('div', null, 'x'))) })
    assert.equal(layoutReads, 1, '挂载即判一次让位')
    assert.equal(visHandlers.length, 1, '装配注册 visibilitychange 监听')
    const tick = timers.find((t) => t.ms === 200)
    assert.ok(tick, '应有 200ms 让位判定定时器')
    /* 可见 + 已让位：每 2 拍才查一次（4 拍 ⇒ 2 次布局读）。 */
    const before = layoutReads
    act(() => { for (let i = 0; i < 4; i++) tick.fn() })
    assert.equal(layoutReads - before, 2, '让位时降频：4 拍只查 2 次（≈400ms 一次）')
    /* 整页隐藏：拍再多也不读布局。 */
    dom.doc.hidden = true
    const hiddenBefore = layoutReads
    act(() => { for (let i = 0; i < 6; i++) tick.fn() })
    assert.equal(layoutReads, hiddenBefore, '整页隐藏 ⇒ 跳过 getBoundingClientRect 强制布局')
    /* 回到可见：visibilitychange 立即补判一次（不等下一拍）。 */
    dom.doc.hidden = false
    act(() => { visHandlers.forEach((fn) => fn()) })
    assert.equal(layoutReads, hiddenBefore + 1, '回到可见立即补判一次')
    act(() => { root.unmount() })
    assert.ok(timers.every((t) => t.cleared), '卸载清除全部定时器')
    assert.equal(visHandlers.length, 0, '卸载对称移除 visibilitychange 监听')
  } finally { dom.restore() }
})