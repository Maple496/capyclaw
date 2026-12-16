/*
 * @capyclaw/chat-slot / client/client.js 的最小 DOM 单测。
 *
 * 2026-11-30 重写：实现从「把面板节点搬进侧栏槽」改成「面板原地不动，只加一个属性，
 * 用 position:fixed + CSS 变量把它投影到侧栏列上」。旧测试里围绕槽、僵尸节点、
 * 两拍断环、复绑 Lexical 的用例全部作废——那些机制已经不存在了。
 *
 * 现在钉死的是这几条契约：
 *   1. 面板 DOM 一个节点都不搬（这是「原生优先」的根，破了就回到容易丢的老路）；
 *   2. 几何只写在 :root 的 CSS 变量上，面板只带一个属性（宿主重渲染改写行内 style 也不丢）；
 *   3. 侧栏列没了 / drawer 形态 / 折叠 → 把面板还给原生布局，不留残渣；
 *   4. React 换节点 → 新节点当场补上标记，旧节点摘掉；
 *   5. 装不上要能看见（可见提示），卸载要把页面改动全撤干净；
 *   6. 两个「用户明确要求」的源码级保证：不许抢绑输入框、不许藏输入框底下的统计条。
 *   7. 主区被全局面板（插件页 / 市场）占用时会话面板被宿主整棵卸载——这不是故障：
 *      左列改放「返回对话」占位卡（按钮走 layout.selectPanel(null)），不报红条；
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = await readFile(join(HERE, '..', 'client', 'client.js'), 'utf8')
const WINDOW_KIT_SOURCE = await readFile(
  join(HERE, '..', '..', '..', 'l2-libraries', 'capyclaw-window-kit', 'client', 'client.js'),
  'utf8',
)

/* ── 假 DOM ─────────────────────────────────────────────────────────────── */

const ROOTS = new Set()

class FakeStyle {
  constructor() { this.props = new Map(); this.cssText = '' }
  setProperty(name, value) { this.props.set(name, String(value)) }
  getPropertyValue(name) { return this.props.has(name) ? this.props.get(name) : '' }
  removeProperty(name) { this.props.delete(name) }
}

/* `[attr]` / `[attr="v"]` / `[attr*="v"]` / `[attr^="v"]` / `[attr$="v"]` */
const SELECTOR_RE = /^\[([^\]=*^$~|]+)(?:([*^$~|]?)=["']?([^"']*)["']?)?\]$/

function matchesAttrSelector(node, selector) {
  const m = SELECTOR_RE.exec(selector)
  if (!m) return false
  const name = m[1]
  if (!node.attrs.has(name)) return false
  const op = m[2]
  if (!op) return true
  const want = m[3]
  const actual = node.attrs.get(name) || ''
  if (op === '=') return actual === want
  if (op === '*') return actual.indexOf(want) >= 0
  if (op === '^') return actual.indexOf(want) === 0
  if (op === '$') return actual.length >= want.length && actual.slice(-want.length) === want
  return false
}

class FakeNode {
  constructor(tag) {
    this.tag = tag
    this.children = []
    this.attrs = new Map()
    this.parentElement = null
    this.style = new FakeStyle()
    this.rect = { left: 0, top: 0, width: 0, height: 0 }
  }
  getBoundingClientRect() {
    const r = this.rect
    return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height }
  }
  get isConnected() {
    let node = this
    while (node.parentElement) node = node.parentElement
    return ROOTS.has(node)
  }
  appendChild(child) { detach(child); this.children.push(child); child.parentElement = this; return child }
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
  setAttribute(name, value) { this.attrs.set(name, value == null ? '' : String(value)) }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null }
  hasAttribute(name) { return this.attrs.has(name) }
  removeAttribute(name) { this.attrs.delete(name) }
  contains(node) { let cur = node; while (cur) { if (cur === this) return true; cur = cur.parentElement } return false }
  /* 支持本模块用到的三种选择器：`[attr]`、`[attr*="v"]`、`[attr^="v"]`，可用逗号并列。
   * （内联兜底链要按 `[class*="_footArea"]` / `[data-row-key^="session:"]` 认锚点，
   *  假 DOM 不认这些的话，兜底链在单测里等于没覆盖。） */
  querySelectorAll(sel) {
    const parts = String(sel).split(',').map(s => s.trim()).filter(Boolean)
    const out = []
    const walk = node => {
      for (const c of node.children) {
        if (parts.some(part => SELECTOR_RE.test(part) && matchesAttrSelector(c, part))) {
          if (!out.includes(c)) out.push(c)
        }
        walk(c)
      }
    }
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

class FakeObserver {
  constructor(callback) { this.callback = callback; this.live = true; observers.push(this) }
  observe() { /* 站内不关心 target */ }
  disconnect() { this.live = false }
}

const observers = []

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
    getElementById: () => null,
    querySelector: sel => {
      if (sel === '[data-windows-menu]') return documentElement.attrs.has('data-windows-menu') ? documentElement : null
      if (sel === '[data-sidebar-collapsed="true"]') return null
      return documentElement.querySelector(sel)
    },
    querySelectorAll: sel => documentElement.querySelectorAll(sel),
    contains: node => documentElement.contains(node),
  }
}

/* ── 装载器 ─────────────────────────────────────────────────────────────── */

