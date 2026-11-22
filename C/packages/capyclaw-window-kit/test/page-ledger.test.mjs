/**
 * 页面账本（页面改动契约）的底座测试。
 *
 * 契约在这里定义、在这里验收：客户端插件改页面必须走 `WINDOW_KIT.effect(ctx, label, mount)`
 * 包一层，装填里的每个「动页面」动作都登记到账本（own/adopt/put/attr/style/on/global/timer/wrap），
 * 卸载 = 自定义收尾（mount 的返回值）→ 账本倒序回滚。于是「取消插件」和「启用插件」一样是
 * 即时的，不需要重启刷新 —— 这正是 caption-map 与 chat-dock 曾经行为不一致的根因。
 *
 * 这套测试自带最小 DOM，不依赖 chat-dock 的宿主；任何消费者（portal-hud 等）都可照此验收。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'client', 'client.js')

/* ── 最小 DOM：只实现账本用到的面（属性、内联样式、插入/移除、contains） ── */

class FakeStyle {
  constructor() { this.props = new Map() }

  setProperty(name, value, priority) { this.props.set(String(name), [String(value), String(priority || '')]) }

  removeProperty(name) { this.props.delete(String(name)) }

  getPropertyValue(name) { const hit = this.props.get(String(name)); return hit ? hit[0] : '' }

  get cssText() {
    return Array.from(this.props, ([name, hit]) => `${name}: ${hit[0]}${hit[1] ? ` !${hit[1]}` : ''}`).join('; ')
  }

  set cssText(text) {
    this.props.clear()
    String(text || '').split(';').forEach((part) => {
      const colon = part.indexOf(':')
      if (colon < 0) return
      const name = part.slice(0, colon).trim()
      if (name) this.props.set(name, [part.slice(colon + 1).trim(), ''])
    })
  }
}

let nodeSeq = 0

class FakeNode {
  constructor(tag) {
    this.nodeId = ++nodeSeq
    this.tagName = String(tag || 'div').toUpperCase()
    this.children = []
    this.parentElement = null
    this.style = new FakeStyle()
    this.attrs = Object.create(null)
    this.textContent = ''
    this.id = ''
  }

  get nextSibling() {
    if (!this.parentElement) return null
    const siblings = this.parentElement.children
    return siblings[siblings.indexOf(this) + 1] || null
  }

  appendChild(node) { return this.insertBefore(node, null) }

  insertBefore(node, ref) {
    if (node.parentElement) node.parentElement.removeChild(node)
    const at = ref ? this.children.indexOf(ref) : -1
    if (at < 0) this.children.push(node)
    else this.children.splice(at, 0, node)
    node.parentElement = this
    return node
  }

  removeChild(node) {
    const at = this.children.indexOf(node)
    if (at < 0) throw new Error('removeChild: 不是本节点的孩子')
    this.children.splice(at, 1)
    node.parentElement = null
    return node
  }

  contains(node) {
    for (let cur = node; cur; cur = cur.parentElement) if (cur === this) return true
    return false
  }

  setAttribute(name, value) { this.attrs[name] = String(value) }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) }
  removeAttribute(name) { delete this.attrs[name] }
}

function findById(head, id) {
  const walk = (node) => {
    if (node.id === id) return node
    for (const child of node.children) {
      const hit = walk(child)
      if (hit) return hit
    }
    return null
  }
  return walk(head)
}

function makeDocument() {
  const head = new FakeNode('head')
  const body = new FakeNode('body')
  return {
    head,
    body,
    createElement: (tag) => new FakeNode(tag),
    getElementById: (id) => findById(head, id),
  }
}

function makeWindow(doc) {
  const timers = new Map()
  let timerSeq = 0
  return {
    document: doc,
    timers,
    setTimeout(fn, ms) {
      const id = ++timerSeq
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    listeners: new Map(),
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    },
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || []
      const at = list.indexOf(fn)
      if (at >= 0) list.splice(at, 1)
    },
  }
}

/* 装载 window-kit：故意把「壳 window」传给 new Function，复现 DSH 模块壳的装载形态，
 * 逼账本自己去认真宿主（不认壳，就会像以前那样把全局名写到壳上）。 */
function boot() {
  const doc = makeDocument()
  const win = makeWindow(doc)
  let captured = null
  const loader = { load(entry) { captured = entry } }
  const src = fs.readFileSync(CLIENT, 'utf8')
  const shell = { __ModuleLoader__: loader }
  // eslint-disable-next-line no-new-func
  new Function('window', src)(shell)
  assert.ok(captured && captured.id === '@capyclaw/window-kit', 'window-kit 应经 __ModuleLoader__.load 注册')

  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = win
  globalThis.document = doc
  try {
    const kit = captured.factory(() => { throw new Error('window-kit 不应有依赖') })
    return { kit, doc, win, shell, restoreGlobals() { globalThis.window = prevWindow; globalThis.document = prevDocument } }
  } catch (error) {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    throw error
  }
}

