/**
 * 会话副窗单测：把 dsh 自己的会话面板钉到副窗矩形上。
 *
 * 拆分之后这半截住在 `@capyclaw/chat-dock`（client/client.js）：NATIVE 状态机、
 * 停泊几何、输入框手术、开机闸门、`__CAPYCLAW_NATIVE_CHAT__` 都在这里。
 * 几何算式来自共享底座 `@capyclaw/window-kit`（require 进来，单一真源）；
 * 与主区包（portal-hud）只走 window CustomEvent 契约，单测里不需要装主区 ——
 * 钉放由 `chat.open()` 直接驱动，舞台契约另见 swap-contract（集成）。
 *
 * SSR 不执行 effect、也不支持 portal，所以这里断言的是「钉/DOM 上发生了什么」与
 * 「静态标记长什么样」。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import { makeNode } from './_host.mjs'

const require_ = createRequire(import.meta.url)
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const CLIENT = path.join(HERE, '..', 'client', 'client.js')
/** 几何底座：与 client.js require 的同一个 @capyclaw/window-kit。 */
const KIT_CLIENT = path.join(HERE, '..', '..', '..', '..', 'C', 'packages', 'capyclaw-window-kit', 'client', 'client.js')
const NATIVE_KEY = 'capyclaw.surface.nativeRect.v1'
const CHAT_WINDOW_ATTR = 'data-capyclaw-chat-window'
const CHAT_WINDOW_SAVED_ATTR = 'data-capyclaw-chat-window-saved'
const CHAT_WINDOW_STYLE_ID = 'capyclaw-chat-window-style'

