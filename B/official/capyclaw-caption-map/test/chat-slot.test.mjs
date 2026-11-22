/*
 * 聊天窗停靠（client/client.chat.js）的最小 DOM 单测。
 *
 * 这里不跑 dsh 的 React，只验证「搬迁」这件事的机械部分：建槽、搬进槽、React 换节点
 * 后重新接管、卸载搬回原位、drawer 形态不插手，以及缺底座时整半缺席。
 * 稳定性回归（chat-dock 交过学费的场景）：僵尸面板只摘不复活、两拍断环、列被整体
 * 卸掉时救回面板、监听面覆盖 style/class 与 drawer 属性、热更残留钉子的清理、
 * 切会话同步搬迁不闪（observer 回调先于绘制）、座位 CSS 不改写（保原生 sticky）。
 * 假 DOM 只实现本模块真用到的那几个方法（appendChild/insertBefore/removeChild/
 * replaceChild/属性/isConnected/contains/属性选择器），比引一个 jsdom 轻，也更能说清契约。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = await readFile(join(HERE, '..', 'client', 'client.chat.js'), 'utf8')

/* ── 假 DOM ─────────────────────────────────────────────────────────────── */

class FakeNode {
  constructor(tag) {
    this.tag = tag
    this.children = []
    this.attrs = new Map()
    this.parentElement = null
    this.style = {}
  }
  get firstChild() { return this.children[0] || null }
  get nextSibling() {
    if (!this.parentElement) return null
    const list = this.parentElement.children
    return list[list.indexOf(this) + 1] || null
  }
  get isConnected() {
    let node = this
    while (node.parentElement) node = node.parentElement
    return ROOTS.has(node)
  }
  appendChild(child) {
    detach(child)
    this.children.push(child)
    child.parentElement = this
    return child
  }
  insertBefore(child, ref) {
    detach(child)
    if (!ref) return this.appendChild(child)
    const index = this.children.indexOf(ref)
    if (index < 0) throw new Error('NotFoundError: insertBefore ref is not a child')
    this.children.splice(index, 0, child)
    child.parentElement = this
    return child
  }
  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index < 0) throw new Error('NotFoundError: removeChild child is not a child')
    this.children.splice(index, 1)
    child.parentElement = null
    return child
  }
  replaceChild(child, old) {
    const index = this.children.indexOf(old)
    if (index < 0) throw new Error('NotFoundError: replaceChild old is not a child')
    detach(child)
    this.children[index] = child
    child.parentElement = this
    old.parentElement = null
    return old
  }
  setAttribute(name, value) { this.attrs.set(name, value == null ? '' : String(value)) }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null }
  hasAttribute(name) { return this.attrs.has(name) }
  removeAttribute(name) { this.attrs.delete(name) }
  contains(node) {
    let cur = node
    while (cur) { if (cur === this) return true; cur = cur.parentElement }
    return false
  }
  /* 只支持本模块用到的「属性存在」选择器：[data-capyclaw-chat-slot] 等。 */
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
  matches() { return false }
  closest() { return null }
}

function detach(child) {
  if (!child.parentElement) return
  const list = child.parentElement.children
  const index = list.indexOf(child)
  if (index >= 0) list.splice(index, 1)
  child.parentElement = null
}

const ROOTS = new Set()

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
    contains: node => documentElement.contains(node),
  }
}

/** 记录所有 MutationObserver，测试里手动触发一次「页面变了」。 */
const observers = []

class FakeObserver {
  constructor(callback) { this.callback = callback; this.live = true; this.calls = []; observers.push(this) }
  observe(target, options) { this.calls.push({ target, options }) }
  disconnect() { this.live = false }
}

/* ── 装载器 ─────────────────────────────────────────────────────────────── */

/** 按 window-kit 契约造一份极简底座：只提供本模块用到的三个成员。 */
function makeKit(doc, state) {
  return {
    sidebarPanel: () => state.box,
    conversationRoot: () => state.chat,
    effect: (ctx, label, mount) => {
      ctx.labels.push(label)
      const teardown = mount({ style: (id, css) => { state.styles.set(id, css) } })
      const book = { dispose() { state.disposed += 1; teardown() } }
      state.books.push(book)
      return book
    },
  }
}

