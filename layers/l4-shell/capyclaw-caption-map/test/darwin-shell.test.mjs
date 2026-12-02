/*
 * 跨平台合并（macOS 适配）的最小 DOM 单测。
 *
 * 验证把 caption-map-macos 0.2.0 同构版并入本包后新增的接线：
 *   - IS_DARWIN 提升到工厂作用域，几何常量按平台分流（预留区 96 / 更多左偏移 80）；
 *   - 「标题栏壳」effect 仅 darwin 生效：设 data-windows-titlebar + 40px 高度变量 +
 *     注入零宽假菜单栏（data-capyclaw-macos-fake-menu），让区域映射 active() 与
 *     聊天停靠 FILL_SEL 两平台共用同一套门控；
 *   - 预留栏位占用态 CSS：两平台同一套拉伸盒（right 钉预留区左缘 + mount 均分），
 *     darwin 只在预留宽度上不同（96 拖拽把手 vs win 150 系统按钮）；
 *   - 拆卸还原属性 / 变量 / 假菜单 / owner / 样式表；
 *   - win32 控制组：壳早退，CSS 与 darwin 共用同一套几何、只有预留宽度不同。
 *
 * 假 DOM 与选择器引擎复用 workspaces-dropdown.test.mjs 那套（region map 效应要用
 * :has / class*= / 后代组合选择器与 closest/matches），不依赖真实浏览器。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SOURCE = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

const FAKE_MENU_ATTR = 'data-capyclaw-macos-fake-menu'
const SHELL_ID = 'capyclaw-macos-titlebar-shell'
const EXTRA = 'data-capyclaw-extra-slot'

/* ── 最小选择器引擎（同 workspaces）───────────────────────────────── */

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

/* ── 假 DOM（同 workspaces）───────────────────────────────────────── */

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
    this.style = makeStyle()
    this.dataset = {}
    this._handlers = {}
    this._rect = { left: 0, top: 0, width: 64, height: 28 }
    this._html = ''
    this.textContent = ''
    this.id = ''
    this.type = ''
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
  querySelectorAll(sel) { const out = []; const walk = n => { for (const ch of n.children) { if (matchesSel(ch, sel)) out.push(ch); walk(ch) } }; walk(this); return out }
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

function el(tag, attrs, rect) {
  const n = new FakeNode(tag)
  for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v)
  if (rect) n._rect = rect
  return n
}

/* ── 装载器 ───────────────────────────────────────────────────────── */

/** platform: 'darwin' | 'win32' | null。darwin 不预设标题栏/菜单栏（由壳注入）；
    win32 预设宿主标题栏 + 真菜单栏（壳应早退）。 */
function load(platform) {
  doc = makeDoc()
  observers.length = 0
  const html = doc.documentElement
  if (platform) html.setAttribute('data-platform', platform)
  if (platform === 'win32') {
    html.setAttribute('data-windows-titlebar', '')
    doc.body.appendChild(el('div', { 'data-windows-menu': '' }, { left: 84, top: 0, width: 200, height: 40 }))
  }
  const frame = el('div', { 'data-shell-bottom': '' }, { left: 0, top: 0, width: 1280, height: 800 })
  doc.body.appendChild(frame)
  const col = el('div', { class: 'sidebarCol_x' })
  frame.appendChild(col)
  const logoRow = el('div', { class: 'logoRow_x' })
  col.appendChild(logoRow)
  logoRow.appendChild(el('span', { class: 'brand_x' }, { left: 12, top: 6, width: 28, height: 28 }))
  col.appendChild(el('button', { class: 'newSession_x' }))
  const scroll = el('div', { class: 'scrollArea_x' })
  col.appendChild(scroll)
  const nav = el('nav', { class: 'panelList_x' }, { left: 0, top: 100, width: 224, height: 300 })
  scroll.appendChild(nav)
  nav.appendChild(el('button', { class: 'panelRow_x', 'aria-label': '插件' }))
  const foot = el('div', { class: 'footArea_x' }, { left: 0, top: 760, width: 300, height: 40 })
  col.appendChild(foot)
  foot.appendChild(el('div', { 'data-slot': 'settings.launcher' }))
  foot.appendChild(el('div', { 'data-slot': 'sidebar.footer.action' }))

  const win = {
    innerWidth: 1280, innerHeight: 800,
    addEventListener() {}, removeEventListener() {},
    __ModuleLoader__: { load(m) { win._mod = m } },
    __DSH_CAPTION_MAP__: {},
  }
  const gcs = n => ({ display: 'flex', visibility: 'visible', containerType: n.style.containerType || 'normal' })
  const st = fn => { fn(); return 0 }
  const ct = () => {}
  const cons = { info() {}, warn() {}, log() {} }
  new Function('window', 'document', 'MutationObserver', 'ResizeObserver', 'setTimeout', 'clearTimeout', 'console', 'Element', 'getComputedStyle', SOURCE)(
    win, doc, FakeMO, undefined, st, ct, cons, FakeNode, gcs,
  )
  assert.equal(win._mod.id, '@capyclaw/caption-map')
  const labels = []
  const disposers = []
  const ctx = {
    disposers,
    effect(fn, label) { labels.push(label); disposers.push(fn()) },
    provide(name, svc) { return () => {} },
  }
  win._mod.factory({ async: () => Promise.resolve({}) }).apply(ctx)
  return { win, doc, ctx, labels, disposers }
}