function makeKit(state) {
  return {
    sidebarPanel: () => state.box,
    conversationRoot: () => state.chat,
    effect: (ctx, label, mount) => {
      ctx.labels.push(label)
      const teardown = mount({ style: (id, css) => { state.styles.set(id, css) } })
      return { dispose() { state.disposed += 1; teardown() } }
    },
  }
}

function load(sourceText, options = {}) {
  const doc = options.document || makeDocument()
  const state = { box: null, chat: null, styles: new Map(), disposed: 0 }
  const kit = options.kit || makeKit(state)
  const registration = {}
  const sandboxWindow = { __ModuleLoader__: { load: entry => { registration.entry = entry } } }
  /* 装载失败（mount 抛错）走 console.warn，用例里默认吞掉；要排查时把它接出来。 */
  const fakeConsole = { warn() {}, info() {}, log() {} }
  const factory = new Function(
    'window', 'document', 'MutationObserver', 'setTimeout', 'clearTimeout',
    'setInterval', 'clearInterval', 'console', sourceText,
  )
  factory(
    sandboxWindow, doc, FakeObserver, setTimeout, clearTimeout,
    /* 兜底定时器在单测里不真跑：它只是首屏没渲染时的补拍，用例里手动 fire() 更可控。 */
    () => 0, () => {},
    fakeConsole,
  )
  assert.equal(registration.entry.id, '@capyclaw/chat-slot')
  /* 2026-11-30：分块已取消。曾拆成 client/client.chat.js 由 require.async 取用，改名成
   * chat.js（丢掉 client. 前缀）后加载器抛 invalid relative chunk request，install()
   * 一次都没跑过，左侧聊天窗直接消失且界面无提示。这条断言钉死「不许再拆分块」。 */
  assert.equal(registration.entry.chunk, undefined,
    '聊天窗停靠必须内联在入口，不得再拆成包内分块（分块名规则曾导致静默失效）')
  const module = registration.entry.factory(spec => {
    if (spec === '@capyclaw/window-kit') {
      /* macOS 的 boot graph 不含 window-kit：require 抛错、保留内联兜底链。 */
      if (options.externalKit === false) throw new Error('MODULE_NOT_FOUND: @capyclaw/window-kit')
      return kit
    }
    throw new Error('unexpected require: ' + spec)
  })
  /* 0.3 的客户端 ctx 只经 get 取服务；用例在后面会往这个对象上挂 layout 等桩。 */
  const ctx = { labels: [], get: name => ctx[name] }
  return { doc, state, kit, module, ctx }
}

function fire() {
  for (const observer of observers) if (observer.live) observer.callback([])
}

function sized(node, left, top, width, height) {
  node.rect = { left, top, width, height }
  return node
}

/** 造一棵最小页面：侧栏列（带 footArea）+ 主区里的会话面板。 */
function scene(opts = {}) {
  const { doc, state, module, ctx } = load(SOURCE)
  const column = sized(new FakeNode('div'), 0, 76, 420, 964)
  const foot = sized(new FakeNode('div'), 0, 1000, 420, 40)
  column.appendChild(foot)
  doc.body.appendChild(column)

  const mainPanel = sized(new FakeNode('div'), 420, 76, 1500, 964)
  const panel = sized(new FakeNode('div'), 420, 76, 1500, 964)
  const content = sized(new FakeNode('div'), 420, 152, 1500, 888)
  content.setAttribute('data-conversation-content', '')
  panel.appendChild(content)
  mainPanel.appendChild(panel)
  doc.body.appendChild(mainPanel)

  state.chat = panel
  state.box = {
    el: column,
    foot,
    rect: column.rect,
    footRect: { top: 1000, bottom: 1040, height: 40, width: 420, left: 0, right: 420 },
    footRelocated: false,
  }
  if (opts.titlebar !== false) {
    doc.documentElement.setAttribute('data-windows-titlebar', '')
    doc.documentElement.setAttribute('data-windows-menu', '')
  }
  return { doc, state, module, ctx, column, panel, content, mainPanel }
}

const dockVars = doc => ({
  left: doc.documentElement.style.getPropertyValue('--capyclaw-chat-left'),
  top: doc.documentElement.style.getPropertyValue('--capyclaw-chat-top'),
  width: doc.documentElement.style.getPropertyValue('--capyclaw-chat-width'),
  height: doc.documentElement.style.getPropertyValue('--capyclaw-chat-height'),
  space: doc.documentElement.style.getPropertyValue('--capyclaw-chat-space'),
})

/* ── 契约 ───────────────────────────────────────────────────────────────── */

test('入口声明：id 正确、不带分块、导出 install 与失败提示面', () => {
  const { module } = load(SOURCE)
  assert.equal(typeof module.install, 'function')
  assert.equal(typeof module.reportFailure, 'function')
  assert.equal(typeof module.clearFailure, 'function')
  assert.equal(module.PANEL_ATTR, 'data-capyclaw-chat-panel')
})

test('原生优先：停靠后会话面板的父节点**一个都没变**（不搬 DOM）', () => {
  const { module, ctx, panel, mainPanel, doc } = scene()
  const dispose = module.install(ctx)
  assert.equal(panel.parentElement, mainPanel, '面板必须留在 React 给它的原位')
  assert.equal(mainPanel.children.length, 1)
  assert.equal(doc.body.children.includes(panel), false, '没有被搬去别处')
  assert.ok(panel.hasAttribute('data-capyclaw-chat-panel'), '只用属性标记')
  dispose()
})