function load(sourceText, opts) {
  const doc = makeDocument()
  const state = { box: null, chat: null, styles: new Map(), disposed: 0, books: [] }
  const kit = makeKit(doc, state)
  const registration = {}
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: entry => { registration.entry = entry },
      },
    },
    document: doc,
    MutationObserver: FakeObserver,
    setTimeout,
    clearTimeout,
    console: { warn() {}, info() {}, log() {} },
  }
  const factory = new Function('window', 'document', 'MutationObserver', 'setTimeout', 'clearTimeout', 'console', sourceText)
  factory(sandbox.window, sandbox.document, FakeObserver, setTimeout, clearTimeout, sandbox.console)
  /* 真加载器的键推导：chunkId(registration.id, chunk)。分块也必须带包名 id，
   * 否则注册到 "undefined/client.chat.js"，importChunk 永远等不到。 */
  assert.equal(registration.entry.id, '@capyclaw/caption-map')
  assert.equal(registration.entry.chunk, 'client.chat.js')
  const key = registration.entry.chunk === undefined
    ? registration.entry.id
    : registration.entry.id + '/' + registration.entry.chunk
  assert.equal(key, '@capyclaw/caption-map/client.chat.js')
  const module = registration.entry.factory(spec => {
    if (spec === '@capyclaw/window-kit') {
      if (opts && opts.noKit) throw new Error('module not in graph')
      return kit
    }
    throw new Error('unexpected require: ' + spec)
  })
  const ctx = { labels: [] }
  loaded.push({ doc, state, kit, module, ctx })
  return { doc, state, kit, module, ctx }
}

const loaded = []

function fire() {
  for (const observer of observers) if (observer.live) observer.callback([])
}

const settle = () => new Promise(resolve => setTimeout(resolve, 160))

/* ── 用例 ───────────────────────────────────────────────────────────────── */

test('装填：槽建在底栏之前，面板整块搬进槽', () => {
  const { doc, state, module, ctx } = load(SOURCE)
  const column = new FakeNode('column')
  const scroller = new FakeNode('scroller')
  const foot = new FakeNode('foot')
  column.appendChild(scroller)
  column.appendChild(foot)
  doc.body.appendChild(column)

  const panel = new FakeNode('panel')
  const content = new FakeNode('content')
  panel.appendChild(content)
  doc.body.appendChild(panel)

  state.box = { el: column, foot }
  state.chat = panel

  const dispose = module.install(ctx)
  const slot = column.children[1]
  assert.equal(slot.hasAttribute('data-capyclaw-chat-slot'), true)
  assert.equal(column.children[0], scroller)
  assert.equal(column.children[2], foot)
  assert.equal(slot.children[0], panel)
  assert.equal(panel.hasAttribute('data-capyclaw-chat-panel'), true)
  assert.ok(state.styles.get(module.STYLE_ID).includes('[data-capyclaw-chat-slot]'))
  assert.deepEqual(ctx.labels, ['caption-map: 聊天窗停靠'])

  dispose()
  assert.equal(panel.parentElement, doc.body)
  assert.equal(panel.hasAttribute('data-capyclaw-chat-panel'), false)
  assert.equal(column.children.includes(slot), false)
})

test('搬回原位：原来的 nextSibling 还在，就插回它前面', () => {
  const { doc, state, module, ctx } = load(SOURCE)
  const column = new FakeNode('column')
  const foot = new FakeNode('foot')
  column.appendChild(foot)
  doc.body.appendChild(column)

  const before = new FakeNode('before')
  const panel = new FakeNode('panel')
  const after = new FakeNode('after')
  doc.body.appendChild(before)
  doc.body.appendChild(panel)
  doc.body.appendChild(after)

  state.box = { el: column, foot }
  state.chat = panel

  const dispose = module.install(ctx)
  assert.equal(panel.parentElement.hasAttribute('data-capyclaw-chat-slot'), true)
  dispose()

  const list = doc.body.children
  assert.deepEqual(list.map(node => node.tag), ['column', 'before', 'panel', 'after'])
})