/** 装载 window-kit（无 react 依赖的叶子模块），返回 WINDOW_KIT 对象。 */
function loadWindowKit() {
  let kitCaptured = null
  const prevLoader = globalThis.__ModuleLoader__
  globalThis.__ModuleLoader__ = { load({ id, factory }) { kitCaptured = { id, factory } } }
  const src = fs.readFileSync(KIT_CLIENT, 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('window', src)({ __ModuleLoader__: globalThis.__ModuleLoader__ })
  globalThis.__ModuleLoader__ = prevLoader
  assert.ok(kitCaptured && kitCaptured.id === '@capyclaw/window-kit', 'window-kit 应经 __ModuleLoader__.load 注册')
  return kitCaptured.factory(() => { throw new Error('window-kit 不应有依赖') })
}
const WINDOW_KIT_MODULE = loadWindowKit()

const MAIN = { left: 0, top: 0, width: 900, height: 600 }

/** 一颗带 `style` 记账的假节点：真树（makeNode），style 与 getAttribute('style') 打通。 */
function styleSlot(box) {
  const node = makeNode()
  node._box = box
  return node
}

/** 一颗假会话面板：记下被钉在哪儿、原始 style 是什么，带一只能记住写入的输入框座位。
 *  座位里那张「看得见的卡」（`data-composer-card`）默认不装 —— 旧版 dsh 没有这个记号，
 *  那条退路（按底座宽度停泊）也要一直有人测。要测卡片对齐时给 conversation({card:true})。
 *  正文那头也装了两层：滚动层（左右各 32px 内边距）+ 正文列（`data-chat-flow`，max-width 居中）。 */
function conversation(options = {}) {
  /* 卡比底座窄、而且居中：dsh 的样式是 width:100% + max-width + 外层 align-items:center。
   * 这里底座 900 宽、卡 868 宽居中 ⇒ 左 16。box 可变，用来模拟主区变宽时卡跟着变宽。
   * 真树（makeNode）：adopt/return 靠真实 parentElement/nextSibling/contains。 */
  const card = options.card ? (() => {
    const c = makeNode()
    c.box = { left: 16, top: 500, width: 868, height: 64 }
    c.getBoundingClientRect = () => c.box
    c.setAttribute('data-composer-card', '')
    return c
  })() : null
  const seat = makeNode()
  seat.setAttribute('data-composer-seat', '')
  seat.getBoundingClientRect = () => ({ left: 0, top: 500, width: 800, height: 64 })
  if (card) seat.appendChild(card)
  const panel = makeNode()
  panel.getBoundingClientRect = () => ({ left: MAIN.left, top: MAIN.top, width: MAIN.width, height: MAIN.height })
  /* 正文列（dsh 打的 `data-chat-flow`）与它唯一的父亲：聊天滚动层。
   * 滚动层带左右 32px 内边距（`.V4vHZW_scroll`），列自己还有 max-width + margin:auto —— 空框就是这两层。
   * `bands: true` 是「把滚动层的边距收小之后列左边还是离面板 32px」那种情况的替身
   * （留白画在别的层，光改 padding 改不到），用来测负边距那条几何兜底。 */
  const inset = options.bands ? 32 : 0
  const scroll = styleSlot({ left: MAIN.left, top: MAIN.top, width: 868, height: 500 })
  scroll.setAttribute('data-conversation-scroll', '')
  const column = styleSlot({ left: MAIN.left + inset, top: MAIN.top, width: 868 - inset * 2, height: 500 })
  column.setAttribute('data-chat-flow', '')
  column.textContent = ''
  const homeParent = makeNode()
  homeParent.appendChild(panel)
  panel.appendChild(scroll)
  scroll.appendChild(column)
  scroll.appendChild(seat)
  const body = makeNode()
  body.setAttribute('data-conversation-content', '')
  panel.appendChild(body)
  return { body, panel, seat, card, scroll, column, homeParent }
}

/** 装客户端：一个假宿主 + 一颗可选的假会话面板。 */
function boot(options = {}) {
  const React = require_('react')
  const ReactDOM = require_('react-dom')
  const server = require_('react-dom/server')
  const g = globalThis
  let captured = null

  const storage = {
    _v: new Map(),
    getItem(key) { return this._v.has(key) ? this._v.get(key) : null },
    setItem(key, value) { this._v.set(key, String(value)) },
    removeItem(key) { this._v.delete(key) },
  }
  if (options.rect) storage.setItem(NATIVE_KEY, JSON.stringify(options.rect))

  const conv = options.conversation || conversation({ card: options.card, bands: options.bands })
  const headNodes = []
  const rootVars = {}
  const windows = { innerWidth: options.width || 1440, innerHeight: options.height || 900 }
  const listeners = {}
  /* 假侧栏：列宽 916 ⇒ 座位宽 900（退回宽与旧主区模型同数）；底行高 48。
   * 座位顶 = 底行顶-8-64 = vh-120；副窗顶 = 座位顶-8-h = vh-128-h。 */
  const sidebar = (() => {
    const col = makeNode()
    const foot = makeNode()
    const scroller = makeNode()
    scroller.setAttribute('data-sidebar-scrollport', '')
    col.appendChild(scroller)
    col.appendChild(foot)
    const m = () => { const vh = windows.innerHeight; return { col: { left: 0, top: 0, width: 916, height: vh }, foot: { left: 0, top: vh - 48, width: 916, height: 48 } } }
    col.getBoundingClientRect = () => m().col
    foot.getBoundingClientRect = () => m().foot
    scroller.getBoundingClientRect = () => { const mm = m(); return { left: 0, top: 0, width: 916, height: mm.foot.top } }
    return { col, foot, scroller }
  })()

  g.window = {
    get innerWidth() { return windows.innerWidth },
    get innerHeight() { return windows.innerHeight },
    location: { href: 'http://127.0.0.1:12979/' },
    localStorage: storage,
    addEventListener(type, handler) { (listeners[type] = listeners[type] || []).push(handler) },
    removeEventListener(type, handler) {
      if (listeners[type]) listeners[type] = listeners[type].filter((one) => one !== handler)
    },
    dispatchEvent() {},
    /* 测试用：改完 innerWidth/innerHeight 再敲一下，等价于 dsh 窗口被拖大拖小。 */
    __setSize(width, height) { windows.innerWidth = width; windows.innerHeight = height },
    __fire(type) { (listeners[type] || []).forEach((handler) => handler({ type })) },
    getComputedStyle: () => ({ backgroundColor: '#ffffff', getPropertyValue: () => '' }),
    MutationObserver: class MutationObserver { observe() {} disconnect() {} },
  }
  /* 开机闸门只在有 requestAnimationFrame 的真浏览器里生效。默认假 DOM 没有它（闸门退化、
   * 行为与从前一字不差）；要测闸门本身时给 { timers: true }，挂一套可手动推进的帧/定时器。 */
  if (options.timers) {
    let rafSeq = 0
    const rafQueue = new Map()
    let timerSeq = 0
    const timerQueue = new Map()
    g.window.requestAnimationFrame = (cb) => { const id = ++rafSeq; rafQueue.set(id, cb); return id }
    g.window.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
    g.window.setTimeout = (cb) => { const id = ++timerSeq; timerQueue.set(id, cb); return id }
    g.window.clearTimeout = (id) => { timerQueue.delete(id) }
    /* 推进 n 个动画帧：每帧把当前排队的回调全跑一遍（它们可能再排队）。 */
    g.window.__flushFrames = (n) => {
      for (let i = 0; i < n && rafQueue.size; i += 1) {
        const batch = [...rafQueue.values()]
        rafQueue.clear()
        batch.forEach((cb) => cb(0))
      }
    }
    /* 把兜底定时器一次敲完（模拟「等了 NATIVE_SETTLE_MAX_MS 还没就绪」）。 */
    g.window.__flushTimers = () => {
      const batch = [...timerQueue.values()]
      timerQueue.clear()
      batch.forEach((cb) => cb())
    }
  }
  g.localStorage = storage
  g.getComputedStyle = g.window.getComputedStyle
  g.MutationObserver = g.window.MutationObserver
  g.CustomEvent = class CustomEvent { constructor(type, init) { this.type = type; this.detail = (init && init.detail) || null } }
  g.document = {
    hidden: false,
    documentElement: {
      style: {
        setProperty(key, value) { rootVars[key] = String(value) },
        getPropertyValue(key) { return rootVars[key] || '' },
      },
    },
    body: makeNode('body'),
    head: { appendChild(node) { headNodes.push(node) } },
    getElementById(id) { return headNodes.find((one) => one.id === id) || null },
    contains(other) { let cur = other; while (cur) { if (cur === g.document.body) return true; cur = cur._parent } return false },
    querySelector(selector) {
      if (selector === '[data-conversation-content]') return conv.body
      if (selector === '[data-composer-seat]') return conv.seat
      if (selector.indexOf('_mainPanel') >= 0) return conv.body.parentElement
      if (selector.indexOf('_footArea') >= 0) return sidebar.foot
      return g.document.body.querySelector(selector)
    },
    querySelectorAll(selector) { return selector === `[${CHAT_WINDOW_ATTR}]` ? options.stale || [] : [] },
    createElement(tag) { return makeNode(tag) },
    addEventListener() {},
    removeEventListener() {},
  }
  g.document.body.appendChild(sidebar.col)
  g.document.body.appendChild(conv.homeParent)
  g.__ModuleLoader__ = { load(entry) { captured = entry } }
  g.window.__ModuleLoader__ = g.__ModuleLoader__
  g.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, surfaces: [], sessions: [] }) })

  const resolver = (name) => {
    if (name === 'react') return React
    /* SSR 不支持 portal：要断言「会话浮窗画出来长什么样」时把 createPortal 换成直通，
     * 结构不变、只是没了传送门。 */
    if (name === 'react-dom') return Object.assign({}, ReactDOM, { createPortal: (node) => node })
    if (name === '@capyclaw/window-kit') return WINDOW_KIT_MODULE
    throw new Error(`未预期的依赖: ${name}`)
  }

  const source = fs.readFileSync(CLIENT, 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('require', 'window', 'document', 'localStorage', 'fetch', 'getComputedStyle', source)(
    resolver,
    g.window,
    g.document,
    g.localStorage,
    g.fetch,
    g.getComputedStyle,
  )

  assert.ok(captured, '宿主应收到 `__ModuleLoader__.load` 调用')
  const moduleExports = captured.factory(resolver)
  const registered = {}
  moduleExports.apply({
    slots: {
      inject(slot, callback) { callback() },
      register(spec, Component) {
        const key = (spec && (spec.name || spec.spec && spec.spec.name)) || 'shell.overlay'
        if (!registered[key]) registered[key] = []
        registered[key].push({ options: spec, Component })
        return () => {}
      },
    },
  })

  const native = (registered['shell.overlay'] || []).find((one) => {
    const id = (one.options && one.options.id) || (one.options && one.options.spec && one.options.spec.id)
    return id === 'capyclaw-chat-dock'
  })

  return {
    window: g.window,
    internals: moduleExports.__internals,
    chat: g.window.__CAPYCLAW_NATIVE_CHAT__,
    conv,
    headNodes,
    rootVars,
    storage,
    React,
    native,
    render: (element) => server.renderToStaticMarkup(element),
  }
}
test('钉住会话：面板真 reparent 进侧栏槽、relative 铺满槽，视口矩形停泊在输入框正上方同宽，并留下「原样」的存根', () => {
  const booted = boot()
  /* 递进去的 x/y/w 在停泊态下都不作数（用户：「不能随便移动了…和文本输入框齐平宽」），
   * 只有高度 380 是偏好。假侧栏列宽 916、底行高 48、座位高 64 ⇒ 座位顶 900-48-8-64=780，
   * 副窗底边 780-8=772，顶边 772-380=392，左 0、宽 916（视口矩形，供预留/诊断）。 */
  assert.equal(booted.chat.open({ x: 300, y: 90, w: 500, h: 380 }), true)

  const panel = booted.conv.panel
  assert.equal(panel.written.position, 'relative', '同层：不再 fixed，relative 铺满侧栏槽')
  assert.equal(panel.written.left, 'auto', '左交给槽，不写像素')
  assert.equal(panel.written.top, 'auto', '顶交给槽，不写像素')
  assert.equal(panel.written.width, '100%', '宽铺满槽')
  assert.equal(panel.written.height, '100%', '高铺满槽')
  assert.deepEqual(booted.internals.nativePaintRect(), { x: 0, y: 392, w: 916, h: 380 }, '视口矩形：底边贴座位顶上方 8px、全出血列宽')
  assert.ok(panel.parentElement && panel.parentElement.attrs['data-capyclaw-dock-slot'] !== undefined, '真 reparent：面板父亲是侧栏槽')
  assert.equal(panel.attrs[CHAT_WINDOW_ATTR], '', '打上标记，输入框那条规则才认得出它')
  assert.equal(typeof panel.attrs[CHAT_WINDOW_SAVED_ATTR], 'string', '原样存在元素上：换一版代码再重载也还得出')
})