test('几何写在 :root 变量上；标题栏形态占满整列', () => {
  const { module, ctx, doc, column } = scene()
  const dispose = module.install(ctx)
  const vars = dockVars(doc)
  assert.equal(vars.left, '0px')
  assert.equal(vars.top, '76px', '占满形态从列顶开始')
  assert.equal(vars.width, '420px')
  assert.equal(vars.height, String(column.rect.height) + 'px')
  assert.equal(vars.space, '0px', '占满形态不需要给列让位')
  dispose()
})

test('非标题栏形态：高度夹在 220–520px 之间并贴列底，同时给列让出底部空间', () => {
  const { module, ctx, doc, column } = scene({ titlebar: false })
  const dispose = module.install(ctx)
  const vars = dockVars(doc)
  const expectH = Math.round(Math.min(Math.max(220, column.rect.height * 0.42), 520))
  assert.equal(vars.height, expectH + 'px')
  assert.equal(vars.top, String(76 + column.rect.height - expectH) + 'px', '贴列底')
  assert.equal(vars.space, expectH + 'px', '列要留出同样高的空位，会话列表不能被压住')
  assert.ok(column.hasAttribute('data-capyclaw-chat-host'))
  dispose()
})

test('侧栏列没渲染：不接管、不误报，面板留在原生位置', () => {
  const { module, ctx, state, panel, doc } = scene()
  state.box = null
  const dispose = module.install(ctx)
  assert.equal(panel.hasAttribute('data-capyclaw-chat-panel'), false)
  assert.equal(dockVars(doc).height, '')
  assert.equal(doc.body.querySelectorAll('[data-capyclaw-chat-slot-notice]').length, 0,
    '侧栏列都没出来就报红条 = 首屏噪声')
  dispose()
})

test('drawer 形态：临时浮层里不接管', () => {
  const { module, ctx, panel, doc } = scene()
  doc.documentElement.setAttribute('data-sidebar-drawer', '')
  const dispose = module.install(ctx)
  assert.equal(panel.hasAttribute('data-capyclaw-chat-panel'), false)
  dispose()
})

test('React 换面板节点：新节点当场补标记，旧节点摘掉', () => {
  const { module, ctx, state, doc, mainPanel, panel } = scene()
  const dispose = module.install(ctx)
  assert.ok(panel.hasAttribute('data-capyclaw-chat-panel'))

  const nextContent = sized(new FakeNode('div'), 420, 152, 1500, 888)
  nextContent.setAttribute('data-conversation-content', '')
  const nextPanel = sized(new FakeNode('div'), 420, 76, 1500, 964)
  nextPanel.appendChild(nextContent)
  mainPanel.appendChild(nextPanel)
  state.chat = nextPanel
  fire()

  assert.ok(nextPanel.hasAttribute('data-capyclaw-chat-panel'), '新节点必须补上，否则切会话会闪回主区')
  assert.equal(panel.hasAttribute('data-capyclaw-chat-panel'), false, '旧节点的标记要摘掉')
  dispose()
  assert.equal(doc.body.querySelectorAll('[data-capyclaw-chat-panel]').length, 0)
})

test('卸载把页面改动全撤干净：属性、变量、样式、提示', () => {
  const { module, ctx, doc, column, panel } = scene()
  const dispose = module.install(ctx)
  module.reportFailure('手动')
  assert.equal(doc.body.querySelectorAll('[data-capyclaw-chat-slot-notice]').length, 1)

  dispose()
  assert.equal(panel.hasAttribute('data-capyclaw-chat-panel'), false)
  assert.equal(column.hasAttribute('data-capyclaw-chat-host'), false)
  assert.deepEqual(dockVars(doc), { left: '', top: '', width: '', height: '', space: '' })
  assert.equal(doc.body.querySelectorAll('[data-capyclaw-chat-slot-notice]').length, 0)
})

test('装不上要说出来：reportFailure 建可见提示，重复不叠加，clearFailure 撤掉', () => {
  const { doc, module } = load(SOURCE)
  module.reportFailure('测试原因')
  const notices = doc.body.querySelectorAll('[data-capyclaw-chat-slot-notice]')
  assert.equal(notices.length, 1)
  assert.equal(notices[0].textContent, '聊天窗停靠未生效：测试原因')

  module.reportFailure('另一个原因')
  const again = doc.body.querySelectorAll('[data-capyclaw-chat-slot-notice]')
  assert.equal(again.length, 1, '重复报错只更新文案，不叠第二条红条')
  assert.equal(again[0].textContent, '聊天窗停靠未生效：另一个原因')

  module.clearFailure()
  assert.equal(doc.body.querySelectorAll('[data-capyclaw-chat-slot-notice]').length, 0)
})

/* ── 源码级保证（用户明确要求过的两条）──────────────────────────────────── */