test('React 换了会话面板：旧面板放回、新面板接管，不重影', async () => {
  const { doc, state, module, ctx } = load(SOURCE)
  const column = new FakeNode('column')
  const foot = new FakeNode('foot')
  column.appendChild(foot)
  doc.body.appendChild(column)

  const first = new FakeNode('panel-1')
  doc.body.appendChild(first)
  state.box = { el: column, foot }
  state.chat = first

  const dispose = module.install(ctx)
  const slot = column.children[0]
  assert.equal(slot.children[0], first)

  /* React 重建了会话面板：旧节点被摘掉，新节点挂在 body 上 */
  const second = new FakeNode('panel-2')
  doc.body.appendChild(second)
  state.chat = second
  fire()
  await settle()

  assert.equal(slot.children[0], second)
  assert.equal(second.hasAttribute('data-capyclaw-chat-panel'), true)
  assert.equal(first.parentElement, doc.body, '旧面板不能留在槽里，也不能凭空消失')

  dispose()
  assert.deepEqual(slot.children, [])
})

test('父节点摘孩子变容错：面板搬走后 React 再摘不抛错，卸载后恢复原方法', () => {
  const { doc, state, module, ctx } = load(SOURCE)
  const column = new FakeNode('column')
  const foot = new FakeNode('foot')
  column.appendChild(foot)
  doc.body.appendChild(column)
  const panel = new FakeNode('panel')
  doc.body.appendChild(panel)
  state.box = { el: column, foot }
  state.chat = panel

  const original = doc.body.removeChild
  const dispose = module.install(ctx)
  assert.notEqual(doc.body.removeChild, original, '父节点被打了容错补丁')
  assert.doesNotThrow(() => doc.body.removeChild(panel))
  dispose()
  assert.equal(doc.body.removeChild, original, '卸载后还原原方法')
})

test('drawer 形态（侧栏是浮层）不插手', () => {
  const { doc, state, module, ctx } = load(SOURCE)
  doc.documentElement.setAttribute('data-sidebar-drawer', '')
  const column = new FakeNode('column')
  const foot = new FakeNode('foot')
  column.appendChild(foot)
  doc.body.appendChild(column)
  const panel = new FakeNode('panel')
  doc.body.appendChild(panel)
  state.box = { el: column, foot }
  state.chat = panel

  const dispose = module.install(ctx)
  assert.equal(panel.parentElement, doc.body)
  assert.equal(column.children.length, 1)
  dispose()
})

test('缺 @capyclaw/window-kit：整半缺席，不抛错', () => {
  const { module } = load(SOURCE, { noKit: true })
  const dispose = module.install({ labels: [] })
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
})

/* ── 稳定性回归：chat-dock 交过学费的场景 ─────────────────────────────────── */

/** 摆好「侧栏列 + 底栏 + 主区面板」，返回常用引用。 */
function scene() {
  const loaded = load(SOURCE)
  const { doc, state } = loaded
  const column = new FakeNode('column')
  const foot = new FakeNode('foot')
  column.appendChild(foot)
  doc.body.appendChild(column)
  const panel = new FakeNode('panel-1')
  doc.body.appendChild(panel)
  state.box = { el: column, foot }
  state.chat = panel
  return { ...loaded, column, foot, panel }
}

test('切会话：被 React 卸掉的旧面板是僵尸，只摘不复活，不来回重钉', async () => {
  const { doc, state, module, ctx, column, panel } = scene()
  const dispose = module.install(ctx)
  const slot = column.children[0]
  assert.equal(slot.children[0], panel)

  /* React 卸载旧面板：removeChild 被容错补丁吞掉、打上 swallowed 标记。
   * 节点此刻还在槽里（「吞掉」≠「真摘掉」），但 React 已经不要它了。 */
  assert.doesNotThrow(() => doc.body.removeChild(panel))
  assert.equal(panel.__capyclawChatSwallowed, true)
  assert.equal(panel.parentElement, slot)

  const second = new FakeNode('panel-2')
  doc.body.appendChild(second)
  state.chat = second
  fire()
  await settle()

  assert.equal(slot.children[0], second, '新面板接管')
  assert.equal(panel.parentElement, null, '僵尸只摘不复活：绝不搬回原父')
  assert.equal(doc.body.children.includes(panel), false)

  /* 再跑两拍：不能出现新旧轮流重钉的死循环。 */
  fire()
  await settle()
  fire()
  await settle()
  assert.equal(slot.children[0], second)
  assert.equal(panel.parentElement, null)
  dispose()
})

