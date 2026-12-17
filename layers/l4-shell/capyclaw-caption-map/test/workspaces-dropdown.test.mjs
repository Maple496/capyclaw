/**
 * 工作区收藏夹（顶栏按分组文件夹按钮 + 各自下拉）机械单测。
 *
 * 与 fixed-sidebar.test.mjs 同套路：读 client.js 源码 → new Function 注入假 DOM，
 * 不依赖真实浏览器。本文件的假 DOM 比 fixed-sidebar 那份 richer：region map 效应
 * 用到 :has / class*= / 属性前缀 / 后代组合选择器与 closest/matches，这里实现一个
 * 覆盖这些形态的最小选择器引擎。
 *
 * 覆盖：第二行排布几何（frame padding 挤占下方空间）、每组一枚文件夹按钮、
 * 独立标记（不共用 MARK）、按组过滤的下拉内容、
 * 开合/切换/互斥、点会话行/搜索结果行收起、行内操作条/组头保持开、Esc（含搜索展开
 * 豁免）、收起组自动展开、搜索态树卸载时按钮保持、折叠/drawer/纯 web 让位还原、
 * 分组改名/删除对账、卸载还原。
 * 另覆盖：展开态「更多」统一收拢（触发几何/宿主进浮窗/开合互斥/折叠让位还原）、
 * 预留栏位（接「更多」右缘、挂载锚 acquire/release 契约、多租约）、
 * 三插件链路集成（tabs 挂真实 mount；keeper 只读投影宿主真源，三动作转交，客户端零持久化）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SOURCE = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

const MARK = 'data-capyclaw-caption-map'
const SRC_MARK = 'data-capyclaw-caption-map-src'
const WS_MARK = 'data-capyclaw-workspaces-map'
const WS_OPEN = 'data-capyclaw-workspaces-open'
const OTHERS_OPEN = 'data-capyclaw-others-open'
const WS_TRIGGER_MARK = 'data-capyclaw-workspaces-trigger'
const WS_BTN_PREFIX = 'capyclaw-ws-trigger-'
const WS_FILTER_ID = 'capyclaw-ws-filter'
const WS_ROW = 'data-capyclaw-ws-row'
const WS_ACTIVE = 'data-capyclaw-ws-active'
const OTHERS_TRIGGER_ID = 'capyclaw-others-trigger'
const MORE_TRIGGER_ID = 'capyclaw-more-trigger'
const MORE_OPEN = 'data-capyclaw-more-open'
const MORE_ITEM_MARK = 'data-capyclaw-more-item'
const MORE_PANEL_MARK = 'data-capyclaw-more-panel'
const MORE_ROW_MARK = 'data-capyclaw-more-row'
const MORE_SEATS_MARK = 'data-capyclaw-more-seats'

/* ── 最小选择器引擎 ─────────────────────────────────────────────── */

function parseCompound(str) {
  let s = str.trim()
  const c = { tag: null, tests: [], hasChild: null }
  const hm = s.match(/:has\(>\s*([^)]+)\)/)
  if (hm) { c.hasChild = hm[1].trim(); s = s.replace(hm[0], '') }
  const idm = s.match(/#([\w-]+)/)
  if (idm) { c.tests.push(n => n.id === idm[1]); s = s.replace(idm[0], '') }
  const re = /\[([\w-]+)(?:([~^$*|]?=)"([^"]*)")?\]/g
  let m
  while ((m = re.exec(s))) {
    const [, attr, op, val] = m
    if (!op) c.tests.push(n => n.hasAttribute(attr))
    else if (op === '=') c.tests.push(n => n.getAttribute(attr) === val)
    else if (op === '^=') c.tests.push(n => (n.getAttribute(attr) || '').startsWith(val))
    else if (op === '*=') c.tests.push(n => (n.getAttribute(attr) || '').includes(val))
    else throw new Error('unsupported attribute op: ' + op)
  }
  s = s.replace(re, '')
  const tm = s.match(/^[a-zA-Z][\w-]*/)
  if (tm) c.tag = tm[0].toLowerCase()
  return c
}
function matchCompound(node, c) {
  if (c.tag && node.tagName.toLowerCase() !== c.tag) return false
  for (const t of c.tests) if (!t(node)) return false
  if (c.hasChild) {
    const inner = parseCompound(c.hasChild)
    if (!node.children.some(ch => matchCompound(ch, inner))) return false
  }
  return true
}
function parsePart(part) {
  /* :has(...) 内部可能含 '>' 子组合符——先藏起来，别让外层组合符归一化撕碎它 */
  const stash = []
  const guarded = part.trim().replace(/:has\([^)]*\)/g, m => { stash.push(m); return '\u0001' + (stash.length - 1) + '\u0001' })
  const toks = guarded.replace(/\s*>\s*/g, ' > ').split(/\s+/)
  const seq = []
  let comb = ' '
  for (let t of toks) {
    if (t === '>') { comb = '>'; continue }
    t = t.replace(/\u0001(\d+)\u0001/g, (_, i) => stash[+i])
    seq.push({ c: parseCompound(t), comb })
    comb = ' '
  }
  return seq
}
function matchPart(node, seq) {
  if (!matchCompound(node, seq[seq.length - 1].c)) return false
  let cur = node
  for (let i = seq.length - 2; i >= 0; i--) {
    const rel = seq[i + 1].comb
    if (rel === '>') {
      cur = cur.parentElement
      if (!cur || !matchCompound(cur, seq[i].c)) return false
    } else {
      cur = cur.parentElement
      while (cur && !matchCompound(cur, seq[i].c)) cur = cur.parentElement
      if (!cur) return false
    }
  }
  return true
}
function matchesSel(node, sel) {
  return sel.split(',').some(p => matchPart(node, parsePart(p)))
}
function dfs(root, pred, includeSelf) {
  if (includeSelf && pred(root)) return root
  for (const ch of root.children) {
    const r = dfs(ch, pred, true)
    if (r) return r
  }
  return null
}

/* ── 假 DOM ─────────────────────────────────────────────────────── */

function makeStyle() {
  const s = {}
  let css = ''
  Object.defineProperty(s, 'cssText', {
    get: () => css,
    set: v => { css = v; for (const k of Object.keys(s)) delete s[k] },
    enumerable: false,
    configurable: true,
  })
  s.setProperty = (k, v) => { s[k] = v }
  s.removeProperty = k => { delete s[k] }
  s.getPropertyValue = k => (k in s ? String(s[k]) : '')
  return s
}

let doc = null
class FakeNode {
  constructor(tag) {
    this.tagName = tag.toUpperCase()
    this.attrs = {}
    this.children = []
    this.parentElement = null
    this.style = makeStyle()
    this.dataset = {}
    this._handlers = {}
    this._rect = { left: 0, top: 0, width: 64, height: 28 }
    /* 内容高（滚动内容）：默认等于布局高，测试可单独压低布局高模拟祖先挤压 */
    this._scrollHeight = null
    this._html = ''
    this.textContent = ''
    this.id = ''
    this.type = ''
  }
  get offsetHeight() { return this.getBoundingClientRect().height }
  get scrollHeight() { return this._scrollHeight == null ? this.offsetHeight : this._scrollHeight }
  /* innerHTML 只解析 <span>…</span> 载体的文字（按钮标签对账要用），svg markup 留作字符串 */
  get innerHTML() { return this._html }
  set innerHTML(v) {
    this._html = v
    for (const ch of this.children) { ch.parentElement = null; ch.parentNode = null }
    this.children.length = 0
    const re = /<span[^>]*>([^<]*)<\/span>/g
    let m
    while ((m = re.exec(v))) {
      const sp = new FakeNode('span')
      sp.textContent = m[1]
      this.appendChild(sp)
    }
  }
  get isConnected() {
    let n = this
    while (n.parentElement) n = n.parentElement
    return n === doc.documentElement
  }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v) }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null }
  hasAttribute(k) { return k in this.attrs }
  removeAttribute(k) { delete this.attrs[k] }
  appendChild(ch) { ch.parentElement = this; ch.parentNode = this; this.children.push(ch); return ch }
  removeChild(ch) { const i = this.children.indexOf(ch); if (i >= 0) this.children.splice(i, 1); ch.parentElement = null; ch.parentNode = null; return ch }
  remove() {
    if (!this.parentElement) return
    const i = this.parentElement.children.indexOf(this)
    if (i >= 0) this.parentElement.children.splice(i, 1)
    this.parentElement = null
    this.parentNode = null
  }
  addEventListener(t, fn) { (this._handlers[t] = this._handlers[t] || []).push(fn) }
  removeEventListener(t, fn) {
    const a = this._handlers[t]
    if (a) this._handlers[t] = a.filter(f => f !== fn)
  }
  getBoundingClientRect() {
    /* 真实浏览器里 fixed 定位写进 style 后 rect 跟着变：假 DOM 也从 style 推导 */
    const r = this._rect
    const px = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null }
    const left = px(this.style.left) ?? r.left
    const top = px(this.style.top) ?? r.top
    const width = px(this.style.width) ?? r.width
    const height = px(this.style.height) ?? r.height
    return { left, top, width, height, right: left + width, bottom: top + height }
  }
  contains(other) { let n = other; while (n) { if (n === this) return true; n = n.parentElement } return false }
  matches(sel) { return matchesSel(this, sel) }
  closest(sel) { let n = this; while (n) { if (matchesSel(n, sel)) return n; n = n.parentElement } return null }
  querySelector(sel) { return dfs(this, n => matchesSel(n, sel), false) }
  querySelectorAll(sel) {
    const out = []
    const walk = n => { for (const ch of n.children) { if (matchesSel(ch, sel)) out.push(ch); walk(ch) } }
    walk(this)
    return out
  }
  click() { for (const fn of this._handlers.click || []) fn({ preventDefault() {}, stopPropagation() {}, target: this }) }
}