test('内嵌 flush：面板无描边/无圆角/无阴影、底色=侧栏底色；壳 flush 不画边/阴影/圆角', () => {
  const booted = boot()
  assert.equal(booted.chat.open({ h: 380 }), true)
  const panel = booted.conv.panel
  assert.equal(panel.written['border-radius'], '0', '内嵌无圆角')
  assert.equal(panel.written.border, '0', '内嵌无描边')
  assert.equal(panel.written['box-shadow'], 'none', '内嵌无阴影')
  assert.equal(panel.written.background, '#ffffff', '底色取侧栏列自己的不透明底色（假宿主 getComputedStyle）')
  const html = booted.render(booted.React.createElement(booted.internals.WindowFrame, {
    variant: 'native', flush: true, rect: { x: 0, y: 0, w: 100, h: 100 },
  }))
  assert.ok(html.includes('border:none'), 'flush 壳不画描边')
  assert.ok(html.includes('box-shadow:none'), 'flush 壳不画阴影')
  assert.ok(html.includes('border-radius:0'), 'flush 壳无圆角')
})

test('关掉会话（固定存在）：close 是 no-op，面板仍钉在侧栏槽里、标记与存根不摘', () => {
  const booted = boot()
  booted.chat.open({ x: 300, y: 90, w: 500, h: 380 })
  booted.chat.close()
  assert.equal(booted.chat.isOpen(), true, 'PERMANENT：close 不关')

  const panel = booted.conv.panel
  assert.equal(panel.written.position, 'relative', '仍同层钉住')
  assert.ok(panel.parentElement && panel.parentElement.attrs['data-capyclaw-dock-slot'] !== undefined, '仍在侧栏槽里')
  assert.equal(panel.attrs[CHAT_WINDOW_ATTR], '', '标记不摘')
  assert.equal(typeof panel.attrs[CHAT_WINDOW_SAVED_ATTR], 'string', '存根不摘')
})

test('输入框：一条全局规则（relative 流内、无 CSS 变量），座位自己一笔都不写', () => {
  const booted = boot()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })

  const style = booted.headNodes.find((one) => one.id === CHAT_WINDOW_STYLE_ID)
  assert.ok(style, '钉住时要注入那条全局规则')
  const css = style.textContent
  assert.match(css, new RegExp(`\\[${CHAT_WINDOW_ATTR}\\] \\[data-composer-seat\\]`), '规则挂在钉住的标记上')
  assert.match(css, /position:relative/, '同层：座位流内 relative，不再 fixed')
  assert.match(css, /width:100%/, '座位铺满列宽')
  assert.doesNotMatch(css, /--capyclaw-chat-composer-left/, '三变量已删：几何不再走 root 变量')
  assert.doesNotMatch(css, /--capyclaw-chat-composer-right/)
  assert.doesNotMatch(css, /--capyclaw-chat-composer-bottom/)
  assert.doesNotMatch(css, /\[data-composer-seat\][^}]*display:\s*none/, '输入框那条规则里不许出现 display:none')
  assert.equal(css.match(/\{/g).length, 14, '十四条规则：原十一条 + 侧栏折叠三条（闸门两条、peek 三条已退役）')

  /* 同层后几何只有一个出口（槽 + 面板 inline），root 变量一笔不写。 */
  assert.equal(booted.rootVars['--capyclaw-chat-composer-left'], undefined)
  assert.equal(booted.rootVars['--capyclaw-chat-composer-right'], undefined)
  assert.equal(booted.rootVars['--capyclaw-chat-composer-bottom'], undefined)
  assert.deepEqual(booted.conv.seat.written, {}, '座位自己一笔都不写：几何只有一个出口')
})

test('副窗口：藏掉会话面板自己的顶条，整扇窗只剩聊天内容', () => {
  const booted = boot()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })

  const css = booted.headNodes.find((one) => one.id === CHAT_WINDOW_STYLE_ID).textContent
  /* 顶条 = 面板根的直接子节点 `<header>`：标题行（会话名、模式、右上角那些图标）
   * 与「对话 / 轨迹 / 上下文」页签都在它里面。第二个选择器是兜底：按 dsh 自己给窗标题条
   * 打的 `data-window-drag` 记号找，万一钉住的是包在外面的一层也照样藏。 */
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] > header,`),
    '只在钉住的那扇面板上藏顶条：规则挂在标记上，主区那份不动',
  )
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] header[data-window-drag]{display:none !important;}`),
    '兜底那半个选择器只认 header 标签，正文里卡片的 header 不动',
  )
  assert.equal(css.match(/\{/g).length, 14, '十四条规则：原十一条 + 侧栏折叠三条（闸门两条、peek 三条已退役）')

  /* 固定存在：close 是 no-op，标记不摘 ⇒ 顶条在副窗里一直藏著（主区那份不受影响）。 */
  booted.chat.close()
  assert.equal(booted.conv.panel.attrs[CHAT_WINDOW_ATTR], '', 'PERMANENT：close 不摘标记，顶条继续藏')
})

