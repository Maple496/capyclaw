/**
 * window-kit 几何与探针单测。
 *
 * 底座是 `window.__ModuleLoader__.load({ id, factory })` 形态的纯客户端模块，
 * factory 不需要 react。这里喂一个假 __ModuleLoader__ 捕获 factory，跑它拿到
 * WINDOW_KIT，再断言「夹算式只有一份、行为正确」。DOM 探针用假 document 验证。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const CLIENT = path.join(HERE, '..', 'client', 'client.js')

function loadKit(doc) {
  let captured = null
  const g = globalThis
  g.window = { __ModuleLoader__: { load({ id, factory }) { captured = { id, factory } } } }
  g.document = doc || {}
  const source = fs.readFileSync(CLIENT, 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'console', source)(g.window, g.document, console)
  assert.ok(captured, '底座应以 __ModuleLoader__ 协议装载')
  assert.equal(captured.id, '@capyclaw/window-kit')
  const kit = captured.factory(() => { throw new Error('底座不应 require 任何东西') })
  return kit
}

const AREA = { width: 1280, height: 800, top: 44 }

test('常量表只有一份，且值正确', () => {
  const kit = loadKit()
  assert.equal(kit.GUTTER, 12)
  assert.equal(kit.MIN_WIDTH, 360)
  assert.equal(kit.MIN_HEIGHT, 260)
  assert.equal(kit.DEFAULT_WIDTH, 560)
  assert.equal(kit.DEFAULT_HEIGHT, 420)
  assert.equal(kit.CASCADE, 24)
  assert.equal(kit.zBase, 1200)
  assert.equal(kit.FALLBACK_CLEARANCE_WINDOWS, 32)
  assert.equal(kit.FALLBACK_CLEARANCE_DARWIN, 48)
  assert.deepEqual(kit.Z, { nativePanel: 1151, nativeFrame: 1152, overlayButton: 1600 })
  assert.equal(kit.Z.overlayButton, kit.zBase + 400, '浮层按钮层号由 zBase 派生（单一真源）')
})

test('fitRect：整块收进视口，尺寸大过视口先缩', () => {
  const kit = loadKit()
  const big = kit.fitRect({ x: -50, y: -50, w: 5000, h: 5000 }, AREA)
  assert.ok(big.x >= kit.GUTTER)
  assert.ok(big.y >= AREA.top)
  assert.ok(big.x + big.w <= AREA.width - kit.GUTTER)
  assert.ok(big.y + big.h <= AREA.height - kit.GUTTER)
})

test('fitRect：小窗夹位置不缩尺寸', () => {
  const kit = loadKit()
  const r = kit.fitRect({ x: -100, y: 0, w: 400, h: 300 }, AREA)
  assert.equal(r.w, 400)
  assert.equal(r.h, 300)
  assert.equal(r.x, kit.GUTTER)
  assert.equal(r.y, AREA.top)
})

test('fitRect：area.top 缺省时让出一个 gutter', () => {
  const kit = loadKit()
  const r = kit.fitRect({ x: 0, y: 0, w: 400, h: 300 }, { width: 1280, height: 800 })
  assert.equal(r.y, kit.GUTTER)
})

test('frameLayout：账本矩形就是画面矩形（live 恒 null）', () => {
  const kit = loadKit()
  const box = { x: 10, y: 20, w: 300, h: 200 }
  assert.deepEqual(kit.frameLayout(box, null), box)
  assert.deepEqual(kit.frameLayout(box, { x: 1, y: 2, w: 3, h: 4 }), { x: 1, y: 2, w: 3, h: 4 })
})

test('sameRect / finiteRect', () => {
  const kit = loadKit()
  assert.equal(kit.sameRect({ x: 1, y: 2, w: 3, h: 4 }, { x: 1, y: 2, w: 3, h: 4 }), true)
  assert.equal(kit.sameRect({ x: 1, y: 2, w: 3, h: 4 }, { x: 1, y: 2, w: 3, h: 5 }), false)
  assert.equal(kit.sameRect(null, { x: 1, y: 2, w: 3, h: 4 }), false)
  assert.deepEqual(kit.finiteRect({ x: 1, y: 2, w: 3, h: 4, extra: 9 }), { x: 1, y: 2, w: 3, h: 4 })
  assert.equal(kit.finiteRect({ x: 1, y: 2, w: NaN, h: 4 }), null)
  assert.equal(kit.finiteRect(null), null)
})

test('mainPanel / conversationRoot：取看得见、占地方最大的那份', () => {
  const small = { getBoundingClientRect: () => ({ width: 100, height: 80 }) }
  const big = { getBoundingClientRect: () => ({ width: 800, height: 600 }) }
  const body = { parentElement: big, getBoundingClientRect: () => ({ width: 800, height: 600 }) }
  const doc = {
    querySelectorAll(sel) {
      if (sel.indexOf('_mainPanel') >= 0) return [small, big]
      if (sel === '[data-conversation-content]') return [body]
      return []
    },
    querySelector() { return null },
  }
  const kit = loadKit(doc)
  assert.equal(kit.mainPanel(), big)
  assert.equal(kit.conversationRoot(), big)
  assert.equal(kit.conversationShown(), true)
})

test('conversationShown：探不到会话面板就是 false', () => {
  const kit = loadKit({ querySelectorAll: () => [], querySelector: () => null })
  assert.equal(kit.conversationRoot(), null)
  assert.equal(kit.conversationShown(), false)
  assert.equal(kit.mainPanel(), null)
})

test('sidebarPanel：底行找列，返回列/底行两份矩形；折叠轨与真藏底行算不在、空底行仍在', () => {
  const scroller = {}
  const col = {
    getBoundingClientRect: () => ({ left: 0, top: 44, width: 300, height: 800 }),
    querySelector(sel) {
      if (sel === '[data-sidebar-scrollport]' || sel.indexOf('_scrollArea') >= 0) return scroller
      return null
    },
  }
  const foot = {
    parentElement: col,
    getBoundingClientRect: () => ({ left: 0, top: 796, width: 300, height: 48 }),
  }
  const doc = { querySelector: (sel) => (sel.indexOf('_footArea') >= 0 ? foot : null) }
  const kit = loadKit(doc)
  const sb = kit.sidebarPanel()
  assert.ok(sb, '展开的侧栏应探得到')
  assert.equal(sb.el, col)
  assert.equal(sb.foot, foot)
  assert.equal(sb.rect.width, 300)
  assert.equal(sb.footRect.top, 796)
  assert.equal(kit.sidebarScroller(sb.el), scroller)
  /* 折叠成窄轨：列宽 < 120 → null。 */
  col.getBoundingClientRect = () => ({ left: 0, top: 44, width: 56, height: 800 })
  assert.equal(kit.sidebarPanel(), null, '折叠轨不算侧栏')
  /* 底行真正被藏（display:none → 宽高全 0）→ null。 */
  col.getBoundingClientRect = () => ({ left: 0, top: 44, width: 300, height: 800 })
  foot.getBoundingClientRect = () => ({ left: 0, top: 844, width: 0, height: 0 })
  assert.equal(kit.sidebarPanel(), null, '底行真藏（全0）不算侧栏')
  /* 底行空但还在（高 0 宽 > 0：席位被区域映射搬走 / 无底部注册）→ 仍算侧栏，底锚=列底。 */
  foot.getBoundingClientRect = () => ({ left: 0, top: 844, width: 300, height: 0 })
  const sbEmpty = kit.sidebarPanel()
  assert.ok(sbEmpty, '空底行仍算侧栏')
  assert.equal(sbEmpty.footRect.top, 844, '空底行底锚=列底')
  assert.equal(sbEmpty.footRect.height, 0)
})