function makeDoc() {
  const html = new FakeNode('html')
  const head = new FakeNode('head')
  const body = new FakeNode('body')
  html.appendChild(head)
  html.appendChild(body)
  const d = {
    documentElement: html,
    head,
    body,
    _h: {},
    createElement: t => new FakeNode(t),
    getElementById: id => dfs(html, n => n.id === id, true),
    querySelector: sel => dfs(html, n => matchesSel(n, sel), true),
    querySelectorAll: sel => {
      const out = []
      const walk = n => { if (matchesSel(n, sel)) out.push(n); for (const ch of n.children) walk(ch) }
      walk(html)
      return out
    },
    addEventListener(t, fn) { (d._h[t] = d._h[t] || []).push(fn) },
    removeEventListener(t, fn) { const a = d._h[t]; if (a) d._h[t] = a.filter(f => f !== fn) },
  }
  return d
}

const observers = []
class FakeMO {
  constructor(cb) { this.cb = cb; observers.push(this) }
  observe() {}
  disconnect() { this.dead = true }
}

/* ── 场景 ───────────────────────────────────────────────────────── */

function el(tag, attrs, rect) {
  const n = new FakeNode(tag)
  for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v)
  if (rect) n._rect = rect
  return n
}

/** 摆一个展开态 Windows 标题栏场景；两个工作区分组 g1/g2。
    withWs=false 不挂工作区区域；g2Expanded=false 模拟收起组（会话行未挂载）。 */
function scene({ withWs = true, titlebar = true, g2Expanded = true } = {}) {
  doc = makeDoc()
  observers.length = 0
  const html = doc.documentElement
  if (titlebar) html.setAttribute('data-windows-titlebar', '')

  const menubar = el('div', { 'data-windows-menu': '' }, { left: 84, top: 0, width: 200, height: 40 })
  doc.body.appendChild(menubar)

  const frame = el('div', { 'data-shell-bottom': '' }, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body.appendChild(frame)
  const sidebarCol = el('div', { class: 'sidebarCol_x' })
  frame.appendChild(sidebarCol)

  const logoRow = el('div', { class: 'logoRow_x' })
  sidebarCol.appendChild(logoRow)
  const brand = el('span', { class: 'brand_x' }, { left: 12, top: 6, width: 28, height: 28 })
  logoRow.appendChild(brand)
  const nsBtn = el('button', { class: 'newSession_x' })
  sidebarCol.appendChild(nsBtn)

  const scrollArea = el('div', { class: 'scrollArea_x' })
  sidebarCol.appendChild(scrollArea)
  const nav = el('nav', { class: 'panelList_x' }, { left: 0, top: 100, width: 224, height: 300 })
  scrollArea.appendChild(nav)
  nav.appendChild(el('button', { class: 'panelRow_x', 'aria-label': '插件' }))

  const regionArea = el('div', { class: 'regionArea_x' })
  scrollArea.appendChild(regionArea)
  let wsRoot = null, header = null, listArea = null, searchDiv = null, searchInput = null
  let g1Row = null, g1Text = null, s1Row = null, rowActionsBtn = null, searchRow = null
  let g2Row = null, g2Text = null, s2Row = null
  if (withWs) {
    wsRoot = el('div', { class: 'root_x' }, { left: 0, top: 140, width: 420, height: 400 })
    regionArea.appendChild(wsRoot)
    header = el('div', { 'data-sidebar-workspace-header': '' })
    wsRoot.appendChild(header)
    searchDiv = el('div', { class: 'search_x' })
    header.appendChild(searchDiv)
    searchInput = el('input', {})
    searchDiv.appendChild(searchInput)
    listArea = el('div', { 'data-sidebar-list-area': '' })
    wsRoot.appendChild(listArea)
    g1Row = el('div', { 'data-row-key': 'workspace:g1', role: 'treeitem', 'aria-expanded': 'true' })
    g1Text = el('span', { class: 'projectText_x' })
    g1Text.textContent = 'JPFQ'
    g1Row.appendChild(g1Text)
    listArea.appendChild(g1Row)
    s1Row = el('div', { 'data-row-key': 'session:s1', class: 'sessionRow_x', role: 'treeitem' })
    listArea.appendChild(s1Row)
    const actions = el('span', { class: 'rowActions_x' })
    s1Row.appendChild(actions)
    rowActionsBtn = el('button', { 'aria-label': '会话操作' })
    actions.appendChild(rowActionsBtn)
    g2Row = el('div', { 'data-row-key': 'workspace:g2', role: 'treeitem', 'aria-expanded': g2Expanded ? 'true' : 'false' })
    g2Text = el('span', { class: 'projectText_x' })
    g2Text.textContent = 'dev'
    g2Row.appendChild(g2Text)
    listArea.appendChild(g2Row)
    s2Row = el('div', { 'data-row-key': 'session:s2', class: 'sessionRow_x', role: 'treeitem' })
    if (g2Expanded) listArea.appendChild(s2Row)
    searchRow = el('div', { class: 'searchResultRow_x', role: 'treeitem' })
    listArea.appendChild(searchRow)
  }

  const footArea = el('div', { class: 'footArea_x' }, { left: 0, top: 760, width: 300, height: 40 })
  sidebarCol.appendChild(footArea)
  footArea.appendChild(el('div', { 'data-slot': 'settings.launcher' }))
  footArea.appendChild(el('div', { 'data-slot': 'sidebar.footer.action' }))

  return { html, menubar, frame, sidebarCol, scrollArea, nav, regionArea, wsRoot, header, listArea, searchDiv, searchInput, g1Row, g1Text, s1Row, rowActionsBtn, searchRow, g2Row, g2Text, s2Row, footArea, brand, nsBtn }
}

function load(opts = {}) {
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: { load(m) { win._mod = m } },
    __DSH_CAPTION_MAP__: {},
  }
  const gcs = n => ({ display: 'flex', visibility: 'visible', containerType: n.style.containerType || 'normal' })
  /* setTimeout 同步执行并返回 0：schedule() 立即可重入，pass 内 timer=0 收敛 */
  const st = fn => { fn(); return 0 }
  const ct = () => {}
  const cons = { info() {}, warn() {}, log() {} }
  new Function('window', 'document', 'MutationObserver', 'ResizeObserver', 'setTimeout', 'clearTimeout', 'console', 'Element', 'getComputedStyle', SOURCE)(
    win, doc, FakeMO, undefined, st, ct, cons, FakeNode, gcs,
  )
  const disposers = []
  const provided = {}
  const ctx = {
    effect(fn) { disposers.push(fn()) },
    provide(name, svc) { provided[name] = svc; return () => { delete provided[name] } },
    get(name) { return opts.services ? opts.services[name] : undefined },
  }
  win._mod.factory({ async: () => Promise.resolve({}) }).apply(ctx)
  return { win, disposers, provided }
}

