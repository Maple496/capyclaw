/**
 * React effect 卸载对称性回归（portal-hud）。
 *
 * 用最小假 DOM + react-dom/client.createRoot + React.act 真跑 effect，钉住三处
 * 「装载时改了东西、卸载必须还回去」的修复：
 *   - PH-Leak-4 EmbeddedPanel：补 position:relative + dataset 标记，卸载快照还原；
 *   - PH-Leak-5 PortalWindow：同工作台换会话只发就地协议，不重挂 iframe、不设兜底 timer；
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
import { SESSION_MESSAGE } from '../../../l0-foundation/capyclaw-foundation/abi/visibility.mjs'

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

/* 舞台容器桩：宿主只挂在主区容器 [class*="_mainPanel"] 下；[data-global-panel] 是可开关的显式让位信号。 */
function installStage(dom) {
  const frame = makeNode('div', dom.doc)
  frame.style.position = ''
  frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 })
  dom.doc.body.appendChild(frame)
  const state = { frame, frameVisible: true, globalPanel: false, panelReads: 0 }
  dom.doc.querySelector = (selector) => {
    if (selector.indexOf('_mainPanel') >= 0) return state.frameVisible ? state.frame : null
    if (selector === '[data-global-panel]') {
      state.panelReads++
      return state.globalPanel ? { nodeType: 1 } : null
    }
    return null
  }
  dom.doc.querySelectorAll = (selector) => {
    const one = dom.doc.querySelector(selector)
    return one ? [one] : []
  }
  return state
}

/* ── PH-Leak-4：EmbeddedPanel 补 relative + 标记，卸载快照还原 ─────────── */
function findStageLayer(dom) {
  return dom.doc.body.childNodes.find((c) => c.getAttribute && c.getAttribute('data-capyclaw-stage-layer') !== null) || null
}
function findHostNode(dom) {
  const layer = findStageLayer(dom)
  return layer ? (layer.childNodes.find((c) => c.getAttribute && c.getAttribute('data-capyclaw-embedded-host') !== null) || null) : null
}

/* 2026-12-16 方案 B：舞台宿主住 CapyClaw 自有的舞台层（body 下 fixed 0×0、不拦截指针），
   不再 appendChild 进 DSH 的主区容器、也不改它的任何样式 —— DSH 切会话重建主区子树
   碰不到宿主，iframe 不再因换父节点而整页重载。 */
test('PH-Leak-4 EmbeddedPanel：宿主挂进 CapyClaw 舞台层，DSH 主区样式零改动；卸载脱挂', () => {
  const dom = installDom()
  try {
    const stage = installStage(dom)
    const frame = stage.frame
    const internals = loadClient()
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement('div', null, 'x'))) })
    assert.equal(frame.style.position, '', '主区是 DSH 的节点：不改它的 position')
    assert.equal(frame.dataset.capyclawPosition, undefined, '不在 DSH 节点上留接管标记')
    assert.equal(frame.childNodes.length, 0, '宿主不再 appendChild 进 DSH 主区')
    const layer = findStageLayer(dom)
    assert.ok(layer, '应有 CapyClaw 自有舞台层')
    assert.equal(layer.parentNode, dom.doc.body, '舞台层直接挂 body（视口坐标系）')
    assert.equal(layer.style.position, 'fixed')
    assert.equal(layer.style.pointerEvents, 'none', '舞台层自身不拦截指针')
    const host = findHostNode(dom)
    assert.ok(host, 'host 应挂在舞台层下')
    assert.equal(host.style.position, 'fixed')
    assert.equal(host.style.pointerEvents, 'auto', '舞台节点自己接指针')
    assert.equal(host.style.left, '576px', '量不到聊天列：左边界取主区 45%（1280×0.45）')
    assert.equal(host.style.top, '0px')
    assert.equal(host.style.width, '704px', '宽 = 主区右缘 − 左边界')
    assert.equal(host.style.height, '800px', '高 = 主区下缘 − 上边界')
    act(() => { root.unmount() })
    assert.equal(host.parentNode, null, 'host 应脱挂')
  } finally { dom.restore() }
})

test('PH-Leak-4b EmbeddedPanel：主区原本是什么 position 就是什么，装卸前后都不碰', () => {
  const dom = installDom()
  try {
    const stage = installStage(dom)
    const frame = stage.frame
    frame.style.position = 'absolute'
    const internals = loadClient()
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, null)) })
    assert.equal(frame.style.position, 'absolute', '装载不改写')
    act(() => { root.unmount() })
    assert.equal(frame.style.position, 'absolute', '卸载也无须还原：从未改过')
    assert.equal(frame.dataset.capyclawPosition, undefined)
  } finally { dom.restore() }
})