function withKit(fn) {
  const b = boot()
  try { return fn(b) } finally { b.restoreGlobals() }
}

/* ── 用例 ─────────────────────────────────────────────────────────── */

test('adopt：搬进新容器，undo 搬回原位且兄弟顺序不变', () => withKit(({ kit, doc }) => {
  const parent = doc.createElement('div')
  const first = doc.createElement('div')
  const panel = doc.createElement('div')
  const last = doc.createElement('div')
  parent.appendChild(first)
  parent.appendChild(panel)
  parent.appendChild(last)

  const book = kit.page()
  const slot = doc.createElement('div')
  book.own(slot)
  parent.appendChild(slot)
  book.adopt(panel, slot)
  assert.equal(panel.parentElement, slot)

  book.undo()
  assert.equal(panel.parentElement, parent)
  assert.deepEqual(parent.children.map((n) => n.nodeId), [first.nodeId, panel.nodeId, last.nodeId], '回到原位，顺序不乱')
  assert.equal(slot.parentElement, null, '自造容器撤掉')
  assert.equal(panel.__capyclawHome, null, 'expando 清掉')
}))

test('adopt：原位已被宿主重建（next 没了）就回父节点末尾，别硬塞', () => withKit(({ kit, doc }) => {
  const parent = doc.createElement('div')
  const panel = doc.createElement('div')
  const gone = doc.createElement('div')
  parent.appendChild(panel)
  parent.appendChild(gone)
  const book = kit.page()
  const slot = doc.createElement('div')
  parent.appendChild(slot)
  book.adopt(panel, slot)
  parent.removeChild(gone)

  book.undo()
  assert.equal(panel.parentElement, parent)
  assert.equal(parent.children[parent.children.length - 1], panel, '退化到末尾')
}))

test('put：整块 cssText 还原（宿主自己写过的属性一起回原样）', () => withKit(({ kit, doc }) => {
  const col = doc.createElement('div')
  col.style.setProperty('position', 'static')
  col.style.setProperty('padding', '4px')
  const book = kit.page()
  book.put(col, 'position', 'relative')
  book.put(col, 'overflow', 'hidden')
  assert.equal(col.style.getPropertyValue('position'), 'relative')

  book.undo()
  assert.equal(col.style.getPropertyValue('position'), 'static')
  assert.equal(col.style.getPropertyValue('padding'), '4px')
  assert.equal(col.style.getPropertyValue('overflow'), '')
  assert.equal(col.__capyclawCss, undefined, '快照清掉')
}))

test('attr：有原值的还原、原来没有的删掉', () => withKit(({ kit, doc }) => {
  const panel = doc.createElement('div')
  panel.setAttribute('data-x', 'old')
  const book = kit.page()
  book.attr(panel, 'data-x', 'new')
  book.attr(panel, 'data-capyclaw-chat-window', '')
  book.undo()
  assert.equal(panel.getAttribute('data-x'), 'old')
  assert.equal(panel.hasAttribute('data-capyclaw-chat-window'), false)
  assert.equal(Object.keys(panel.__capyclawAttrs).length, 0, '记账清掉')
}))

test('style：注入 <style>，undo 只摘自己那一条', () => withKit(({ kit, doc }) => {
  const book = kit.page()
  const el = book.style('capyclaw-x-style', '.a{color:red}')
  assert.equal(el.parentElement, doc.head)
  book.undo()
  assert.equal(el.parentElement, null)
  assert.equal(doc.getElementById('capyclaw-x-style'), null)
}))

test('on：监听摘干净', () => withKit(({ kit, win }) => {
  const book = kit.page()
  const seen = []
  const fn = () => seen.push(1)
  book.on(win, 'capyclaw:stage', fn)
  assert.equal(win.listeners.get('capyclaw:stage').length, 1)
  book.undo()
  assert.deepEqual(win.listeners.get('capyclaw:stage'), [])
}))

test('global：新名字删掉、老名字还原；被别人覆盖过就不动（不害别人）', () => withKit(({ kit, win }) => {
  win.__OLD__ = { v: 1 }
  const book = kit.page()
  book.global('__NEW__', { v: 2 })
  book.global('__OLD__', { v: 2 })
  assert.deepEqual(win.__NEW__, { v: 2 })
  assert.deepEqual(win.__OLD__, { v: 2 })

  win.__NEW__ = { v: 3 } // 别人后来覆盖
  book.undo()
  assert.deepEqual(win.__NEW__, { v: 3 }, '不是自己那份就别回滚')
  assert.deepEqual(win.__OLD__, { v: 1 }, '自己的那份还原')
}))