const docClick = target => { for (const fn of doc._h.click || []) fn({ target }) }
const docEsc = target => { for (const fn of doc._h.keydown || []) fn({ key: 'Escape', target }) }
const rerun = () => observers[0].cb() /* region map 的 body MO → schedule → pass */
const wsBtn = key => doc.getElementById(WS_BTN_PREFIX + key)
const wsBtns = () => doc.querySelectorAll('[' + WS_TRIGGER_MARK + ']')
const filterCss = () => { const t = doc.getElementById(WS_FILTER_ID); return t ? t.textContent : '' }
const othersTrigger = () => doc.getElementById(OTHERS_TRIGGER_ID)
const moreTrigger = () => doc.getElementById(MORE_TRIGGER_ID)
const extraSlot = () => doc.getElementById('capyclaw-extra-slot')
const openWs = key => wsBtn(key || 'g1').click()
const SHOW = key => '[data-row-key="' + key + '"]{display:flex!important}'

/* ── 用例 ───────────────────────────────────────────────────────── */

test('展开态：每组一枚文件夹按钮按序排布，根映射成浮窗（独立标记）', () => {
  const s = scene()
  load()
  assert.ok(s.wsRoot.hasAttribute(WS_MARK), '根带工作区标记')
  assert.ok(!s.wsRoot.hasAttribute(MARK), '不共用通用 MARK（横排规则会毁纵向布局）')
  assert.equal(s.wsRoot.style.position, 'fixed')
  assert.equal(s.wsRoot.style.top, '80px') /* capH 40 + 第二行 36 + 4 */
  /* 第二行从窗左 12px 起排（不再接「其他」右侧） */
  assert.equal(s.wsRoot.style.left, '12px')
  assert.equal(s.wsRoot.style.width, '360px')
  assert.equal(s.wsRoot.style.zIndex, '1090')
  assert.ok(s.regionArea.hasAttribute(SRC_MARK), '原父容器留白收掉')
  assert.ok(s.html.hasAttribute(WS_ROW), '第二行占位属性在 html 上')
  /* 展开态走「更多」收拢：第一行左起仅一枚「更多」触发按钮，
     鲸鱼/侧栏开关/菜单栏/底部入口行/面板列表都收进它的浮窗 */
  assert.equal(moreTrigger().style.left, '12px')
  assert.equal(moreTrigger().style.top, '6px', '「更多」在第一行垂直居中')
  assert.equal(othersTrigger(), null, '展开态「其他」让位给「更多」')
  assert.equal(wsBtns().length, 2, '两个分组两枚按钮')
  const b1 = wsBtn('g1'), b2 = wsBtn('g2')
  assert.equal(b1.style.left, '12px')
  assert.equal(b1.style.top, '44px', '第二行内垂直居中：40 + (36-28)/2')
  assert.equal(b2.style.left, '82px') /* 12 + 按钮宽 64 + GAP 6 */
  assert.ok(b1.hasAttribute(WS_TRIGGER_MARK))
  assert.equal(b1.getAttribute('data-ws-group'), 'g1')
  assert.equal(b1.getAttribute('aria-haspopup'), 'menu')
  assert.ok(b1.innerHTML.includes('M1.5 3.2'), '文件夹图标')
  assert.equal(b1.querySelector('span').textContent, 'JPFQ')
  assert.equal(b2.querySelector('span').textContent, 'dev')
  assert.ok(!s.html.hasAttribute(WS_OPEN), '默认收起')
  assert.equal(b1.getAttribute('aria-expanded'), 'false')
  assert.equal(b2.getAttribute('aria-expanded'), 'false')
})

test('当前会话所属文件夹高亮：跟随活动标签（含切换在途乐观目标）与未分组', () => {
  scene()
  const wsItems = [
    { workspaceId: 'g1', sessionIds: ['s1'] },
    { workspaceId: 'g2', sessionIds: ['s2'] },
  ]
  load({ services: { workspaces: { list: { getSnapshot: () => ({ phase: 'ready', items: wsItems }) } } } })
  const t1 = el('div', { class: 'cst-tab cst-active', 'data-session-id': 's1' })
  const t2 = el('div', { class: 'cst-tab', 'data-session-id': 's2' })
  doc.body.appendChild(t1)
  doc.body.appendChild(t2)
  rerun()
  assert.ok(wsBtn('g1').hasAttribute(WS_ACTIVE), '活动会话 s1 所属文件夹 g1 高亮')
  assert.ok(!wsBtn('g2').hasAttribute(WS_ACTIVE), '其他文件夹不高亮')
  /* 切换在途：旧 active 还在、新标签带 cst-switching ⇒ 文件夹跟随新目标（不等 keeper 投影） */
  t2.setAttribute('class', 'cst-tab cst-active cst-switching')
  observers[0].cb([{ type: 'attributes', attributeName: 'class', target: t2 }])
  assert.ok(wsBtn('g2').hasAttribute(WS_ACTIVE), '切换在途：文件夹立刻跟到 g2')
  assert.ok(!wsBtn('g1').hasAttribute(WS_ACTIVE), '旧文件夹高亮撤掉')
  /* 宿主跟上：只剩 cst-active */
  t1.setAttribute('class', 'cst-tab')
  t2.setAttribute('class', 'cst-tab cst-active')
  rerun()
  assert.ok(wsBtn('g2').hasAttribute(WS_ACTIVE) && !wsBtn('g1').hasAttribute(WS_ACTIVE), '宿主跟上后仍高亮 g2')
  /* 未归属工作区的会话：ready 快照里没有 ⇒ 不高亮任何文件夹 */
  t2.setAttribute('class', 'cst-tab')
  const t3 = el('div', { class: 'cst-tab cst-active', 'data-session-id': 's3' })
  doc.body.appendChild(t3)
  rerun()
  assert.ok(!wsBtn('g1').hasAttribute(WS_ACTIVE) && !wsBtn('g2').hasAttribute(WS_ACTIVE), '未分组会话不误亮其他文件夹')
  t3.remove()
  t2.setAttribute('class', 'cst-tab cst-active')
  rerun()
  assert.ok(wsBtn('g2').hasAttribute(WS_ACTIVE))
})

test('无 workspaces 服务 / 无标签条时回退原生 folderActive 与 selected 会话行', () => {
  const s = scene()
  const mark = el('span', { class: 'folder_x folderActive_x' })
  s.g2Row.appendChild(mark)
  load()
  rerun()
  assert.ok(wsBtn('g2').hasAttribute(WS_ACTIVE), '原生 folderActive ⇒ 文件夹高亮回退生效')
  assert.ok(!wsBtn('g1').hasAttribute(WS_ACTIVE))
  mark.remove()
  s.s1Row.setAttribute('class', 'sessionRow_x selected_x')
  rerun()
  assert.ok(wsBtn('g1').hasAttribute(WS_ACTIVE), 'selected 会话行归属的文件夹高亮')
  assert.ok(!wsBtn('g2').hasAttribute(WS_ACTIVE))
})

test('预留栏位：接在「更多」右缘同排居中、独立标记；面板列表卸载则一起缺席', () => {
  const s = scene()
  load()
  rerun()
  const slot = extraSlot()
  assert.ok(slot, '占位场注入')
  assert.ok(slot.hasAttribute('data-capyclaw-extra-slot'), '独立标记')
  const o = moreTrigger()
  const oRight = parseFloat(o.style.left) + o.getBoundingClientRect().width
  assert.equal(parseFloat(slot.style.left), oRight + 6, '接在「更多」右缘 + GAP')
  assert.equal(slot.style.top, '6px', '第一行垂直居中')
  assert.equal(slot.style.position, 'fixed')
  assert.ok(slot.innerHTML.indexOf('预留栏位') >= 0, '占位文案')
  assert.equal(slot.getAttribute('role'), 'status')
  /* 面板列表卸载（nav 没了）⇒ 占位场缺席；「更多」还收拢菜单/入口行，仍在 */
  s.nav.remove()
  rerun()
  assert.ok(moreTrigger(), '「更多」仍在（菜单栏/入口行还需收拢）')
  assert.equal(othersTrigger(), null)
  assert.equal(extraSlot(), null)
})