/* ── PH-Leak-5：PortalWindow 同工作台换会话只走就地协议，不重载 iframe、不设兜底 timer ─ */
test('PH-Leak-5 PortalWindow：同工作台换会话发协议，不重挂 iframe、不设超时重载 timer', () => {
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
    /* 换同工作台异会话地址 → sessionSwitchPlan 判 post → 起兜底 timer。 */
    const oneB = { id: 'ppt-workbench', path: '/capyclaw/ppt/s/BBB/', title: 'PPT' }
    act(() => { root.render(React.createElement(internals.PortalWindow, { one: oneB })) })
    assert.equal(findTag(container, 'IFRAME'), iframe, '同工作台换会话不得重挂 iframe')
    assert.ok(String(iframe.getAttribute('src')).indexOf('/capyclaw/ppt/s/AAA/') >= 0, 'iframe src 保持原地址，不整页重载')
    assert.equal(setLog.length, 0, '不再设任何 session-ack 超时重载 timer')
    assert.ok(iframe._posted && iframe._posted.some((a) => a[0] && a[0].type === SESSION_MESSAGE && a[0].sid === 'BBB'),
      '应 postMessage 通知换会话 BBB（消息类型与 foundation abi 一致）')
    act(() => { root.unmount() })
    assert.equal(setLog.length, 0, '没有待清的超时重载 timer')
  } finally {
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
    dom.restore()
  }
})

/* ── 首开表面：单一会话 id 取法，首帧地址即最终地址，不二次 setFrameSrc ──────── */
test('首开表面：DOM 已有会话时一次装载就带 /s/<sid>/，不发生二次 iframe src 设置', () => {
  const dom = installDom()
  try {
    const session = sessionNodeStub(dom)
    session.sid = 'S-first'
    const internals = loadClient()
    internals.rememberSurfaces([{ id: 'app-store-workbench', title: '应用商店', path: '/capyclaw/store/', idleDefault: true, hasContent: true }])
    /* hudSid 还没同步（StageDriver 未挂）：openSurfaceWindow 必须从同一当前会话取法拿到 DOM sid。 */
    act(() => { internals.openSurfaceWindow({ id: 'app-store-workbench' }) })
    const box = internals.store.get().panels['app-store-workbench']
    assert.ok(box, '表面窗应开出')
    assert.equal(box.meta.sessionId, 'S-first', '账本里记的是当前会话')
    assert.equal(box.meta.url, '/capyclaw/store/s/S-first/', '首开地址就是最终会话地址')

    /* 记录 iframe 每次 src 写入：首挂一次，值就是带会话段的最终地址。 */
    const srcWrites = []
    const origCreate = dom.doc.createElement
    dom.doc.createElement = (tag) => {
      const node = origCreate(tag)
      if (String(tag).toLowerCase() === 'iframe') {
        const origSet = node.setAttribute
        node.setAttribute = function (k, v) {
          if (k === 'src') srcWrites.push(String(v))
          return origSet.call(this, k, v)
        }
        let value = ''
        Object.defineProperty(node, 'src', {
          configurable: true,
          get() { return value },
          set(next) { value = String(next); srcWrites.push(value) },
        })
      }
      return node
    }
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.PortalWindow, { one: box.meta })) })
    const iframe = findTag(container, 'IFRAME')
    assert.ok(iframe, '应渲染 iframe')
    assert.equal(srcWrites.length, 1, '首开只设置一次 iframe src')
    assert.equal(srcWrites[0], 'http://x/capyclaw/store/s/S-first/', '首次装载地址就带当前会话段')
    assert.equal(iframe.getAttribute('src'), 'http://x/capyclaw/store/s/S-first/')
    act(() => { root.unmount() })
  } finally { dom.restore() }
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
  const fn = (url) => {
    let resolve
    const promise = new Promise((r) => { resolve = r })
    const entry = { url: String(url || ''), promise, resolve: (body) => resolve({ ok: true, json: () => Promise.resolve(body) }) }
    calls.push(entry)
    return promise
  }
  fn.calls = calls
  return fn
}
async function flushMicrotasks() { for (let i = 0; i < 8; i++) await Promise.resolve() }