test('两拍断环：这一拍挑中的是上一拍刚换下的，先不换回', async () => {
  const { doc, state, module, ctx, column, panel } = scene()
  const dispose = module.install(ctx)
  const slot = column.children[0]

  const second = new FakeNode('panel-2')
  doc.body.appendChild(second)
  state.chat = second
  fire()
  await settle()
  assert.equal(slot.children[0], second)

  /* 过渡态：旧节点（已搬回主区）这一拍又被探针选中 —— 断环，先不换回。 */
  state.chat = panel
  fire()
  await settle()
  assert.equal(slot.children[0], second, '断环：这一拍不换回刚换下的节点')
  dispose()
})

test('同层守卫：侧栏列被整体卸掉，面板先搬回原父保住，新列就绪再钉', async () => {
  const { doc, state, module, ctx, column, panel } = scene()
  const dispose = module.install(ctx)
  assert.equal(panel.parentElement.hasAttribute('data-capyclaw-chat-slot'), true)

  /* React 重建侧栏：整列脱离文档（面板连槽一起 detached），探针暂时量不到列。 */
  doc.body.removeChild(column)
  state.box = null
  fire()
  await settle()
  assert.equal(panel.parentElement, doc.body, '会话节点被救回原父，不能困在脱离文档的旧槽里')
  assert.equal(panel.hasAttribute('data-capyclaw-chat-panel'), false)

  const column2 = new FakeNode('column-2')
  const foot2 = new FakeNode('foot')
  column2.appendChild(foot2)
  doc.body.appendChild(column2)
  state.box = { el: column2, foot: foot2 }
  fire()
  await settle()
  assert.equal(panel.parentElement.hasAttribute('data-capyclaw-chat-slot'), true, '新列就绪后重新钉住')
  dispose()
  assert.equal(panel.parentElement, doc.body)
})

test('监听面：style/class 与 documentElement 的 drawer/折叠属性都在盯', () => {
  const { doc, module, ctx } = load(SOURCE)
  const dispose = module.install(ctx)
  const calls = observers.filter(o => o.live).flatMap(o => o.calls)
  const bodyWatch = calls.find(c => c.target === doc.body)
  assert.ok(bodyWatch, '盯 body 子树')
  assert.equal(bodyWatch.options.childList, true)
  assert.deepEqual(bodyWatch.options.attributeFilter, ['style', 'class'], '折叠/展开是 class 变化，childList 看不见')
  const rootWatch = calls.find(c => c.target === doc.documentElement)
  assert.ok(rootWatch, 'documentElement 在 body 子树外，单独盯')
  assert.ok(rootWatch.options.attributeFilter.includes('data-sidebar-drawer'))
  assert.ok(rootWatch.options.attributeFilter.includes('data-sidebar-collapsed'))
  dispose()
})

test('切会话不闪：observer 回调里同步搬完，不等防抖（先于绘制）', () => {
  const { doc, state, module, ctx, column, panel } = scene()
  const dispose = module.install(ctx)
  const slot = column.children[0]
  assert.equal(slot.children[0], panel)

  /* React 换面板：旧节点被卸（吞掉打标记），新节点挂主区。 */
  assert.doesNotThrow(() => doc.body.removeChild(panel))
  const second = new FakeNode('panel-2')
  doc.body.appendChild(second)
  state.chat = second
  fire()
  /* 不 await、不推进时钟：回调返回时新面板必须已经在槽里。
   * 真浏览器里 observer 回调是微任务、跑在绘制前 —— 同步搬完主区就闪不出来。 */
  assert.equal(slot.children[0], second, '回调内同步接管，不能留给防抖定时器')
  assert.equal(second.hasAttribute('data-capyclaw-chat-panel'), true)
  dispose()
})