const regionCss = d => d.head.children.map(n => n.textContent).find(t => t.includes(EXTRA)) || ''
const shellCss = d => { const t = d.getElementById(SHELL_ID); return t ? t.textContent : '' }
const disposeAll = ctx => { for (const d of ctx.disposers) d() }

/* ── 用例 ─────────────────────────────────────────────────────────── */

test('darwin：标题栏壳设属性/高度变量/假菜单，区域映射门控随之生效', () => {
  const { doc, win, ctx, labels } = load('darwin')
  assert.ok(labels.includes('caption-map: titlebar shell'), '壳 effect 注册')
  assert.equal(doc.documentElement.hasAttribute('data-windows-titlebar'), true)
  assert.equal(doc.documentElement.style.getPropertyValue('--dsh-windows-titlebar-height'), '40px')
  const menu = doc.querySelector('[data-windows-menu]')
  assert.ok(menu, '注入假菜单栏')
  assert.equal(menu.hasAttribute(FAKE_MENU_ATTR), true)
  assert.ok(menu.style.cssText.includes('left:80px'), 'MORE_LEFT darwin=80（避开红绿灯）')
  assert.ok(menu.style.cssText.includes('width:0'), '零宽不参与排布')
  // 聊天窗停靠已拆到 @capyclaw/chat-slot，owner 标记不再由本包声明。
  assert.equal(win.__CAPYCLAW_CHAT_DOCK_OWNER__, undefined, '本包不设 owner（已拆到 chat-slot）')
  assert.ok(shellCss(doc).includes('data-platform="darwin"'), '壳样式仅 darwin 前缀')
  disposeAll(ctx)
})

test('darwin：预留栏位与 win 同构（拉伸盒 + mount 均分，右侧留 96 拖拽把手）', () => {
  const { doc, ctx } = load('darwin')
  const css = regionCss(doc)
  assert.ok(css.includes('[' + EXTRA + '][data-occupied]{border:none!important;max-width:calc(100vw - 96px)!important'), 'darwin 占用态限宽 = 窗口 - 拖拽把手')
  assert.ok(css.includes('right:96px!important'), 'right 钉在拖拽把手左缘（拉伸盒，与 win 同一份规则）')
  assert.ok(css.includes('[' + EXTRA + '-mount]{display:flex!important;align-items:center!important;height:28px!important;flex:1 1 0!important'), 'mount 均分槽宽（与 win 同一份规则）')
  assert.ok(!css.includes('46vw'), '不再 darwin 自撑 half-bar')
  assert.ok(!css.includes('padding:0 8px!important;-webkit-app-region:no-drag'), '槽盒不再整体 no-drag（空白尾继承拖拽带）')
  disposeAll(ctx)
})

test('darwin：拆卸还原属性/变量/假菜单/壳样式', () => {
  const { doc, win, ctx } = load('darwin')
  disposeAll(ctx)
  assert.equal(doc.documentElement.hasAttribute('data-windows-titlebar'), false)
  assert.equal(doc.documentElement.style.getPropertyValue('--dsh-windows-titlebar-height'), '')
  assert.equal(doc.querySelector('[data-windows-menu]'), null, '假菜单摘掉')
  assert.equal(doc.getElementById(SHELL_ID), null, '壳样式表摘掉')
  assert.equal(win.__CAPYCLAW_CHAT_DOCK_OWNER__, undefined, 'owner 从未被本包设置')
})

test('win32 控制组：壳早退（不注假菜单/壳样式），CSS 走 win 拉伸盒分支', () => {
  const { doc, win, ctx } = load('win32')
  assert.equal(doc.querySelector('[' + FAKE_MENU_ATTR + ']'), null, 'win 不注假菜单')
  assert.equal(doc.getElementById(SHELL_ID), null, 'win 不注壳样式')
  assert.equal(win.__CAPYCLAW_CHAT_DOCK_OWNER__, undefined, 'win 也不设 owner（已拆到 chat-slot）')
  const css = regionCss(doc)
  assert.ok(css.includes('right:150px!important'), 'win 占用态 right 钉预留区左缘')
  assert.ok(css.includes('max-width:calc(100vw - 150px)!important'), 'win 占用态限宽')
  disposeAll(ctx)
})

test('纯 web（无 data-platform）：壳早退，不注假菜单', () => {
  const { doc, ctx } = load(null)
  assert.equal(doc.querySelector('[' + FAKE_MENU_ATTR + ']'), null)
  assert.equal(doc.getElementById(SHELL_ID), null)
  disposeAll(ctx)
})