test('不许抢绑原生输入框：实现里不得出现 Lexical 的 setRootElement', () => {
  /* 旧实现为了补救「节点被搬走后 editor 失绑」，会调 editor.setRootElement 抢绑。
   * 现在 DOM 不搬，输入框天然是原生那一份，谁都不该去动它。 */
  assert.doesNotMatch(SOURCE, /setRootElement/, '停靠层不得接管原生编辑器的 root')
  assert.doesNotMatch(SOURCE, /__lexicalEditor/, '停靠层不得碰 Lexical 内部字段')
})

test('输入框底下那排统计（tok/s / 上下文 / 缓存命中率）必须原样留着', () => {
  /* 用户 2026-11-30 明确要求原样保留；旧实现写过 [data-composer-dock]{display:none}。 */
  assert.doesNotMatch(SOURCE, /data-composer-dock\]\s*\{\s*display:\s*none/,
    '统计条不许被藏掉')
})

test('窄栏里头部必须能换行，不许向右溢出压到主区', () => {
  /* 用户 2026-11-30 报「左侧顶栏和别的窗口重叠」：原生 header 是 grid 两列，
   * 右列 headerUtilities 是 flex:none，408px 的侧栏装不下那排上下文芯片，
   * 整排向右溢出盖住主区。停靠态必须放开换行，且规则只能作用在面板上。
   * 断言打在运行时生成的 CSS 上（选择器由契约表拼出来，源码里不再是字面量）。 */
  const { module } = load(SOURCE)
  const css = module.CSS
  assert.match(css, /\[class\*="titleRow"\]\{[^}]*flex-wrap:wrap/, '标题行要允许换行')
  assert.match(css, /\[class\*="headerUtilities"\]\{[^}]*flex-wrap:wrap/, '上下文芯片那排也要能换行')
  assert.match(css, /\[class\*="headerUtilities"\]\{[^}]*margin-left:0/, '窄栏不需要 20px 左外边距')
  assert.match(css, /\[data-capyclaw-chat-panel\][^{]*\[class\*="titleRow"\]/, '规则只能作用在停靠面板上')
})

test('图层：聊天窗是内容层，必须低于 shell.overlay（20），主区弹窗才能盖住它', () => {
  /* 2026-11-30 用户报「环境管理弹窗被左侧聊天窗裁掉」：聊天窗写过 z-index:30，
   * 比宿主 shell.overlay 槽位（AppFrame 的 .overlayLayer，z-index:20）还高；
   * overlayLayer 自带层叠上下文，弹窗自己的 z-index（环境管理的 .cenv-root 写 1200）
   * 全被封顶成 20，于是主区弹窗永远在聊天窗下面、左半边被裁掉。
   * 修法是把聊天窗放回内容层（PANEL_LAYER < 20），不是继续抬高弹窗。 */
  const { module } = load(SOURCE)
  assert.equal(typeof module.PANEL_LAYER, 'number')
  assert.ok(module.PANEL_LAYER < 20,
    `聊天窗 z-index=${module.PANEL_LAYER} 必须低于宿主 shell.overlay(20)，否则主区弹窗被聊天窗裁掉`)
  assert.ok(module.PANEL_LAYER >= 1, '聊天窗还要盖住侧栏列自己的列表内容')
  const css = module.CSS
  assert.match(css,
    new RegExp('\\[' + module.PANEL_ATTR + '\\]\\{[^}]*z-index:' + module.PANEL_LAYER + ' !important'),
    '停靠面板必须用 PANEL_LAYER，不许再写死别的层号')
  assert.match(css,
    new RegExp('\\[' + module.PLACEHOLDER_ATTR + '\\]\\{[^}]*z-index:' + module.PANEL_LAYER),
    '占位卡与面板同层，别单独抬')
})

test('宿主耦合只有一处：CSS 里的哈希类名必须全部来自契约表', () => {
  /* 「更解耦 更可解释」的机器约束：宿主选择器散落到业务代码里就说明契约表被绕过了。
   * 以后要接新的宿主锚点，只能加进 HOST_CONTRACT，否则这条会红。 */
  const { module } = load(SOURCE)
  const declared = new Set(
    Object.values(module.CONTRACT).map((rule) => rule.selector).filter(Boolean),
  )
  const used = module.CSS.match(/\[class\*="[^"]+"\]/g) || []
  assert.ok(used.length > 0, 'CSS 里应该用到宿主类名')
  for (const sel of used) assert.ok(declared.has(sel), `CSS 用了契约表之外的选择器：${sel}`)
})

test('契约表每项都能自己解释：有 what / why / degrade（或 attr）', () => {
  const { module } = load(SOURCE)
  for (const [key, rule] of Object.entries(module.CONTRACT)) {
    assert.ok(rule.selector || rule.attr, `${key} 必须有 selector 或 attr`)
    assert.equal(typeof rule.what, 'string', `${key} 缺 what`)
    assert.equal(typeof rule.why, 'string', `${key} 缺 why`)
    assert.equal(typeof rule.degrade, 'string', `${key} 缺 degrade（缺了会怎样）`)
  }
})

test('diagnose() 一眼看清：锚点、原因码、几何', () => {
  const { doc, module, ctx } = scene()
  assert.equal(typeof module.diagnose, 'function')
  const before = module.diagnose()
  assert.equal(before.active, false)
  assert.equal(before.reason, null)
  const dispose = module.install(ctx)
  const after = module.diagnose()
  assert.equal(after.active, true)
  assert.equal(after.mode, 'fill')
  assert.ok(after.geometry.width.endsWith('px'))
  for (const key of Object.keys(module.CONTRACT)) {
    assert.equal(typeof after.anchors[key], 'boolean', `anchors.${key} 应该是布尔`)
  }
  dispose()
  assert.equal(module.diagnose().active, false)
})

/* ── 全局面板占用主区（插件页 / 市场）：不报错，改放「返回对话」占位卡 ──────────
 * 用户 2026-11-30 问「为什么预览插件时左边聊天窗就消失了」：主区是 keyed 槽位，
 * 同一时刻只渲染一条注册（会话 或 某个全局面板），插件页打开时会话面板整棵被卸载。
 * 那是宿主的结构行为，不是故障——认出来就放占位卡，认不出来才按旧逻辑报红条。 */

/** 模拟 AppFrame 切到全局面板：会话面板被卸载，主区面板打上 data-global-panel。 */
function enterGlobalPanel(env, panelId = 'plugins') {
  env.mainPanel.removeChild(env.panel)
  env.state.chat = null
  env.mainPanel.setAttribute('data-global-panel', '')
  if (env.ctx.layout) {
    env.ctx.layout.panelInfo = { getSnapshot: () => ({ activePanelId: panelId }) }
  }
}

/** selectPanel(null) 之后：会话面板重新挂回主区。 */
function leaveGlobalPanel(env) {
  env.mainPanel.removeAttribute('data-global-panel')
  env.mainPanel.appendChild(env.panel)
  env.state.chat = env.panel
  if (env.ctx.layout) {
    env.ctx.layout.panelInfo = { getSnapshot: () => ({ activePanelId: null }) }
  }
}

const cardsOf = doc => doc.body.querySelectorAll('[data-capyclaw-chat-placeholder]')
const noticesOf = doc => doc.body.querySelectorAll('[data-capyclaw-chat-slot-notice]')
const childNamed = (card, name) => card.children.find(c => c.className === name)

test('全局面板占用主区：不报错、左列出现「返回对话」占位卡，按钮调 layout.selectPanel(null)', () => {
  const env = scene()
  const calls = []
  env.ctx.layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: null }) },
    selectPanel: id => calls.push(id),
  }
  const dispose = env.module.install(env.ctx)
  enterGlobalPanel(env)
  fire()

  assert.equal(noticesOf(env.doc).length, 0,
    '主区被插件页占用是宿主的结构行为，不是故障，不许弹红条')
  const cards = cardsOf(env.doc)
  assert.equal(cards.length, 1, '左列要有一张说明卡，而不是空白')
  assert.equal(childNamed(cards[0], 'title').textContent, '插件页已打开')
  const action = childNamed(cards[0], 'action')
  assert.equal(action.textContent, '返回对话')

  action.onclick()
  assert.deepEqual(calls, [null], '「返回对话」必须走宿主的 selectPanel(null)')

  dispose()
  assert.equal(cardsOf(env.doc).length, 0, '卸载不许留卡')
})

