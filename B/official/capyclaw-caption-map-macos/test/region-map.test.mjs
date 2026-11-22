/**
 * @capyclaw/caption-map-macos 机械单测（假 DOM，不依赖真实浏览器）。
 *
 * 与 @capyclaw/caption-map 的 test 同套路：读 client.js 源码 → new Function 注入假 DOM。
 * 选择器引擎覆盖 :has(>…)/class*=/属性前缀(^=)/后代/子组合(>)/closest/matches。
 *
 * 覆盖：darwin 门控（纯 web / win32 no-op、不 provide captionExtra、不设 owner）、
 * strip 几何（top44 / left=侧栏左+12 / width=侧栏宽-24）、两枚触发 + 预留栏位入 strip、
 * 工作区根/面板列表 fixed 摆位（独立标记）、captionExtra 四成员契约（acquire/getMount/
 * release/subscribe）、下拉开合互斥、折叠/drawer 让位还原、卸载还原。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SOURCE = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

const STRIP_ID = 'capyclaw-macos-strip'
const STRIP_MARK = 'data-capyclaw-macos-strip'
const OTHERS_TRIGGER_ID = 'capyclaw-macos-others-trigger'
const OTHERS_OPEN = 'data-capyclaw-macos-others-open'
const OTHERS_NAV_MARK = 'data-capyclaw-macos-others-nav'
const WS_TRIGGER_ID = 'capyclaw-macos-ws-trigger'
const WS_OPEN = 'data-capyclaw-macos-ws-open'
const WS_MARK = 'data-capyclaw-macos-ws-map'
const EXTRA_SLOT_ID = 'capyclaw-macos-extra-slot'
const SRC_MARK = 'data-capyclaw-caption-map-macos-src'

/* ── 最小选择器引擎（与 caption-map test 同源） ───────────────────── */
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
  const cm = s.match(/\.([\w-]+)/)
  if (cm) { c.tests.push(n => (n.getAttribute('class') || '').split(/\s+/).includes(cm[1])); s = s.replace(cm[0], '') }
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
function matchesSel(node, sel) { return sel.split(',').some(p => matchPart(node, parsePart(p))) }
function dfs(root, pred, includeSelf) {
  if (includeSelf && pred(root)) return root
  for (const ch of root.children) { const r = dfs(ch, pred, true); if (r) return r }
  return null
}

/* ── 假 DOM ─────────────────────────────────────────────────────── */
function makeStyle() {
  const s = {}
  let css = ''
  Object.defineProperty(s, 'cssText', {
    get: () => css,
    set: v => { css = v; for (const k of Object.keys(s)) delete s[k] },
    enumerable: false, configurable: true,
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
    this.parentNode = null
    this.style = makeStyle()
    this.dataset = {}
    this._handlers = {}
    this._rect = { left: 0, top: 0, width: 64, height: 28 }
    this._html = ''
    this.textContent = ''
    this.id = ''
    this.type = ''
  }
  get firstElementChild() { return this.children[0] || null }
  get nextSibling() {
    if (!this.parentElement) return null
    const i = this.parentElement.children.indexOf(this)
    return this.parentElement.children[i + 1] || null
  }
  get innerHTML() { return this._html }
  set innerHTML(v) {
    this._html = v
    for (const ch of this.children) { ch.parentElement = null; ch.parentNode = null }
    this.children.length = 0
    const re = /<span[^>]*>([^<]*)<\/span>/g
    let m
    while ((m = re.exec(v))) { const sp = new FakeNode('span'); sp.textContent = m[1]; this.appendChild(sp) }
  }
  get isConnected() { let n = this; while (n.parentElement) n = n.parentElement; return n === doc.documentElement }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v) }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null }
  hasAttribute(k) { return k in this.attrs }
  removeAttribute(k) { delete this.attrs[k] }
  appendChild(ch) { ch.parentElement = this; ch.parentNode = this; this.children.push(ch); return ch }
  insertBefore(ch, ref) {
    ch.parentElement = this; ch.parentNode = this
    const i = ref ? this.children.indexOf(ref) : -1
    if (i >= 0) this.children.splice(i, 0, ch); else this.children.push(ch)
    return ch
  }
  removeChild(ch) { const i = this.children.indexOf(ch); if (i >= 0) this.children.splice(i, 1); ch.parentElement = null; ch.parentNode = null; return ch }
  remove() {
    if (!this.parentElement) return
    const i = this.parentElement.children.indexOf(this)
    if (i >= 0) this.parentElement.children.splice(i, 1)
    this.parentElement = null; this.parentNode = null
  }
  addEventListener(t, fn) { (this._handlers[t] = this._handlers[t] || []).push(fn) }
  removeEventListener(t, fn) { const a = this._handlers[t]; if (a) this._handlers[t] = a.filter(f => f !== fn) }
  getBoundingClientRect() {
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
  html.appendChild(head); html.appendChild(body)
  const d = {
    documentElement: html, head, body, _h: {},
    createElement: t => new FakeNode(t),
    getElementById: id => dfs(html, n => n.id === id, true),
    querySelector: sel => dfs(html, n => matchesSel(n, sel), true),
    querySelectorAll: sel => { const out = []; const walk = n => { if (matchesSel(n, sel)) out.push(n); for (const ch of n.children) walk(ch) }; walk(html); return out },
    addEventListener(t, fn) { (d._h[t] = d._h[t] || []).push(fn) },
    removeEventListener(t, fn) { const a = d._h[t]; if (a) d._h[t] = a.filter(f => f !== fn) },
  }
  return d
}
const observers = []
class FakeMO { constructor(cb) { this.cb = cb; observers.push(this) } observe() {} disconnect() { this.dead = true } }

