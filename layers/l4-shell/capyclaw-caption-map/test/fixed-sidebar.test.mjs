/*
 * 侧栏宽度固定（client/client.js 第三条 effect）的最小 DOM 单测。
 *
 * 不跑 dsh 的 React，只验证机械契约：开关属性、镜像变量、CSS 覆盖在场；
 * 外壳重写内联 gtc 时同步镜像且不改写外壳值；折叠/drawer 让位、再展开恢复；
 * config 关闭整条不装；frame 重建接管；卸载摘干净、外壳内联值原样。
 * 假 DOM 只实现真用到的方法，比引 jsdom 轻，也更能说清契约。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = await readFile(join(HERE, '..', 'client', 'client.js'), 'utf8')

const ATTR = 'data-capyclaw-fixed-sidebar'
const VAR_CENTER = '--capyclaw-cm-center'
const VAR_RIGHT = '--capyclaw-cm-right'

/* ── 假 DOM ─────────────────────────────────────────────────────────────── */

class FakeStyle {
  constructor() { this._props = new Map() }
  getPropertyValue(name) { return this._props.get(name) || '' }
  setProperty(name, value) { this._props.set(name, String(value)) }
  removeProperty(name) { this._props.delete(name) }
}

const ROOTS = new Set()

class FakeNode {
  constructor(tag) {
    this.tag = tag
    this.children = []
    this.attrs = new Map()
    this.parentElement = null
    this.style = new FakeStyle()
    this.dataset = {}
    this.textContent = ''
  }
  get isConnected() {
    let node = this
    while (node.parentElement) node = node.parentElement
    return ROOTS.has(node)
  }
  appendChild(child) {
    if (child.parentElement) child.parentElement.removeChild(child)
    this.children.push(child)
    child.parentElement = this
    return child
  }
  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index < 0) throw new Error('NotFoundError: removeChild')
    this.children.splice(index, 1)
    child.parentElement = null
    return child
  }
  remove() { if (this.parentElement) this.parentElement.removeChild(this) }
  setAttribute(name, value) { this.attrs.set(name, value == null ? '' : String(value)) }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null }
  hasAttribute(name) { return this.attrs.has(name) }
  removeAttribute(name) { this.attrs.delete(name) }
  getBoundingClientRect() { return { width: 1280, height: 800, left: 0, top: 0, right: 1280, bottom: 800 } }
  /* 只支持「属性存在」选择器：[data-shell-bottom] / [data-windows-menu]。 */
  querySelectorAll(sel) {
    const m = /^\[([^\]=]+)\]$/.exec(sel)
    if (!m) return []
    const name = m[1]
    const out = []
    const walk = node => { for (const c of node.children) { if (c.attrs.has(name)) out.push(c); walk(c) } }
    walk(this)
    return out
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
}

function makeDocument() {
  const documentElement = new FakeNode('html')
  const head = new FakeNode('head')
  const body = new FakeNode('body')
  documentElement.appendChild(head)
  documentElement.appendChild(body)
  ROOTS.add(documentElement)
  return {
    documentElement,
    head,
    body,
    createElement: tag => new FakeNode(tag),
    querySelector: sel => documentElement.querySelector(sel),
    querySelectorAll: sel => documentElement.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  }
}

let observers = []

class FakeObserver {
  constructor(callback) { this.callback = callback; this.live = true; this.calls = []; observers.push(this) }
  observe(target, options) { this.calls.push({ target, options }) }
  disconnect() { this.live = false }
}

/* ── 装载器 ─────────────────────────────────────────────────────────────── */