test('会话回来：占位卡撤掉，停靠恢复', () => {
  const env = scene()
  env.ctx.layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: null }) },
    selectPanel: () => {},
  }
  const dispose = env.module.install(env.ctx)
  enterGlobalPanel(env)
  fire()
  assert.equal(cardsOf(env.doc).length, 1)

  leaveGlobalPanel(env)
  fire()
  assert.equal(cardsOf(env.doc).length, 0, '回到会话，占位卡要撤')
  assert.ok(env.panel.hasAttribute('data-capyclaw-chat-panel'), '回到会话要重新停靠')
  assert.equal(dockVars(env.doc).width, '420px')
  dispose()
})

test('没有布局服务时退回 DOM 判据；返回失败要说清楚，不静默', () => {
  const env = scene()
  const dispose = env.module.install(env.ctx) /* 无 ctx.layout：只能靠 data-global-panel */
  enterGlobalPanel(env)
  fire()

  const cards = cardsOf(env.doc)
  assert.equal(cards.length, 1, 'DOM 判据也要认得出全局面板')
  childNamed(cards[0], 'action').onclick()
  assert.match(childNamed(cards[0], 'detail').textContent, /返回失败/,
    '既没布局服务也没有会话行时，必须在卡上说明怎么办，不能点了没反应')
  dispose()
})

test('会话面板缺失又没有全局面板：仍按旧行为报「找不到会话面板」', () => {
  const env = scene()
  const dispose = env.module.install(env.ctx)
  env.mainPanel.removeChild(env.panel)
  env.state.chat = null
  for (let i = 0; i < 12; i++) fire()

  const notices = noticesOf(env.doc)
  assert.equal(notices.length, 1, '真丢了面板还是要看得见')
  assert.match(notices[0].textContent, /找不到会话面板/)
  assert.equal(cardsOf(env.doc).length, 0, '认不出全局面板时不许假装占位卡')
  dispose()
})

test('失败原因用命名码，不再散落中文自由文本', () => {
  const { module } = load(SOURCE)
  assert.equal(typeof module.REASON, 'object')
  for (const code of Object.values(module.REASON)) assert.match(String(code), /^[a-z-]+$/)
})