/* ── 场景 ───────────────────────────────────────────────────────── */
function el(tag, attrs, rect) {
  const n = new FakeNode(tag)
  for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v)
  if (rect) n._rect = rect
  return n
}
/** 展开态 macOS 侧栏场景。platform=null 模拟纯 web（无 data-platform）。 */
function scene({ platform = 'darwin', collapsed = false, drawer = false } = {}) {
  doc = makeDoc()
  observers.length = 0
  const html = doc.documentElement
  if (platform) html.setAttribute('data-platform', platform)
  if (collapsed) html.setAttribute('data-sidebar-collapsed', 'true')
  if (drawer) html.setAttribute('data-sidebar-drawer', '')

  const frame = el('div', { 'data-shell-bottom': '' }, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body.appendChild(frame)
  /* 新壳：display:contents 插槽 host + occupant（真正有盒的那层）。 */
  const host = el('div', { 'data-slot': 'sidebar' })
  frame.appendChild(host)
  const occupant = el('div', { class: 'root_x' }, { left: 0, top: 0, width: 420, height: 800 })
  host.appendChild(occupant)

  const topStrip = el('div', { class: 'topStrip_x' })
  occupant.appendChild(topStrip)
  const toggle = el('button', { 'data-sidebar-toggle': '' })
  topStrip.appendChild(toggle)
  const logoRow = el('div', { class: 'logoRow_x' })
  occupant.appendChild(logoRow)
  const nsBtn = el('button', { class: 'newSession_x' })
  occupant.appendChild(nsBtn)
  const scrollRegion = el('div', { class: 'scrollRegion_x' })
  occupant.appendChild(scrollRegion)
  const nav = el('nav', { class: 'panelList_x' }, { left: 0, top: 100, width: 224, height: 300 })
  scrollRegion.appendChild(nav)
  nav.appendChild(el('button', { class: 'panelRow_x', 'aria-haspopup': 'menu' }))
  const wsRoot = el('div', { class: 'wsroot_x' }, { left: 0, top: 140, width: 420, height: 400 })
  scrollRegion.appendChild(wsRoot)
  wsRoot.appendChild(el('div', { 'data-sidebar-workspace-header': '' }))
  const s1 = el('div', { 'data-row-key': 'session:s1', class: 'sessionRow_x' })
  wsRoot.appendChild(s1)
  const footArea = el('div', { class: 'footArea_x' }, { left: 0, top: 760, width: 420, height: 40 })
  occupant.appendChild(footArea)
  footArea.appendChild(el('div', { 'data-slot': 'settings.launcher' }))
  footArea.appendChild(el('div', { 'data-slot': 'sidebar.footer.action' }))

  return { html, frame, host, occupant, topStrip, toggle, logoRow, nsBtn, scrollRegion, nav, wsRoot, s1, footArea }
}
function load(consOverride) {
  const win = {
    innerWidth: 1280, innerHeight: 800,
    addEventListener() {}, removeEventListener() {},
    __ModuleLoader__: { load(m) { win._mod = m } },
    __DSH_CAPTION_MAP_MACOS__: {},
  }
  const gcs = n => ({ display: 'flex', visibility: 'visible', containerType: n.style.containerType || 'normal' })
  const st = fn => { fn(); return 0 }
  const ct = () => {}
  const cons = consOverride || { info() {}, warn() {}, log() {} }
  new Function('window', 'document', 'MutationObserver', 'ResizeObserver', 'setTimeout', 'clearTimeout', 'console', 'Element', 'getComputedStyle', SOURCE)(
    win, doc, FakeMO, undefined, st, ct, cons, FakeNode, gcs,
  )
  const disposers = []
  const provided = {}
  const ctx = {
    effect(fn) { disposers.push(fn()) },
    provide(name, svc) { provided[name] = svc; return () => { delete provided[name] } },
  }
  win._mod.factory({ async: () => Promise.resolve({}) }).apply(ctx)
  return { win, disposers, provided }
}
const strip = () => doc.getElementById(STRIP_ID)
const othersTrigger = () => doc.getElementById(OTHERS_TRIGGER_ID)
const wsTrigger = () => doc.getElementById(WS_TRIGGER_ID)
const extraSlot = () => doc.getElementById(EXTRA_SLOT_ID)
const rerun = () => observers[0].cb()
const docClick = target => { for (const fn of doc._h.click || []) fn({ target }) }

/* ── 用例 ───────────────────────────────────────────────────────── */
test('darwin 展开态：strip 落侧栏 chrome 带（top44/left+12/width-24），两触发 + 预留栏位入 strip', () => {
  const s = scene()
  load()
  const st = strip()
  assert.ok(st, 'strip 注入')
  assert.ok(st.hasAttribute(STRIP_MARK))
  assert.equal(st.style.position, 'fixed')
  assert.equal(st.style.top, '44px')
  assert.equal(st.style.left, '12px', '侧栏左 0 + 12')
  assert.equal(st.style.width, '396px', '侧栏宽 420 - 24')
  assert.equal(st.style.zIndex, '1080')
  assert.ok(othersTrigger() && othersTrigger().parentElement === st, '「其他」触发在 strip 内')
  assert.ok(wsTrigger() && wsTrigger().parentElement === st, '「工作区」触发在 strip 内')
  assert.ok(extraSlot() && extraSlot().parentElement === st, '预留栏位在 strip 内')
  assert.ok(s.html.hasAttribute('data-platform'))
})

test('darwin：工作区根/面板列表 fixed 摆位（独立标记），原父留白收掉', () => {
  const s = scene()
  load()
  assert.ok(s.wsRoot.hasAttribute(WS_MARK), '工作区根带独立标记')
  assert.equal(s.wsRoot.style.position, 'fixed')
  assert.equal(s.wsRoot.style.top, '76px', 'strip 44 + 28 + 4')
  assert.equal(s.wsRoot.style.width, '320px')
  assert.equal(s.wsRoot.style.zIndex, '1090')
  assert.ok(s.nav.hasAttribute(OTHERS_NAV_MARK), '面板列表带独立标记')
  assert.equal(s.nav.style.position, 'fixed')
  assert.ok(s.scrollRegion.hasAttribute(SRC_MARK) || s.footArea.hasAttribute(SRC_MARK), '原父容器留白收掉')
})

test('captionExtra 四成员契约：acquire 交 mount/隐占位，release 对称，卸载 unprovide', () => {
  scene()
  const { provided, disposers } = load()
  const svc = provided['captionExtra']
  assert.ok(svc, 'darwin 上 provide captionExtra')
  assert.equal(Object.keys(svc).sort().join(','), 'acquire,getMount,release,subscribe')
  assert.equal(svc.getMount(), null, '未 acquire ⇒ 无 mount')
  let notified = 0
  const un = svc.subscribe(() => notified++)
  svc.acquire()
  const slot = extraSlot()
  const mount = doc.getElementById(EXTRA_SLOT_ID + '-mount')
  assert.ok(mount && mount.parentElement === slot, 'acquire ⇒ mount 挂在外盒内')
  assert.equal(slot.querySelector('span').style.display, 'none', '占位文案隐藏')
  assert.ok(slot.hasAttribute('data-occupied'))
  assert.equal(slot.getAttribute('role'), 'group')
  assert.ok(notified > 0, 'subscribe 收到通知')
  assert.equal(svc.getMount(), mount)
  svc.release()
  assert.equal(svc.getMount(), null)
  assert.equal(slot.getAttribute('role'), 'status')
  un()
  for (const d of disposers) if (typeof d === 'function') d()
  assert.equal(provided['captionExtra'], undefined, '卸载 unprovide')
})

test('多租约：每个 owner 一枚独立 mount 按 acquire 序横排', () => {
  scene()
  const { provided } = load()
  const svc = provided['captionExtra']
  svc.acquire('tabs')
  svc.acquire('hud')
  const m1 = doc.getElementById(EXTRA_SLOT_ID + '-mount-tabs')
  const m2 = doc.getElementById(EXTRA_SLOT_ID + '-mount-hud')
  assert.ok(m1 && m2)
  assert.equal(m1.getAttribute('data-owner'), 'tabs')
  assert.equal(m2.getAttribute('data-owner'), 'hud')
  assert.equal(svc.getMount('tabs'), m1)
  assert.equal(svc.getMount('hud'), m2)
  assert.equal(svc.getMount(), null, 'default 未 acquire')
})

test('CSS：预留栏位拉伸修复（外盒 flex:1 占满 strip 尾部 + mount flex:1 1 0 均分），平行 Windows', () => {
  scene()
  load()
  const css = doc.querySelectorAll('style').map(t => t.textContent).join('')
  /* 外盒是 strip 的 flex:1 子级，占满 strip 尾部剩余宽（mac 差异：不 fixed 摆位、
     无 right 预留区——strip 宽已由侧栏盒几何限定，窗口控件在左不占 strip） */
  assert.ok(css.includes('[data-capyclaw-macos-extra-slot]{flex:1 1 auto!important'), '外盒 flex:1 自撑占满 strip 尾部')
  assert.ok(css.includes('[data-capyclaw-macos-extra-slot][data-occupied]{'), '占用态规则存在')
  /* 内层 mount flex:1 1 0 均分槽宽（修「mount flex:0 1 auto 内容自撑 ⇒ 标签 flex-grow 无处可长」） */
  assert.ok(css.includes('[data-capyclaw-macos-extra-slot-mount]{'), 'mount 规则存在')
  assert.ok(css.includes('flex:1 1 0!important'), 'mount flex:1 1 0 均分（可长可缩，平行 Windows）')
  assert.ok(css.includes('min-width:0!important'), 'mount min-width:0 允许收缩')
  assert.ok(css.includes('max-width:100%!important'), 'mount max-width:100% 不撑出外盒')
})

test('下拉开合互斥：开「其他」再开「工作区」收前者', () => {
  scene()
  load()
  othersTrigger().click()
  assert.ok(doc.documentElement.hasAttribute(OTHERS_OPEN), '「其他」开')
  wsTrigger().click()
  assert.ok(doc.documentElement.hasAttribute(WS_OPEN), '「工作区」开')
  assert.ok(!doc.documentElement.hasAttribute(OTHERS_OPEN), '互斥收「其他」')
  docClick(doc.body)
  assert.ok(!doc.documentElement.hasAttribute(WS_OPEN), '点空白收')
})

test('纯 web（无 data-platform）/ win32：整体 no-op，不 provide、不设 owner、无 strip', () => {
  for (const platform of [null, 'win32']) {
    scene({ platform })
    const { win, provided } = load()
    assert.equal(strip(), null, platform + ' 无 strip')
    assert.equal(provided['captionExtra'], undefined, platform + ' 不 provide captionExtra')
    assert.equal(win.__CAPYCLAW_CHAT_DOCK_OWNER__, undefined, platform + ' 不设 owner')
  }
})

test('折叠 / drawer：让位还原（strip 移除、宿主节点还原）', () => {
  for (const opt of [{ collapsed: true }, { drawer: true }]) {
    const s = scene(opt)
    load()
    assert.equal(strip(), null, '让位无 strip')
    assert.ok(!s.wsRoot.hasAttribute(WS_MARK), '工作区根还原')
    assert.notEqual(s.wsRoot.style.position, 'fixed')
  }
})

test('展开 → 折叠：重排让位还原；卸载 cleanup 全还原', () => {
  const s = scene()
  const { disposers } = load()
  assert.ok(strip(), '初始有 strip')
  s.html.setAttribute('data-sidebar-collapsed', 'true')
  rerun()
  assert.equal(strip(), null, '折叠后 strip 移除')
  assert.ok(!s.wsRoot.hasAttribute(WS_MARK))
  s.html.removeAttribute('data-sidebar-collapsed')
  rerun()
  assert.ok(strip(), '展开恢复 strip')
  for (const d of disposers) if (typeof d === 'function') d()
  assert.equal(strip(), null, '卸载 strip 移除')
  assert.ok(!s.wsRoot.hasAttribute(WS_MARK), '卸载工作区根还原')
  assert.ok(!s.nav.hasAttribute(OTHERS_NAV_MARK), '卸载面板列表还原')
})

test('logoRow 流内占位走纯 CSS（键控 strip 在场），不钉宿主节点 inline', () => {
  const s = scene()
  load()
  /* styleTag 用 dataset.plugin 打标（真实 DOM 映射 data-plugin；假 DOM dataset 是
     plain object 不映射属性），故按内容找样式标签而非属性选择器。 */
  const tags = doc.querySelectorAll('style')
  const tag = tags.find(t => t.textContent.includes('logoRow') && t.textContent.includes(STRIP_MARK))
  assert.ok(tag, '样式标签含 logoRow 占位 + strip 门控规则')
  assert.equal(tag.dataset.plugin, '@capyclaw/caption-map-macos', '样式标签带 plugin 标记')
  assert.ok(tag.textContent.includes(STRIP_MARK), '规则键控 strip 标记')
  assert.ok(tag.textContent.includes('height:22px!important'), '占位高 22（=44+28+2-52），非收零')
  assert.ok(tag.textContent.includes('logoRow"] > *{display:none!important'), '占位盒里子级隐藏（brand 不露头）')
  assert.equal(s.logoRow.style.height, undefined, 'logoRow 不被钉 inline（纯 CSS）')
})

test('strip 带与内容顶不叠 invariant：topStrip52 + 占位22 = 74 > strip 底 72；FILL 同几何', () => {
  /* 区域映射半：常量自洽（占位把内容顶推到 strip 底 + 2）。 */
  const num = name => {
    const m = SOURCE.match(new RegExp('var ' + name + ' = ([\\d]+)'))
    assert.ok(m, '常量 ' + name)
    return Number(m[1])
  }
  const top = num('STRIP_TOP'), h = num('STRIP_H'), ts = num('TOPSTRIP_H')
  /* LOGO_SPACER 是表达式声明：取表达式用常量求值，验证声明与几何 invariant 自洽。 */
  const expr = SOURCE.match(/var LOGO_SPACER = ([^\n]+)/)
  assert.ok(expr, '常量 LOGO_SPACER 表达式')
  const sp = new Function('STRIP_TOP', 'STRIP_H', 'TOPSTRIP_H', 'return ' + expr[1])(top, h, ts)
  assert.equal(ts + sp, top + h + 2, '内容顶 = strip 底 + 2，两态恒让开 strip 带')
  /* 聊天停靠半：FILL 保留 padding-top:6（topStrip 几何两态一致），且不再把 logoRow 收零。 */
  const CHAT = readFileSync(new URL('../client/client.chat.js', import.meta.url), 'utf8')
  assert.ok(CHAT.includes("FILL_SEL + '{padding:6px 0 0 !important;}'"), 'FILL 保留顶 6px 抵消 topStrip margin -6')
  assert.ok(!/FILL_SEL \+ ' > \[class\*="logoRow"\]/.test(CHAT), 'FILL 不再自带 logoRow 收零规则（沿用区域映射占位）')
})

test('fixedSidebarWidth 默认关：不挂锁宽 attr；opt-in true 才锁首轨', () => {
  scene()
  load()
  assert.ok(!doc.documentElement.hasAttribute('data-capyclaw-macos-fixed-sidebar'), '默认尊重宿主宽（280），不锁 420')
  scene()
  const win = {
    innerWidth: 1280, innerHeight: 800,
    addEventListener() {}, removeEventListener() {},
    __ModuleLoader__: { load(m) { win._mod = m } },
    __DSH_CAPTION_MAP_MACOS__: { fixedSidebarWidth: true },
  }
  const gcs = n => ({ display: 'flex', visibility: 'visible', containerType: n.style.containerType || 'normal' })
  const st = fn => { fn(); return 0 }
  const cons = { info() {}, warn() {}, log() {} }
  new Function('window', 'document', 'MutationObserver', 'ResizeObserver', 'setTimeout', 'clearTimeout', 'console', 'Element', 'getComputedStyle', SOURCE)(
    win, doc, FakeMO, undefined, st, () => {}, cons, FakeNode, gcs,
  )
  const ctx = { effect(fn) { fn() }, provide() { return () => {} } }
  win._mod.factory({ async: () => Promise.resolve({}) }).apply(ctx)
  assert.ok(doc.documentElement.hasAttribute('data-capyclaw-macos-fixed-sidebar'), 'opt-in 才挂锁宽 attr')
})

test('区域隔离：单区域接管抛异常 → 让位 + warn 一次，其余区域与预留栏位不受累', () => {
  const s = scene()
  /* 模拟宿主版本 DOM 漂移：others 的座位探针抛异常（0.1.0 顺序直跑会连带跳过
   * workspaces 与 captionExtra 预留栏位）。 */
  const origQs = doc.querySelector
  doc.querySelector = sel => {
    if (String(sel).includes('settings.launcher')) throw new Error('dom drift')
    return origQs(sel)
  }
  const warns = []
  load({ info() {}, warn: (...a) => warns.push(a), log() {} })
  assert.ok(strip(), 'strip 仍在')
  assert.ok(wsTrigger() && wsTrigger().parentElement === strip(), '工作区触发不受累')
  assert.ok(s.wsRoot.hasAttribute(WS_MARK), 'workspaces 区域仍接管')
  assert.ok(extraSlot() && extraSlot().parentElement === strip(), 'captionExtra 预留栏位不受累')
  assert.equal(warns.length, 1, '失败区域 warn 一次')
  assert.ok(String(warns[0][0]).includes('others'), 'warn 指明失败区域')
  rerun()
  assert.equal(warns.length, 1, '重复 pass 不重复 warn')
  doc.querySelector = origQs
})

test('内容顶实测补差：无 logoRow 宿主 → 新会话行 margin-top 补到 74，幂等且卸载还原', () => {
  const s = scene()
  /* 模拟 mac 真机那类没有 logoRow 的 SidebarRoot：占位 CSS 落空，新会话行顶回 52。 */
  s.logoRow.remove()
  s.nsBtn._rect = { left: 8, top: 52, width: 264, height: 38 }
  const { disposers } = load()
  assert.ok(strip(), 'strip 仍在')
  assert.equal(s.nsBtn.style.marginTop, '22px', '实测顶 52 → 补 74-52=22，让开 strip 带 44..72')
  assert.ok(s.nsBtn.hasAttribute('data-capyclaw-macos-push'), '补差走账本（可还原）')
  /* 补过之后真实布局顶已是 74：再量差 0 → 不清不累加（observer 重跑安全）。 */
  s.nsBtn._rect.top = 74
  rerun()
  assert.equal(s.nsBtn.style.marginTop, '22px', '幂等：已让开则不再写')
  for (const d of disposers) if (typeof d === 'function') d()
  assert.equal(s.nsBtn.style.marginTop, undefined, '卸载还原 margin')
  assert.ok(!s.nsBtn.hasAttribute('data-capyclaw-macos-push'), '卸载摘补差标记')
})

test('内容顶实测补差：有 logoRow 占位已让开（顶 74）→ 不写冗余补差', () => {
  const s = scene()
  s.nsBtn._rect = { left: 8, top: 74, width: 264, height: 38 }
  load()
  assert.equal(s.nsBtn.style.marginTop, undefined, '已让开不补')
  assert.ok(!s.nsBtn.hasAttribute('data-capyclaw-macos-push'))
})

test('聊天停靠：欢迎页兜底 + 空槽隐藏 + 槽顶补差（源码结构）', () => {
  const CHAT = readFileSync(new URL('../client/client.chat.js', import.meta.url), 'utf8')
  assert.ok(CHAT.includes('function welcomeRoot()'), '欢迎页兜底探针')
  assert.ok(CHAT.includes('[data-composer-seat]'), '从输入框座位向上爬')
  assert.ok(CHAT.includes('WINDOW_KIT.mainPanel()'), '爬到主区容器直接子级止（漂移则不搬）')
  assert.ok(CHAT.includes('if (!chat) chat = welcomeRoot()'), 'conversationRoot 落空兜底欢迎页')
  assert.ok(CHAT.includes(']:empty{display:none !important;}'), '空槽不留空带')
  assert.ok(CHAT.includes('function alignSlot()'), '槽顶补差兜底（无 logoRow 宿主 FILL 不撞 strip）')
  assert.ok(CHAT.includes('sb + 2 - r.top'), '补到 strip 真实底边 +2')
})