test('副窗口：藏掉输入框底下那排统计条（轮/步/tok/s、缓存命中、上下文 %）', () => {
  const booted = boot()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })

  const css = booted.headNodes.find((one) => one.id === CHAT_WINDOW_STYLE_ID).textContent
  /* 统计条 = dsh 打了稳定记号 `data-composer-dock` 的那条（activity / usage 两枚 pill + ContextMeter）。
   * 规则只挂在副窗标记上：主区那份照常显示，副窗里整条不出现。 */
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] [data-composer-dock]{display:none !important;}`),
    '只在钉住的那扇面板上藏统计条，主区那份不动',
  )
  assert.equal(css.match(/\{/g).length, 14, '十四条规则：原十一条 + 侧栏折叠三条（闸门两条、peek 三条已退役）')

  /* 固定存在：close 是 no-op，标记不摘 ⇒ 统计条在副窗里一直藏著。 */
  booted.chat.close()
  assert.equal(booted.conv.panel.attrs[CHAT_WINDOW_ATTR], '', 'PERMANENT：close 不摘标记，统计条继续藏')
})

test('副窗口：底行左半边 .tools（+ / 权限 / 计划）整条删掉，模型内联触发器藏掉', () => {
  const booted = boot()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })

  const css = booted.headNodes.find((one) => one.id === CHAT_WINDOW_STYLE_ID).textContent
  /* 演化：先「权限/模型收进 +」，后用户点名「+ 号帮我删了」⇒ 整条 `.tools`（+ / 权限 / 计划 /
   * file input / left 槽）一起藏。锚 file input（`.tools` 独有的直接子节点），不写 hash 类名。
   * 功能不丢：输入框敲「/」照样打开指令菜单（权限 / 模型 / 计划 / 文件都在）。
   * 模型触发器在 `.trailing` 里、不在 `.tools` 里，单独藏。 */
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] [data-composer-card] div:has(> input[type="file"]){display:none !important;}`),
    '.tools 整条在副窗态删掉（+ 不再显示），锚 file input 不写 hash 类名',
  )
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] [data-composer-card] div:has(> button[aria-haspopup="menu"]){display:none !important;}`),
    '模型内联容器在副窗态藏掉，锚 aria-haspopup=menu 不写 hash 类名',
  )
  assert.equal(css.match(/\{/g).length, 14, '十四条规则：原十一条 + 侧栏折叠三条（闸门两条、peek 三条已退役）')

  /* 固定存在：close 是 no-op，标记不摘 ⇒ .tools 与模型在副窗里一直藏著。 */
  booted.chat.close()
  assert.equal(booted.conv.panel.attrs[CHAT_WINDOW_ATTR], '', 'PERMANENT：close 不摘标记，底行左半边继续藏')
})

test('副窗口：+ 删掉后发送钮缩小、垂直居中收进输入框内部右侧', () => {
  const booted = boot()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })

  const css = booted.headNodes.find((one) => one.id === CHAT_WINDOW_STYLE_ID).textContent
  /* 用户点名「这个 ⬆️ 按钮 帮我缩小 放到这个文本输入框内部」。整条 `.row` 绝对定位、垂直居中
   * 贴卡片右缘内侧；`.tools`/模型已藏，row 里只剩发送。两个坑：`.row` 的 inline-size containment
   * 会让 abspos 收缩宽度按空盒算（按钮溢出卡外）⇒ 改回 container-type:normal；`.trailing` 的
   * margin-left:auto ⇒ 清零。 */
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] [data-composer-card] div:has(> div > input[type="file"]){position:absolute !important;`),
    '底行整条绝对定位，脱离文档流 ⇒ 卡片高度只剩输入框',
  )
  assert.ok(css.includes('right:6px !important;top:50% !important;transform:translateY(-50%) !important;'), '垂直居中贴右缘内侧')
  assert.ok(css.includes('container-type:normal !important;'), '关掉 inline-size containment，收缩宽度才正常（不然按钮溢出卡外）')
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] [data-composer-card] div:has(> div > input[type="file"]) > div:last-child{margin-left:0 !important;}`),
    '.trailing 的 margin-left:auto 清零',
  )
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] [data-composer-card] div:has(> div > input[type="file"]) button{width:24px !important;height:24px !important;padding:0 !important;transform:none !important;}`),
    '发送/停止钮 34→24 缩小、padding:0 让图标真正居中、去掉 -2px 上移',
  )
  /* 输入框右侧只留一枚小钮的 40px；占位符同步；卡片上内边距/行距收小。 */
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] [data-composer-card] [data-composer-input]{min-height:36px !important;padding:6px 40px 6px 14px !important;}`),
    '输入框右侧留 40px 给一枚小钮，最小高度 36、上下内边距 6 垂直居中、左缩进 14 与正文对齐',
  )
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] [data-composer-card] [data-composer-placeholder]{inset:6px 40px auto 14px !important;}`),
    '占位符右侧同样留白，不会跑到按钮底下',
  )
  assert.ok(
    css.includes(`[${CHAT_WINDOW_ATTR}] [data-composer-card]{padding-top:0 !important;gap:6px !important;margin-left:0 !important;margin-right:0 !important;max-width:none !important;}`),
    '卡片上内边距归 0（总高由输入框 36 承担）、行距收紧',
  )
  assert.equal(css.match(/\{/g).length, 14, '十四条规则：原十一条 + 侧栏折叠三条（闸门两条、peek 三条已退役）')

  /* 固定存在：close 是 no-op，标记不摘 ⇒ 紧凑底行布局在副窗里一直生效。 */
  booted.chat.close()
  assert.equal(booted.conv.panel.attrs[CHAT_WINDOW_ATTR], '', 'PERMANENT：close 不摘标记，底行保持紧凑')
})