test('预留栏位挂载锚：acquire 交 mount/隐占位/去虚线，release 对称还原，卸载 unprovide', () => {
  const s = scene()
  const { provided, disposers } = load()
  rerun()
  const svc = provided['captionExtra']
  assert.ok(svc, 'ctx.captionExtra 服务已 provide')
  assert.equal(Object.keys(svc).sort().join(','), 'acquire,getMount,release,subscribe', '挂载锚唯一契约四成员')
  assert.equal(svc.getMount(), null, '未 acquire ⇒ 无 mount')
  let notified = 0
  const un = svc.subscribe(() => notified++)
  svc.acquire()
  const slot = extraSlot()
  const mount = doc.getElementById('capyclaw-extra-slot-mount')
  assert.ok(mount && mount.parentElement === slot, 'acquire ⇒ 内层 mount 节点挂在外盒内')
  assert.ok(mount.hasAttribute('data-capyclaw-extra-slot-mount'), 'mount 独立标记')
  assert.equal(slot.querySelector('span').style.display, 'none', '占位文案隐藏')
  assert.ok(slot.hasAttribute('data-occupied'), '外盒 data-occupied（去虚线/限宽）')
  assert.equal(slot.getAttribute('role'), 'group')
  assert.equal(svc.getMount(), mount, 'getMount 返回 mount 节点')
  assert.ok(notified >= 1, 'acquire 向消费者广播')
  svc.release()
  assert.equal(doc.getElementById('capyclaw-extra-slot-mount'), null, 'release ⇒ mount 节点移除')
  assert.equal(slot.querySelector('span').style.display, '', 'release ⇒ 占位文案恢复')
  assert.ok(!slot.hasAttribute('data-occupied'), 'release ⇒ 去 data-occupied')
  assert.equal(slot.getAttribute('role'), 'status', 'release ⇒ 回到占位 role')
  assert.equal(svc.getMount(), null, 'release ⇒ getMount null')
  un()
  disposers.forEach(fn => { if (typeof fn === 'function') fn() })
  assert.equal(provided['captionExtra'], undefined, '卸载 ⇒ unprovide 对称')
  assert.equal(extraSlot(), null, '卸载 ⇒ 占位场移除')
})

test('CSS：预留栏位占用态拉伸修复（right 钉预留区左缘 + 限宽 + mount 均分），未占用回自撑', () => {
  scene()
  load()
  const css = doc.head.children.map(t => t.textContent).join('')
  /* 占用态：left 由编排器钉、right 钉窗口控件预留区左缘 ⇒ width:auto 的 fixed 盒拉伸占满
     剩余宽度（修「只设 left 不设 right ⇒ 内容自撑半截停住、标签 flex-grow 无处可长」） */
  assert.ok(css.includes('[data-capyclaw-extra-slot][data-occupied]{'), '占用态规则存在')
  assert.ok(css.includes('right:150px!important'), '占用态 right 钉预留区左缘（不再 right:auto）')
  assert.ok(css.includes('max-width:calc(100vw - 150px)!important'), '占用态限宽 = 视口 - 预留区')
  assert.ok(css.includes('border:none!important'), '占用态去虚线')
  /* 内层 mount 均分槽宽承载消费者 React 根 */
  assert.ok(css.includes('[data-capyclaw-extra-slot-mount]{'), 'mount 规则存在')
  assert.ok(css.includes('flex:1 1 0!important'), 'mount flex:1 1 0 均分（可长可缩）')
  assert.ok(css.includes('min-width:0!important'), 'mount min-width:0 允许收缩')
  /* 未占用 base：right:auto 回虚线占位盒自撑 */
  assert.ok(css.includes('right:auto!important'), 'base right:auto（未占用自撑）')
  assert.ok(css.includes('max-width:160px!important'), 'base 占位盒限宽 160')
})

test('CSS：浮窗显隐由 html 开关属性驱动，列表席位独立滚动，chevron 只转最后一枚 svg', () => {
  scene()
  load()
  const css = doc.head.children.map(t => t.textContent).join('')
  assert.ok(css.includes('div[' + WS_MARK + ']{position:fixed'))
  assert.ok(css.includes('html[' + WS_OPEN + '] div[' + WS_MARK + ']{opacity:1'))
  assert.ok(css.includes('div[' + WS_MARK + '] [data-sidebar-list-area]{flex:1 1 auto'))
  assert.ok(css.includes('overflow-y:auto'))
  assert.ok(css.includes('[data-capyclaw-workspaces-trigger]{position:fixed'))
  assert.ok(css.includes('[aria-expanded="true"] svg:last-child{transform:rotate(180deg)'), '文件夹图标不跟着转')
  assert.ok(css.includes('[' + WS_TRIGGER_MARK + '][' + WS_ACTIVE + ']{'), '当前会话所属文件夹高亮规则存在')
  assert.ok(css.includes('html[' + WS_ROW + '] div:has(> [data-shell-bottom]){padding-top:calc(var(--dsh-windows-titlebar-height) + 36px)!important}'), '第二行给 frame 加一行 padding，挤下下方画面')
})

test('开合：按组 toggle / 切换；过滤样式只留目标组会话；浮窗锚在 clicked 按钮下', () => {
  const s = scene()
  load()
  openWs('g1')
  assert.ok(s.html.hasAttribute(WS_OPEN))
  assert.equal(wsBtn('g1').getAttribute('aria-expanded'), 'true')
  assert.equal(wsBtn('g2').getAttribute('aria-expanded'), 'false')
  let css = filterCss()
  assert.ok(css.includes('div[' + WS_MARK + '] [data-row-key^="workspace:"]{display:none!important}'), '组头全藏')
  assert.ok(css.includes('div[' + WS_MARK + '] [data-row-key^="session:"]{display:none!important}'), '会话先全藏')
  assert.ok(css.includes(SHOW('session:s1')), 'g1 的会话显')
  assert.ok(!css.includes(SHOW('session:s2')), 'g2 的会话藏')
  assert.equal(s.wsRoot.style.left, '12px')
  openWs('g2') /* 切换：不关，换组换锚 */
  assert.ok(s.html.hasAttribute(WS_OPEN))
  css = filterCss()
  assert.ok(css.includes(SHOW('session:s2')))
  assert.ok(!css.includes(SHOW('session:s1')))
  assert.equal(s.wsRoot.style.left, '82px')
  assert.equal(wsBtn('g1').getAttribute('aria-expanded'), 'false')
  assert.equal(wsBtn('g2').getAttribute('aria-expanded'), 'true')
  openWs('g2') /* 同组再点：收起 */
  assert.ok(!s.html.hasAttribute(WS_OPEN))
  assert.equal(filterCss(), '', '过滤样式清空')
  assert.equal(wsBtn('g2').getAttribute('aria-expanded'), 'false')
})

test('互斥：文件夹下拉与「更多」菜单互相收', () => {
  const s = scene()
  load()
  moreTrigger().click()
  assert.ok(s.html.hasAttribute(MORE_OPEN))
  openWs('g1')
  assert.ok(s.html.hasAttribute(WS_OPEN))
  assert.ok(!s.html.hasAttribute(MORE_OPEN))
  moreTrigger().click()
  assert.ok(s.html.hasAttribute(MORE_OPEN))
  assert.ok(!s.html.hasAttribute(WS_OPEN))
})

test('点会话行 / 搜索结果行收起；操作条 / 组头 / 工具条保持开；浮窗外空白收起', () => {
  const s = scene()
  load()
  openWs('g1')
  docClick(s.rowActionsBtn) /* 行内操作条：保持开 */
  assert.ok(s.html.hasAttribute(WS_OPEN))
  docClick(s.g1Row) /* 组头折叠：保持开 */
  assert.ok(s.html.hasAttribute(WS_OPEN))
  docClick(s.s1Row) /* 打开会话：收起 */
  assert.ok(!s.html.hasAttribute(WS_OPEN))
  openWs('g1')
  docClick(s.searchRow) /* 搜索结果行：收起 */
  assert.ok(!s.html.hasAttribute(WS_OPEN))
  openWs('g1')
  docClick(s.header) /* 工具条（搜索/添加区域）：保持开 */
  assert.ok(s.html.hasAttribute(WS_OPEN))
  docClick(doc.body) /* 浮窗外空白：收起 */
  assert.ok(!s.html.hasAttribute(WS_OPEN))
})