test('不得再有「搬节点」的写法（这是聊天窗容易丢的根源）', () => {
  assert.doesNotMatch(SOURCE, /appendChild\(chat\)/, '禁止把面板搬进别的容器')
  assert.doesNotMatch(SOURCE, /patchParent/, '不需要给 React 的父节点打容错补丁')
})

/* ── 侧栏列兜底链（macOS 不加载 window-kit，全靠这条内联链） ────────────────
 * 背景：底行锚点是 CSS modules 哈希类名（_footArea），宿主一换版本就可能对不上；
 * 对不上时以前直接「保持原生」——用户看到的就是「左侧没有聊天窗口」且**没有任何提示**。
 * 现在退到会话行（[data-row-key^="session:"]，跨插件契约）再退到类名别名。 */

/** 只装内联兜底链（require('@capyclaw/window-kit') 抛错），并按给定锚点造页面。 */
function fallbackScene(anchor) {
  const { doc, state, module, ctx } = load(SOURCE, { externalKit: false })

  const column = sized(new FakeNode('div'), 0, 76, 420, 964)
  if (anchor === 'foot') {
    const foot = sized(new FakeNode('div'), 0, 1000, 420, 40)
    foot.setAttribute('class', '_footArea_x1y2z')
    column.appendChild(foot)
  }
  if (anchor === 'sessions') {
    const row = sized(new FakeNode('div'), 0, 200, 420, 32)
    row.setAttribute('data-row-key', 'session:abc123')
    column.appendChild(row)
  }
  if (anchor === 'name') column.setAttribute('class', '_sideBar_x1y2z')
  doc.body.appendChild(column)

  const mainPanel = sized(new FakeNode('div'), 420, 76, 1500, 964)
  const panel = sized(new FakeNode('div'), 420, 76, 1500, 964)
  const content = sized(new FakeNode('div'), 420, 152, 1500, 888)
  content.setAttribute('data-conversation-content', '')
  panel.appendChild(content)
  mainPanel.appendChild(panel)
  doc.body.appendChild(mainPanel)

  state.chat = panel /* 内联兜底要用 DOM 找；这里跟着给一份，双保险 */
  return { doc, state, module, ctx, column, panel, content, mainPanel }
}

test('底行类名对不上：退到会话行往上找列，照样停靠（macOS 的典型失败）', () => {
  const env = fallbackScene('sessions')
  const dispose = env.module.install(env.ctx)
  assert.ok(env.panel.hasAttribute('data-capyclaw-chat-panel'), '会话行在手就必须认出侧栏列')
  assert.equal(env.doc.documentElement.style.getPropertyValue('--capyclaw-chat-left'), '0px')
  assert.equal(env.doc.documentElement.style.getPropertyValue('--capyclaw-chat-width'), '420px')
  const diag = env.module.diagnose()
  assert.equal(diag.columnSource, 'sessions', 'diagnose 要说清是靠哪一级认出来的')
  assert.equal(env.doc.body.querySelectorAll('[data-capyclaw-chat-slot-notice]').length, 0, '认出来了就不许报错')
  dispose()
})

test('底行和会话行都没有：退到类名别名，别直接放弃', () => {
  const env = fallbackScene('name')
  const dispose = env.module.install(env.ctx)
  assert.ok(env.panel.hasAttribute('data-capyclaw-chat-panel'))
  assert.equal(env.module.diagnose().columnSource, 'name')
  dispose()
})

test('一级锚点在场时优先用它（diagnose 报 foot）', () => {
  const env = fallbackScene('foot')
  const dispose = env.module.install(env.ctx)
  assert.equal(env.module.diagnose().columnSource, 'foot', '精确锚点优先，兜底不许抢')
  dispose()
})

/* ── 0.3 会话面板锚点 ────────────────────────────────────────────────────
 * 0.3 的 DOM（@deepseek-ai/dsh-client-ui-conversation 实读）：
 *   div.root[data-phase]                     ← 面板根（ConversationMainPanel）
 *     ├─ header[data-window-drag] → … → div.viewTabs[data-conversation-tabs]
 *     └─ div.body[data-conversation-content][data-conversation-session]
 * 页签与正文分居两棵子树，「content 的父节点」不再是面板根；下面钉死新判据，
 * 以及 window-kit 与内联兜底必须命中同一个节点（判据只有一份）。 */

/** 用真 client.js 字节装载 window-kit：确认外部底座与内联兜底同序同阈值。 */
function loadWindowKit(doc) {
  let captured = null
  const sandboxWindow = { __ModuleLoader__: { load(entry) { captured = entry } } }
  const factory = new Function('window', 'document', 'console', WINDOW_KIT_SOURCE)
  factory(sandboxWindow, doc, { warn() {}, info() {}, log() {} })
  assert.equal(captured.id, '@capyclaw/window-kit')
  return captured.factory(() => { throw new Error('window-kit 不应 require 任何东西') })
}