test('副窗口：清掉正文左右那两条空框，剩下的边和输入框里的文字对齐', () => {
  const booted = boot({ card: true })
  booted.chat.open({ x: 300, y: 90, w: 500, h: 380 })

  /* 空框有两层来源，都是 dsh 给满屏主区定的规矩：
   *   1. 聊天滚动层 `padding:16px calc(--dsh-composer-side-clearance + 16px)` ⇒ 左右各 32px；
   *   2. 正文列 `max-width:--dsh-chat-content-width; margin:0 auto`，而那个上限有 680px 下限，
   *      窗比它宽时列再居中一次。
   * 第一版用 CSS `:has(> [data-chat-flow])` 去认那个滚动层，规则进了样式表却没匹配上，
   * 用户那边一点没变 —— 所以现在是**量**出来的：从面板拿到正文列，改它自己 + 它的父节点。 */
  const scroll = booted.conv.scroll
  const column = booted.conv.column
  assert.equal(scroll.written['padding-left'], '0px', '滚动层左右收到 14px —— 和 dsh 输入框里文字的缩进同值')
  assert.equal(scroll.written['padding-right'], '0px')
  assert.equal(column.written['max-width'], 'none', '正文列放开上限：不然窗比上限宽时它又居中，空框又回来')
  assert.equal(column.written['margin-left'], '0', '居中那两笔也一并放开')

  /* 只动正文那两层。输入框卡的外边距变量一个字节都不许改 —— 改它卡就变宽，
   * 停泊位跟着变，等于给自己造一条反馈链。 */
  const css = booted.headNodes.find((one) => one.id === CHAT_WINDOW_STYLE_ID).textContent
  assert.doesNotMatch(css, /--dsh-composer-side-clearance/, '不许改输入框卡的外边距变量')
  assert.doesNotMatch(css, /--dsh-chat-content-width/, '也不许改正文宽度变量本身（它同时决定卡宽）')
  assert.doesNotMatch(css, /data-chat-flow/, '也不再往样式表里塞猜层级的选择器')

  /* 清掉空框不许把窗自己挪走：停泊位仍然和那张卡齐平宽。 */
  assert.deepEqual(booted.chat.rect(), { x: 0, y: 392, w: 916, h: 380 })

  /* 固定存在：close 是 no-op ⇒ 空框清理的内联样式不还原（副窗一直全出血）。 */
  booted.chat.close()
  assert.equal(booted.conv.panel.attrs[CHAT_WINDOW_ATTR], '', 'PERMANENT：标记不摘')
  assert.equal(scroll.written['padding-left'], '0px', '滚动层留白保持收掉')
  assert.equal(column.written['max-width'], 'none', '正文列上限保持放开')
  assert.notEqual(scroll.getAttribute('style'), '', 'style 不还原')
  assert.notEqual(column.getAttribute('style'), '', 'style 不还原')
})

test('副窗口：边距不在那一层也不认输 —— 量到多宽就把正文列拉出来多宽', () => {
  /* 收小滚动层的内边距之后，列左边还是离面板 32px（留白画在别的层 / dsh 又包了一层）。
   * 这时不猜层级，按量到的差给列上负边距：32 - 14 = 18px 拉出去，宽度补回 36px。 */
  const booted = boot({ card: true, bands: true })
  booted.chat.open({ x: 300, y: 90, w: 500, h: 380 })

  const column = booted.conv.column
  assert.equal(column.written['margin-left'], '-32px', '拉出去 18px：32 的留白剩 14 给文字')
  assert.equal(column.written['margin-right'], '-32px', '右边对称')
  assert.equal(column.written.width, 'calc(100% + 64px)', '宽度补回两倍，列不会缩窄')
  assert.equal(column.written['max-width'], 'none')

  /* 停泊位不受影响：窗还是和那张卡齐平宽，没被这 18px 带走。 */
  assert.deepEqual(booted.chat.rect(), { x: 0, y: 392, w: 916, h: 380 })

  /* 固定存在：close 是 no-op ⇒ 负边距那几笔不还原。 */
  booted.chat.close()
  assert.equal(column.written['margin-left'], '-32px', 'PERMANENT：负边距保持')
  assert.notEqual(column.getAttribute('style'), '', 'style 不还原')
})

test('副窗口：壳子照面板画成的那块画，不自己再算一遍', () => {
  /* 壳是透明的（native 变体只有一圈 1px 边 + 阴影），比面板宽出来的那圈就是用户画了框的
   * 「两边两个透明的无用边框」。以前壳在渲染时自己调一次 nativePaintRect()：停泊位要靠量
   * 输入框那张卡，那一下量不到就退回「记着的自由矩形」，于是壳 852、面板 665，永久错位。 */
  const booted = boot({ card: true })
  booted.chat.open({ x: 300, y: 90, w: 500, h: 380 })

  const painted = booted.chat.rect()
  assert.deepEqual(booted.internals.NATIVE.paintRect, painted, '面板确实被画成了停泊位')
  assert.deepEqual(booted.internals.nativeFrameRect(), painted, '壳子拿的是面板那份，不是一个新算的')

  /* 记着的自由矩形和停泊位差得远：壳只要自己再算一遍，画出来就是另一块。 */
  assert.deepEqual(booted.internals.NATIVE.rect, { x: 300, y: 90, w: 500, h: 380 })
  assert.notDeepEqual(painted, booted.internals.NATIVE.rect)
})

test('副窗口：这一帧量不到输入框那张卡，停泊位也停在原地', () => {
  /* dsh 换会话 / 重渲染那一下，卡还在但量出来是 0 宽。退回底座比例会让副窗突然变成 900 宽
   * （壳与面板错位正是这么来的），所以停泊位记着上一份量到的卡。 */
  const booted = boot({ card: true })
  booted.chat.open({ x: 300, y: 90, w: 500, h: 380 })
  assert.deepEqual(booted.chat.rect(), { x: 0, y: 392, w: 916, h: 380 })

  booted.conv.card.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 })
  booted.internals.setRect({ x: 300, y: 90, w: 500, h: 380 })

  assert.deepEqual(booted.chat.rect(), { x: 0, y: 392, w: 916, h: 380 }, '仍是卡上次量到的 868，不是底座的 900')
  assert.deepEqual(booted.internals.nativeFrameRect(), booted.chat.rect(), '壳子跟着面板，不跟着量不到')
})