test('sidebarPanel / sidebarScroller：探不到锚点或半残节点一律 null，不抛', () => {
  const kit = loadKit({ querySelector: () => null })
  assert.equal(kit.sidebarPanel(), null)
  assert.equal(kit.sidebarScroller(null), null)
  assert.equal(kit.sidebarScroller({}), null)
  const footless = { getBoundingClientRect: () => ({ width: 300, height: 48 }), parentElement: null }
  const kit2 = loadKit({ querySelector: () => footless })
  assert.equal(kit2.sidebarPanel(), null, '底行没有父列不算侧栏')
})

/* ───────────────────────── 稳定性 fuzz ─────────────────────────
 * 底座是全工程唯一几何真源：任何半残输入（账本坏 JSON、脱挂节点测量、
 * 宿主没发布顶栏高度）都不许把 NaN / Infinity 渗进画面矩形。 */

function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('fitRect 回归：NaN / Infinity / null 字段一律退回安全默认，输出仍是有限整数', () => {
  const kit = loadKit()
  const nanRect = kit.fitRect({ x: NaN, y: NaN, w: NaN, h: NaN }, AREA)
  assert.deepEqual(nanRect, kit.fitRect({}, AREA), 'NaN 矩形应等价于空矩形（默认尺寸）')
  for (const k of ['x', 'y', 'w', 'h']) assert.ok(Number.isFinite(nanRect[k]) && Number.isInteger(nanRect[k]))
  const badArea = kit.fitRect({ x: 10, y: 10, w: 400, h: 300 }, { width: NaN, height: Infinity, top: NaN })
  for (const k of ['x', 'y', 'w', 'h']) assert.ok(Number.isFinite(badArea[k]) && Number.isInteger(badArea[k]))
  assert.deepEqual(kit.fitRect(null, null, null), { x: 12, y: 12, w: 560, h: 420 }, '全空输入 = 默认窗落默认位')
  const badOpts = kit.fitRect({ x: 0, y: 0, w: 400, h: 300 }, AREA, { gutter: NaN, minWidth: Infinity, minHeight: -Infinity })
  for (const k of ['x', 'y', 'w', 'h']) assert.ok(Number.isFinite(badOpts[k]) && Number.isInteger(badOpts[k]))
  /* 合法 0 值不被防御误伤：gutter=0 / top=0 原样生效 */
  const zero = kit.fitRect({ x: -5, y: -5, w: 400, h: 300 }, { width: 1280, height: 800, top: 0 }, { gutter: 0 })
  assert.equal(zero.x, 0); assert.equal(zero.y, 0)
})