/* ── 2026-12-17 useActiveSession：MutationObserver 让主区与聊天同拍切换 ──────────
 * 500ms 轮询之外，DSH 换会话替换正文根节点的那一拍就该跑一次 tick（实测主区比左列
 * 晚 0.2–0.5s）。这里用 MutationObserver 桩：observe 记下目标，手动触发回调模拟 DOM 变更。 */
function installMutationObserverStub() {
  const instances = []
  class MutationObserverStub {
    constructor(callback) { this.callback = callback; this.observed = null; this.disconnected = false; instances.push(this) }
    observe(target, options) { this.observed = { target, options } }
    disconnect() { this.disconnected = true }
    trigger() { this.callback([]) }
  }
  const prev = globalThis.MutationObserver
  globalThis.MutationObserver = MutationObserverStub
  return { instances, restore() { globalThis.MutationObserver = prev } }
}

/** 让 document.querySelector 对正文会话节点给出当前 sid（其余选择器仍返回 null）。 */
function sessionNodeStub(dom) {
  const state = { sid: '' }
  const prev = dom.doc.querySelector
  dom.doc.querySelector = (selector) => (selector === '[data-conversation-content]' ? { getAttribute: () => state.sid } : prev(selector))
  return state
}

test('useActiveSession：有 MutationObserver 时订阅 body，DOM 变更那一拍就 tick；卸载 disconnect', () => {
  const dom = installDom()
  const mo = installMutationObserverStub()
  try {
    const session = sessionNodeStub(dom)
    session.sid = 'S-old'
    const internals = loadClient()
    const seen = []
    function Probe(props) {
      seen.push(internals.useActiveSession(props.ctx))
      return null
    }
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(Probe, { ctx: {} })) })
    assert.equal(seen.at(-1), 'S-old', '挂载时同步 tick 一次拿到当前 sid')
    assert.equal(mo.instances.length, 1, '应创建一个 MutationObserver')
    const observer = mo.instances[0]
    assert.equal(observer.observed.target, dom.doc.body, '观察 body')
    assert.deepEqual(observer.observed.options, { childList: true, subtree: true })

    /* 宿主换会话：正文根节点被替换（桩里只改 sid，不发 tick），观察者回调应补一拍 tick。
     * 轮询在桩里返回 0（不装定时器），所以 sid 变化只能经 MutationObserver 路径被看见。 */
    session.sid = 'S-new'
    assert.equal(globalThis.window.__CAPYCLAW_SID, 'S-old', '对照：没有 DOM 变更通知时仍是旧 sid')
    act(() => { observer.trigger() })
    assert.equal(globalThis.window.__CAPYCLAW_SID, 'S-new', 'DOM 变更回调应立刻 tick 并看到新 sid')
    assert.equal(seen.at(-1), 'S-new', 'Hook 返回值随重渲染更新')

    act(() => { root.unmount() })
    assert.equal(observer.disconnected, true, '卸载时 disconnect')
  } finally { mo.restore(); dom.restore() }
})

test('useActiveSession：没有 MutationObserver（测试桩/老宿主）时保持纯轮询，不抛错', () => {
  const dom = installDom()
  try {
    const session = sessionNodeStub(dom)
    session.sid = 'S-plain'
    const prev = globalThis.MutationObserver
    globalThis.MutationObserver = undefined
    try {
      const internals = loadClient()
      const seen = []
      function Probe(props) { seen.push(internals.useActiveSession(props.ctx)); return null }
      const container = dom.doc.createElement('div')
      dom.doc.body.appendChild(container)
      const root = createRoot(container)
      act(() => { root.render(React.createElement(Probe, { ctx: {} })) })
      assert.equal(seen.at(-1), 'S-plain')
      act(() => { root.unmount() })
    } finally { globalThis.MutationObserver = prev }
  } finally { dom.restore() }
})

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

const RELOAD_PPT = { id: 'ppt-workbench', slug: 'ppt', title: 'PPT 工作台', path: '/capyclaw/ppt/', hasContent: false }
const RELOAD_BROWSER = { id: 'browser-workbench', slug: 'browser', title: '浏览器工作台', path: '/capyclaw/browser/', hasContent: true }
const RELOAD_SSH = { id: 'ssh-workbench', slug: 'ssh', title: 'SSH 远程连接', path: '/capyclaw/ssh/', hasContent: false }
const RELOAD_STORE = { id: 'app-store-workbench', slug: 'app-store', title: '应用商店', path: '/capyclaw/store/', idleDefault: true, hasContent: true }
function persistedStoreWindow(row, sid) {
  return {
    panels: {
      [row.id]: { x: 708, y: 52, w: 560, h: 420, meta: { id: row.id, kind: 'surface', baseId: row.id, sessionId: sid, title: row.title, url: `/capyclaw/store/s/${sid}/`, path: row.path } },
    },
    order: [row.id],
  }
}