test('座位定位不改写：注入 CSS 不碰 composer-seat（保住原生 sticky）', () => {
  const { state, module, ctx } = scene()
  const dispose = module.install(ctx)
  const css = state.styles.get(module.STYLE_ID)
  /* 现版 dsh 座位是 scrollBody 里的 position:sticky bottom:0（active 相规则）。
   * 覆盖成 relative/margin:0 会打掉 sticky，输入框掉进消息流跟着滚。 */
  assert.ok(!css.includes('data-composer-seat'), '座位规则整条不存在，原生 sticky 说了算')
  assert.ok(!css.includes('position:relative'), '没有任何 relative 覆盖')
  dispose()
})

test('占满侧栏：标题栏形态槽吃整列、空占位收零；门控排除 web/折叠/drawer', () => {
  const { state, module, ctx } = scene()
  const dispose = module.install(ctx)
  const css = state.styles.get(module.STYLE_ID)
  /* 门控主体是「host 后代里直接装槽的那层 occupant」，不是 host 自己：
   * 新壳 div[data-slot="sidebar"] 是 display:contents，槽插在它里面那层 .root
   * （sidebarPanel().el）的 footArea 之前，是 host 的孙级。写成 host:has(>槽) 永不命中。 */
  const P = 'html[data-windows-titlebar]:has([data-windows-menu]):not([data-sidebar-drawer]):not(:has([data-sidebar-collapsed="true"])) [data-slot="sidebar"] :has(> [data-capyclaw-chat-slot])'
  assert.ok(css.includes(P + '{padding:0 !important;}'), 'occupant 内边距归零做全出血')
  assert.ok(css.includes(P + ' > [data-capyclaw-chat-slot]{flex:1 1 auto !important;height:auto !important;}'), '槽吃整列高度')
  assert.ok(css.includes(P + ' > [class*="scrollRegion"]{flex:0 0 auto !important;height:0 !important;'), '空滚动区（原生 flex:1）收零，不然和槽对半分高度')
  assert.ok(css.includes(P + ' > [class*="logoRow"]{flex:0 0 auto !important;height:0 !important;'), 'logoRow 40px 空条收零')
  assert.ok(css.includes(P + ' > [class*="newSessionRow"]{'), '新会话行 margin 收零')
  /* 基础槽高保留：非标题栏形态原生内容还在流里，只能 clamp 不能占满 */
  assert.ok(css.includes('[data-capyclaw-chat-slot]{flex:0 0 auto !important;height:clamp(220px, 42%, 520px) !important;'), '基础槽高不变')
  dispose()
})

test('占满门控层级回归：槽是插槽 host 的孙级，门控必须命中 occupant 而非 host', () => {
  /* 复刻真实层级：sidebarCol > div[data-slot="sidebar"](display:contents) >
   * .root(occupant=sidebarPanel().el) > { …, 槽, footArea }。
   * scene 的 column 就是 occupant(.root)，foot(footArea) 已是它的子级；这里只补上
   * 外面那层 display:contents 的插槽 host。旧 bug：FILL_SEL 写成
   * `[data-slot="sidebar"]:has(> 槽)`，要求槽是 host 直接子级，但槽是孙级 → 永不命中
   * → 占满整套失效（用户报「占满没生效」）。这里把层级钉死，并断言门控用的是
   * 「host 后代 :has(>槽)」而非「host 自己 :has(>槽)」。 */
  const { doc, state, module, ctx, column, foot } = scene()
  const host = new FakeNode('div')               /* div[data-slot="sidebar"] */
  host.setAttribute('data-slot', 'sidebar')
  doc.body.removeChild(column)                   /* occupant 从 body 摘下 */
  host.appendChild(column)                       /* occupant 成为 host 的直接子级 */
  doc.body.appendChild(host)
  /* state.box 仍是 { el: column, foot }：column 即 occupant，foot 已是其子级。 */

  const dispose = module.install(ctx)
  const slot = column.querySelector('[data-capyclaw-chat-slot]')
  assert.ok(slot, '槽装进了 occupant')
  assert.equal(slot.parentElement, column, '槽的直接父级是 occupant(.root)')
  assert.equal(column.parentElement, host, 'occupant 是 host 的直接子级')
  assert.notEqual(slot.parentElement, host, '槽不是 host 的直接子级（是孙级）')
  assert.equal(foot.parentElement, column, 'footArea 仍是 occupant 的子级')

  const css = state.styles.get(module.STYLE_ID)
  /* 门控必须经后代组合器落到 occupant：`[data-slot="sidebar"] :has(> 槽)`。 */
  assert.ok(css.includes('[data-slot="sidebar"] :has(> [data-capyclaw-chat-slot])'),
    '门控主体是 host 后代里装槽的那层（occupant）')
  /* 绝不能是 host 自己直接 :has(>槽)——那要求槽是 host 直接子级，真实层级下永不命中。 */
  assert.ok(!css.includes('[data-slot="sidebar"]:has(> [data-capyclaw-chat-slot])'),
    '禁止 host 直接 :has(>槽) 的旧写法（孙级槽永不命中）')
  dispose()
})