test('副窗口：不带 notify 的重画把面板挪了地方，壳也必须被叫醒跟着挪', () => {
  /* 这是「两边两条透明空带」的真正病灶：壳是 React 那层，只在 nativeNotify 时才重渲染；
   * 而 MutationObserver 里「dsh 改了面板样式 → 重画」那条路径只调 paintNative、不带 notify。
   * 于是面板被画去了新矩形，壳还停在旧矩形 —— 壳比面板宽出来的那圈就是用户画框的透明带。
   * 修法是把「叫壳」收进 paintNative 自己：矩形一变就 notify。这里直接调 paintNative 模拟
   * 那条不带 notify 的路径，数订阅者收到的通知来断言壳绝不会被落下。 */
  const booted = boot({ card: true })
  booted.chat.open({ x: 300, y: 90, w: 500, h: 380 })
  assert.deepEqual(booted.chat.rect(), { x: 0, y: 392, w: 916, h: 380 })

  let notified = 0
  const unsubscribe = booted.internals.nativeSubscribe(() => { notified += 1 })

  /* 全出血后窗宽不跟卡走，改「记着的高度」来挪面板（等价于一次真实重排）。
   * 接着走 MutationObserver 那条只重画、不 notify 的路径。 */
  booted.internals.NATIVE.rect.h = 500
  booted.internals.paintNative()

  assert.equal(notified, 1, '面板挪了地方，必须叫壳重画 —— 漏了这一步壳就停在旧矩形')
  assert.deepEqual(booted.internals.NATIVE.paintRect, { x: 0, y: 272, w: 916, h: 500 }, '面板被画去了新高度')
  assert.equal(booted.conv.panel.written.left, 'auto', '同层：左交给槽')
  assert.equal(booted.conv.panel.written.width, '100%', '同层：宽铺满槽')
  assert.deepEqual(booted.internals.nativeFrameRect(), booted.internals.NATIVE.paintRect, '壳拿到的就是面板新画的那块')

  /* 矩形没再变就不许空叫：否则每次重画都白渲染一轮壳。 */
  booted.internals.paintNative()
  assert.equal(notified, 1, '矩形没变就不再 notify')
  unsubscribe()
})

test('单形态：副窗没有 ⠿ 把手、没有收起态，开着就是钉住的那扇框', () => {
  const booted = boot()
  booted.chat.open({ x: 100, y: 100, w: 500, h: 400 })
  const panel = booted.conv.panel
  assert.equal(panel.written.position, 'relative', '同层钉住')

  /* 收起 / 展开这套整个删了：API 上不再有这三个键。 */
  assert.equal(booted.chat.collapse, undefined)
  assert.equal(booted.chat.expand, undefined)
  assert.equal(booted.chat.collapsed, undefined)

  const html = booted.render(booted.React.createElement(booted.native.Component))
  assert.match(html, /data-capyclaw-window-frame="native"/, '窗壳照画（描边 + 阴影）')
  assert.doesNotMatch(html, /⠿/, '没有把手')
  assert.doesNotMatch(html, /data-capyclaw-window-stowed/, '没有收起态那枚胶囊')
  assert.doesNotMatch(html, /data-capyclaw-window-chrome/, '胶囊不画')
})

test('关掉再开（固定存在）：close 后仍钉住，再 open 只收高度偏好', () => {
  const booted = boot()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })
  assert.equal(booted.conv.panel.written.position, 'relative')

  booted.chat.close()
  assert.equal(booted.conv.panel.attrs[CHAT_WINDOW_ATTR], '', 'PERMANENT：close 不放开钉住')

  assert.equal(booted.chat.open({ x: 700, y: 12, w: 560, h: 500 }), true, '已开再 open 仍返回 true（只收高度）')
  assert.equal(booted.conv.panel.written.position, 'relative', '一直钉住，不存在收着的默认')
  assert.equal(booted.internals.NATIVE.rect.h, 500, '高度偏好被收进来')
})

test('记着的矩形与画出来的矩形分开：窗口缩小时只挤画面，不改写记着的高度', () => {
  const booted = boot({ width: 1440, height: 900 })
  booted.chat.open({ x: 200, y: 120, w: 560, h: 420 })
  assert.deepEqual(booted.internals.NATIVE.rect, { x: 200, y: 120, w: 560, h: 420 }, '开窗时记下用户摆的位置')
  /* 画出来的是停泊位：主区 900×600 ⇒ 左 0 宽 900；输入框顶 536 ⇒ 顶 536-8-420=108。 */
  assert.deepEqual(booted.chat.rect(), { x: 0, y: 352, w: 916, h: 420 })

  /* dsh 窗口缩到 700×500：座位顶跟着抬，副窗往上挤（352 → 8），
   * 宽度收进视口（916 → ≤700），但记着的那份一个字都不改。 */
  booted.window.__setSize(700, 500)
  booted.window.__fire('resize')
  const squeezed = booted.chat.rect()
  assert.ok(squeezed.y < 108, `画的时候往上挤，实际 ${JSON.stringify(squeezed)}`)
  assert.ok(squeezed.w <= 700, '宽度不许超出视口')
  assert.deepEqual(booted.internals.nativePaintRect(), squeezed, '视口矩形写的是挤过的值（DOM 同层只写 auto/100%）')
  assert.equal(booted.conv.panel.written.left, 'auto', '同层：DOM 左交给槽')
  assert.deepEqual(booted.internals.NATIVE.rect, { x: 200, y: 120, w: 560, h: 420 }, '记着的那份一个字都没改')

  /* 拉回 1440×900：停泊位原样长回来（高度还是 420，不是被挤过的那份）。 */
  booted.window.__setSize(1440, 900)
  booted.window.__fire('resize')
  assert.deepEqual(booted.chat.rect(), { x: 0, y: 352, w: 916, h: 420 }, '回到停泊位')
  assert.equal(booted.conv.panel.written.left, 'auto')
  assert.equal(booted.conv.panel.written.height, '100%', '同层：高铺满槽，槽高才是像素')
})