function load(opts) {
  observers = []
  const doc = makeDocument()
  const registration = {}
  const win = {
    __ModuleLoader__: { load: entry => { registration.entry = entry } },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  if (opts && opts.config !== undefined) win.__DSH_CAPTION_MAP__ = opts.config
  const sandboxConsole = { warn() {}, info() {}, log() {} }
  const factory = new Function('window', 'document', 'MutationObserver', 'setTimeout', 'clearTimeout', 'console', SOURCE)
  factory(win, doc, FakeObserver, setTimeout, clearTimeout, sandboxConsole)
  assert.equal(registration.entry.id, '@capyclaw/caption-map')
  const module = registration.entry.factory({ async: () => new Promise(() => {}) })
  const ctx = {
    labels: [],
    disposers: [],
    effect(fn, label) {
      ctx.labels.push(label)
      const dispose = fn()
      ctx.disposers.push(dispose)
      return dispose
    },
  }
  return { doc, win, module, ctx }
}

/** 摆好 frame（data-shell-bottom 的直接父级）+ 外壳内联 gtc。 */
function scene(opts) {
  const loaded = load(opts)
  const { doc } = loaded
  const frame = new FakeNode('div')
  const bottom = new FakeNode('div')
  bottom.setAttribute('data-shell-bottom', '')
  frame.appendChild(bottom)
  frame.style.gridTemplateColumns = '280px minmax(0px, 1fr) minmax(0px, 0px)'
  doc.body.appendChild(frame)
  return { ...loaded, frame, bottom }
}

const fireBody = doc => { for (const o of observers) if (o.live && o.calls.some(c => c.target === doc.body)) o.callback([]) }
const fireFrame = frame => { for (const o of observers) if (o.live && o.calls.some(c => c.target === frame)) o.callback([]) }
const fixedCss = doc => doc.head.children.map(n => n.textContent).find(t => t.includes(ATTR)) || ''
const disposeAll = ctx => { for (const d of ctx.disposers) d() }

/* ── 用例 ───────────────────────────────────────────────────────────────── */

test('默认开启：开关属性 + 镜像变量 + 420 覆盖与藏手柄 CSS 在场', () => {
  const { doc, module, ctx, frame } = scene()
  module.apply(ctx)
  assert.ok(ctx.labels.includes('caption-map: fixed sidebar'))
  assert.equal(doc.documentElement.hasAttribute(ATTR), true)
  assert.equal(frame.style.getPropertyValue(VAR_CENTER), 'minmax(0px, 1fr)')
  assert.equal(frame.style.getPropertyValue(VAR_RIGHT), 'minmax(0px, 0px)')
  /* 外壳内联值一个字不改（React 仍拥有它）。 */
  assert.equal(frame.style.gridTemplateColumns, '280px minmax(0px, 1fr) minmax(0px, 0px)')
  const css = fixedCss(doc)
  assert.ok(css.includes('grid-template-columns:420px'), '首轨锁 420')
  assert.ok(css.includes('div[data-side="sidebar"]{display:none!important'), '藏拖拽手柄')
  assert.ok(css.includes('sidebarCol'), '侧栏根节点撑满列宽')
  assert.ok(css.includes('[data-slot="sidebar"] > *{width:100%!important'), '新壳 display:contents 插槽 host 下的 occupant 也撑满')
  assert.ok(css.includes('--dsh-windows-sidebar-width:420px!important'), '标题栏几何变量同步')
  disposeAll(ctx)
})

test('外壳重写 gtc：observer 同步镜像新轨道，不改写外壳值', () => {
  const { doc, module, ctx, frame } = scene()
  module.apply(ctx)
  frame.style.gridTemplateColumns = '300px minmax(400px, 1fr) minmax(0px, 520px)'
  fireFrame(frame)
  assert.equal(frame.style.getPropertyValue(VAR_CENTER), 'minmax(400px, 1fr)')
  assert.equal(frame.style.getPropertyValue(VAR_RIGHT), 'minmax(0px, 520px)')
  assert.equal(frame.style.gridTemplateColumns, '300px minmax(400px, 1fr) minmax(0px, 520px)')
  /* 再跑一拍：等值守卫收敛，变量稳定。 */
  fireFrame(frame)
  assert.equal(frame.style.getPropertyValue(VAR_CENTER), 'minmax(400px, 1fr)')
  disposeAll(ctx)
})

test('折叠让位：摘开关清变量；再展开自动恢复', () => {
  const { doc, module, ctx, frame } = scene()
  module.apply(ctx)
  frame.setAttribute('data-sidebar-collapsed', 'true')
  fireFrame(frame)
  assert.equal(doc.documentElement.hasAttribute(ATTR), false)
  assert.equal(frame.style.getPropertyValue(VAR_CENTER), '')
  assert.equal(frame.style.getPropertyValue(VAR_RIGHT), '')
  frame.removeAttribute('data-sidebar-collapsed')
  fireFrame(frame)
  assert.equal(doc.documentElement.hasAttribute(ATTR), true)
  assert.equal(frame.style.getPropertyValue(VAR_CENTER), 'minmax(0px, 1fr)')
  disposeAll(ctx)
})

test('drawer（侧栏浮层）让位', () => {
  const { doc, module, ctx, frame } = scene()
  module.apply(ctx)
  frame.setAttribute('data-sidebar-drawer', 'true')
  fireFrame(frame)
  assert.equal(doc.documentElement.hasAttribute(ATTR), false)
  disposeAll(ctx)
})

test('config fixedSidebarWidth=false：整条 effect 不装', () => {
  const { doc, module, ctx, frame } = scene({ config: { fixedSidebarWidth: false } })
  module.apply(ctx)
  assert.equal(doc.documentElement.hasAttribute(ATTR), false)
  assert.equal(fixedCss(doc), '')
  assert.equal(frame.style.getPropertyValue(VAR_CENTER), '')
  disposeAll(ctx)
  assert.equal(doc.documentElement.hasAttribute(ATTR), false)
})

test('frame 重建：新 frame 接管，旧 frame 变量清掉', () => {
  const { doc, module, ctx, frame } = scene()
  module.apply(ctx)
  doc.body.removeChild(frame)
  const frame2 = new FakeNode('div')
  const bottom2 = new FakeNode('div')
  bottom2.setAttribute('data-shell-bottom', '')
  frame2.appendChild(bottom2)
  frame2.style.gridTemplateColumns = '280px minmax(0px, 1fr) minmax(0px, 300px)'
  doc.body.appendChild(frame2)
  fireBody(doc)
  assert.equal(doc.documentElement.hasAttribute(ATTR), true)
  assert.equal(frame2.style.getPropertyValue(VAR_RIGHT), 'minmax(0px, 300px)')
  assert.equal(frame.style.getPropertyValue(VAR_CENTER), '')
  disposeAll(ctx)
})

test('卸载还原：摘属性/变量/样式表，外壳内联值原样', () => {
  const { doc, module, ctx, frame } = scene()
  module.apply(ctx)
  disposeAll(ctx)
  assert.equal(doc.documentElement.hasAttribute(ATTR), false)
  assert.equal(frame.style.getPropertyValue(VAR_CENTER), '')
  assert.equal(frame.style.getPropertyValue(VAR_RIGHT), '')
  assert.equal(fixedCss(doc), '')
  assert.equal(frame.style.gridTemplateColumns, '280px minmax(0px, 1fr) minmax(0px, 0px)')
  assert.ok(observers.every(o => !o.live), 'observer 全部断开')
})