test('Esc 收起；搜索展开时第一次 Esc 豁免（交给原生收搜索）', () => {
  const s = scene()
  load()
  openWs('g1')
  docEsc(doc.body)
  assert.ok(!s.html.hasAttribute(WS_OPEN))
  openWs('g1')
  s.searchDiv.setAttribute('class', 'search_x searchExpanded_x')
  docEsc(s.searchInput) /* 搜索展开：浮窗保持开 */
  assert.ok(s.html.hasAttribute(WS_OPEN))
  s.searchDiv.setAttribute('class', 'search_x')
  docEsc(s.searchInput) /* 搜索已收：第二次 Esc 收浮窗 */
  assert.ok(!s.html.hasAttribute(WS_OPEN))
})

test('收起的分组：点开时代点组头自动展开，会话挂载后过滤跟上', () => {
  const s = scene({ g2Expanded: false })
  load()
  assert.ok(!s.s2Row.isConnected, '收起组原生不挂载会话')
  /* 模拟 React：组头 click → 展开 + 挂载会话行 */
  s.g2Row.addEventListener('click', () => {
    s.g2Row.setAttribute('aria-expanded', 'true')
    s.listArea.appendChild(s.s2Row)
  })
  openWs('g2')
  assert.ok(s.html.hasAttribute(WS_OPEN))
  assert.equal(s.g2Row.getAttribute('aria-expanded'), 'true')
  assert.ok(s.s2Row.isConnected)
  assert.ok(filterCss().includes(SHOW('session:s2')))
})

test('搜索态：原生树卸载（组头没了）按钮保持，浮窗走全局搜索结果', () => {
  const s = scene()
  load()
  openWs('g1')
  s.searchDiv.setAttribute('class', 'search_x searchExpanded_x')
  s.g1Row.remove(); s.s1Row.remove(); s.g2Row.remove(); s.s2Row.remove()
  rerun()
  assert.equal(wsBtns().length, 2, '按钮不被对账误删')
  assert.ok(s.html.hasAttribute(WS_OPEN), '下拉不因搜索而关')
  const css = filterCss()
  assert.ok(css.includes('[class*="searchResultRow"]{display:flex!important}'))
  assert.ok(!css.includes(SHOW('session:s1')))
})

test('折叠态：整块交还原生 rail，按钮/过滤/开关/父容器标记全还原', () => {
  const s = scene()
  load()
  openWs('g1')
  s.frame.setAttribute('data-sidebar-collapsed', 'true')
  rerun()
  assert.ok(!s.wsRoot.hasAttribute(WS_MARK))
  assert.equal(s.wsRoot.style.cssText, '', '内联样式逐字还原')
  assert.equal(wsBtns().length, 0)
  assert.equal(doc.getElementById(WS_FILTER_ID), null)
  assert.ok(!s.html.hasAttribute(WS_OPEN))
  assert.ok(!s.html.hasAttribute(WS_ROW), '第二行占位一并撤掉')
  assert.ok(!s.regionArea.hasAttribute(SRC_MARK))
  /* 重展开：再映射 */
  s.frame.removeAttribute('data-sidebar-collapsed')
  rerun()
  assert.ok(s.wsRoot.hasAttribute(WS_MARK))
  assert.equal(s.wsRoot.style.left, '12px')
  assert.ok(s.html.hasAttribute(WS_ROW))
  assert.equal(wsBtns().length, 2)
})

test('drawer：工作区与面板列表都留在抽屉里', () => {
  const s = scene()
  load()
  s.frame.setAttribute('data-sidebar-drawer', '')
  rerun()
  assert.ok(!s.wsRoot.hasAttribute(WS_MARK))
  assert.equal(wsBtns().length, 0)
  assert.equal(othersTrigger(), null)
  assert.equal(extraSlot(), null, 'drawer 下占位场也不注入')
  assert.ok(!s.html.hasAttribute(WS_ROW))
})

test('纯 web（无标题栏）：no-op，不注入按钮', () => {
  const s = scene({ titlebar: false })
  load()
  assert.ok(!s.wsRoot.hasAttribute(WS_MARK))
  assert.equal(wsBtns().length, 0)
  assert.equal(othersTrigger(), null)
  assert.equal(extraSlot(), null, '纯 web 不注入占位场')
  assert.ok(!s.html.hasAttribute(WS_ROW))
})

test('无工作区区域：「更多」照常映射，不注入文件夹按钮', () => {
  const s = scene({ withWs: false })
  load()
  assert.ok(moreTrigger())
  assert.ok(extraSlot(), '无工作区区域时占位场仍接「更多」右侧')
  assert.equal(wsBtns().length, 0)
  assert.ok(!s.html.hasAttribute(WS_ROW))
})

test('对账：分组改名更新标签、删组收按钮；开着的组被删则收起', () => {
  const s = scene()
  load()
  openWs('g2')
  s.g1Text.textContent = 'Renamed'
  s.g2Row.remove()
  s.s2Row.remove()
  rerun()
  assert.equal(wsBtn('g2'), null, '删组收按钮')
  assert.equal(wsBtn('g1').querySelector('span').textContent, 'Renamed')
  assert.ok(!s.html.hasAttribute(WS_OPEN), '开着的组没了：收起')
  assert.ok(s.wsRoot.hasAttribute(WS_MARK), '根仍映射')
})

test('鲸鱼/新会话：展开态鲸鱼收进「更多」隐藏，新会话整格收起、原父留白收零', () => {
  const s = scene()
  load()
  assert.ok(s.brand.hasAttribute(MORE_ITEM_MARK), '鲸鱼被「更多」收拢（独立标记）')
  assert.equal(s.brand.style.display, 'none', '鲸鱼本体隐藏，入口由浮窗提供')
  assert.ok(!s.brand.hasAttribute(MARK), '不再用通用 MARK 钉住')
  assert.ok(!s.brand.parentElement.hasAttribute(SRC_MARK), '鲸鱼不收原父留白（logoRow 由 CSS height:0 收）')
  assert.ok(s.nsBtn.hasAttribute(MARK))
  assert.equal(s.nsBtn.style.display, 'none', '展开态新会话整格收起（鲸鱼兼作入口）')
  assert.ok(s.nsBtn.parentElement.hasAttribute(SRC_MARK), '新会话原父留白收零')
  const css = doc.head.children.map(t => t.textContent).join('')
  assert.ok(css.includes('html[data-windows-titlebar]:has([data-windows-menu]) [class*="logoRow"]{height:0!important'), 'logoRow 收零但不能 display:none（侧栏开关在里面）')
  assert.ok(css.includes('[data-sidebar-toggle]{left:48px!important}'), '开关让位 48')
  assert.ok(css.includes('--dsh-windows-menu-start:84px!important'), '菜单栏 84 起')
})

test('鲸鱼/新会话：折叠态交还外壳（内联逐字还原），重展开再收进「更多」', () => {
  const s = scene()
  load()
  s.frame.setAttribute('data-sidebar-collapsed', 'true')
  rerun()
  assert.ok(!s.brand.hasAttribute(MARK))
  assert.ok(!s.brand.hasAttribute(MORE_ITEM_MARK), '折叠态「更多」让位，鲸鱼标记摘掉')
  assert.equal(s.brand.style.cssText, '', '鲸鱼内联逐字还原')
  assert.ok(!s.nsBtn.hasAttribute(MARK))
  assert.equal(s.nsBtn.style.cssText, '', '新会话内联逐字还原（display 还回去）')
  assert.equal(moreTrigger(), null, '折叠态「更多」触发按钮移除')
  s.frame.removeAttribute('data-sidebar-collapsed')
  rerun()
  assert.ok(s.brand.hasAttribute(MORE_ITEM_MARK), '重展开鲸鱼再收进「更多」')
  assert.equal(s.brand.style.display, 'none')
  assert.equal(s.nsBtn.style.display, 'none')
})