test('重载恢复：会话有锁定模式就摆该工作台（无文档也显示），不保留上一页的应用商店', async () => {
  const dom = installDom()
  try {
    const fetchMock = deferredFetch()
    const internals = loadClient(null, fetchMock)
    internals.store.set(persistedStoreWindow(RELOAD_STORE, 'S-prev'))
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.StageDriver, { ctx: sessionCtx('S-lock') })) })
    await act(async () => {
      fetchMock.calls[0].resolve({ ok: true, sid: 'S-lock', mode: 'ppt', surfaces: [RELOAD_STORE, RELOAD_PPT] })
      await flushMicrotasks()
    })
    const state = internals.store.get()
    assert.deepEqual(state.order, ['ppt-workbench'], '锁定 ppt 优先于商店占位，hasContent:false 不拦默认主窗')
    assert.equal(state.panels['ppt-workbench'].meta.sessionId, 'S-lock', '工作台直接指向当前会话')
    assert.equal(state.panels['ppt-workbench'].meta.url, '/capyclaw/ppt/s/S-lock/', '地址按当前会话生成')
    act(() => { root.unmount() })
  } finally { dom.restore() }
})

test('重载恢复：锁定模式的工作台路由晚到时不烧自动摆窗机会，探到后仍摆它', async () => {
  const dom = installDom()
  try {
    const fetchMock = deferredFetch()
    const internals = loadClient(null, fetchMock)
    internals.store.set(persistedStoreWindow(RELOAD_STORE, 'S-prev'))
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.StageDriver, { ctx: sessionCtx('S-lock') })) })
    await act(async () => {
      fetchMock.calls[0].resolve({ ok: true, sid: 'S-lock', mode: 'browser', surfaces: [RELOAD_STORE, RELOAD_PPT] })
      await flushMicrotasks()
    })
    assert.deepEqual(internals.store.get().order, [], '锁定的浏览器工作台暂未探通：先收掉上一页商店，不摆错窗')
    await act(async () => {
      fetchMock.calls[1].resolve({ ok: true, sid: 'S-lock', mode: 'browser', surfaces: [RELOAD_STORE, RELOAD_PPT, RELOAD_BROWSER] })
      await flushMicrotasks()
    })
    assert.deepEqual(internals.store.get().order, ['browser-workbench'], '路由探到后自动摆出锁定工作台')
    act(() => { root.unmount() })
  } finally { dom.restore() }
})

test('重载恢复：会话没有锁定模式时只摆应用商店，不恢复上一页的其他工作台', async () => {
  const dom = installDom()
  try {
    const fetchMock = deferredFetch()
    const internals = loadClient(null, fetchMock)
    internals.store.set(persistedStoreWindow(RELOAD_PPT, 'S-prev'))
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.StageDriver, { ctx: sessionCtx('S-new') })) })
    await act(async () => {
      fetchMock.calls[0].resolve({ ok: true, sid: 'S-new', mode: '', surfaces: [RELOAD_PPT, RELOAD_STORE] })
      await flushMicrotasks()
    })
    const state = internals.store.get()
    assert.deepEqual(state.order, ['app-store-workbench'], '无锁定模式默认只显示应用商店')
    assert.equal(state.panels['app-store-workbench'].meta.sessionId, 'S-new', '商店占位指向当前会话')
    act(() => { root.unmount() })
  } finally { dom.restore() }
})