/** 0.3 形态的最小会话页：页签在 header、正文在 0 高的 display:contents 包装里。 */
function scene03(opts = {}) {
  const doc = makeDocument()
  const column = sized(new FakeNode('div'), 0, 76, 420, 964)
  const foot = sized(new FakeNode('div'), 0, 1000, 420, 40)
  foot.setAttribute('class', '_footArea_x1y2z')
  column.appendChild(foot)
  doc.body.appendChild(column)

  const mainPanel = sized(new FakeNode('div'), 420, 76, 1500, 964)
  const root = sized(new FakeNode('div'), 420, 76, 1500, 964)
  root.setAttribute('data-phase', 'idle')
  const header = sized(new FakeNode('div'), 420, 76, 1500, 64)
  header.setAttribute('data-window-drag', '')
  const tabs = sized(new FakeNode('div'), 500, 90, 210, 28)
  tabs.setAttribute('data-conversation-tabs', '')
  header.appendChild(tabs)
  const wrap = sized(new FakeNode('div'), 420, 140, 1500, 0) /* display:contents 量出 0×0 */
  const content = sized(new FakeNode('div'), 420, 140, 1500, 888)
  content.setAttribute('data-conversation-content', '')
  content.setAttribute('data-conversation-session', 's1')
  if (opts.content !== false) wrap.appendChild(content)
  root.appendChild(header)
  root.appendChild(wrap)
  mainPanel.appendChild(root)
  doc.body.appendChild(mainPanel)

  if (opts.titlebar !== false) {
    doc.documentElement.setAttribute('data-windows-titlebar', '')
    doc.documentElement.setAttribute('data-windows-menu', '')
  }
  const realKit = opts.realKit ? loadWindowKit(doc) : undefined
  const env = load(SOURCE, { document: doc, kit: realKit, externalKit: opts.externalKit })
  env.state.chat = opts.content === false ? null : root
  env.state.box = {
    el: column,
    foot,
    rect: column.rect,
    footRect: { top: 1000, bottom: 1040, height: 40, width: 420, left: 0, right: 420 },
    footRelocated: false,
  }
  return { ...env, column, panel: root, root, wrap, content, mainPanel, header, tabs }
}

test('0.3 结构：内联兜底（macOS 不加载 window-kit）把面板根当锚点，不钉在 0×0 包装上', () => {
  const env = scene03({ externalKit: false })
  const dispose = env.module.install(env.ctx)
  assert.ok(env.root.hasAttribute(env.module.PANEL_ATTR), '面板根要被标记')
  assert.equal(env.wrap.hasAttribute(env.module.PANEL_ATTR), false, '0×0 包装不许被当成面板')
  assert.equal(env.content.hasAttribute(env.module.PANEL_ATTR), false, '正文节点不是面板根')
  const diag = env.module.diagnose()
  assert.equal(diag.anchorLevel, 'tabs+content', 'diagnose 要说清是页签+正文的共同祖先')
  assert.equal(dockVars(env.doc).width, '420px')
  dispose()
})

test('0.3 结构：外部 window-kit 与内联兜底命中同一个节点（判据只有一份）', () => {
  const env = scene03({ realKit: true })
  const kitAnchor = env.kit.conversationAnchor()
  assert.equal(kitAnchor.node, env.root)
  assert.equal(kitAnchor.level, 'tabs+content')

  const dispose = env.module.install(env.ctx)
  const diag = env.module.diagnose()
  assert.equal(diag.anchorLevel, kitAnchor.level, '两边级数必须一致')
  assert.ok(env.root.hasAttribute(env.module.PANEL_ATTR), '外部底座也把面板根标记上')
  dispose()
})

test('切会话瞬态：会话面板量不出尺寸时保持原地不动，绝不把 AppFrame 的 _mainPanel 当聊天窗钉走', () => {
  const env = scene03({ realKit: true })
  env.mainPanel.setAttribute('class', 'mP3x-q_mainPanel') /* DSH AppFrame 主区外壳的真实类名记号 */
  /* 模拟切会话那一两拍：正文节点在，但页签与会话面板根还没量出尺寸。 */
  sized(env.tabs, 500, 90, 0, 0)
  sized(env.root, 420, 76, 0, 0)
  const dispose = env.module.install(env.ctx)
  assert.equal(env.mainPanel.hasAttribute(env.module.PANEL_ATTR), false,
    '_mainPanel 是宿主布局，不能被打上聊天窗标记（fixed 会把舞台几何一起带进左列）')
  assert.equal(env.root.hasAttribute(env.module.PANEL_ATTR), false, '面板量不出尺寸先不钉')
  assert.equal(dockVars(env.doc).width, '', '不该写任何停靠几何变量')

  /* 下一拍尺寸恢复 → 正常停靠（不是永久瘫痪）。 */
  sized(env.tabs, 500, 90, 210, 28)
  sized(env.root, 420, 76, 1500, 964)
  fire()
  assert.ok(env.root.hasAttribute(env.module.PANEL_ATTR), '尺寸恢复后停靠照常生效')
  assert.equal(env.mainPanel.hasAttribute(env.module.PANEL_ATTR), false)
  dispose()
})

test('hero（无正文、有页签）：继续等，不弹「找不到会话面板」红条', () => {
  const env = scene03({ realKit: true, content: false })
  const dispose = env.module.install(env.ctx)
  for (let i = 0; i < 20; i++) fire()

  assert.equal(noticesOf(env.doc).length, 0, '有会话壳就不许 12 拍报死')
  assert.equal(env.module.diagnose().anchorLevel, 'shell')
  assert.equal(env.root.hasAttribute(env.module.PANEL_ATTR), false, 'hero 期间不强行停靠')
  dispose()
})