test('global：即使装载时被塞了壳 window，也写到真宿主（DSH 模块壳回归）', () => withKit(({ kit, win, shell }) => {
  const book = kit.page()
  book.global('__CAPYCLAW_PROBE__', 1)
  assert.equal(win.__CAPYCLAW_PROBE__, 1, '写到真宿主')
  assert.equal(shell.__CAPYCLAW_PROBE__, undefined, '没写到壳上')
  book.undo()
  assert.equal(win.__CAPYCLAW_PROBE__, undefined)
}))

test('timer：卸载取消未触发的定时器', () => withKit(({ kit, win }) => {
  const book = kit.page()
  const id = book.timer(() => { throw new Error('不该触发') }, 10)
  assert.equal(win.timers.size, 1)
  book.undo()
  assert.equal(win.timers.size, 0, '取消掉')
  assert.equal(id > 0, true)
}))

test('wrap：原来有方法的还原，原来没有的删掉', () => withKit(({ kit, doc }) => {
  const parent = doc.createElement('div')
  const original = function () { return 'orig' }
  parent.removeChild = original
  const book = kit.page()
  const old = book.wrap(parent, 'removeChild', (prev) => function () { return prev() })
  assert.equal(typeof old, 'function')
  assert.notEqual(parent.removeChild, original, '包上了')
  book.wrap(parent, 'insertBefore', () => function () { return 'wrapped' })
  book.undo()
  assert.equal(parent.removeChild, original, '有原值就还原')
  assert.equal(Object.prototype.hasOwnProperty.call(parent, 'insertBefore'), false, '原来没有就删掉')
}))

test('seal：结账之后晚到的回调记账静默落空', () => withKit(({ kit, doc }) => {
  const book = kit.page()
  book.seal()
  const node = doc.createElement('div')
  assert.doesNotThrow(() => book.adopt(node, doc.body))
  assert.equal(node.parentElement, doc.body, '页面动作照做（回调本来就想改页面）')
  assert.equal(book.size(), 0, '但不再记账')
  book.undo()
  assert.equal(node.parentElement, doc.body, '不会有回滚动作')
}))

test('undo 倒序：后登记的步骤先跑（先建的容器最后撤）', () => withKit(({ kit, win }) => {
  const order = []
  const realRemove = win.removeEventListener
  win.removeEventListener = (type, fn) => { order.push(type); realRemove.call(win, type, fn) }
  const book = kit.page()
  book.on(win, 'first', () => {})
  book.on(win, 'second', () => {})
  book.undo()
  assert.deepEqual(order, ['second', 'first'], '倒序回滚')
}))

test('effect：没有 ctx.effect 的桩环境同步装填、返回账本', () => withKit(({ kit, doc }) => {
  let mounted = 0
  const book = kit.effect(null, 'test', (page) => {
    mounted += 1
    page.own(doc.createElement('div'))
    return () => { mounted += 10 }
  })
  assert.equal(mounted, 1, '当场装填')
  assert.equal(typeof book.undo, 'function')
  book.undo()
  assert.equal(mounted, 11, '自定义收尾在回滚前执行')
}))

test('effect：走 ctx.effect 注册，卸载 = 自定义收尾 → 账本倒序回滚', () => withKit(({ kit, doc }) => {
  const trails = []
  const disposers = []
  const ctx = {
    name: 'probe',
    effect(fn, label) { trails.push(`register:${label}`); disposers.push(fn()) },
  }
  const node = doc.createElement('div')
  const book = kit.effect(ctx, 'probe 装填', (page) => {
    trails.push('mount')
    page.own(node)
    doc.body.appendChild(node)
    return () => trails.push('teardown')
  })
  assert.deepEqual(trails, ['register:probe 装填', 'mount'])
  assert.equal(node.parentElement, doc.body)
  assert.equal(typeof book.undo, 'function', '句柄可直接检查')

  disposers.forEach((dispose) => dispose())
  assert.deepEqual(trails, ['register:probe 装填', 'mount', 'teardown'])
  assert.equal(node.parentElement, null, '账本随后把节点撤掉')
}))

test('effect：装填抛错只让这块界面缺席，不把 boot 带崩', () => withKit(({ kit }) => {
  const disposers = []
  const ctx = { name: 'probe', effect(fn) { disposers.push(fn()) } }
  const warn = console.warn
  console.warn = () => {}
  try {
    assert.doesNotThrow(() => kit.effect(ctx, 'probe 装填', () => { throw new Error('装填炸了') }))
  } finally {
    console.warn = warn
  }
  disposers.forEach((dispose) => assert.doesNotThrow(() => dispose()))
}))