test('副窗锁死：递新矩形只收高度，位置照旧停在输入框正上方', () => {
  const booted = boot()
  booted.chat.open({ x: 100, y: 100, w: 500, h: 400 })
  const before = { left: booted.conv.panel.written.left, top: booted.conv.panel.written.top, width: booted.conv.panel.written.width }

  /* 别处（同步、控制台、旧代码）递一个完全不同的矩形过来：x/y/w 一律不作数。 */
  booted.internals.setRect({ x: 640, y: 300, w: 420, h: 500 })
  assert.equal(booted.conv.panel.written.left, before.left, '左边不动（同层 auto）')
  assert.equal(booted.conv.panel.written.width, before.width, '宽度不动（同层 100%）')
  assert.deepEqual(booted.internals.nativePaintRect(), { x: 0, y: 272, w: 916, h: 500 }, '只把高度换成 500，顶边跟着抬（780-8-500）')
  assert.equal(booted.conv.panel.parentElement.written.height, '500px', '像素高写在槽上，面板铺满槽')
  assert.equal(booted.internals.NATIVE.rect.h, 500, '高度这份偏好记下来了')

  /* 外壳上不许再有任何把手：没有 ⠿、没有 nwse-resize 手柄，也不再说「单击：收起 / 拖动」。 */
  const html = booted.render(booted.React.createElement(booted.native.Component))
  assert.doesNotMatch(html, /nwse-resize/, '缩放手柄不画')
  assert.doesNotMatch(html, /⠿/, '把手不画')
  assert.doesNotMatch(html, /单击：收起/, '没有收起')
  assert.doesNotMatch(html, /拖动：挪动窗口/, '没有拖动')
  assert.doesNotMatch(html, /data-capyclaw-window-chrome/, '胶囊不画')
})

test('副窗全出血铺满侧栏列：卡再窄也不跟，左 0 宽 = 列宽', () => {
  /* 用户点名「左右完全没有边框、全部利用好左右空间」：左/宽永远 = 侧栏列内几何，
   * 不再跟输入框那张卡的 max-width / 居中。这里卡 868 居中（左 16），窗仍铺满 916。 */
  const booted = boot({ card: true })
  booted.chat.open({ x: 300, y: 90, w: 500, h: 380 })

  /* 顶边按座位算；视口矩形左/宽 = 列的 0 / 916，不是卡的 16 / 868；DOM 同层只写 auto/100%。 */
  assert.deepEqual(booted.chat.rect(), { x: 0, y: 392, w: 916, h: 380 })
  assert.equal(booted.conv.panel.written.left, 'auto', '左交给槽（槽 left:0 贴列左），不跟卡的 16')
  assert.equal(booted.conv.panel.written.width, '100%', '宽铺满槽（槽 left0/right0 = 列宽），不是卡的 868')
  assert.equal(booted.conv.panel.parentElement.written.height, '380px', '槽高 = 视口矩形高')

  /* 卡变宽变位也不牵动窗：全出血宽度只认列。 */
  booted.conv.card.box = { left: 8, top: 500, width: 884, height: 64 }
  booted.window.__fire('resize')
  assert.deepEqual(booted.chat.rect(), { x: 0, y: 392, w: 916, h: 380 })
  assert.equal(booted.conv.panel.written.left, 'auto')
  assert.equal(booted.conv.panel.written.width, '100%')
  assert.deepEqual(booted.internals.NATIVE.rect, { x: 300, y: 90, w: 500, h: 380 }, '跟着走的是画面，记着的偏好不动')
})

test('量不到那张卡（旧版 dsh 没这个记号）就退回底座宽度，窗不丢', () => {
  const booted = boot()
  assert.equal(booted.conv.card, null, '这颗假面板没装卡')
  booted.chat.open({ x: 300, y: 90, w: 500, h: 380 })
  assert.deepEqual(booted.chat.rect(), { x: 0, y: 392, w: 916, h: 380 }, '退回主区比例：左 0 宽 900')
})

test('会话窗壳：就是本包那一枚 WindowFrame，chrome:false 没有把手', () => {
  const booted = boot()
  booted.chat.open({ x: 100, y: 100, w: 500, h: 400 })
  const html = booted.render(booted.React.createElement(booted.native.Component))
  assert.match(html, /data-capyclaw-window-frame="native"/, '统一外壳')
  assert.doesNotMatch(html, /⠿/, '单形态：把手删了')
  assert.doesNotMatch(html, /data-capyclaw-window-chrome/, '胶囊不画')
  assert.doesNotMatch(html, /⇄ 互换|✕|data-window-action="(swap|close)"/, '互换与关闭都不在胶囊上')
  assert.doesNotMatch(html, /单击：收起/, '没有收起')
})

test('收拾上一次留下的钉子：原样还回去，标记摘掉', () => {
  const stale = []
  const booted = boot({ stale })
  const old = {
    raw: 'position: fixed; left: 20px; width: 560px',
    written: {},
    attrs: { [CHAT_WINDOW_ATTR]: '', [CHAT_WINDOW_SAVED_ATTR]: 'color: red' },
    style: { removeProperty() {} },
    getAttribute(name) { if (name === 'style') return old.raw; return old.attrs[name] === undefined ? null : old.attrs[name] },
    setAttribute(name, value) { if (name === 'style') { old.raw = String(value) } else old.attrs[name] = String(value) },
    removeAttribute(name) { if (name === 'style') { old.raw = '' } else delete old.attrs[name] },
    querySelector() { return null },
  }
  stale.push(old)

  /* apply 已经跑过（boot 里），但那时 stale 还是空的 —— 这里直接调一次收拾。 */
  booted.internals.healStalePin()
  assert.equal(old.attrs[CHAT_WINDOW_ATTR], undefined, '标记摘掉')
  assert.equal(old.attrs[CHAT_WINDOW_SAVED_ATTR], undefined, '存根也清掉')
  assert.equal(old.raw, 'color: red', '原文还回去（不是删光了事）')
})

/* 「主区画布」旧账本键的清理与 __CAPYCLAW_SURFACE_UI__ 的形状归主区包管，
 * 见 portal-hud 的 client.render 测试（拆分后本包不碰账本、不发那个全局）。 */

/* ── 开机可见性闸门：刷新后那扇「很宽 + 两条透明空带 + 载入历史」的中间态不许露面 ──
 * 真浏览器里钉住的那一刻输入框那张卡可能还没渲染，停泊宽会先退回底座全宽。闸门把这段
 * 藏住，等卡宽 + 正文就绪再一次显现。这里用 { timers: true } 挂可手动推进的帧来模拟。 */

/** 一颗「卡延迟挂载」的假面板：座位里那张卡初始为 null，flip 之后才出现（模拟刷新头几帧）。 */
function lateCardConversation() {
  const conv = conversation({ card: true })
  let mounted = false
  const original = conv.seat.querySelector.bind(conv.seat)
  conv.seat.querySelector = (selector) => {
    if (selector === '[data-composer-card]') return mounted ? conv.card : null
    return original(selector)
  }
  conv.mountCard = () => { mounted = true }
  return conv
}