test('真丢了面板：红条文案带每级实测尺寸，截图就能定位卡在哪一级', () => {
  const env = scene03({ realKit: true })
  env.mainPanel.removeChild(env.root) /* 全局面板占位时会话面板被整棵卸载 */
  env.state.chat = null
  const dispose = env.module.install(env.ctx)
  for (let i = 0; i < 12; i++) fire()

  const notices = noticesOf(env.doc)
  assert.equal(notices.length, 1)
  assert.match(notices[0].textContent, /找不到会话面板：候选 /, '报死必须带上候选实测尺寸')
  assert.equal(env.module.diagnose().anchorLevel, null)
  assert.match(env.module.diagnose().anchorSummary, /候选 /)
  dispose()
})

/* ── 停靠首帧 CSS 定位 ──────────────────────────────────────────────────────
 * 切会话时 DSH 重挂会话根：在 JS（MutationObserver → place()）补上 PANEL_ATTR 之前，
 * 新根会按原生布局先画出 1~几帧。停靠态标记与几何变量跨会话保留，CSS 直接命中新根，
 * 让它的第一帧就落到左列。 */

test('停靠文档级标记：install 成功停靠后 html 有 data-capyclaw-chat-docked，dispose 后移除', () => {
  const env = scene()
  assert.equal(env.doc.documentElement.hasAttribute('data-capyclaw-chat-docked'), false)
  const dispose = env.module.install(env.ctx)
  assert.ok(env.doc.documentElement.hasAttribute('data-capyclaw-chat-docked'),
    '停靠成功要在 documentElement 上留文档级标记')
  dispose()
  assert.equal(env.doc.documentElement.hasAttribute('data-capyclaw-chat-docked'), false,
    '卸载必须把文档级停靠标记摘干净')
})

test('停靠首帧 CSS：文档级标记直接命中会话面板根，且后缀分别挂在两个分支上', () => {
  const env = scene03()
  const dispose = env.module.install(env.ctx)
  const css = env.state.styles.get(env.module.STYLE_ID)
  assert.equal(typeof css, 'string', '停靠样式必须注入')
  assert.ok(css.includes('html[data-capyclaw-chat-docked]'), 'CSS 要有停靠文档级标记的选择器')
  assert.ok(css.includes('[data-phase]'), '选择器要认会话面板根的 data-phase')
  assert.ok(css.includes('_root'), '选择器要认 ConversationMainPanel 根的 _root 类名记号')
  const headerRule = '[data-capyclaw-chat-panel] > header,'
    + 'html[data-capyclaw-chat-docked] [class*="_mainPanel"] [data-phase][class*="_root"] > header{'
  assert.ok(css.includes(headerRule), 'suffix 必须分别拼到两个完整选择器上，不能只挂在最后一段')
  dispose()
})

test('切会话重挂根节点：JS 补标记之前停靠标记仍在（CSS 立即命中新根），fire 后新根拿到 PANEL_ATTR', () => {
  const env = scene03()
  env.mainPanel.setAttribute('class', 'mP3x-q_mainPanel')
  env.root.setAttribute('class', 'an3WzG_root')
  const dispose = env.module.install(env.ctx)
  assert.ok(env.root.hasAttribute(env.module.PANEL_ATTR))
  assert.ok(env.doc.documentElement.hasAttribute('data-capyclaw-chat-docked'))

  /* 模拟 React 切换会话：旧根摘下，新根以原生布局挂进主区（还带着 data-phase 和 _root 类名）。 */
  env.mainPanel.removeChild(env.root)
  const nextRoot = sized(new FakeNode('div'), 420, 76, 1500, 964)
  nextRoot.setAttribute('class', 'an3WzG_root')
  nextRoot.setAttribute('data-phase', 'idle')
  const nextHeader = sized(new FakeNode('div'), 420, 76, 1500, 64)
  const nextTabs = sized(new FakeNode('div'), 500, 90, 210, 28)
  nextTabs.setAttribute('data-conversation-tabs', '')
  nextHeader.appendChild(nextTabs)
  const nextContent = sized(new FakeNode('div'), 420, 140, 1500, 888)
  nextContent.setAttribute('data-conversation-content', '')
  nextContent.setAttribute('data-conversation-session', 's2')
  nextRoot.appendChild(nextHeader)
  nextRoot.appendChild(nextContent)
  env.mainPanel.appendChild(nextRoot)
  env.state.chat = nextRoot

  /* 还没跑 place()：停靠标记仍在，CSS 选择器已能直接命中新根（首帧即左列几何）。 */
  assert.ok(env.doc.documentElement.hasAttribute('data-capyclaw-chat-docked'),
    '切会话期间停靠标记必须保持，新根第一帧才能被 CSS 命中')
  assert.equal(nextRoot.hasAttribute(env.module.PANEL_ATTR), false)
  assert.equal(dockVars(env.doc).width, '420px', '几何变量跨会话保留')

  fire()
  assert.ok(nextRoot.hasAttribute(env.module.PANEL_ATTR), 'JS 补拍后新根要拿到 PANEL_ATTR')
  assert.equal(env.root.hasAttribute(env.module.PANEL_ATTR), false, '旧根标记要摘掉')
  dispose()
})