test('healStale：上一版留下的钉子，装填时收拾干净再接管（复用旧槽）', () => {
  const { doc, state, module, ctx, column, foot } = scene()
  /* 先把 scene 的面板挪开，模拟「上一版实例」的现场：槽里钉着带标记的面板。 */
  const panel = state.chat
  doc.body.removeChild(panel)
  const oldSlot = new FakeNode('div')
  oldSlot.setAttribute('data-capyclaw-chat-slot', '')
  column.insertBefore(oldSlot, foot)
  panel.setAttribute('data-capyclaw-chat-panel', '')
  panel.__capyclawChatHome = { parent: doc.body, next: null }
  oldSlot.appendChild(panel)

  const dispose = module.install(ctx)
  const slots = column.querySelectorAll('[data-capyclaw-chat-slot]')
  assert.equal(slots.length, 1, '复用已有槽，不叠第二个')
  assert.equal(slots[0], oldSlot)
  assert.equal(oldSlot.children[0], panel, 'heal 搬回原父后重新接管')
  dispose()
  assert.equal(panel.parentElement, doc.body)
})

/* ── 输入框（Lexical）绑定回归：搬进侧栏后 composer 不能失灵 ────────────────
 * 用户报修（placeholder 不消失 / 粘贴图片占满框 / 发不出消息，重启才好）的根因：
 * 面板搬进侧栏后 React 卸载旧 composer，其 cleanup 把常驻 editor 的 root 置 null，
 * 旧面板 DOM 被容错补丁留在槽里成「失绑僵尸」。largestVisible 只量面积、僵尸往往
 * 最大，place() 一直钉着它。修复 = preferLivePanel 优先钉「输入框已绑定」的活面板
 * + healComposer 把 editor 复绑回可见 contenteditable。这里用假 editor 验证这两条。 */

/** 给假节点一个可量的矩形（preferLivePanel 用 getBoundingClientRect 挑活面板）。 */
function sized(node, w, h) {
  node.getBoundingClientRect = () => ({ width: w, height: h, top: 0, left: 0, right: w, bottom: h })
  return node
}

/** 极简 Lexical editor 替身：只实现绑定/解绑/取 root 这三件本模块用到的事。 */
function fakeEditor() {
  return {
    _root: null,
    setRootElement(el) {
      if (this._root) this._root.__lexicalEditor = null
      this._root = el
      if (el) el.__lexicalEditor = this
    },
    getRootElement() { return this._root },
  }
}

/** 面板 + 正文标记 + 输入框；bound=true 时把 editor 绑上去。 */
function panelWithComposer(tag, editor, bound) {
  const panel = new FakeNode(tag)
  const content = new FakeNode('content')
  content.setAttribute('data-conversation-content', '')
  const input = new FakeNode('input')
  input.setAttribute('data-composer-input', '')
  content.appendChild(input)
  panel.appendChild(content)
  if (bound && editor) editor.setRootElement(input)
  return { panel, content, input }
}