test('内容可见（首开）：卡没渲染也不藏——原生占位照显，面板/壳都不隐藏', () => {
  const booted = boot({ timers: true, conversation: lateCardConversation() })
  assert.equal(booted.chat.open({ x: 300, y: 90, w: 500, h: 380 }), true)
  /* 闸门退役：不再隐藏任何正文。卡没挂载也直接可见（原生 loading/空态照显）。 */
  assert.equal(booted.internals.NATIVE.settling, undefined, 'settling 字段已退役')
  assert.equal(booted.conv.panel.written.visibility, undefined, '首开不藏面板')
  assert.equal(booted.conv.panel.attrs['data-capyclaw-settling'], undefined, '不再挂掩正文属性')
  assert.match(booted.render(booted.React.createElement(booted.native.Component)), /data-capyclaw-window-frame="native"/, '壳照画')
  assert.deepEqual(booted.chat.rect(), { x: 0, y: 392, w: 916, h: 380 }, '全出血列宽')
  /* 卡挂载后仍可见；几何追帧只追列动画，不隐藏。 */
  booted.conv.mountCard()
  booted.window.__flushFrames(2)
  assert.equal(booted.conv.panel.written.visibility, undefined)
  assert.equal(booted.conv.panel.written.width, '100%')
})

test('内容可见（历史载入）：载入占位照显，不整扇藏、不掩正文', () => {
  const conv = conversation({ card: true })
  conv.column.textContent = '载入历史…'
  const booted = boot({ timers: true, conversation: conv })
  booted.chat.open({ x: 300, y: 90, w: 500, h: 380 })
  assert.equal(booted.conv.panel.written.visibility, undefined, '载入中也不藏')
  assert.equal(booted.conv.panel.attrs['data-capyclaw-settling'], undefined)
  assert.equal(booted.conv.panel.written['--capyclaw-settle-w'], undefined, '锁宽变量已退役')
  assert.match(booted.render(booted.React.createElement(booted.native.Component)), /data-capyclaw-window-frame="native"/)
  conv.column.textContent = '真实消息内容足够长。'.repeat(3)
  booted.window.__flushFrames(2)
  assert.equal(booted.conv.panel.written.visibility, undefined, '载入完仍可见')
})

test('内容可见 CSS：mask 两条与 settling 属性/锁宽变量整体退役', () => {
  const booted = boot()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })
  const css = booted.headNodes.find((one) => one.id === CHAT_WINDOW_STYLE_ID).textContent
  assert.doesNotMatch(css, /data-capyclaw-settling/, '掩正文属性规则已删')
  assert.doesNotMatch(css, /--capyclaw-settle-w/, '锁卡宽变量已删')
  assert.doesNotMatch(css, /\[data-composer-seat\][^}]*display:\s*none/, '座位不许 display:none')
  assert.equal(css.match(/\{/g).length, 14, '十四条：原十一 + 侧栏折叠三（peek 三已退役）')
})

test('唯一隐藏档 = sidebarLost：列没了面板藏，列回来自愈可见', () => {
  const booted = boot()
  booted.chat.open({ x: 700, y: 12, w: 560, h: 420 })
  assert.equal(booted.conv.panel.written.visibility, undefined, '正常可见')
  booted.internals.setSidebarLost(true)
  assert.equal(booted.conv.panel.written.visibility, 'hidden', 'lost 才藏')
  booted.internals.setSidebarLost(false)
  assert.equal(booted.conv.panel.written.visibility, undefined, '列回来自愈')
})

/* ---------------- 召回按钮（RestoreChip）：浮标删掉后「叫回副窗」的 UI 入口归本包 ---------------- */

test('收起态画召回按钮：stowed 且未开时 NativeLayer 画 RestoreChip，不画窗框', () => {
  const booted = boot()
  /* 固定存在：boot 即 open ⇒ 默认画窗框（召回按钮只在人为 stowed 态出现）。 */
  assert.match(booted.render(booted.React.createElement(booted.native.Component)), /data-capyclaw-window-frame="native"/, 'boot 即开，画窗框')

  /* 人为置 stowed=true、open=false（PERMANENT 下 API 不会走到这态，纯验层逻辑）：画召回按钮，不是窗框。 */
  booted.internals.NATIVE.stowed = true
  booted.internals.NATIVE.open = false
  const html = booted.render(booted.React.createElement(booted.native.Component))
  assert.match(html, /data-capyclaw-chat-restore/, '收起态画召回按钮')
  assert.match(html, /💬 会话/, '按钮文案')
  assert.doesNotMatch(html, /data-capyclaw-window-frame/, '收起态不画窗框')
  assert.match(html, /position:fixed/, '固定定位在右下角')
})

test('召回按钮配色跟随主题：用 CSS 变量，不写死底色（黑底黑字教训）', () => {
  const booted = boot()
  booted.internals.NATIVE.stowed = true
  booted.internals.NATIVE.open = false
  const html = booted.render(booted.React.createElement(booted.internals.RestoreChip))
  assert.match(html, /var\(--dsh-bg-elevated/, '底色走主题变量')
  assert.match(html, /var\(--dsh-text/, '字色走主题变量')
  assert.match(html, /var\(--dsh-border/, '描边走主题变量')
})

test('点召回按钮 = restore()：stowed 清掉、副窗重新钉上', () => {
  const booted = boot()
  /* 先钉上副窗，再模拟用户主动收起（有舞台才算 stowed）。 */
  assert.equal(booted.chat.open({ x: 300, y: 90, w: 500, h: 380 }), true)
  booted.internals.NATIVE.stowed = true
  booted.internals.NATIVE.open = false
  assert.equal(booted.chat.stowed(), true)

  /* 按钮的 onClick 就是 nativeChat.restore()。SSR 不挂事件，直接调它验语义。 */
  booted.chat.restore()
  assert.equal(booted.chat.stowed(), false, 'restore 清掉收起态')
  assert.equal(booted.chat.isOpen(), true, '副窗重新开')
  /* 收起态清掉后，召回按钮不再画。 */
  const html = booted.render(booted.React.createElement(booted.native.Component))
  assert.doesNotMatch(html, /data-capyclaw-chat-restore/, '已恢复就不再画召回按钮')
})