test('启动竞态：先收到 no-sid 响应（含应用商店）不得摆商店；DOM 锁定 ssh 后只摆 ssh 工作台', async () => {
  const dom = installDom()
  const mo = installMutationObserverStub()
  try {
    const session = sessionNodeStub(dom)
    session.sid = ''
    const fetchMock = deferredFetch()
    const internals = loadClient(null, fetchMock)
    /* 早期会话服务也还没给出会话：与真实启动一致，sid 只能等 DOM 晚到。 */
    const noSessionCtx = {
      get(name) {
        if (name === 'uiSession') return { adapter: { current: { getSnapshot: () => '' } } }
        return null
      },
    }
    const orders = []
    const realSet = internals.store.set
    internals.store.set = function (next) {
      orders.push(((next && next.order) || []).slice())
      return realSet(next)
    }
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.StageDriver, { ctx: noSessionCtx })) })
    assert.equal(fetchMock.calls.length, 1, '启动早期只有轮询这一拍在探 /state')
    assert.equal(fetchMock.calls[0].url, '/__portal_hud__/state', '会话未定：首拍不带 sid（宿主会回 no-sid 清单）')

    /* 宿主对 no-sid 请求回全局列表：sid:''、mode:''、含 idleDefault 的应用商店（真实故障的响应形状）。 */
    await act(async () => {
      fetchMock.calls[0].resolve({ ok: true, sid: '', mode: '', surfaces: [RELOAD_STORE, RELOAD_SSH] })
      await flushMicrotasks()
    })
    assert.deepEqual(internals.store.get().order, [], 'no-sid 响应不得自动打开应用商店或任何窗')
    assert.equal(orders.length, 0, 'no-sid 响应期间不得发生任何开窗 / 改账本')
    assert.equal(internals.knownView().kind, 'empty', 'no-sid 响应不得被写成某个会话的合法视图')

    /* 随后正文节点挂出会话且该会话锁定 ssh：useActiveSession 经 MutationObserver 同拍认领。 */
    act(() => {
      session.sid = 'S-lock'
      mo.instances[0].trigger()
    })
    assert.equal(fetchMock.calls.length, 2, 'sid 一出现立即探该会话的 /state')
    assert.ok(fetchMock.calls[1].url.indexOf('/__portal_hud__/state?sid=S-lock') === 0, '立即探带当前请求 sid')
    assert.deepEqual(internals.store.get().order, [], '合法视图未回前仍不拿 no-sid 清单摆商店')

    await act(async () => {
      fetchMock.calls[1].resolve({ ok: true, sid: 'S-lock', mode: 'ssh', surfaces: [RELOAD_STORE, RELOAD_SSH] })
      await flushMicrotasks()
    })
    const state = internals.store.get()
    assert.deepEqual(state.order, ['ssh-workbench'], '最终只摆会话锁定的 ssh 工作台')
    assert.equal(state.panels['ssh-workbench'].meta.sessionId, 'S-lock')
    assert.equal(state.panels['ssh-workbench'].meta.url, '/capyclaw/ssh/s/S-lock/')
    assert.ok(orders.length >= 1, '合法响应后确实摆了锁定工作台')
    assert.ok(orders.every((order) => order.indexOf('app-store-workbench') < 0),
      '中间任何一次账本变化都没有出现应用商店（不是先摆商店再被覆盖）')
    act(() => { root.unmount() })
  } finally { mo.restore(); dom.restore() }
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
    /* 显式信号：全局面板打开 ⇒ 让位(yielded)。按 '[data-global-panel]' 的 querySelector
       调用计数验证降频 / 隐藏跳过。 */
    const stage = installStage(dom)
    stage.globalPanel = true
    /* 本用例专测「底座无 visibility」时的原 display 轮询降级路径：剥掉 visibility，
       让 EmbeddedPanel 走 effect1 旧轮询（driver 模式由 test/visibility.test.mjs 覆盖）。 */
    const fallbackKit = { ...WINDOW_KIT_MODULE }
    delete fallbackKit.visibility
    const internals = loadClient(fallbackKit)
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement('div', null, 'x'))) })
    assert.equal(stage.panelReads, 1, '挂载即判一次让位')
    assert.equal(visHandlers.length, 1, '装配注册 visibilitychange 监听')
    const tick = timers.find((t) => t.ms === 200)
    assert.ok(tick, '应有 200ms 让位判定定时器')
    /* 可见 + 已让位：每 2 拍才查一次（4 拍 ⇒ 2 次信号读）。 */
    const before = stage.panelReads
    act(() => { for (let i = 0; i < 4; i++) tick.fn() })
    assert.equal(stage.panelReads - before, 2, '让位时降频：4 拍只查 2 次（≈400ms 一次）')
    /* 整页隐藏：拍再多也不读信号。 */
    dom.doc.hidden = true
    const hiddenBefore = stage.panelReads
    act(() => { for (let i = 0; i < 6; i++) tick.fn() })
    assert.equal(stage.panelReads, hiddenBefore, '整页隐藏 ⇒ 跳过信号判读')
    /* 回到可见：visibilitychange 立即补判一次（不等下一拍）。 */
    dom.doc.hidden = false
    act(() => { visHandlers.forEach((fn) => fn()) })
    assert.equal(stage.panelReads, hiddenBefore + 1, '回到可见立即补判一次')
    act(() => { root.unmount() })
    assert.ok(timers.every((t) => t.cleared), '卸载清除全部定时器')
    assert.equal(visHandlers.length, 0, '卸载对称移除 visibilitychange 监听')
  } finally { dom.restore() }
})