test('fitRect fuzz（敌意输入）：12000 组随机 NaN/Infinity/null/字符串/巨数，输出恒为有限整数且 w,h>=1', () => {
  const kit = loadKit()
  const rnd = mulberry32(20261117)
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
  const hostile = [NaN, Infinity, -Infinity, undefined, null, '800', {}, -1e12, 1e12, 0, 0.5, -7, 360, 560, 5000]
  for (let i = 0; i < 12000; i += 1) {
    const rect = { x: pick(hostile), y: pick(hostile), w: pick(hostile), h: pick(hostile) }
    const area = { width: pick(hostile), height: pick(hostile), top: pick(hostile) }
    const opts = rnd() < 0.4 ? { gutter: pick(hostile), minWidth: pick(hostile), minHeight: pick(hostile) } : undefined
    const r = kit.fitRect(rnd() < 0.05 ? null : rect, rnd() < 0.05 ? null : area, opts)
    for (const k of ['x', 'y', 'w', 'h']) {
      assert.ok(Number.isFinite(r[k]) && Number.isInteger(r[k]), `step${i} ${k}=${r[k]} 非有限整数`)
    }
    assert.ok(r.w >= 1 && r.h >= 1, `step${i} 尺寸塌缩 w=${r.w} h=${r.h}`)
  }
})