test('鲸鱼重挂载：旧节点还原、新节点接管（不留悬空 fixed 空盒）', () => {
  const s = scene()
  load()
  const old = s.brand
  const logoRow = old.parentElement
  old.remove()
  const fresh = el('span', { class: 'brand_x' }, { left: 12, top: 6, width: 28, height: 28 })
  logoRow.appendChild(fresh)
  rerun()
  assert.ok(!old.hasAttribute(MARK), '旧鲸鱼标记摘掉')
  assert.ok(!old.hasAttribute(MORE_ITEM_MARK), '旧鲸鱼「更多」标记摘掉')
  assert.equal(old.style.cssText, '', '旧鲸鱼内联还原')
  assert.ok(fresh.hasAttribute(MORE_ITEM_MARK), '新鲸鱼被「更多」接管')
  assert.equal(fresh.style.display, 'none')
})

/* ── 「更多」收拢（展开态统一浮窗） ─────────────────────────────────── */

test('「更多」展开态收拢：触发几何、宿主进浮窗、默认收起', () => {
  const s = scene()
  load()
  const btn = moreTrigger()
  assert.ok(btn, '展开态注入一枚「更多」触发按钮')
  assert.equal(btn.style.left, '12px')
  assert.equal(btn.style.top, '6px')
  assert.ok(btn.hasAttribute('data-capyclaw-others-trigger'), '与「其他」/文件夹共用触发按钮样式标记')
  assert.equal(btn.getAttribute('aria-expanded'), 'false', '默认收起')
  assert.ok(!s.html.hasAttribute(MORE_OPEN))
  assert.ok(s.brand.hasAttribute(MORE_ITEM_MARK), '鲸鱼收拢')
  assert.equal(s.brand.style.display, 'none')
  assert.ok(s.menubar.hasAttribute(MORE_ITEM_MARK), '菜单栏进浮窗')
  assert.equal(s.menubar.style.position, 'fixed')
  assert.equal(s.menubar.style.top, '118px', '菜单栏行在两注入行之后（44+6+32+2+32+2）')
  assert.ok(s.nav.hasAttribute(MORE_ITEM_MARK), '面板列表进浮窗')
  assert.ok(s.footArea.hasAttribute(MORE_SEATS_MARK), '底部入口行整行收拢')
  assert.equal(s.footArea.style.position, 'fixed')
  const panel = doc.querySelector('[' + MORE_PANEL_MARK + ']')
  assert.ok(panel, '浮窗背板')
  assert.equal(panel.style.zIndex, '1088')
  assert.equal(panel.style.width, '312px', '背板宽随入口行自适应（假 DOM 入口行宽 300 + 2*MORE_PAD）')
  assert.equal(doc.querySelectorAll('[' + MORE_ROW_MARK + ']').length, 2, '注入行两枚：新会话/折叠侧栏')
})

test('「更多」背板按内容高：面板列表量内容高而不是被压矮的布局高', () => {
  const s = scene()
  s.nav._rect = { left: 0, top: 100, width: 224, height: 40 }
  s.nav._scrollHeight = 132
  load()
  const panel = doc.querySelector('[' + MORE_PANEL_MARK + ']')
  assert.equal(panel.style.height, '204px', '背板高按 nav 实际盒高累加')
})

test('「更多」开合：点开、注入行点收、空白收、Esc 收、菜单栏点击保持开', () => {
  const s = scene()
  load()
  const btn = moreTrigger()
  btn.click()
  assert.ok(s.html.hasAttribute(MORE_OPEN), '点开')
  assert.equal(btn.getAttribute('aria-expanded'), 'true')
  docClick(s.menubar)
  assert.ok(s.html.hasAttribute(MORE_OPEN), '菜单栏弹原生菜单：保持开')
  docClick(doc.body)
  assert.ok(!s.html.hasAttribute(MORE_OPEN), '空白点击收起')
  assert.equal(btn.getAttribute('aria-expanded'), 'false')
  btn.click()
  docEsc(doc.body)
  assert.ok(!s.html.hasAttribute(MORE_OPEN), 'Esc 收起')
  btn.click()
  const rows = doc.querySelectorAll('[' + MORE_ROW_MARK + ']')
  let nsClicked = 0
  s.nsBtn.addEventListener('click', () => { nsClicked++ })
  rows[0].click()
  assert.equal(nsClicked, 1, '新会话行程序点原生新会话按钮')
  assert.ok(!s.html.hasAttribute(MORE_OPEN), '注入行点击自行收起')
})

test('「更多」折叠让位：触发/浮窗移除、宿主内联逐字还原、标记摘掉', () => {
  const s = scene()
  load()
  moreTrigger().click() /* 开着也要让位收起 */
  s.frame.setAttribute('data-sidebar-collapsed', 'true')
  rerun()
  assert.equal(moreTrigger(), null)
  assert.equal(doc.querySelector('[' + MORE_PANEL_MARK + ']'), null)
  assert.ok(!s.html.hasAttribute(MORE_OPEN), '让位收起开态')
  assert.ok(!s.brand.hasAttribute(MORE_ITEM_MARK))
  assert.equal(s.brand.style.cssText, '', '鲸鱼内联逐字还原')
  assert.ok(!s.menubar.hasAttribute(MORE_ITEM_MARK))
  assert.equal(s.menubar.style.cssText, '', '菜单栏内联逐字还原')
  assert.ok(!s.nav.hasAttribute(MORE_ITEM_MARK))
  assert.equal(s.nav.style.cssText, '', '面板列表内联逐字还原')
  assert.ok(!s.footArea.hasAttribute(MORE_SEATS_MARK))
  assert.equal(s.footArea.style.cssText, '', '入口行内联逐字还原')
})

test('卸载：按钮移除、过滤样式移除、样式还原、开关属性摘掉、样式表移除', () => {
  const s = scene()
  const { disposers } = load()
  openWs('g1')
  for (const d of disposers) d()
  assert.ok(!s.brand.hasAttribute(MARK))
  assert.equal(s.brand.style.cssText, '', '鲸鱼内联逐字还原')
  assert.ok(!s.nsBtn.hasAttribute(MARK))
  assert.equal(s.nsBtn.style.cssText, '', '新会话内联逐字还原')
  assert.equal(wsBtns().length, 0)
  assert.equal(doc.getElementById(WS_FILTER_ID), null)
  assert.equal(othersTrigger(), null)
  assert.equal(moreTrigger(), null, '卸载移除「更多」触发按钮')
  assert.equal(doc.querySelector('[' + MORE_PANEL_MARK + ']'), null, '卸载移除「更多」浮窗')
  assert.ok(!s.html.hasAttribute(MORE_OPEN))
  assert.ok(!s.brand.hasAttribute(MORE_ITEM_MARK), '鲸鱼「更多」标记摘掉')
  assert.ok(!s.nav.hasAttribute(MORE_ITEM_MARK), '面板列表「更多」标记摘掉')
  assert.equal(extraSlot(), null, '卸载移除占位场')
  assert.ok(!s.wsRoot.hasAttribute(WS_MARK))
  assert.equal(s.wsRoot.style.cssText, '')
  assert.ok(!s.html.hasAttribute(WS_OPEN))
  assert.ok(!s.html.hasAttribute(OTHERS_OPEN))
  assert.ok(!s.html.hasAttribute(WS_ROW))
  assert.ok(!s.regionArea.hasAttribute(SRC_MARK))
  assert.equal(doc.head.children.length, 0)
})

/* ── 多租约 / 三插件链路集成 ─────────────────────────────────────── */

const KEEPER_SRC = readFileSync(new URL('../../capyclaw-session-keeper/client/client.js', import.meta.url), 'utf8')
const TABS_SRC = readFileSync(new URL('../../capyclaw-session-tabs/client/client.js', import.meta.url), 'utf8')