function composerScene() {
  const loaded = load(SOURCE)
  const { doc, state } = loaded
  const column = new FakeNode('column')
  const foot = new FakeNode('foot')
  column.appendChild(foot)
  doc.body.appendChild(column)
  state.box = { el: column, foot }
  return { ...loaded, column, foot }
}

test('输入框失绑的僵尸被换下：钉住 composer 已绑定的活面板', async () => {
  const { doc, state, module, ctx, column } = composerScene()
  const editor = fakeEditor()
  const zombie = panelWithComposer('panel-zombie', editor, true)
  sized(zombie.panel, 400, 600)
  doc.body.appendChild(zombie.panel)
  state.chat = zombie.panel
  const dispose = module.install(ctx)
  const slot = column.children[0]
  assert.equal(slot.children[0], zombie.panel)
  assert.equal(zombie.input.__lexicalEditor, editor)

  /* React 卸载僵尸面板（容错补丁吞掉、打 swallowed 标记），其 composer cleanup 置 null。 */
  assert.doesNotThrow(() => doc.body.removeChild(zombie.panel))
  assert.equal(zombie.panel.__capyclawChatSwallowed, true)
  editor.setRootElement(null)
  /* React 另建一份绑定的活面板挂主区。 */
  const live = panelWithComposer('panel-live', editor, true)
  sized(live.panel, 300, 400)
  doc.body.appendChild(live.panel)
  /* conversationRoot 仍量到槽里最大的僵尸 —— preferLivePanel 必须改挑活面板。 */
  state.chat = zombie.panel
  fire()
  await settle()

  assert.equal(slot.children[0], live.panel, '换下失绑僵尸，钉住活面板')
  assert.equal(zombie.panel.parentElement, null, '僵尸只摘不复活')
  assert.equal(live.input.__lexicalEditor, editor, '活面板输入框保持绑定')

  /* 再跑两拍：不能僵尸/活面板轮流重钉。 */
  fire(); await settle()
  fire(); await settle()
  assert.equal(slot.children[0], live.panel)
  dispose()
})

test('healComposer：钉住面板的输入框失绑后，复绑回可见 contenteditable', async () => {
  const { doc, state, module, ctx, column } = composerScene()
  const editor = fakeEditor()
  const p = panelWithComposer('panel', editor, true)
  sized(p.panel, 400, 600)
  doc.body.appendChild(p.panel)
  state.chat = p.panel
  const dispose = module.install(ctx)
  const slot = column.children[0]
  assert.equal(slot.children[0], p.panel)
  assert.equal(p.panel.__capyclawComposerEditor, editor, '绑定时把 editor stash 到面板')

  /* composer 被解绑（root 置 null），但面板仍是活的（没被 React 卸掉、无替代）。 */
  editor.setRootElement(null)
  assert.equal(p.input.__lexicalEditor, null)
  fire()
  await settle()

  assert.equal(editor.getRootElement(), p.input, '复绑回可见输入框')
  assert.equal(p.input.__lexicalEditor, editor)
  assert.equal(slot.children[0], p.panel, '面板没被换下')
  dispose()
})

test('开局 composer 还没挂载：不误判、不抢绑，挂载后自然接管', async () => {
  const { doc, state, module, ctx, column } = composerScene()
  const editor = fakeEditor()
  /* 面板先挂出来，但输入框还没被 Lexical 绑定（__lexicalEditor 为空）。 */
  const p = panelWithComposer('panel', editor, false)
  sized(p.panel, 400, 600)
  doc.body.appendChild(p.panel)
  state.chat = p.panel
  const dispose = module.install(ctx)
  const slot = column.children[0]
  assert.equal(slot.children[0], p.panel, '未绑定也照常搬进槽（开局不能缺席）')
  assert.equal(p.panel.__capyclawComposerEditor, undefined, '没绑定就不 stash')

  /* 稍后 composer 挂载绑定 —— observer 一拍，healComposer 认出并 stash。 */
  editor.setRootElement(p.input)
  fire()
  await settle()
  assert.equal(p.panel.__capyclawComposerEditor, editor)
  assert.equal(editor.getRootElement(), p.input)
  dispose()
})