test('fitRect fuzz（合法输入）：8000 组随机矩形×视口， containment + 幂等 + 不小于最小尺寸', () => {
  const kit = loadKit()
  const rnd = mulberry32(777)
  for (let i = 0; i < 8000; i += 1) {
    const area = { width: 200 + Math.floor(rnd() * 4800), height: 200 + Math.floor(rnd() * 3800), top: Math.floor(rnd() * 100) }
    const rect = { x: Math.floor(rnd() * 5000) - 2000, y: Math.floor(rnd() * 4000) - 2000, w: 1 + Math.floor(rnd() * 6000), h: 1 + Math.floor(rnd() * 5000) }
    const gutter = rnd() < 0.2 ? 0 : 12
    const r = kit.fitRect(rect, area, { gutter })
    const areaW = Math.max(1, area.width - gutter * 2)
    const areaH = Math.max(1, area.height - area.top - gutter)
    assert.ok(r.x >= gutter && r.y >= area.top, `step${i} 越左上界`)
    assert.ok(r.w >= Math.min(360, areaW) && r.h >= Math.min(260, areaH), `step${i} 小于最小尺寸`)
    assert.ok(r.w <= areaW && r.h <= areaH, `step${i} 大于可用区`)
    /* 视口装得下时必须整块收进视口（装不下时上面已保证缩到可用区） */
    if (area.width >= gutter * 2 + r.w) assert.ok(r.x + r.w <= area.width - gutter, `step${i} 越右界`)
    if (area.height >= area.top + gutter + r.h) assert.ok(r.y + r.h <= area.height - gutter, `step${i} 越下界`)
    assert.deepEqual(kit.fitRect(r, area, { gutter }), r, `step${i} 不幂等`)
  }
})

test('largestVisible：抛错 / NaN / Infinity / 半残节点一律不算「看得见」，真面板胜出', () => {
  const thrower = { getBoundingClientRect() { throw new Error('detached') } }
  const nanNode = { getBoundingClientRect: () => ({ width: NaN, height: NaN }) }
  const infNode = { getBoundingClientRect: () => ({ width: Infinity, height: Infinity }) }
  const nullBox = { getBoundingClientRect: () => null }
  const small = { getBoundingClientRect: () => ({ width: 200, height: 150 }) }
  const big = { getBoundingClientRect: () => ({ width: 900, height: 600 }) }
  const doc = { querySelectorAll: () => [thrower, nanNode, infNode, nullBox, small, big], querySelector: () => null }
  const kit = loadKit(doc)
  assert.equal(kit.mainPanel(), big, '坏节点不许骗过大小比较')
  /* map 抛错也不许带崩探针 */
  const kit2 = loadKit({ querySelectorAll: () => [big], querySelector: () => null })
  const hit = kit2.largestVisible('[x]', 10, 10, () => { throw new Error('bad map') })
  assert.equal(hit, null)
  /* 全是坏节点 → 探不到，而不是返回 NaN 面积的幽灵 */
  const kit3 = loadKit({ querySelectorAll: () => [thrower, nanNode, infNode], querySelector: () => null })
  assert.equal(kit3.conversationRoot(), null)
  assert.equal(kit3.conversationShown(), false)
})

test('finiteRect fuzz：2000 组随机半残对象，要么 null 要么四元有限，绝不抛错', () => {
  const kit = loadKit()
  const rnd = mulberry32(4242)
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
  const vals = [NaN, Infinity, -Infinity, undefined, null, '12', {}, [], 0, -5, 12.5, 1e9]
  for (let i = 0; i < 2000; i += 1) {
    const panel = rnd() < 0.1 ? null : { x: pick(vals), y: pick(vals), w: pick(vals), h: pick(vals), extra: pick(vals) }
    const r = kit.finiteRect(panel)
    if (r === null) continue
    for (const k of ['x', 'y', 'w', 'h']) assert.ok(typeof r[k] === 'number' && Number.isFinite(r[k]), `step${i} ${k} 非有限`)
  }
})