test('预留栏位多租约：第二消费者独立 mount 共存、按序横排、单独 release 不影响他人', () => {
  scene(); const { provided, disposers } = load(); rerun()
  const svc = provided.captionExtra
  svc.acquire()
  svc.acquire('probe')
  const slot = extraSlot()
  const mounts = slot.querySelectorAll('[data-capyclaw-extra-slot-mount]')
  assert.equal(mounts.length, 2, '两个租约两枚 mount')
  assert.equal(mounts[0].id, 'capyclaw-extra-slot-mount', '无参=default 保持旧 id')
  assert.equal(mounts[1].id, 'capyclaw-extra-slot-mount-probe', '命名租约独立 id')
  assert.equal(mounts[1].getAttribute('data-owner'), 'probe')
  assert.equal(svc.getMount('probe'), mounts[1])
  assert.equal(svc.getMount(), mounts[0])
  svc.acquire('probe')
  assert.equal(slot.querySelectorAll('[data-capyclaw-extra-slot-mount]').length, 2, '同 owner 幂等不重复建')
  svc.release('probe')
  assert.equal(slot.querySelectorAll('[data-capyclaw-extra-slot-mount]').length, 1, '单独 release 只收自己')
  assert.equal(svc.getMount('probe'), null)
  assert.equal(svc.getMount(), mounts[0], '他人 mount 不受影响')
  assert.ok(slot.hasAttribute('data-occupied'))
  svc.release()
  assert.equal(slot.querySelectorAll('[data-capyclaw-extra-slot-mount]').length, 0)
  assert.ok(!slot.hasAttribute('data-occupied'))
  assert.equal(slot.getAttribute('role'), 'status', '全释放回占位态')
  disposers.forEach(f => { if (typeof f === 'function') f() })
})

/** 最小 React/ReactDOM stub：带 hook 状态与 deps 比较的同步 commit，setState 触发重渲染。 */
function makeStubs() {
  const counts = { render: 0, unmount: 0 }
  let mountedEl = null, currentElement = null, currentTree = null
  let hooks = [], cursor = 0, rendering = false
  const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => v !== b[i])
  const commit = () => {
    if (!currentElement || rendering) return
    rendering = true
    cursor = 0
    try { currentTree = currentElement.type(currentElement.props) } finally { rendering = false }
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'Fragment',
    useState: init => {
      const i = cursor++
      if (!hooks[i]) hooks[i] = { value: typeof init === 'function' ? init() : init }
      const h = hooks[i]
      return [h.value, v => { h.value = typeof v === 'function' ? v(h.value) : v; commit() }]
    },
    useEffect: (fn, deps) => {
      const i = cursor++
      const prev = hooks[i]
      if (!prev || depsChanged(prev.deps, deps)) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup()
        const cleanup = fn()
        hooks[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
      }
    },
  }
  const ReactDOM = {
    createRoot: el => ({
      render: element => { counts.render++; mountedEl = el; currentElement = element; hooks = []; commit() },
      unmount: () => {
        counts.unmount++; mountedEl = null; currentElement = null; currentTree = null
        hooks.forEach(h => { if (h && typeof h.cleanup === 'function') h.cleanup() })
        hooks = []
      },
    }),
  }
  const requireStub = n => {
    if (n === 'react') return React
    if (n === 'react-dom/client') return ReactDOM
    throw new Error('unexpected require: ' + n)
  }
  return { counts, requireStub, getMounted: () => mountedEl, renderView: () => currentTree }
}

/** 真源同沙箱装配整条链：caption-map(锚) + session-keeper(服务) + session-tabs(薄 UI)。 */
function setupChain() {
  const s = scene()
  const cap = load()
  rerun()
  const registry = cap.provided
  const ls = {}
  const lsMock = { getItem: k => (k in ls ? ls[k] : null), setItem: (k, v) => { ls[k] = String(v) } }
  let snap = {
    phase: 'ready', ids: ['a', 'b'],
    byId: {
      a: { running: true, updatedAt: Date.now(), retainedBy: { mainView: 1 }, displayTitle: 'Alpha' },
      b: { running: false, updatedAt: Date.now(), retainedBy: { mainView: 0 }, displayTitle: 'Beta' },
    },
  }
  const storeSubs = new Set()
  const store = { getSnapshot: () => snap, subscribe: fn => { storeSubs.add(fn); return () => storeSubs.delete(fn) } }
  const retained = [], released = []
  const sessions = {
    list: store,
    retain: id => { retained.push(id); return { release: () => released.push(id) } },
    using: (id, o, op) => Promise.resolve().then(() => op({ binding: { session: { cancel: () => Promise.resolve({ ok: true }) } } })),
  }
  const beatFns = []
  const archives = []
  const cons = { info() {}, warn() {}, log() {} }
  /* 宿主真源替身（2026-11-25 架构：集合只在宿主，客户端只读投影 + 三动作转交）。 */
  const host = { ids: [], calls: [] }
  const SOURCES = ['user-open', 'user-create', 'agent']
  const fetchStub = (url, opts) => {
    const path = String(url).replace('http://chain.test', '')
    const method = (opts && opts.method) || 'GET'
    return Promise.resolve().then(() => {
      if (path === '/capyclaw/session-tabs/state') {
        return { ok: true, status: 200, json: () => Promise.resolve({ ids: host.ids.slice(), rev: host.calls.length }) }
      }
      const action = path.replace('/capyclaw/session-tabs/', '')
      const body = opts && opts.body ? JSON.parse(opts.body) : {}
      host.calls.push({ action, ...body })
      if (method !== 'POST') return { ok: false, status: 405, json: () => Promise.resolve({ ok: false }) }
      if (action === 'admit') {
        if (!body.id || SOURCES.indexOf(body.source) < 0) return { ok: false, status: 400, json: () => Promise.resolve({ ok: false, error: 'bad source' }) }
        if (host.ids.indexOf(body.id) < 0) host.ids.push(body.id)
      } else if (action === 'close') {
        const i = host.ids.indexOf(body.id); if (i >= 0) host.ids.splice(i, 1)
      } else if (action === 'move') {
        const i = host.ids.indexOf(body.id)
        if (i < 0) return { ok: false, status: 400, json: () => Promise.resolve({ ok: false }) }
        host.ids.splice(i, 1)
        host.ids.splice(Math.max(0, Math.min(host.ids.length, body.toIndex)), 0, body.id)
      }
      return { ok: true, status: 200, json: () => Promise.resolve({ ok: true, ids: host.ids.slice() }) }
    })
  }
  const kWin = { __ModuleLoader__: { load: m => { kWin._mod = m } } }
  new Function('window', 'document', 'localStorage', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'console', 'fetch', 'location', KEEPER_SRC)(
    kWin, doc, lsMock, setTimeout, clearTimeout, fn => { beatFns.push(fn); return beatFns.length }, () => {}, cons,
    fetchStub, { origin: 'http://chain.test' })
  const keeperWorkspace = { archiveSession: id => { archives.push(id); return Promise.resolve() } }
  const keeperDispose = kWin._mod.factory(() => { throw new Error('keeper should not require') }).apply({
    sessions, provide: (n, sv) => { registry[n] = sv; return () => { delete registry[n] } },
    /* 0.3 的客户端 ctx 只经 get 取服务（直属性会抛），桩同形。 */
    get: n => ({ sessions, uiWorkspace: keeperWorkspace })[n],
    uiWorkspace: keeperWorkspace,
  })
  const fire = () => storeSubs.forEach(f => f())
  fire()
  const stubs = makeStubs()
  const tWin = { __ModuleLoader__: { load: m => { tWin._mod = m } } }
  new Function('window', 'document', 'localStorage', 'setTimeout', 'clearTimeout', 'console', TABS_SRC)(
    tWin, doc, lsMock, setTimeout, clearTimeout, cons)
  const opened = []; let created = 0
  const tabsDispose = tWin._mod.factory(stubs.requireStub).apply({
    get sessionKeeper() { return registry.sessionKeeper },
    get captionExtra() { return registry.captionExtra },
    sessions,
    /* 同上：0.3 只走 ctx.get。 */
    get: n => (n === 'sessionKeeper' ? registry.sessionKeeper : n === 'captionExtra' ? registry.captionExtra : n === 'sessions' ? sessions : undefined),
    uiWorkspace: { openSession: id => opened.push(id), startSession: () => { created++ } },
  })
  return { s, cap, registry, ls, host, getSnap: () => snap, setSnap: v => { snap = v }, fire, retained, released, archives, stubs, opened, getCreated: () => created, keeperDispose, tabsDispose, beatFns }
}
/* 让宿主交换（POST → 补拉投影 → adopt → publish → React render）跑完。 */
const chainFlush = async () => { for (let i = 0; i < 8; i += 1) await new Promise(r => setTimeout(r, 0)) }
const tabIdsOf = tree => {
  const out = []
  const walk = n => {
    if (n == null || n === false) return
    if (Array.isArray(n)) return n.forEach(walk)
    if (typeof n === 'string' || typeof n === 'number') return
    if (n.props && String(n.props.className || '').split(' ').includes('cst-tab')) out.push(n.props.key)
    ;(n.children || []).forEach(walk)
  }
  walk(tree)
  return out
}
const MOUNT_SEL = '[data-capyclaw-extra-slot-mount]'