/* ── 舞台宿主不搬家：量不到主区时原地不动；容器换掉只对齐几何 ───────────── */
test('stageRegion 瞬时为 null 不搬家：宿主原地留在舞台层，不 removeChild', () => {
  const dom = installDom()
  const timers = []
  dom.win.setInterval = (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length }
  dom.win.clearInterval = (id) => { if (timers[id - 1]) timers[id - 1].cleared = true }
  try {
    const stage = installStage(dom)
    const fallbackKit = { ...WINDOW_KIT_MODULE }
    delete fallbackKit.visibility
    const internals = loadClient(fallbackKit)
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    const removed = []
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement('div', null, 'x'))) })
    const layer = findStageLayer(dom)
    const host = findHostNode(dom)
    assert.ok(layer && host, '宿主应挂在舞台层下')
    const realRemove = layer.removeChild.bind(layer)
    layer.removeChild = (child) => { removed.push(child); return realRemove(child) }
    const tick = timers.find((t) => t.ms === 500)
    assert.ok(tick, '应有 500ms 兜底对齐轮询')
    const before = layer.childNodes.slice()
    stage.frameVisible = false
    act(() => { for (let i = 0; i < 5; i++) tick.fn() })
    assert.equal(host.parentNode, layer, 'stageRegion 瞬时为 null 时宿主原地不动')
    assert.deepEqual(layer.childNodes, before, '舞台层子节点不变')
    assert.equal(removed.length, 0, '不得 removeChild 摘宿主')
    stage.frameVisible = true
    act(() => { tick.fn() })
    assert.equal(host.parentNode, layer, '主区回来后仍在同一舞台层下')
    assert.equal(removed.length, 0, '在位时同步边界不搬家')
    act(() => { root.unmount() })
  } finally { dom.restore() }
})

test('主区容器被整块换掉：宿主仍在舞台层原地不动，只把几何对齐到新容器', () => {
  const dom = installDom()
  const timers = []
  dom.win.setInterval = (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length }
  dom.win.clearInterval = (id) => { if (timers[id - 1]) timers[id - 1].cleared = true }
  try {
    const stage = installStage(dom)
    const fallbackKit = { ...WINDOW_KIT_MODULE }
    delete fallbackKit.visibility
    const internals = loadClient(fallbackKit)
    const container = dom.doc.createElement('div')
    dom.doc.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(React.createElement(internals.EmbeddedPanel, null, React.createElement('div', null, 'x'))) })
    const layer = findStageLayer(dom)
    const host = findHostNode(dom)
    assert.ok(layer && host, '宿主应挂在舞台层下')
    assert.equal(host.style.left, '576px')
    const oldFrame = stage.frame
    const newFrame = makeNode('div', dom.doc)
    newFrame.style.position = ''
    newFrame.getBoundingClientRect = () => ({ left: 200, top: 0, width: 1000, height: 800, right: 1200, bottom: 800 })
    dom.doc.body.appendChild(newFrame)
    dom.doc.body.removeChild(oldFrame)
    assert.equal(host.isConnected, true, '主区容器脱离文档不影响宿主（它不挂在 DSH 节点下）')
    assert.equal(host.style.left, '576px', '还没重新量：位置暂不动（不是搬家）')
    stage.frame = newFrame
    const tick = timers.find((t) => t.ms === 500)
    act(() => { tick.fn() })
    assert.equal(host.parentNode, layer, '宿主仍在舞台层：同一个节点，没有摘下来重挂')
    assert.equal(host.style.left, '650px', '左边界对齐到新主区的 45%（200 + 1000×0.45）')
    assert.equal(host.style.width, '550px', '宽 = 新主区右缘 1200 − 650')
    assert.equal(newFrame.childNodes.includes(host), false, '宿主不进 DSH 主区')
    assert.equal(oldFrame.childNodes.includes(host), false)
    act(() => { root.unmount() })
  } finally { dom.restore() }
})