/* ── 0.3 会话面板锚点 ────────────────────────────────────────────────────
 * 0.3 的 DOM（@deepseek-ai/dsh-client-ui-conversation / 本仓 asar 实读）：
 *   div.root[data-phase]                       ← 面板根（ConversationMainPanel）
 *     ├─ header[data-window-drag] → … → div.viewTabs[data-conversation-tabs]
 *     └─ div.body[data-conversation-content][data-conversation-session]
 * 页签与正文分居两棵子树 ⇒「content 的父节点」不再是面板根；这里钉死新判据。 */

const ATTR_SELECTOR = /^\[([^\]=*^$~|]+)(?:([*^$~|]?)=["']?([^"']*)["']?)?\]$/

function matchesSelector(node, selector) {
  const m = ATTR_SELECTOR.exec(selector)
  if (!m) return false
  if (!node.attrs.has(m[1])) return false
  if (!m[2]) return true
  const actual = node.attrs.get(m[1]) || ''
  if (m[2] === '*') return actual.indexOf(m[3]) >= 0
  if (m[2] === '^') return actual.indexOf(m[3]) === 0
  if (m[2] === '=') return actual === m[3]
  return false
}

function fakeEl(rect, attrs = {}, children = []) {
  const node = {
    attrs: new Map(Object.entries(attrs)),
    children: [],
    parentElement: null,
    getBoundingClientRect: () => ({ left: rect.left || 0, top: rect.top || 0, width: rect.width, height: rect.height }),
    getAttribute(name) { return node.attrs.has(name) ? node.attrs.get(name) : null },
    hasAttribute(name) { return node.attrs.has(name) },
    setAttribute(name, value) { node.attrs.set(name, value == null ? '' : String(value)) },
    querySelectorAll(selector) {
      const parts = String(selector).split(',').map(s => s.trim()).filter(Boolean)
      const out = []
      const walk = parent => {
        for (const child of parent.children) {
          if (parts.some(part => matchesSelector(child, part)) && !out.includes(child)) out.push(child)
          walk(child)
        }
      }
      walk(node)
      return out
    },
    querySelector(selector) { return node.querySelectorAll(selector)[0] || null },
  }
  for (const child of children) {
    child.parentElement = node
    node.children.push(child)
  }
  return node
}

function fakePage(children) {
  const html = fakeEl({ width: 0, height: 0 })
  const body = fakeEl({ width: 1500, height: 964 }, {}, children)
  html.children.push(body)
  body.parentElement = html
  return {
    html,
    body,
    querySelectorAll: selector => html.querySelectorAll(selector),
    querySelector: selector => html.querySelector(selector),
  }
}

/** 0.3 真实形态：页签在 header 里、正文在 display:contents 包装里（量出 0 高）。 */
function dsh03Page({ tabs = true, content = true } = {}) {
  const header = fakeEl({ width: 1500, height: 64 }, { 'data-window-drag': '' })
  if (tabs) {
    const tab = fakeEl({ width: 210, height: 28 }, { 'data-conversation-tabs': '' })
    tab.parentElement = header
    header.children.push(tab)
  }
  const wrap = fakeEl({ width: 1500, height: 0 }, { 'data-display': 'contents' })
  if (content) wrap.children.push(fakeEl({ width: 1500, height: 888 }, { 'data-conversation-content': '', 'data-conversation-session': 's1' }))
  wrap.children.forEach(node => { node.parentElement = wrap })
  const root = fakeEl({ width: 1500, height: 964 }, { 'data-phase': 'idle' }, [header, wrap])
  const mainPanel = fakeEl({ width: 1500, height: 964 }, { class: 'x_mainPanel_y' }, [root])
  const column = fakeEl({ width: 420, height: 964 }, {}, [
    fakeEl({ width: 420, height: 40 }, { class: 'q_footArea_r' }),
  ])
  return { doc: fakePage([column, mainPanel]), root, wrap, header, mainPanel }
}