test('链路集成：真源在宿主——心跳不纳入，标签只经三动作转交后由投影渲染', async () => {
  const c = setupChain()
  await chainFlush()
  assert.ok(c.registry.sessionKeeper && c.registry.captionExtra, '两个服务都已 provide 进同一注册表')
  const mount = doc.getElementById('capyclaw-extra-slot-mount')
  assert.ok(mount, 'caption 编排器产出真实 mount')
  assert.equal(c.stubs.getMounted(), mount, 'tabs 的 React 根挂在 caption 给的 mount 上')
  /* a 是 mainView+running、b 存在，但宿主真源为空 ⇒ 客户端一律不纳入 */
  assert.deepEqual(tabIdsOf(c.stubs.renderView()), [], '规则一/二：running/主视图会话不自动变标签（空标签条）')
  assert.equal(c.retained.length, 0, '未纳入 ⇒ 无保活引用')
  const snap = c.getSnap()
  snap.byId.b.running = true
  c.fire()
  await chainFlush()
  assert.deepEqual(tabIdsOf(c.stubs.renderView()), [], 'running 后台变更 ⇒ 仍不自动纳入')
  /* 非法/缺失来源：宿主拒绝（客户端只转交，不本地兜底） */
  c.registry.sessionKeeper.manage('b')
  c.registry.sessionKeeper.manage('b', 'auto')
  await chainFlush()
  assert.deepEqual(c.host.ids, [], '非法来源被宿主拒绝，真源不变')
  assert.deepEqual(tabIdsOf(c.stubs.renderView()), [], '拒绝后仍无标签')
  /* 合法来源：user-open 纳入 a */
  c.registry.sessionKeeper.manage('a', 'user-open')
  await chainFlush()
  assert.deepEqual(tabIdsOf(c.stubs.renderView()), ['a'], '宿主纳入 ⇒ 投影渲染标签')
  assert.ok(c.retained.includes('a'), 'keeper 对投影内会话持有 retain')
  /* agent 来源纳入 b（AI 派发同闸） */
  c.registry.sessionKeeper.manage('b', 'agent')
  await chainFlush()
  assert.deepEqual(tabIdsOf(c.stubs.renderView()), ['a', 'b'], 'agent 来源纳入 ⇒ 渲染')
  /* 规则一：客户端零持久化——集合只在宿主 */
  assert.deepEqual(c.host.ids, ['a', 'b'], '真源在宿主')
  assert.equal(Object.keys(c.ls).filter(k => k.indexOf('sessionKeeper') >= 0).length, 0, '客户端不得落盘标签集合')
  /* 会话独立性：关闭仍空白的会话 ⇒ 归档（宿主复用闸拒绝它，下次新建不继承旧状态） */
  snap.byId.b.blank = true
  snap.byId.b.running = false
  c.registry.sessionKeeper.unmanage('b')
  await chainFlush()
  assert.deepEqual(c.archives, ['b'], '链路：关空白会话 ⇒ keeper 归档（防复用继承）')
  assert.deepEqual(c.host.ids, ['a'], '关闭走宿主 close')
  assert.deepEqual(tabIdsOf(c.stubs.renderView()), ['a'], '关闭后标签条只剩 a')
  assert.ok(c.released.includes('b'), '移出投影 ⇒ 释放保活')
  c.tabsDispose(); c.keeperDispose(); c.cap.disposers.forEach(f => f && f())
})

test('链路压力：门控循环 8 次 mount/根收支平衡、单 mount、样式不泄漏', () => {
  const c = setupChain()
  for (let i = 0; i < 8; i++) {
    c.s.frame.setAttribute('data-sidebar-drawer', '')
    rerun()
    assert.equal(extraSlot(), null, 'drawer 让位 ⇒ 占位场缺席')
    assert.equal(c.registry.captionExtra.getMount(), null)
    assert.equal(c.stubs.getMounted(), null, '让位 ⇒ tabs 根 unmount')
    c.s.frame.removeAttribute('data-sidebar-drawer')
    rerun()
    const mounts = doc.querySelectorAll(MOUNT_SEL)
    assert.equal(mounts.length, 1, '恢复后仅一枚 mount（无重复节点）')
    assert.equal(c.stubs.getMounted(), mounts[0], 'tabs 重挂到新 mount')
    assert.equal(c.stubs.counts.render - c.stubs.counts.unmount, 1, '根收支平衡（恰一个活根）')
  }
  const cstStyles = doc.head.children.filter(t => (t.textContent || '').includes('.cst-top'))
  assert.equal(cstStyles.length, 1, '循环后 cst-css 仅一份（卸载清理生效）')
  c.tabsDispose(); c.keeperDispose(); c.cap.disposers.forEach(f => f && f())
  const rendersAfter = c.stubs.counts.render
  c.s.frame.setAttribute('data-sidebar-drawer', ''); rerun()
  c.s.frame.removeAttribute('data-sidebar-drawer'); rerun()
  assert.equal(c.stubs.counts.render, rendersAfter, '卸载后门控循环不再产生僵尸根')
})

test('链路可拓展：命名租约共存、交接（tabs 释放后他消费者可接管 default）', () => {
  const c = setupChain()
  const svc = c.registry.captionExtra
  svc.acquire('probe')
  const mounts = doc.querySelectorAll(MOUNT_SEL)
  assert.equal(mounts.length, 2, '第二消费者与 tabs 共存')
  assert.equal(svc.getMount('probe').id, 'capyclaw-extra-slot-mount-probe')
  assert.equal(c.stubs.getMounted(), mounts[0], 'tabs 仍占 default 不受影响')
  svc.release('probe')
  assert.equal(doc.querySelectorAll(MOUNT_SEL).length, 1)
  c.tabsDispose()
  assert.equal(doc.querySelectorAll(MOUNT_SEL).length, 0, 'tabs 释放 ⇒ default mount 收掉')
  assert.equal(extraSlot().getAttribute('role'), 'status', '回占位态')
  svc.acquire('probe') /* 他消费者以命名租约接管同一空间 */
  assert.ok(svc.getMount('probe'), '交接后新消费者拿到 mount')
  assert.equal(c.stubs.getMounted(), null, '旧 tabs 根不复活')
  svc.release('probe')
  c.keeperDispose(); c.cap.disposers.forEach(f => f && f())
})

test('链路重载对称：全卸载清空注册表/释放 retain，重新装配仍工作', async () => {
  const c = setupChain()
  c.registry.sessionKeeper.manage('a', 'user-open')  // 显式纳入才有保活引用
  await chainFlush()
  c.tabsDispose(); c.keeperDispose(); c.cap.disposers.forEach(f => f && f())
  assert.equal(c.registry.sessionKeeper, undefined, '卸载 ⇒ sessionKeeper unprovide')
  assert.equal(c.registry.captionExtra, undefined, '卸载 ⇒ captionExtra unprovide')
  assert.equal(extraSlot(), null)
  assert.ok(c.retained.length > 0 && c.released.length === c.retained.length, '卸载 ⇒ 保活引用全部释放')
  const fresh = setupChain()
  await chainFlush()
  assert.ok(fresh.stubs.getMounted(), '重新装配 ⇒ 再次挂进真实 mount')
  assert.deepEqual(tabIdsOf(fresh.stubs.renderView()), [], '重载后不自动纳入（空标签条）')
  fresh.registry.sessionKeeper.manage('a', 'user-open')
  await chainFlush()
  assert.deepEqual(tabIdsOf(fresh.stubs.renderView()), ['a'], '重载后显式纳入仍正确渲染')
  fresh.tabsDispose(); fresh.keeperDispose(); fresh.cap.disposers.forEach(f => f && f())
})