test('conversationAnchor：页签与正文分居两棵子树 → 取最近共同祖先（面板根）', () => {
  const { doc, root, wrap } = dsh03Page()
  const kit = loadKit(doc)
  const anchor = kit.conversationAnchor()
  assert.equal(anchor.node, root, '必须命中 ConversationMainPanel 的根，而不是 display:contents 包装')
  assert.equal(anchor.level, 'tabs+content')
  assert.notEqual(anchor.node, wrap)
  assert.deepEqual(anchor.box, { width: 1500, height: 964 })
  assert.equal(kit.conversationRoot(), root)
  assert.equal(kit.conversationShown(), true)
})

test('conversationAnchor：没有页签时沿正文向上找第一个可见且 ≥120×80 的祖先', () => {
  const { doc, root, wrap } = dsh03Page({ tabs: false })
  const kit = loadKit(doc)
  const anchor = kit.conversationAnchor()
  assert.equal(anchor.node, root)
  assert.equal(anchor.level, 'ancestor')
  assert.notEqual(anchor.node, wrap, '0×0 的包装节点不算「看得见」')
})

test('conversationAnchor：hero（无正文、有页签）给 shell 壳，不判死也不拿整块主区顶替', () => {
  const { doc, root, mainPanel } = dsh03Page({ content: false })
  const kit = loadKit(doc)
  const anchor = kit.conversationAnchor()
  assert.equal(anchor.node, null, '没有正文就没有能停靠的面板')
  assert.equal(anchor.level, null)
  assert.equal(anchor.shell, root, '壳取页签附近第一个真的占地方的面板，不是 AppFrame 的 _mainPanel')
  assert.notEqual(anchor.shell, mainPanel)
  assert.equal(kit.conversationRoot(), null)
  assert.equal(kit.conversationShown(), false)
})

test('conversationAnchor：全局面板页（没有任何会话记号）不误认，返回 null + 实测摘要', () => {
  const plugin = fakeEl({ width: 1500, height: 964 }, { class: 'x_mainPanel_y', 'data-global-panel': '' }, [
    fakeEl({ width: 1500, height: 900 }, {}),
  ])
  const kit = loadKit(fakePage([plugin]))
  const anchor = kit.conversationAnchor()
  assert.equal(anchor.node, null)
  assert.equal(anchor.shell, null)
  assert.match(anchor.summary, /候选 /)
  assert.equal(anchor.tried.length, 0, '没有会话记号时不该把插件页当候选去量')
})

test('conversationAnchor：切会话瞬态正文祖先都量不出尺寸时，绝不把 AppFrame 主区外壳当会话面板', () => {
  /* 2026-12-16 实测（trace）：切会话那一两拍，chat-slot 若把 [class*="_mainPanel"] 认成
   * 会话面板并加 position:fixed，_mainPanel 的矩形会整块缩进左列（0..421），
   * portal-hud 按它算舞台区域，主区内容就短暂闪进聊天列。 */
  const wrap = fakeEl({ width: 1500, height: 0 }, { 'data-display': 'contents' })
  const content = fakeEl({ width: 1500, height: 888 }, { 'data-conversation-content': '', 'data-conversation-session': 's1' })
  wrap.children.push(content)
  content.parentElement = wrap
  const root = fakeEl({ width: 0, height: 0 }, { 'data-phase': 'settling' }, [wrap])
  wrap.parentElement = root
  const mainPanel = fakeEl({ width: 1500, height: 964 }, { class: 'mP3x-q_mainPanel' }, [root])
  root.parentElement = mainPanel
  const kit = loadKit(fakePage([mainPanel]))

  const anchor = kit.conversationAnchor()
  assert.equal(anchor.node, null, '会话面板量不出来宁可返回 null 等下一拍')
  assert.notEqual(anchor.node, mainPanel, '主区外壳永远不是会话面板锚点')
  assert.equal(anchor.level, null)
  assert.equal(anchor.tried.some(entry => entry.level === 'main' || entry.level === 'panel'), false,
    '外壳不进候选（否则被 chat-slot fixed 后舞台几何一起跑偏）')
})
