/*
 * @capyclaw/chat-dock —— 会话副窗（把 dsh 自己的会话面板钉成输入框正上方的停泊窗）。
 *
 * 单一真源 = NATIVE 状态 + NATIVE_KEY（副窗开/收/高度偏好/画出矩形）。本包**完全不碰**
 * 主区账本、表面目录、同源判定 —— 那些全在 @capyclaw/portal-hud。两包彼此不 require，
 * 只走两条 window CustomEvent 契约：
 *   - 听 `capyclaw:stage` {topId,rect,count,sid}：主区顶层面板一变就发，本包据此钉/放副窗。
 *   - 发 `capyclaw:dock` {open,stowed,visible,rect,pinnedId}：每次 nativeNotify 都发
 *     （通用状态广播；主区只消费装载招呼 hello）。收起后的召回按钮由本包自己画（RestoreChip）。
 * 几何算式与 dsh DOM 探针 require 自唯一底座 @capyclaw/window-kit（单一真源、零重复）。
 *
 * 对外全局名照旧：__CAPYCLAW_NATIVE_CHAT__ / __CAPYCLAW_WINDOW_FRAME__ / __CAPYCLAW_WINDOW_KIT__。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/chat-dock',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var e = React.createElement
    var ReactDOM = null
    try { ReactDOM = require('react-dom') } catch (error) { ReactDOM = null }
    /* 底座依赖：boot 图里没启用 `@capyclaw/window-kit` 时，require 会抛错。以前这里是裸
     * require —— profile bundles 漏了底座（或用户停用了它）就把整个客户端条目炸掉，界面上
     * 什么都没有，看起来像「chat-dock 没生效」。现在降级成一条明确的告警 + 自己缺席，
     * 不牵连同图里的其它插件。 */
    var WINDOW_KIT = null
    try { WINDOW_KIT = require('@capyclaw/window-kit') } catch (error) {
      console.warn('[chat-dock] 缺少 @capyclaw/window-kit，插件缺席：请在插件列表里启用它。', error && error.message)
    }
    var SLOT = 'shell.overlay'

    /* 矩形判据直接用底座那一份（本文件多处调用 sameRect / finiteRect）。 */
    function sameRect(a, b) { return WINDOW_KIT.sameRect(a, b) }
    function finiteRect(p) { return WINDOW_KIT.finiteRect(p) }

    function WindowFrame(props) {
      var box = props.rect || { x: 0, y: 0, w: 480, h: 320 }
      var radius = props.radius == null ? 10 : props.radius
      /* 没显式给 z 时按窗壳那一层画（正经调用方都会传 z）。 */
      var z = props.z || WINDOW_KIT.Z.nativeFrame
      /* 没有拖动、没有松手到父层确认的过渡态，画面永远就是账本里那个矩形。 */
      var layout = WINDOW_KIT.frameLayout(box, null)

      return e('div', {
        'data-capyclaw-window-frame': props.variant || 'frame',
        /* 标题不上屏，但还得让读屏和自动化认得这是哪一扇窗。 */
        'aria-label': props.title || '窗口',
        style: props.embedded ? {
          /* 真·同层：壳是侧栏槽里的 absolute 一层（inset0、z auto），不画 fixed 浮层。 */
          position: 'absolute',
          left: 0,
          top: 0,
          width: '100%',
          height: '100%',
          zIndex: 'auto',
          boxSizing: 'border-box',
          borderRadius: 0,
          border: 'none',
          boxShadow: 'none',
          background: 'transparent',
          pointerEvents: 'none',
          overflow: 'visible',
          color: 'inherit'
        } : {
          position: 'fixed',
          left: layout.x,
          top: layout.y,
          width: layout.w,
          height: layout.h,
          zIndex: z,
          boxSizing: 'border-box',
          borderRadius: props.flush ? 0 : radius,
          border: props.flush ? 'none' : '1px solid ' + (props.borderColor || 'rgba(127,127,127,0.22)'),
          boxShadow: (props.shadow === false || props.flush) ? 'none' : '0 18px 48px rgba(0,0,0,0.22)',
          background: props.variant === 'native' ? 'transparent' : (props.background || '#ffffff'),
          pointerEvents: props.variant === 'native' ? 'none' : 'auto',
          /* 外壳自己不裁内容：native 变体把 children 直接交给会话面板（面板自身的
           * overflow 由 paintNative 管），圆角靠 borderRadius 管。 */
          overflow: 'visible',
          color: 'inherit'
        }
      },
        props.variant === 'native' ? null : e('div', {
          style: { position: 'absolute', inset: 0, overflow: 'hidden', borderRadius: 'inherit' }
        }, props.children),
        props.variant === 'native' ? props.children : null
      )
    }
  /* ── 会话副窗：把 dsh 自己的会话面板钉到停泊矩形上 ──────────────────
   * 这一段最早是独立插件（私有的 `@capyclaw/surface-suite`）的客户端半，后来并进
   * portal-hud，0.3.0 拆到本包：窗口外壳、会话钉住、单形态同步都在这一份里，
   * 几何算式与 DOM 探针 require 自唯一底座 @capyclaw/window-kit。
   */
  /* ── 原生会话钉成副窗 ─────────────────────────────────────────────
   * 这里不做「另造一个聊天页」，而是把 dsh 自己的会话窗口（标题行、对话/轨迹/上下文三个页签、
   * 消息流、输入框、模型选择）整块搬到浮窗的位置上 —— 里面那部分是原样的 React 节点，
   * 所以外观、交互、主题都跟主窗完全一致。
   *
   * 做法：那棵 DOM 仍然留在 React 树里（移动 DOM 会让合成事件失效），
   * 只把它的定位改成 position:fixed，钉在停泊矩形上。关掉时把原来的 style 还原。
   *
   * 重要：**不要给会话面板刷背景色**。它自己带着当前主题的底色（浅色=白、深色=深），
   * 之前写死 #161b22 会让浅色主题下的深色文字变成「黑底黑字」，整块看起来是坏的。
   *
   * 锚点：`[data-conversation-content]` 是会话正文（含滚动区与输入框），
   * 它的父节点就是「标题 + 三个页签 + 正文」这一整块 —— 也就是截图里要搬的那一区。
   */

  /* 副窗只有两种状态：开着（钉在输入框正上方）、关掉（收进本包自己的召回按钮）。
   * 没有「收起 / 展开」，也没有 ⠿ 把手、没有拖动 —— 单形态定稿后用户点名删掉了
   * 胶囊把手与整个收起概念（连同坐标拖动、收起态 / 展开态）。窗壳只画描边 + 阴影，
   * 不画任何可交互的把手。 */
  /* `rect` = 记着的那份（停泊态下只有**高度**还作数）。
   * `paintRect` = 上一次真正画到 DOM 上的矩形（停泊位），只由 paintNative 写。 */
  var NATIVE = { open: false, rect: null, paintRect: null, painted: '', home: null, el: null, saved: '', watching: false, alive: true, hideTimer: 0, stowed: false, watchingComposer: false, onComposerResize: null, composerObserver: null, observedCard: null, textBox: null, textCol: null, textSaved: null, cardRect: null, dockRect: null, geomRaf: 0, sidebarLost: false, spaceEl: null, spaceSaved: null, spaceP: null }
  /* 固定存在（用户 m00959：「让这个聊天窗口固定存在 不再以浮窗形式存在」）：
   * 装载即内嵌侧栏、永远在；不关、不收、不随焦点隐藏。close()/stage-释放/peek-收起 全部短路。 */
  var PERMANENT = true
  /* 不给窗口加任何自己的标题条：会话面板就是窗口本身（完全等同 dsh 主窗里那份）。 */
  var NATIVE_KEY = 'capyclaw.surface.nativeRect.v1'
  var nativeListeners = []

  function nativeNotify() {
    for (var i = 0; i < nativeListeners.length; i++) {
      try { nativeListeners[i]() } catch (error) { /* 单个订阅者出错不影响别人 */ }
    }
      }

  function nativeSubscribe(fn) {
    nativeListeners.push(fn)
    return function () {
      var index = nativeListeners.indexOf(fn)
      if (index >= 0) nativeListeners.splice(index, 1)
    }
  }

  /* —— peek（窥视：默认只露输入框、聚焦/光标才展开）已整体退役 ——
   * 固定存在（PERMANENT）下面板永远可见，旧 applyPeekAttr 的收起条件带 `&& !PERMANENT`
   * 永远不可能置 off ⇒ 整套焦点/光标追踪是死逻辑。可它曾挂着 5 个 document 级监听
   * （focusin/focusout/mousemove/mouseover/mouseout），每次鼠标移动都跑 elementFromPoint
   * 命中测试 + getBoundingClientRect —— 为一个永不生效的功能在全应用每次鼠标移动时做
   * 布局读取。现删除：面板常显 = 直接复用 dsh 原生「会话面板一直在那儿」的行为。
   * PEEK_ATTR 常量保留仅用于 healStalePin/releasePin 清理旧版 DOM 上可能残留的标记。 */
  function removeLegacyPeekListeners() {
    /* 热更从 peek 时代版本过来：旧闭包的 document 监听还挂着，先摘掉免得继续空跑命中测试。 */
    var prev = window.__CAPYCLAW_PEEK_LISTENERS__
    if (prev && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      for (var i = 0; i < prev.length; i += 1) {
        try { document.removeEventListener(prev[i][0], prev[i][1]) } catch (error) { /* 忽略 */ }
      }
    }
    try { delete window.__CAPYCLAW_PEEK_LISTENERS__ } catch (error) { window.__CAPYCLAW_PEEK_LISTENERS__ = null }
  }

  function readRect() {
    try {
      var raw = window.localStorage.getItem(NATIVE_KEY)
      if (!raw) return null
      var parsed = JSON.parse(raw)
      if (!parsed || !Number.isFinite(parsed.x) || !Number.isFinite(parsed.w)) return null
      return parsed
    } catch (error) { return null }
  }

  function defaultRect() {
    var w = Math.min(600, Math.max(420, Math.round(window.innerWidth * 0.42)))
    var h = Math.min(820, Math.max(520, Math.round(window.innerHeight * 0.78)))
    return { x: Math.max(24, window.innerWidth - w - 120), y: 92, w: w, h: h }
  }

  /*
   * 浮窗不许跑到 dsh 窗口外面。
   *
   * 以前只有窗口层那扇（portal-hud）fit 过，会话这扇是自由拖的：`frameMove` 允许它
   * 拖到只剩 160px 在屏内，dsh 窗口一缩就整块留在外面 —— 用户看到「浮窗跑到窗口外面了」。
   * 这里统一成「整块矩形收在视口内」：尺寸大过视口就先缩，再夹位置。
   * 拖动、缩放、恢复上次位置、窗口 resize 都过这一道。
   *
   * 算式本身不在这里：`WINDOW_KIT.fitRect` 是唯一一份，窗口层那扇窗调的是同一个函数
   * （它只是把 `top` 设成「让出 dsh 顶栏」）。会话这扇贴视口顶，所以不传 `top`。
   */
  function clampToViewport(rect) {
    if (!rect) return rect
    return WINDOW_KIT.fitRect(rect, viewportArea())
  }

  /* 视口就是一整块地盘：`WINDOW_KIT.fitRect` 要的 `area` 形状。
   * 会话副窗贴视口顶，不让出顶栏（这是它与主区窗的 viewport() 唯一的差别）。 */
  function viewportArea() {
    return { width: Math.max(1, (window.innerWidth || 1280)), height: Math.max(1, (window.innerHeight || 800)) }
  }

  /* 挑节点、找会话根、找主区容器：都在 `WINDOW_KIT` 里（largestVisible /
   * conversationRoot / conversationShown / mainPanel）。这里以前各留一份，
   * 于是「会话还在不在屏幕上」会有两种答案 —— 用户就是这么看见一扇窗藏了、另一扇还盖着的。 */

  /* 聊天区（主区）现在占的矩形：页面要原样铺在这块地方。
   * 会话被钉成副窗之后主区会塌成 0，所以只能在钉住**之前**量（见 nativeOpen）。
   * fallback 是量不到 _mainPanel 时的退路（会话面板自己）。 */
  function mainAreaOf(fallback) {
    try {
      var host = WINDOW_KIT.mainPanel()
      var box = (host || fallback).getBoundingClientRect()
      if (!box || box.width < 160 || box.height < 120) return null
      return {
        x: Math.round(box.left), y: Math.round(box.top),
        w: Math.round(box.width), h: Math.round(box.height)
      }
    } catch (error) { return null }
  }

  /*
   * 「画出来的矩形」和「记着的矩形」分开。
   *
   * 记着的（`NATIVE.rect`）是用户最后摆的位置，窗口缩放时**不动它**；画的时候先夹进
   * 当前视口。以前 resize 直接把夹过的值写回 `NATIVE.rect`，于是位置一去不回：dsh 窗口
   * 拖窄、窗被挤进来，再把窗口拉回原尺寸，它就留在被挤过的位置 —— 用户看到
   * 「拉回原来大小，子窗口回不到原来的位置了」。
   */
  function nativePaintRect() {
    if (!NATIVE.rect) return null
    /* 副窗态：停泊位优先（输入框正上方、同宽、锁死）。记着的矩形只贡献高度。
     * 这一刻量不到停泊位（dsh 正在换节点）就沿用上一次算出来的那份 —— 宁可停在原地，
     * 也不能退回「记着的自由矩形」把副窗甩到半空、或换成另一个宽度。 */
    if (NATIVE.open) {
      var dock = nativeDockRect(NATIVE.rect.h) || NATIVE.dockRect
      if (dock) return dock
    }
    return clampToViewport(NATIVE.rect)
  }

  /* 内嵌侧栏本体：面板底色取侧栏列自己的不透明底色（列透明就往上找，兜底 body）。
   * 这样面板与侧栏浑然一体（不再是浮窗那块独立底色），且不透明底盖住滚动层下半截
   * scrollbar —— 看起来就是侧栏里的一段，而不是一扇压在侧栏上的浮窗。 */
  function sidebarBackdrop() {
    var node = null
    try { var sb = WINDOW_KIT.sidebarPanel(); node = sb && sb.el } catch (e) { node = null }
    while (node) {
      try {
        var c = getComputedStyle(node).backgroundColor
        if (c && c !== 'transparent' && !/,\s*0\)$/.test(c)) return c
      } catch (e) { /* 量不到就往上找 */ }
      node = node.parentElement
    }
    try { return getComputedStyle(document.body).backgroundColor || 'transparent' } catch (e) { return 'transparent' }
  }

  /* 主题签名：只有它变了才重画底色。<html> 的 class/data-theme 或系统偏好任一变化即视为
   * 换肤；无关的 attribute mutation（含测试假 DOM 的 observer 风暴）签名不变→不重画，
   * 避免「每次 mutate 都 paintNative+notify」的空转环。 */
  function themeSignature() {
    try {
      var de = document.documentElement
      var mq = NATIVE.themeMq ? (NATIVE.themeMq.matches ? 'd' : 'l') : ''
      return (de.className || '') + '|' + (de.getAttribute('data-theme') || '') + '|' + mq
    } catch (e) { return '' }
  }

  /* ── 真·同层：把会话节点搬进侧栏列 DOM ─────────────────────────────
   * 用户点名「…更多」弹出菜单被挡：根因是面板挂在 z-index 1151 的浮层上，压住侧栏
   * 自己的弹出菜单。把节点搬进侧栏列（成为列的子节点、z-index auto），弹出菜单
   * （无论 body portal 还是列内 absolute）都天然在它上面 = 真正同一图层。
   * 节点仍归 React 单一持有：搬移会给原父节点加一个**可还原**的容错补丁
   * （removeChild/insertBefore/replaceChild 遇到「孩子已被搬走」不抛错），
   * 原父 / 原位置记在节点 expando 上（跨热更存活），releasePin / heal 能搬回去。 */
  var DOCK_SLOT_ATTR = 'data-capyclaw-dock-slot'

  function patchParentTolerant(p) {
    if (!p || p.__capyclawPatched) return
    var orig = { removeChild: p.removeChild, insertBefore: p.insertBefore, replaceChild: p.replaceChild }
    p.__capyclawOrig = orig
    p.removeChild = function (c) { if (!this.contains(c)) { try { c.__capyclawSwallowed = true } catch (e) { /* 忽略 */ } return c } return orig.removeChild.call(this, c) }
    p.insertBefore = function (n, ref) { if (ref && !this.contains(ref)) return this.appendChild(n); return orig.insertBefore.call(this, n, ref) }
    p.replaceChild = function (n, old) { if (!this.contains(old)) { try { old.__capyclawSwallowed = true } catch (e) { /* 忽略 */ } return this.appendChild(n) } return orig.replaceChild.call(this, n, old) }
    p.__capyclawPatched = true
  }
  function unpatchParent(p) {
    if (!p || !p.__capyclawPatched) return
    var orig = p.__capyclawOrig || {}
    if (orig.removeChild) p.removeChild = orig.removeChild
    if (orig.insertBefore) p.insertBefore = orig.insertBefore
    if (orig.replaceChild) p.replaceChild = orig.replaceChild
    p.__capyclawPatched = false
    p.__capyclawOrig = null
  }

  /* 侧栏列里给副窗开一个槽：absolute 贴列底（底行正上方），不假设列是 flex。
   * 列补 position:relative 作槽的包含块（记原值，还原时回）。 */
  function dockSlot() {
    var sb = null
    try { sb = WINDOW_KIT.sidebarPanel() } catch (e) { sb = null }
    if (!sb || !sb.el || !sb.foot) return null
    var col = sb.el
    var slot = col.querySelector('[' + DOCK_SLOT_ATTR + ']')
    if (!slot) {
      slot = document.createElement('div')
      slot.setAttribute(DOCK_SLOT_ATTR, '')
      slot.style.setProperty('position', 'absolute', 'important')
      slot.style.setProperty('left', '0', 'important')
      slot.style.setProperty('right', '0', 'important')
      slot.style.setProperty('overflow', 'hidden', 'important')
      slot.style.setProperty('display', 'flex', 'important')
      slot.style.setProperty('flex-direction', 'column', 'important')
      slot.style.setProperty('z-index', 'auto', 'important')
      slot.style.setProperty('background', 'transparent', 'important')
      try {
        if (col.__capyclawColPos == null) col.__capyclawColPos = col.style.position || ''
        col.style.setProperty('position', 'relative', 'important')
        col.insertBefore(slot, sb.foot)
      } catch (e) { return null }
    }
    return slot
  }

  function adoptIntoSidebar(el) {
    if (!el) return false
    var slot = dockSlot()
    if (!slot) return false
    if (!el.__capyclawDockHome) {
      el.__capyclawDockHome = { parent: el.parentElement, next: el.nextSibling }
      patchParentTolerant(el.parentElement)
    }
    try { slot.appendChild(el) } catch (e) { return false }
    return true
  }

  function returnFromSidebar(el) {
    if (!el) return
    var home = el.__capyclawDockHome
    if (home && home.parent) {
      unpatchParent(home.parent)
      try {
        if (home.next && home.parent.contains(home.next)) home.parent.insertBefore(el, home.next)
        else home.parent.appendChild(el)
      } catch (e) { /* 原父也没了：节点交给 React 后续处置 */ }
      el.__capyclawDockHome = null
    }
    teardownEmptySlot()
  }

  /* 槽空了就拆掉，列 position 还原。returnFromSidebar / detachFromSidebar 共用。 */
  function teardownEmptySlot() {
    try {
      var slot = document.querySelector('[' + DOCK_SLOT_ATTR + ']')
      if (slot && !slot.children.length) {
        var col = slot.parentElement
        if (col && col.__capyclawColPos != null) {
          if (col.__capyclawColPos) col.style.setProperty('position', col.__capyclawColPos)
          else col.style.removeProperty('position')
          col.__capyclawColPos = null
        }
        slot.parentNode.removeChild(slot)
      }
    } catch (e) { /* 忽略 */ }
  }

  /* 切会话重钉时旧节点已被 React 卸载（removeChild 被容错补丁吞掉、打了 __capyclawSwallowed）：
   * 它是僵尸，**不能**搬回原父 —— 搬回去就复活在主区，比槽里的新节点大，
   * largestVisible 下一拍又选它 → 新旧轮流重钉的死循环（用户报的「点其他会话卡死」）。
   * 只从槽里摘掉、不复活；原父的容错补丁保留，React 后续清理不会抛错。 */
  function detachFromSidebar(el) {
    if (!el) return
    try { if (el.parentNode) el.parentNode.removeChild(el) } catch (e) { /* 忽略 */ }
    el.__capyclawDockHome = null
    try { el.__capyclawSwallowed = false } catch (e) { /* 忽略 */ }
    teardownEmptySlot()
  }

  function paintNative() {
    var el = NATIVE.el
    var rect = nativePaintRect()
    if (!el || !rect) return
    /* 画之前先记下壳此刻照着的那块。下面若把面板画去了新地方，就得叫壳跟着重画 ——
     * 否则壳停在旧矩形、面板在新矩形，两者之间那圈就是「两边两个透明的无用边框」。 */
    var prevRect = NATIVE.paintRect
    /* 真·同层：面板是侧栏槽里的普通子节点（relative、z auto），不再 fixed 浮层。
     * 槽 absolute 贴列底（底行正上方），高 = 偏好夹取；宽 = 列宽（left0/right0）。 */
    var slot = dockSlot()
    if (slot) {
      var sb2 = null
      try { sb2 = WINDOW_KIT.sidebarPanel() } catch (e) { sb2 = null }
      var footH = sb2 && sb2.footRect ? sb2.footRect.height : 0
      slot.style.setProperty('bottom', Math.round(footH + DOCK_GAP) + 'px', 'important')
      slot.style.setProperty('height', Math.max(120, rect.h) + 'px', 'important')
    }
    el.style.setProperty('position', 'relative', 'important')
    el.style.setProperty('left', 'auto', 'important')
    el.style.setProperty('top', 'auto', 'important')
    el.style.setProperty('width', '100%', 'important')
    el.style.setProperty('height', '100%', 'important')
    el.style.setProperty('flex', '1 1 auto', 'important')
    el.style.setProperty('min-height', '0', 'important')
    el.style.setProperty('margin', '0', 'important')
    /* 同层：z auto —— 侧栏自己的弹出菜单（…更多）天然在面板上面，不再被挡。 */
    el.style.setProperty('z-index', 'auto', 'important')
    el.style.setProperty('border-radius', '0', 'important')
    el.style.setProperty('border', '0', 'important')
    el.style.setProperty('overflow', 'hidden', 'important')
    el.style.setProperty('box-shadow', 'none', 'important')
    /* 这里画的是「落定后」的矩形：transform 清零，面板老老实实待在停泊位上。 */
    el.style.setProperty('transform', 'none', 'important')
    /* 唯一隐藏档：侧栏列没了（折叠/底行藏）⇒ 面板藏，等列回来再显（lost 自愈）。
     * 内容不再被我们藏：切会话/首开直接显示 dsh 原生 loading 与消息，节奏同原生主区。 */
    if (NATIVE.sidebarLost) el.style.setProperty('visibility', 'hidden', 'important')
    else el.style.removeProperty('visibility')
    /* 内嵌侧栏本体：底色 = 侧栏列自己的不透明底色（sidebarBackdrop），与侧栏同色无缝；
     * 不透明底同时盖住滚动层下半截 scrollbar。放开时 releasePin 按快照还原原样。 */
    el.style.setProperty('background', sidebarBackdrop(), 'important')
    NATIVE.painted = el.getAttribute('style') || ''
    NATIVE.paintRect = rect
    /* 正文左右那两条空框跟着一起收（见 clearChatTextInset）：dsh 换节点后重画时会自己再跑到新节点上。 */
    clearChatTextInset()
    /* 面板被画去了新地方：壳（React 那层）必须跟着重画。壳只在 nativeNotify 时才重渲染，
     * 而重画面板的路径有好几条（MutationObserver 里 dsh 改了样式那条就不带 notify）——
     * 把「叫壳」收进 paintNative 自己，任何一条路径都不许漏。矩形没变就不叫，免得空转。
     * 不会成环：壳重渲染只读 nativeFrameRect、不反过来画面板；面板样式没再变，
     * MutationObserver 那条 `style !== painted` 的判断也就不会再触发重画。 */
    if (!sameRect(prevRect, rect)) nativeNotify()
  }

  var CHAT_WINDOW_ATTR = 'data-capyclaw-chat-window'
  /* peek 已退役（见上方注释）。此常量仅用于 healStalePin/releasePin 清理旧版 DOM 残留标记。 */
  var PEEK_ATTR = 'data-capyclaw-peek'
  /* 钉之前那份 style 的原文。光靠删几个属性放不干净：面板自己身上本来就有 width / height
   * （dsh 的布局写在那上面），删掉它等于把聊天窗口拍扁成一条 —— 用户看到的就是「看不到聊天窗口」。 */
  var CHAT_WINDOW_SAVED_ATTR = 'data-capyclaw-chat-window-saved'
  var CHAT_WINDOW_STYLE_ID = 'capyclaw-chat-window-style'
  /* 三个 fixed 变量（--capyclaw-chat-composer-left/right/bottom）已随「真·同层」退役：
   * 座位回到文档流，不再需要视口坐标变量。 */
  /* 副窗与输入框之间、副窗与视口顶之间，各留一口气。 */
  var DOCK_GAP = 8
  var DOCK_TOP = 8
  /* 副窗里正文左右不留边（用户点名「左右两边完全没有边框、全部利用好左右空间」）：
   * 侧栏本就窄，正文铺满整列，消息白卡自己的内边距保证文字不贴边。0 = 全出血。 */
  var DOCK_TEXT_INSET = 0
  /* 侧栏停泊位左右内边距 0：输入框与副窗铺满整列宽，不再各留 8px（用户要全宽）。 */
  var SIDEBAR_PAD = 0
  /* 侧栏折叠 / 不在的标记（挂面板上，CSS 把座位 / 面板 / 壳一起藏）。 */
  var SIDEBAR_LOST_ATTR = 'data-capyclaw-sidebar-lost'

  /*
   * 壳子（WindowFrame）该画在哪儿。
   *
   * 停泊态：**面板此刻真正被画成的那块**（paintNative 记在 NATIVE.paintRect），不自己再算一遍。
   * 壳是透明的（native 变体只有一圈 1px 边 + 阴影），它比面板宽出来的那圈就是「两边两个透明的
   * 无用边框」，背后 PPT 直接透出来（2026-11-15 用户截图：壳 852、面板 665）。
   * 以前这里调 nativePaintRect()：同一个函数、另一个时刻 —— 停泊位要靠量输入框那张卡，
   * dsh 换节点或主区 ratio 没落定时第二次量不到，就退回「记着的那份自由矩形」，壳就飘了。
   */
  function nativeFrameRect() {
    if (NATIVE.open && NATIVE.paintRect) return NATIVE.paintRect
    return nativePaintRect()
  }

  /*
   * 会话副窗的「停泊位」：输入框正上方、和**输入框那张卡**同宽同左，底边贴着输入框顶边。
   *
   * 用户的原话：「当这个聊天窗口作为副窗口的时候 我希望他不能随便移动了，而是只能固定在
   * 底部 和文本输入框 齐平宽 然后是固定在那个位置的」。所以副窗的 x / w 不再来自用户摆的
   * 矩形，而是量「看得见的那张卡」（composerCard）；量不到才退回底座 / 主区比例。高度沿用
   * 记着的那份（开多大就多大），夹在「视口顶」与「输入框顶」之间。
   *
   * 量不到主区 / home（退化环境）时返回 null —— 调用方退回旧的自由矩形，不把窗弄丢。
   */
  function nativeDockRect(wanted) {
    if (typeof window === 'undefined') return null
    var box = composerBox()
    if (!box) return null
    var vh = window.innerHeight || 0
    var bottom = Math.max(0, vh - (box.top + box.height))
    var seat = composerSeat(NATIVE.el)
    var seatH = 96
    if (seat && typeof seat.getBoundingClientRect === 'function') {
      try {
        var sr = seat.getBoundingClientRect()
        if (sr && sr.height > 0) seatH = sr.height
      } catch (error) { /* 脱挂节点量不到：沿用默认座高 */ }
    }
    var seatTop = vh - bottom - seatH
    /* 全出血：左 / 宽永远 = 侧栏列内几何（box），不再跟卡宽、也不再钉「记着的稳定宽」——
     * 用户点名「左右两边完全没有边框、全部利用好左右空间」。卡仍量一份存 NATIVE.cardRect，
     * 只供就绪闸门 / 诊断用，不牵动窗宽。 */
    var x = box.left
    var w = box.width
    var card = composerCard(NATIVE.el)
    if (card && typeof card.getBoundingClientRect === 'function') {
      try {
        var cr = card.getBoundingClientRect()
        if (cr && cr.width > 0) NATIVE.cardRect = { left: cr.left, width: cr.width }
      } catch (error) { /* 脱挂节点量不到：沿用上一次量到的卡宽 */ }
    }
    /* 顶夹跟着侧栏列顶（不是视口顶）：副窗待在侧栏列里，列被顶栏推下去时它跟着。 */
    var topLimit = (typeof box.colTop === 'number' ? box.colTop : 0) + DOCK_TOP
    var h = Math.max(120, Math.min(Math.max(180, wanted || 420), seatTop - DOCK_GAP - topLimit))
    var y = Math.max(topLimit, seatTop - DOCK_GAP - h)
    /* 不走 clampToViewport：那份算式带 12px 留白和 360×260 的最小尺寸，会把副窗推离
     * 输入框的左边、或在地方不够时把它撑到输入框身上。这里只把越界的宽度收进视口，
     * **左对齐一个像素都不动** —— 「和输入框齐平宽」是用户点名要的。 */
    var vw = window.innerWidth || 0
    /* 先round右缘再round左缘、宽=右-左：副窗右缘与输入框卡的右缘落在同一
     * 整数像素上（独立round宽会差出1px，用户点名「左右两边对齐」）。 */
    var dockRight = Math.round(x + w)
    x = Math.round(x)
    w = dockRight - x
    if (vw > 0) {
      x = Math.max(0, Math.min(x, vw))
      w = Math.max(1, Math.min(w, vw - x))
    }
    /* 再夹进侧栏列：列拖窄 / 折叠展开后，记着的稳定宽可能比新列还宽，
     * 副窗物理上待在列里，右缘不许越过列右缘（座位右缘）。左缘对齐座位左。 */
    var colRight = box.left + box.width
    x = Math.max(box.left, Math.min(x, colRight))
    w = Math.max(1, Math.min(w, colRight - x))
    var out = { x: x, y: Math.round(y), w: w, h: Math.round(h) }
    /* 记一份：这一帧量不到输入框时，paintNative 拿它兜底，副窗不至于掉回自由矩形。 */
    NATIVE.dockRect = out
    return out
  }

  /* 全出血后窗宽恒=侧栏列宽，卡宽不再牵动几何 ⇒ 旧的「宽度采纳/多帧确认」子系统
   * 已整体退役（measureCardWidth/adoptDockRect/startFollow/trackWidthAdoption 等）。
   * 几何唯一真源是 composerBox/nativeDockRect（侧栏列），正文渲染完全复用 dsh 原生。 */


  /*
   * 钉住的面板上：藏掉 dsh 会话面板自己的顶条，输入框挪到主区底部。
   *
   * 顶条 = 面板根的直接子节点 `<header>`：标题行（会话名、标准模式、右上角那几个图标）
   * 和「对话 / 轨迹 / 上下文」那一排页签都在它里面（dsh 的 ConversationHeader +
   * ConversationSessionHeader）。副窗只用来聊天，这些抬头在这扇窗里没有活儿干，
   * 用户的原话：「当聊天窗口作为副窗口存在的时候 顶上这部分内容 可以全部移除吗?
   * 全部用来展示聊天内容」。
   *
   * 为什么是 CSS 而不是挪 DOM / 写内联 `display:none`：
   *   1. 规则挂在 `data-capyclaw-chat-window` 上 —— 放开钉住时标记一摘，顶条自己就回来了，
   *      不需要「先存原样、再逐条还原」那一套（顶条的 style 是 dsh 自己写的，抄不干净）；
   *   2. dsh 会重渲染这一块（换会话、开页签），新造出来的 header 照样被这条规则盖住，
   *      而写死在旧节点上的内联样式会跟着旧节点一起消失，顶条就漏回来了。
   *
   * 只认**直接子节点**：正文里的 `<header>`（比如消息块自己的小标题）一个都不许动。
   * 另有半个兜底选择器按 `data-window-drag`（dsh 给窗标题条打的记号）找，防的是哪天
   * dsh 在面板根和 header 之间又插一层 —— 那时直接子节点就不再是它了。见 chatWindowCss()。
   */

  /*
   * 为什么副窗两边各有一条空框（用户的原话：「为什么 两边有两个透明的 无用边框 帮忙清理一下」）。
   *
   * 停泊位跟**输入框那张卡**齐平宽，而卡比正文列宽 32px（dsh 自己定的：
   * `--dsh-composer-card-max-width:calc(--dsh-chat-content-width + 32px)`）。正文这边还叠了第二层：
   * 聊天滚动层 `padding:16px calc(--dsh-composer-side-clearance + 16px)` ⇒ 左右各 32px，
   * 里面那列再 `max-width:--dsh-chat-content-width; margin:0 auto` 居中一次。
   * 铺满主区时这点边看不出什么；钉成一条和卡同宽的窄窗之后，左右各 32px 就成了两条
   * 什么都不装的空带 —— 看着像给窗加了边框。
   *
   * 所以副窗态做两件事：把滚动层的左右内边距收到 `DOCK_TEXT_INSET`（和输入框里文字的缩进同值，
   * 上下对齐），再放开正文列的宽度上限（不然窗一比上限宽，它又居中、空带又回来）。
   *
   * **不动 `--dsh-composer-side-clearance` 本身。** 那个变量同时管着输入框卡的外边距，
   * 改它等于顺手把用户没提要求的输入框也挪了；而且卡宽一变停泊位就跟着变，白白多一条反馈链。
   * 这里只改正文那两层，卡的几何一个像素不动 ⇒ 停泊位不动 ⇒ 不会自己追着自已跑。
   *
   * 为什么最后是 JS 而不是 CSS（`clearChatTextInset()`）：第一版写成
   * `[data-capyclaw-chat-window] :has(> [data-chat-flow]){padding-left/right:14px}`，
   * 规则确实进了样式表、括号也配平，可用户刷新后那两条空框**一点没变** —— 选择器是按
   * 「滚动层是正文列的直接父节点」这个推断写的，推断一错就静默失效，而 CSS 不会告诉你它没匹配上。
   * 现在改成从面板里**量**：`panel.querySelector('[data-chat-flow]')` 拿到的就是正文列，
   * 它的 `parentElement` 就是滚动层，量到谁就改谁；改完再回测一次实际间隙，还宽就按量到的差
   * 给正文列负边距拉出去 —— 不再猜「留白画在哪一层」，改不到就拉，拉完必然没有空带。
   * 宁可多两个函数，也不要一条「写了但不知道为什么不起作用」的规则。
   */

  /* 正文列身上的记号（dsh 自己打的，一直挂着）：`data-chat-flow=""`。 */
  var TEXT_FLOW_SELECTOR = '[data-chat-flow]'

  /* 存一份 style 原文，放开钉住时原样写回去（和面板自己那套同一个思路）。 */
  function snapshotStyleAttribute(node) {
    var raw = ''
    try {
      raw = typeof node.getAttribute === 'function' ? (node.getAttribute('style') || '') : ''
    } catch (error) { raw = '' }
    return { el: node, style: raw }
  }

  function restoreStyleSnapshots(saved) {
    if (!saved || !saved.length) return
    for (var i = 0; i < saved.length; i++) {
      var item = saved[i]
      if (!item || !item.el) continue
      try {
        if (item.style) item.el.setAttribute('style', item.style)
        else if (typeof item.el.removeAttribute === 'function') item.el.removeAttribute('style')
      } catch (error) { /* 节点已经被 React 换掉，不用还原 */ }
    }
  }

  /* 正文列左边到面板左边还差多少像素。量不出来就当 0（退化环境里不瞎收）。 */
  function textLeftGap(col, panel) {
    if (typeof col.getBoundingClientRect !== 'function' || typeof panel.getBoundingClientRect !== 'function') return 0
    var a = col.getBoundingClientRect()
    var b = panel.getBoundingClientRect()
    if (!a || !b || !(b.width > 0)) return 0
    return Math.round(a.left - b.left)
  }

  function tightenPadding(node) {
    node.style.setProperty('padding-left', DOCK_TEXT_INSET + 'px', 'important')
    node.style.setProperty('padding-right', DOCK_TEXT_INSET + 'px', 'important')
  }

  function restoreChatTextInset() {
    var saved = NATIVE.textSaved
    NATIVE.textSaved = null
    NATIVE.textBox = null
    NATIVE.textCol = null
    restoreStyleSnapshots(saved)
  }

  /*
   * 把副窗里正文左右那两条空框收掉。写的只有「快照 + 内联样式」，还原走 restoreChatTextInset()。
   * 幂等：同一对节点重复调用直接返回，不重复盖快照（否则第二次快照记的是自己改过的样子，
   * 放开钉住就还原不回去了）。
   */
  function clearChatTextInset() {
    if (!NATIVE.open) { restoreChatTextInset(); return }
    var panel = NATIVE.el
    var col = panel && typeof panel.querySelector === 'function' ? panel.querySelector(TEXT_FLOW_SELECTOR) : null
    /* 兜底：万一 dsh 哪天把聊天视图 portal 到面板外面，面板里就找不到正文列 ——
     * 退回整篇文档里找。只在钉住态走这里（上面那行），主区那份聊天不会被动到。 */
    if (!col && typeof document !== 'undefined' && typeof document.querySelector === 'function') {
      col = document.querySelector(TEXT_FLOW_SELECTOR)
    }
    var box = col && col.parentElement
    if (!col || !box) return
    if (NATIVE.textCol === col && NATIVE.textBox === box) return
    restoreChatTextInset()
    var saved = [snapshotStyleAttribute(box), snapshotStyleAttribute(col)]
    tightenPadding(box)
    /* 正文列自己的上限与居中：放开，让它跟着窗宽走。 */
    col.style.setProperty('max-width', 'none', 'important')
    col.style.setProperty('margin-left', '0', 'important')
    col.style.setProperty('margin-right', '0', 'important')
    /* 回测：还宽，说明留白不在这一层（dsh 又包了一层，或者那条内边距压根不是 padding）。
     * 这时**不猜层级**，直接按量到的差把正文列往外拉：负边距拉出 `gap - DOCK_TEXT_INSET`，
     * 宽度补同样多。左边正好落在 DOCK_TEXT_INSET 上，右边对称。
     * 几何保证 —— 不管那两条空带是谁画的，拉完就没了；正常情况（gap 已等于 DOCK_TEXT_INSET）这段一笔不写。 */
    var gap = textLeftGap(col, panel)
    if (gap > DOCK_TEXT_INSET) {
      var bleed = gap - DOCK_TEXT_INSET
      col.style.setProperty('margin-left', '-' + bleed + 'px', 'important')
      col.style.setProperty('margin-right', '-' + bleed + 'px', 'important')
      col.style.setProperty('width', 'calc(100% + ' + (bleed * 2) + 'px)', 'important')
    }
    NATIVE.textSaved = saved
    NATIVE.textBox = box
    NATIVE.textCol = col
  }

  /*
   * 输入框：钉在侧栏底部（「...更多」行上方）。**一处写几何。**
   *
   * 面板被钉成小窗时输入框会跟着进小窗，所以给钉住的面板打上 `data-capyclaw-chat-window`，
   * 这条规则把面板里那份座位改成固定定位、贴在侧栏底部；位置与宽度只读三个 CSS 变量，
   * 写它们的地方只有 `applyComposerGeometry()`，几何来源只有侧栏列（`composerBox()`）。
   *
   * 三层写过同一件事（全局规则 / 内联 !important / 指针两笔）是上一轮的教训，用户的原话：
   * 「最重要的是 出现了多重实现」—— 层层叠加时谁也说不清哪一层在赢，出问题也没法查。
   */
  function chatWindowCss() {
    /* 十四条规则，同一个 style 元素：输入框的几何、顶条的去留、底部统计条的去留、
     * 底行左半边 `.tools`（+ / 权限 / 计划）整条删掉、模型内联触发器藏掉，以及把发送钮
     * 缩小收进输入框内部右侧、压扁输入框高度（见文末六条布局规则）。
     * 都挂在同一个标记上，所以「副窗」这件事只有一个开关（钉住 ⇄ 放开）。
     * 正文左右那两条空框**不在这里**：它得靠量 DOM 才认得出改哪一层，
     * 见 clearChatTextInset()（第一版写在这里，规则没匹配上，用户那边一点没变）。 */
    return [
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-seat]{',
      /* 真·同层：座位回到文档流（面板 flex 列的最后一个孩子），不再 fixed 浮层。 */
      'position:relative !important;',
      'left:auto !important;',
      'right:auto !important;',
      'bottom:auto !important;',
      'margin:0 !important;',
      'width:100% !important;',
      '}',
      '[' + CHAT_WINDOW_ATTR + '] > header,',
      /* 兜底那半个选择器：dsh 自己给窗标题条打的 `data-window-drag` 记号。正常情况上面那半个
       * 就命中（header 是面板根的直接子节点），可一旦钉住的是包在外面的一层，直接子节点就不再
       * 是 header —— 这时按记号找，仍然只认 `<header>`，正文里那些卡片自己的 header 不动。 */
      '[' + CHAT_WINDOW_ATTR + '] header[data-window-drag]{',
      'display:none !important;',
      '}',
      /* 输入框底下那排统计条（「N 轮 N 步 · tok/s」「总 tok · 缓存命中」「上下文 %」）。
       * dsh 给它打了稳定记号 `data-composer-dock`（InputBar 的 dock，里面是 activity / usage
       * 两枚 pill 加 ContextMeter）。副窗只用来聊天，这排读数在这扇小窗里是噪音，用户点名
       * 「这个能不能在这个形态下直接不展示」。藏掉它输入框就干净地贴在底边。主区那份不受影响
       * （规则只挂在副窗标记上）。它是座位的后代，藏掉后座位变矮，停泊位会跟着重新落定一次。 */
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-dock]{',
      'display:none !important;',
      '}',
      /* 底行左半边 `.tools` 整条删掉：+ 按钮、权限/计划内联菜单、file input、left 槽都在里面。
       * 演化：先是「把权限/模型两个内联菜单收进 +」，随后用户点名「这个 + 号帮我删了，不需要
       * 显示」—— 于是整条 `.tools` 一起藏。功能不丢：指令菜单在输入框里敲「/」照样打开，
       * 权限 / 模型 / 计划 / 文件都还在菜单里。锚点：file input 是 `.tools` 独有的直接子节点，
       * `div:has(> input[type="file"])` 只命中这一层，不写随构建变的 hash 类名。
       * 主区那份不受影响（规则只挂在副窗标记上）。 */
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-card] div:has(> input[type="file"]){',
      'display:none !important;',
      '}',
      /* 模型内联触发器（ModelSelect 根 = 直接子按钮带 aria-haspopup=menu 的 div）在 `.trailing`
       * 里，不在 `.tools` 里，得单独藏，不然它会挤到发送钮旁边。 */
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-card] div:has(> button[aria-haspopup="menu"]){',
      'display:none !important;',
      '}',
      /* —— 布局：发送钮缩小、收进输入框内部右侧，底行不再独占一行 ——
       * 用户点名「这个 ⬆️ 按钮 帮我缩小 放到这个文本输入框内部」。做法：整条 `.row` 绝对定位、
       * 垂直居中贴在卡片右缘内侧；`.tools` 已藏、模型已藏，row 里只剩发送（运行时是活动指示 +
       * 停止），于是卡片高度只剩输入框本身。
       * 两个坑都在这条规则里填：
       *  - `.row` 自带 `container-type:inline-size`（内联轴尺寸 containment）⇒ 绝对定位 +
       *    width:auto 时收缩宽度按「空盒子」算，按钮会溢出到卡片右缘外（上一版发送钮跑到
       *    卡片外面就是这个）。这里显式改回 container-type:normal，让 shrink-to-fit 正常。
       *  - `.trailing` 自带 margin-left:auto，会在 row 里把发送推到不可预期的位置，下一条
       *    规则把它清零。
       * `.row` 没有 data 记号，锚「直接 div 子里带 input[type=file] 的那层」（display:none
       * 不影响 :has 匹配）。 */
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-card] div:has(> div > input[type="file"]){',
      'position:absolute !important;',
      'left:auto !important;',
      'right:6px !important;',
      'top:50% !important;',
      'transform:translateY(-50%) !important;',
      'width:auto !important;',
      'margin:0 !important;',
      'padding:0 !important;',
      'gap:0 !important;',
      'flex-wrap:nowrap !important;',
      'justify-content:flex-end !important;',
      'container-type:normal !important;',
      '}',
      /* `.trailing`（row 的最后一个 div 子节点）的 margin-left:auto 清零。 */
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-card] div:has(> div > input[type="file"]) > div:last-child{',
      'margin-left:0 !important;',
      '}',
      /* 发送 / 停止钮 34×34 → 24×24（里面 16px 的图标正好），并去掉 dsh 给它的 -2px 上移，
       * 让它在输入框里垂直居中不偏。
       * 关键：必须 padding:0。按钮缩到 24px 后，浏览器 UA 默认 padding(1px 6px) 会把内容盒
       * 挤到只剩 12px 宽（< 16px 图标），grid 轨道只能向右溢出 —— 图标左边距 6 右边距 2，
       * 视觉上右偏 2px（用户报的「符号不在圆圈正中」）。清零 padding 后内容盒 24×24，
       * 16px 图标四边各留 4px，水平垂直都真正居中。 */
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-card] div:has(> div > input[type="file"]) button{',
      'width:24px !important;',
      'height:24px !important;',
      'padding:0 !important;',
      'transform:none !important;',
      '}',
      /* 输入框右侧只留一枚小钮的位置（6 + 24 + 10 = 40px），文字/占位符不会跑到按钮底下；
       * 左内边距 14 是输入框自己的对齐值（写死，与 DOCK_TEXT_INSET 无关，后者现值 0）。
       * 垂直居中：行高 24，上下内边距各 6 ⇒ 单行 6+24+6=36=min-height，光标/占位符正好
       * 落在输入框垂直中线。旧版「上 2 下 0 + 卡片上 6」让单行下沉 2px（用户报「光标默认
       * 不上下居中」）；现把卡片上内边距归 0、高度全部交给输入框的 36，整卡总高不变
       * （旧 6+30=36，新 0+36=36），只消除下沉，不改变紧凑形态的高度。 */
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-card] [data-composer-input]{',
      'min-height:36px !important;',
      'padding:6px 40px 6px 14px !important;',
      '}',
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-card] [data-composer-placeholder]{',
      'inset:6px 40px auto 14px !important;',
      '}',
      /* 卡片上内边距归 0（总高由输入框 36 承担），行间距收紧。
       * 左右外边距 / 宽度上限清零：宿主默认给卡 side-clearance 外边距 + max-width 居中，
       * 窄侧栏里那就是两条空带；铺满座位宽（用户要全宽）。mask 档的锁宽规则特异性更高，仍赢。 */
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-card]{',
      'padding-top:0 !important;',
      'gap:6px !important;',
      'margin-left:0 !important;',
      'margin-right:0 !important;',
      'max-width:none !important;',
      '}',
      /* —— 正文完全复用 dsh 原生渲染 ——
       * 全出血后窗宽恒等于侧栏列宽，卡宽不再决定窗宽，「掩正文防宽跳」的原始理由
       * 已消失。这里不再掩任何正文：切会话/首开都直接显示 dsh 自己的 loading 占位与
       * 消息渲染，节奏与原生主区完全一致（不额外等待、不额外隐藏）。 */
      /* peek 三条规则已随子系统退役（固定存在下面板常显，不再按焦点/光标藏）。 */
      /* 侧栏折叠 / 不在：座位、面板、壳一起藏（展开后 setSidebarLost(false) 摘标记自愈）。 */
      '[' + CHAT_WINDOW_ATTR + '][' + SIDEBAR_LOST_ATTR + ']{',
      'visibility:hidden !important;',
      '}',
      '[' + CHAT_WINDOW_ATTR + '][' + SIDEBAR_LOST_ATTR + '] [data-composer-seat]{',
      'visibility:hidden !important;',
      '}',
      'body:has([' + CHAT_WINDOW_ATTR + '][' + SIDEBAR_LOST_ATTR + ']) [data-capyclaw-window-frame="native"]{',
      'visibility:hidden !important;',
      '}',
    ].join('')
  }

  /* 当前生效的页面账本（见 @capyclaw/window-kit README「页面改动契约」）。
   * apply 装填期间非空：注入的样式、全局名、监听都记在账上，卸载时倒序回滚。
   * 为空（老宿主 / 单测直接调内部函数）时各函数退回原来的自记账路径。 */
  var PAGE = null

  function ensureChatWindowStyle() {
    if (typeof document === 'undefined' || !document.head) return
    var text = chatWindowCss()
    if (PAGE) { PAGE.style(CHAT_WINDOW_STYLE_ID, text); return }
    var style = typeof document.getElementById === 'function' ? document.getElementById(CHAT_WINDOW_STYLE_ID) : null
    /* 已经有一条就**改写它**，不是掉头就走：上一版把「藏掉输入框」写进过这条规则，
     * 那条 style 元素还留在文档里（同一个页面里换过代码、没重载），留着它等于一直藏。 */
    if (style) {
      if (style.textContent !== text) style.textContent = text
      return
    }
    style = document.createElement('style')
    style.id = CHAT_WINDOW_STYLE_ID
    style.textContent = text
    document.head.appendChild(style)
  }

  /* 只在两处用：收拾旧版留在 DOM 上的内联样式、以及 `diagnostics()` 报现场。 */
  function composerSeat(el) {
    return el && typeof el.querySelector === 'function' ? el.querySelector('[data-composer-seat]') : null
  }

  /*
   * 输入框里**看得见的那张卡**。
   *
   * 座位（`[data-composer-seat]`）是整条底座：它横跨整个主区，上面一层渐变、下面还有一排芯片。
   * 用户说的「文本输入框」是里面那张卡 —— dsh 给它打了 `data-composer-card`，样式是
   * `width:100%; max-width:var(--dsh-composer-card-max-width)`，外面那层 `align-items:center`
   * 加左右 `--dsh-composer-side-clearance` 把它居中。所以宽屏上卡比底座窄、而且居中：
   * 副窗要是跟**底座**齐平宽，就比输入框宽出一大截（用户报的「这个固定的聊天窗口副窗口
   * 宽度和下面的文本输入框宽度都不同」正是这个）。
   *
   * 量不到卡（旧版 dsh 没这个记号、或还没渲染出来）就返回 null，调用方退回底座 / 主区比例。
   */
  function composerCard(el) {
    var seat = composerSeat(el)
    return seat && typeof seat.querySelector === 'function' ? seat.querySelector('[data-composer-card]') : null
  }

  /*
   * 输入框该多大、贴在哪：侧栏列是唯一几何真源。座位钉在侧栏底行（「...更多」行）
   * 正上方（留 DOCK_GAP 呼吸），宽 = 列宽减左右内边距（SIDEBAR_PAD，与宿主
   * --dsh-sidebar-inline-padding 同值）。副窗共享这份几何（nativeDockRect），
   * 两者永远左右齐平、随侧栏宽一起变。侧栏折叠成窄轨 / 底行被藏时返回 null ——
   * 调用方走隐藏闸（setSidebarLost），展开后自愈。
   */
  function composerBox() {
    var sb = typeof WINDOW_KIT.sidebarPanel === 'function' ? WINDOW_KIT.sidebarPanel() : null
    if (!sb) return null
    var left = sb.rect.left + SIDEBAR_PAD
    var width = Math.max(120, sb.rect.width - SIDEBAR_PAD * 2)
    /* top+height = 座位底边 y（底行正上方）；height 本身不再有意义，
     * nativeDockRect / applyComposerGeometry 只读这个底边参考。colTop 供副窗顶夹。 */
    return { left: left, top: sb.footRect.top - DOCK_GAP, width: width, height: 0, colTop: sb.rect.top }
  }

  function applyComposerGeometry() {
    if (typeof window === 'undefined') return
    watchComposerCard()
    var box = composerBox()
    /* 侧栏折叠 / 不在：座位与副窗一起藏、列表预留空间还原；
     * 展开时本函数再被叫到（ResizeObserver / MutationObserver）就自愈。 */
    if (!box) { setSidebarLost(true); return }
    setSidebarLost(false)
    /* 折叠期切会话时 dockSlot()=null，重钉的 adopt 会失败、面板留在主区原父；
     * 展开后这里补一次采纳（adoptIntoSidebar 自带 null 守卫、幂等），
     * 否则面板要等下次切会话才进槽。__capyclawDockHome 有=已在槽，跳过。 */
    if (NATIVE.open && NATIVE.el && !NATIVE.el.__capyclawDockHome) adoptIntoSidebar(NATIVE.el)
    /* 真·同层后座位在文档流里（面板 flex 列底部），不再读三个 fixed 变量；
     * 这里只负责：lost 自愈 + 重画槽/面板 + 列表预留。 */
    /* 输入框一动，钉在它正上方的会话副窗跟着动（同宽、底边贴着输入框顶边）。
     * 侧栏拖宽 / 折叠时输入框会换宽度，副窗不跟就会错开。
     * 只重画，不动 `NATIVE.rect`：记着的那份高度是用户的偏好，地方不够时挤画面就好，
     * 窗口拉回来它还得长回去（见 nativePaintRect 的注释）。 */
    var dock = null
    if (NATIVE.open && NATIVE.el) {
      dock = nativeDockRect(NATIVE.rect && NATIVE.rect.h)
      if (dock && !sameRect(dock, NATIVE.paintRect)) {
        paintNative()
        nativeNotify()
      }
    }
    reserveSidebarSpace(box, dock)
  }

  /* 侧栏折叠 / 不在的标记：挂面板上，CSS 把座位 / 面板 / 壳一起藏（见 chatWindowCss）。
   * 只此一处写；releasePin 卸钉时摘掉。 */
  function setSidebarLost(lost) {
    if (NATIVE.sidebarLost === lost) return
    NATIVE.sidebarLost = lost
    var el = NATIVE.el
    if (el) {
      try {
        if (lost) el.setAttribute(SIDEBAR_LOST_ATTR, '')
        else el.removeAttribute(SIDEBAR_LOST_ATTR)
      } catch (error) { /* 忽略 */ }
    }
    if (lost) releaseSidebarSpace()
    if (NATIVE.open) { paintNative(); nativeNotify() }
  }

  /* 副窗占住侧栏底部：给滚动视口加同高 padding-bottom 预留空间，
   * 会话列表末项才滚得到副窗上方，不被它永久盖住。
   * 只写这一条内联属性；释放走快照还原（与 clearChatTextInset 同一套）。 */
  function reserveSidebarSpace(box, dock) {
    var sb = typeof WINDOW_KIT.sidebarPanel === 'function' ? WINDOW_KIT.sidebarPanel() : null
    var sc = sb && typeof WINDOW_KIT.sidebarScroller === 'function' ? WINDOW_KIT.sidebarScroller(sb.el) : null
    if (!sc || !NATIVE.open || NATIVE.sidebarLost) { releaseSidebarSpace(); return }
    var seat = composerSeat(NATIVE.el)
    var seatH = 96
    if (seat && typeof seat.getBoundingClientRect === 'function') {
      try {
        var sr = seat.getBoundingClientRect()
        if (sr && sr.height > 0) seatH = sr.height
      } catch (error) { /* 忽略 */ }
    }
    var seatTop = (box.top + box.height) - seatH
    var occupiedTop = dock ? Math.min(dock.y, seatTop) : seatTop
    var pad = Math.max(0, Math.round(sb.footRect.top - occupiedTop))
    if (NATIVE.spaceEl !== sc) {
      releaseSidebarSpace()
      NATIVE.spaceEl = sc
      NATIVE.spaceSaved = snapshotStyleAttribute(sc)
    }
    if (NATIVE.spaceP !== pad) {
      NATIVE.spaceP = pad
      try { sc.style.setProperty('padding-bottom', pad + 'px', 'important') } catch (error) { /* 忽略 */ }
    }
  }

  function releaseSidebarSpace() {
    if (NATIVE.spaceEl) restoreStyleSnapshots([NATIVE.spaceSaved])
    NATIVE.spaceEl = null
    NATIVE.spaceSaved = null
    NATIVE.spaceP = null
  }

  /* 卡自己也会变宽变窄（`--dsh-chat-content-width` 改了、断点换了 max-width），而这时
   * 底座宽度可能一点没动 —— 只盯底座就漏了，副窗会跟输入框错开。所以卡单独盯一份。
   * 卡还可能比钉住晚几帧才渲染出来：每次量几何的时候顺手看一眼，出现了就补盯上。 */
  function watchComposerCard() {
    if (!NATIVE.composerObserver) return
    var card = composerCard(NATIVE.el)
    if (!card || card === NATIVE.observedCard) return
    if (NATIVE.observedCard) {
      try { NATIVE.composerObserver.unobserve(NATIVE.observedCard) } catch (error) { /* 忽略 */ }
    }
    try {
      NATIVE.composerObserver.observe(card)
      NATIVE.observedCard = card
    } catch (error) { /* 忽略 */ }
  }

  /* 主区自己会变（侧栏滑开、属性板、窗口重排），这些不一定触发 window.resize。 */
  function watchComposer() {
    if (NATIVE.watchingComposer) return
    NATIVE.watchingComposer = true
    NATIVE.onComposerResize = function () { applyComposerGeometry() }
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('resize', NATIVE.onComposerResize)
    }
    var sb = typeof WINDOW_KIT.sidebarPanel === 'function' ? WINDOW_KIT.sidebarPanel() : null
    /* 输入框自己也会长高（多行输入、附件条、模型选择展开）：它一长高，钉在它正上方的
     * 副窗就得往上让，否则底边会压到输入框身上。所以座位也一起盯。
     * 侧栏列 / 底行也会变（拖宽、折叠）：折叠时副窗要藏、展开要回来，所以这两个也盯
     * （折叠时底行高变 0，ResizeObserver 必通知）。 */
    var seat = composerSeat(NATIVE.el)
    if ((sb || seat) && typeof window !== 'undefined' && typeof window.ResizeObserver === 'function') {
      NATIVE.composerObserver = new window.ResizeObserver(function () { applyComposerGeometry() })
      if (sb) {
        try { NATIVE.composerObserver.observe(sb.el) } catch (error) { /* 忽略 */ }
        try { NATIVE.composerObserver.observe(sb.foot) } catch (error) { /* 忽略 */ }
      }
      if (seat) { try { NATIVE.composerObserver.observe(seat) } catch (error) { /* 忽略 */ } }
    }
    /* 主题联动：宿主切明暗只改 <html> 的 class/data-theme 或系统偏好，不触发 resize /
     * 几何变化，副窗的内联底色（钉住那一刻捕获的 sidebarBackdrop）会停在旧主题。
     * 盯住这两处强制重画底色（几何没变也要画，所以直接 paintNative 而非只走几何）。 */
    if (!NATIVE.themeObserver && typeof window !== 'undefined' && typeof window.MutationObserver === 'function') {
      NATIVE.onThemeChange = function () {
        var sig = themeSignature()
        if (sig === NATIVE.themeSig) return
        NATIVE.themeSig = sig
        if (NATIVE.open && NATIVE.el) { paintNative(); nativeNotify() }
        applyComposerGeometry()
      }
      try {
        NATIVE.themeObserver = new window.MutationObserver(NATIVE.onThemeChange)
        NATIVE.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] })
      } catch (error) { NATIVE.themeObserver = null }
      try {
        if (window.matchMedia) {
          NATIVE.themeMq = window.matchMedia('(prefers-color-scheme: dark)')
          if (NATIVE.themeMq.addEventListener) NATIVE.themeMq.addEventListener('change', NATIVE.onThemeChange)
          else if (NATIVE.themeMq.addListener) NATIVE.themeMq.addListener(NATIVE.onThemeChange)
        }
      } catch (error) { NATIVE.themeMq = null }
      NATIVE.themeSig = themeSignature()
    }
    watchComposerCard()
  }

  function teardownComposer() {
    if (NATIVE.geomRaf && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(NATIVE.geomRaf)
    }
    NATIVE.geomRaf = 0
    if (NATIVE.composerObserver) {
      try { NATIVE.composerObserver.disconnect() } catch (error) { /* 忽略 */ }
      NATIVE.composerObserver = null
    }
    if (NATIVE.onComposerResize && typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('resize', NATIVE.onComposerResize)
    }
    NATIVE.onComposerResize = null
    if (NATIVE.themeObserver) {
      try { NATIVE.themeObserver.disconnect() } catch (error) { /* 忽略 */ }
      NATIVE.themeObserver = null
    }
    if (NATIVE.themeMq && NATIVE.onThemeChange) {
      try {
        if (NATIVE.themeMq.removeEventListener) NATIVE.themeMq.removeEventListener('change', NATIVE.onThemeChange)
        else if (NATIVE.themeMq.removeListener) NATIVE.themeMq.removeListener(NATIVE.onThemeChange)
      } catch (error) { /* 忽略 */ }
      NATIVE.themeMq = null
    }
    NATIVE.onThemeChange = null
    NATIVE.themeSig = null
    NATIVE.observedCard = null
    NATIVE.watchingComposer = false
  }

  /* 钉住之后主区还会动几帧（窗口动画），跟上它。
   * 同一时刻只允许一条跟随循环：连续切会话 / 重钉会反复调这里，若不先收掉上一轮，
   * 每切一次就多叠一条 20 帧的 rAF 链（压力测试实测叠到 10 条），空转还可能让几何抖动。 */
  function settleComposerGeometry(frames) {
    var left = typeof frames === 'number' ? frames : 20
    applyComposerGeometry()
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
    if (NATIVE.geomRaf && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(NATIVE.geomRaf)
    }
    NATIVE.geomRaf = 0
    var step = function () {
      NATIVE.geomRaf = 0
      applyComposerGeometry()
      left -= 1
      if (left > 0) NATIVE.geomRaf = window.requestAnimationFrame(step)
    }
    NATIVE.geomRaf = window.requestAnimationFrame(step)
  }

  /* ── 开机/切会话可见性闸门：已整体退役 ──
   * 旧闸门「掩正文/首开整扇藏 + 轮询就绪 + 锁卡宽」是为防「卡宽决定窗宽」时代的宽跳。
   * 全出血后窗宽恒=侧栏列宽，卡宽不再牵动几何，宽跳根源消失 ⇒ 不再隐藏任何内容：
   * 切会话/首开都直接显示 dsh 原生 loading 占位与消息渲染，节奏与原生主区一致。
   * 几何追帧仍由 settleComposerGeometry 负责（只追列动画，不隐藏内容）。 */

  /*
   * 收拾上一次装载留下的「钉子」。
   *
   * DOM 活不过一次重载，可**模块状态会重置、DOM 不会**（换代码 / 热更 / 局部重启渲染进程时
   * 都可能只换脚本不换文档）。那种情况下：面板还带着 `data-capyclaw-chat-window`、还是
   * `position: fixed; width: 560px`，输入框座位还钉在视口底部，而这一版的 `NATIVE` 是空的 ——
   * 于是没人会去放开它，界面就一直停在「主区空着 / 会话被钉在某个角落 / 输入框悬在外面」。
   * 用户看到的就是「界面直接显示异常了」。
   */
  function healStalePin() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return
    var pins = document.querySelectorAll('[' + CHAT_WINDOW_ATTR + ']')
    var paneKeys = ['position', 'left', 'top', 'width', 'height', 'margin', 'z-index',
      'border-radius', 'overflow', 'box-shadow', 'transform', 'flex', 'min-height', 'background']
    var seatKeys = ['position', 'left', 'right', 'bottom', 'margin-top', 'max-width', 'width', 'pointer-events']
    for (var i = 0; i < pins.length; i += 1) {
      var el = pins[i]
      if (el === NATIVE.el) continue
      /* 同层旧钉：活节点（热更后仍被 React 持有）搬回原父；已被卸载的僵尸只摘不复活，
       * 免得复活在主区跟新会话抢 largestVisible 造成重钉死循环。 */
      if (el.__capyclawSwallowed) detachFromSidebar(el)
      else returnFromSidebar(el)
      try { el.removeAttribute(CHAT_WINDOW_ATTR) } catch (error) { /* 忽略 */ }
      try { el.removeAttribute(PEEK_ATTR) } catch (error) { /* 忽略 */ }
      try { el.removeAttribute(SIDEBAR_LOST_ATTR) } catch (error) { /* 忽略 */ }
      /* 有存根：原文还回去，一个属性都不删。没有（老版本钉的）：只能退回删属性。 */
      var savedStyle = null
      try { savedStyle = el.getAttribute(CHAT_WINDOW_SAVED_ATTR) } catch (error) { /* 忽略 */ }
      try { el.removeAttribute(CHAT_WINDOW_SAVED_ATTR) } catch (error) { /* 忽略 */ }
      if (savedStyle !== null) {
        try {
          if (savedStyle) el.setAttribute('style', savedStyle)
          else el.removeAttribute('style')
        } catch (error) { /* 忽略 */ }
      } else if (el.style && typeof el.style.removeProperty === 'function' && el.style.position === 'fixed') {
        for (var k = 0; k < paneKeys.length; k += 1) el.style.removeProperty(paneKeys[k])
      }
      var seat = composerSeat(el)
      if (seat && seat.style && typeof seat.style.removeProperty === 'function') {
        for (var j = 0; j < seatKeys.length; j += 1) seat.style.removeProperty(seatKeys[j])
      }
    }
    /* 面板已经被 React 换掉、只有座位还钉着：也得放开（它的祖先上不会有那个标记）。 */
    if (typeof document.querySelector === 'function') {
      var seats = document.querySelector('[data-composer-seat]')
      if (seats && seats.style && typeof seats.style.removeProperty === 'function') {
        var inside = typeof seats.closest === 'function' ? seats.closest('[' + CHAT_WINDOW_ATTR + ']') : null
        if (!inside && seats.style.position === 'fixed') {
          for (var s = 0; s < seatKeys.length; s += 1) seats.style.removeProperty(seatKeys[s])
        }
      }
    }
  }

  /* 把会话面板钉到浮窗矩形上（`NATIVE.el` 是唯一被搬动的那块）。 */
  function nativePin(rect) {
    var el = WINDOW_KIT.conversationRoot()
    if (!el) return false
    ensureChatWindowStyle()
    /* 只有「换了节点」才重新取一份原样：同一个节点被钉第二次时，它身上已经是我们写的固定定位，
     * 存下来再还原就等于「放开之后它还是那扇 560×420 的固定窗」。 */
    if (NATIVE.el !== el) {
      NATIVE.saved = el.getAttribute('style') || ''
      try { el.setAttribute(CHAT_WINDOW_SAVED_ATTR, NATIVE.saved) } catch (error) { /* 忽略 */ }
    }
    NATIVE.el = el
    try { el.setAttribute(CHAT_WINDOW_ATTR, '') } catch (error) { /* 老环境不支持：没有标记只是输入框跟着进小窗 */ }
    /* 重钉（切会话换节点）时若正处折叠态，新面板要立刻带上 lost 标记，
     * 否则 setSidebarLost 因「已是 true」早退、新节点漏标，CSS 藏不住它。 */
    try {
      if (NATIVE.sidebarLost) el.setAttribute(SIDEBAR_LOST_ATTR, '')
      else el.removeAttribute(SIDEBAR_LOST_ATTR)
    } catch (error) { /* 忽略 */ }
    /* 真·同层：搬进侧栏列的槽。侧栏不在（折叠）时搬不了，lost 闸藏住，展开自愈再搬。 */
    adoptIntoSidebar(el)
    if (rect) NATIVE.rect = clampToViewport({ x: rect.x, y: rect.y, w: rect.w, h: rect.h })
    /* 侧栏可现量（composerBox 每帧读侧栏列），不需要记钉住前的比例。 */
    /* 落点由 paintNative 从输入框推（停泊位）：记着的矩形只留下高度这一份偏好。 */
    paintNative()
    watchComposer()
    settleComposerGeometry()
    return true
  }

  /* 摘标记 + 还原样式是同一件事，只在这里做一次（关闭 / 换节点都走它）。 */
  function releasePin() {
    teardownComposer()
    /* 正文那两条空框的内联样式也在这里还原 —— 面板回流程里之后，dsh 原来那套留白要原样回来。 */
    restoreChatTextInset()
    /* 侧栏底部的列表预留空间、折叠隐藏标记也在这里一起放开。 */
    releaseSidebarSpace()
    NATIVE.sidebarLost = false
    var el = NATIVE.el
    if (el) { try { el.removeAttribute(SIDEBAR_LOST_ATTR) } catch (error) { /* 忽略 */ } }
    /* 真·同层：搬回原父（React 单一所有权），卸容错补丁、拆空槽、还原列 position。 */
    if (el) returnFromSidebar(el)
    /* 停泊位记着的那张卡的矩形也是这一轮的，放开钉住就作废：下次钉的是另一块地方。 */
    NATIVE.cardRect = null
    NATIVE.dockRect = null
    if (el) {
      try { el.removeAttribute(CHAT_WINDOW_ATTR) } catch (error) { /* 忽略 */ }
      try { el.removeAttribute(CHAT_WINDOW_SAVED_ATTR) } catch (error) { /* 忽略 */ }
      try { el.removeAttribute(PEEK_ATTR) } catch (error) { /* 忽略 */ }
      try {
        if (NATIVE.saved) el.setAttribute('style', NATIVE.saved)
        else if (typeof el.removeAttribute === 'function') el.removeAttribute('style')
      } catch (error) { /* 忽略 */ }
    }
    NATIVE.el = null
    NATIVE.saved = ''
    NATIVE.painted = ''
    return !!el
  }

  /*
   * 把已经开着的那扇窗挪到新矩形（syncMainForm 用）。
   *
   * 一种坏掉的情况要在这里补上，否则「页面铺满了、聊天小窗不出现」：
   * 节点被 React 换掉过（`NATIVE.el` 已不在文档里）—— 钉在一个脱离文档的节点上，谁也看不见。
   */
  function nativeMoveTo(rect) {
    if (!rect) return false
    /* 递过来的矩形可能越界（dsh 窗口比记账时小）。 */
    var target = clampToViewport(rect)
    var attached = !!NATIVE.el && (!document.contains || document.contains(NATIVE.el))
    if (!attached) return nativePin(target)
    if (sameRect(NATIVE.rect, target)) return true
    /* 递过来的落点只作数高度：副窗的位置永远停在输入框正上方（paintNative 推）。 */
    NATIVE.rect = { x: target.x, y: target.y, w: target.w, h: target.h }
    paintNative()
    rememberDockRect()
    nativeNotify()
    return true
  }

  function nativeOpen(rectOverride) {
    if (NATIVE.open) {
      /* 固定存在：boot 已内嵌，再递矩形只收高度偏好（与 nativeMoveTo 同语义），不重钉。 */
      if (rectOverride && Number.isFinite(rectOverride.h)) nativeMoveTo(rectOverride)
      return true
    }
    var el = WINDOW_KIT.conversationRoot()
    if (!el) return false
    /* 同步时由调用方指定落点（主区那块地方），否则用记着的/默认的。
     * 两条路都过 clampToViewport：上次存的位置可能是大窗口时留下的，直接照搬会有一半在屏外。 */
    NATIVE.rect = clampToViewport((rectOverride && Number.isFinite(rectOverride.x) && Number.isFinite(rectOverride.w))
      ? { x: rectOverride.x, y: rectOverride.y, w: rectOverride.w, h: rectOverride.h }
      : (NATIVE.rect || readRect() || defaultRect()))
    /* 会话原来占的那块地方：它一旦 position:fixed 就被摘出文档流，主区可能塌成 0，
     * 所以钉住之前先量一次（`homeRect()` 把它报出去，换回来时回得到原位）。 */
    NATIVE.home = mainAreaOf(el) || NATIVE.home
    NATIVE.open = true
    NATIVE.alive = true
    /* 从召回按钮放回来（或任何一次重新打开）：不再是「收着」的状态。 */
    NATIVE.stowed = false
    if (!nativePin()) { NATIVE.open = false; return false }
    /* 几何追帧：钉住后列/座位可能还在动画（折叠展开、拖宽），追几帧把槽高落定。
     * 内容不隐藏：dsh 原生 loading 占位/消息直接可见，节奏同原生主区。 */
    settleComposerGeometry()
    /* 「开在这儿」也是一次移动：它就是这一对窗的落点，照样写进账本。
     * 记的是**画出来**那块（停泊位），不是上面那份偏好。 */
    if (!NATIVE.watching && typeof MutationObserver === 'function') {
      NATIVE.watching = true
      NATIVE.observer = new MutationObserver(function () {
        /* 会话视图被整块卸掉了（点「插件」「自动化任务」）：别急着判定，
         * React 换树时会有短暂空档，等 200ms 还找不到才算真的走了。 */
        if (NATIVE.open && !WINDOW_KIT.conversationRoot()) {
          if (!NATIVE.hideTimer && typeof window.setTimeout === 'function') {
            NATIVE.hideTimer = window.setTimeout(function () {
              NATIVE.hideTimer = 0
              if (!NATIVE.open || WINDOW_KIT.conversationRoot()) return
              if (NATIVE.alive === false) return
              NATIVE.alive = false
              nativeNotify()
            }, 200)
          }
          return
        }
        if (NATIVE.hideTimer && typeof window.clearTimeout === 'function') {
          window.clearTimeout(NATIVE.hideTimer)
          NATIVE.hideTimer = 0
        }
        /* 关掉之后别再把它钉回来 —— 但**别人留下的钉子要收拾掉**：
         * 这个实例没有开窗（`NATIVE.el` 为空），文档里却还有带着标记的面板，说明上一版
         * 没放开就退场了。放着不管就是「正常情况下的聊天窗口看不见」。 */
        if (!NATIVE.open || !NATIVE.el) {
          if (typeof document !== 'undefined' && typeof document.querySelector === 'function' &&
            document.querySelector('[' + CHAT_WINDOW_ATTR + ']')) {
            try { healStalePin() } catch (error) { /* 忽略 */ }
          }
          return
        }
        /* 会话重挂载 / 切会话都会换掉那个节点：挑「现在看得见的那个」接着钉。 */
        var root = WINDOW_KIT.conversationRoot()
        if (!root) return
        if (NATIVE.alive === false) NATIVE.alive = true
        /* 同层守卫：侧栏列被整体卸掉（连槽带面板一起脱离文档）时，先把面板搬回原父
         * 保住会话节点，再交给下面的重钉 / lost 逻辑。 */
        try {
          if (NATIVE.el && typeof document.contains === 'function' && !document.contains(NATIVE.el)) returnFromSidebar(NATIVE.el)
        } catch (error) { /* 忽略 */ }
        if (root !== NATIVE.el && root !== NATIVE.prevPinEl) {
          /* 同层重钉：旧节点若已被 React 卸载（容错补丁吞掉 removeChild 打了标记）就只摘不复活，
           * 否则搬回原父；新节点再搬进侧栏槽。prevPinEl 断两拍来回：万一上一拍刚换下的节点
           * 又被 largestVisible 选中（僵尸/过渡态），不再换回去，免得不收敛。 */
          var oldEl = NATIVE.el
          if (oldEl && oldEl.__capyclawSwallowed) detachFromSidebar(oldEl)
          else returnFromSidebar(oldEl)
          NATIVE.prevPinEl = oldEl
          NATIVE.el = root
          NATIVE.saved = root.getAttribute('style') || ''
          try { root.setAttribute(CHAT_WINDOW_SAVED_ATTR, NATIVE.saved) } catch (error) { /* 忽略 */ }
          NATIVE.rect = NATIVE.rect || defaultRect()
          /* 换了会话就是另一张卡：清掉上一会话量到的卡宽/停泊位，逼这一帧重新量，
           * 免得拿着旧卡宽误判「已就绪」而把新会话的载入占位直接放出来。 */
          NATIVE.cardRect = null
          NATIVE.dockRect = null
          ensureChatWindowStyle()
          try { root.setAttribute(CHAT_WINDOW_ATTR, '') } catch (error) { /* 忽略 */ }
          /* 重钉换节点时把 lost 标记带过去：侧栏正折叠着切会话，新面板也得藏，
           * 否则 setSidebarLost 见「已 lost」早退、新节点漏标记 → 折叠期露出聊天窗。 */
          try {
            if (NATIVE.sidebarLost) root.setAttribute(SIDEBAR_LOST_ATTR, '')
            else root.removeAttribute(SIDEBAR_LOST_ATTR)
          } catch (error) { /* 忽略 */ }
          adoptIntoSidebar(root)
          paintNative()
          /* 切会话重钉：几何追帧把槽高落定；正文直接复用 dsh 原生渲染（不隐藏）。 */
          settleComposerGeometry()
          nativeNotify()
          return
        }
        /* 同节点切会话：React 保留面板根、只换正文。节点没换 ⇒ 不走重钉分支；
         * 正文直接复用 dsh 原生渲染，几何不变（列宽恒定）。
         * 停留在当前节点一整拍 ⇒ 上一拍的「换下者」不再构成来回威胁，清掉断环记忆，
         * 免得用户合法地切回上一会话时被 prevPinEl 误挡。 */
        NATIVE.prevPinEl = null
        /* class 变化（侧栏折叠 / 展开）也触发几何重算：折叠→藏、展开→自愈。 */
        applyComposerGeometry()
        if (NATIVE.el.getAttribute('style') !== NATIVE.painted) paintNative()
      })
      NATIVE.observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
    }
    if (!NATIVE.watchingSize) {
      NATIVE.watchingSize = true
      NATIVE.onResize = function () { settleNativeRect() }
      window.addEventListener('resize', NATIVE.onResize)
    }
    /* 开在这儿就把画出来的停泊位落盘（刷新后回得到这一帧）。 */
    rememberDockRect()
    nativeNotify()
    return true
  }

  function nativeClose() {
    /* 固定存在：关 = no-op，副窗永远内嵌侧栏（旧「收起→召回按钮」语义退役，见 PERMANENT 注释）。
     * 旧实现（stowed 标记 + 观察器/resize 释放）在常驻态整段不可达，已删：
     * 观察器 / resize 监听的释放归 unmountDock（唯一活的卸载路径）；召回按钮 RestoreChip
     * 仍由 stowed && !open 画出（测试手工置 stowed 验证），restore() 走 nativeOpen。 */
  }

  /*
   * dsh 窗口变了就重画一次：dsh 窗口一缩，还停在原处的窗就有半块在屏幕外。
   *
   * 只重画，不改 `NATIVE.rect` —— 那个是用户最后摆的位置，窗口拉回去时它得原样还回来。
   */
  function settleNativeRect() {
    if (!NATIVE.open) return
    if (!NATIVE.rect) return
    /* window resize 是真布局变化：重画槽/面板（几何恒=侧栏列，无需采纳卡宽）。 */
    paintNative()
    nativeNotify()
  }

  function nativeToggle() {
    if (NATIVE.open) nativeClose()
    else nativeOpen()
  }

  /* 固定存在：装载即内嵌侧栏。会话节点可能还没挂载（刷新头几帧），重试到钉上为止；
   * 钉上后由 nativeOpen 的 MutationObserver 负责切会话/重挂载续钉，这里只管首开。 */
  var permanentBootTimer = 0
  function ensurePermanentDock() {
    if (!PERMANENT || NATIVE.open) return
    if (nativeOpen()) return
    if (permanentBootTimer || typeof window.setTimeout !== 'function') return
    var tries = 0
    function tick() {
      permanentBootTimer = 0
      if (!PERMANENT || NATIVE.open) return
      if (nativeOpen()) return
      tries += 1
      if (tries >= 40) return
      permanentBootTimer = window.setTimeout(tick, 250)
    }
    permanentBootTimer = window.setTimeout(tick, 250)
  }

  /* ── 与主区的契约：只听 stage、只发 dock，不碰账本 ──────────────────
   * 钉着会话的那扇主区窗只记 id（PINNED_SURFACE_ID，本包本地）；矩形真源是主区账本，
   * 主区通过 stage 事件把顶层面板的 id + 矩形送过来，本包不再反向写回（删了 rememberSurfaceSlot）。
   */
  var PINNED_SURFACE_ID = null
  /* 最近一次主区舞台快照：swap() 与装载时的 hello 都靠它重钉。 */
  var lastStage = null

  /* 副→主：把副窗此刻的状态广播出去（通用状态；主区只消费装载招呼 hello，
   * 收起后的召回按钮由本包 RestoreChip 自己画，不靠对方渲染）。 */
  function emitDock() {
    try {
      window.dispatchEvent(new CustomEvent('capyclaw:dock', { detail: {
        open: NATIVE.open,
        stowed: NATIVE.stowed === true && !NATIVE.open,
        visible: NATIVE.open && NATIVE.alive !== false && !!NATIVE.rect,
        rect: nativeFrameRect(),
        pinnedId: PINNED_SURFACE_ID
      } }))
    } catch (error) { /* 没有 CustomEvent 的环境（测试）忽略 */ }
  }

  /* 主→副：主区顶层面板变了。有舞台就钉副窗（用户主动收掉的 stowed 不自动叫回）；
   * 没舞台就把钉着的会话放回主区正常布局。幂等。
   * 已经开着时不重开、不挪位置：只有**舞台矩形真的变了**（主区那页被重新摆过）才让高度
   * 跟着走（nativeMoveTo 只收高度，停泊位照旧锁在输入框正上方）。swap 重发同一份舞台时
   * 矩形没变 ⇒ 一下都不动，用户刚用 setRect 摆的高度偏好不会被抹掉。 */
  function applyStage(stage) {
    var prev = lastStage
    lastStage = stage || null
    if (!stage || !stage.topId) { releaseChatIfOrphaned(); return }
    PINNED_SURFACE_ID = String(stage.topId)
    if (NATIVE.stowed) return
    var target = finiteRect(stage.rect) || defaultRect()
    if (NATIVE.open) {
      var changed = !prev || !sameRect(finiteRect(prev.rect), target)
      if (changed) nativeMoveTo(target)
      return
    }
    nativeOpen(target)
    nativeMoveTo(target)
  }

  /* 舞台没了（主区一扇窗都没有）：常驻态不放会话回主区，副窗留在侧栏 ⇒ no-op。
   * 旧实现（清 PINNED + nativeClose + stowed 复位）在 PERMANENT 下整段不可达，已删。 */
  function releaseChatIfOrphaned() {
  }

  /* 单形态的「确保」动作（对外仍叫 swap，兼容旧调用方）：按最近一次舞台重钉。幂等。 */
  function ensureMainForm() {
    if (!lastStage || !lastStage.topId) return false
    applyStage(lastStage)
    return true
  }

  /* 副窗几何的单一真源落盘：记的是**此刻真正画出来的那块**（停泊位），不是递进来的
   * 自由矩形偏好。开 / 挪 / 落定 / 显式 setRect 都走它，刷新后 readRect 拿回的就是上一帧
   * 屏幕上的样子。只写本包自己的 NATIVE_KEY —— 主区账本一个字都不碰（几何各归其主）。 */
  function rememberDockRect() {
    /* 几何恒由侧栏列推出（全出血），没有宽底座瞬态，画出来的即可落盘。 */
    var painted = nativeFrameRect()
    if (!painted) return
    try { window.localStorage.setItem(NATIVE_KEY, JSON.stringify(painted)) } catch (error) { /* 忽略 */ }
  }

  /* 提交副窗矩形：只有高度是用户偏好，画出来的由 paintNative 从输入框推。
   * 落盘的是画出来的停泊位（rememberDockRect），不再写主区账本。 */
  function setRect(next) {
    var fitted = clampToViewport(next) || next
    NATIVE.rect = fitted
    paintNative()
    rememberDockRect()
    nativeNotify()
  }

  /* 副窗收起后的召回按钮：浮标清单删掉之后，「把会话叫回副窗」的 UI 入口归本包自己。
   * stowed（用户主动关掉、且当时主区有舞台）时画一枚小 pill 在右下角旧浮标的位置，
   * 点一下走 nativeChat.restore()。配色用 CSS 变量跟随宿主主题，不写死色值
   * （会话面板同款教训：写死底色会在另一套主题下变成黑底黑字）。 */
  function RestoreChip() {
    return e('button', {
      'data-capyclaw-chat-restore': true,
      type: 'button',
      title: '把对话窗口叫回副窗',
      'aria-label': '把对话窗口叫回副窗',
      onClick: function () { nativeChat.restore() },
      style: {
        position: 'fixed',
        right: '20px',
        bottom: '58px',
        zIndex: WINDOW_KIT.Z.overlayButton,
        pointerEvents: 'auto',
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        padding: '8px 14px',
        borderRadius: '999px',
        border: '1px solid var(--dsh-border, rgba(127,127,127,0.35))',
        background: 'var(--dsh-bg-elevated, var(--dsh-bg, #ffffff))',
        color: 'var(--dsh-text, inherit)',
        fontSize: '12px',
        lineHeight: 1,
        cursor: 'pointer',
        boxShadow: '0 6px 18px rgba(0,0,0,0.18)',
      },
    }, '💬 会话')
  }

  function NativeLayer() {
    var pair = React.useState(0)
    var tick = pair[0]; var bump = pair[1]
    React.useEffect(function () {
      return nativeSubscribe(function () { bump(function (n) { return n + 1 }) })
    }, [])
    /* 收起态优先于开窗判据：stowed 时没有 open/rect 也要画召回按钮（本包自己的 UI 入口）。 */
    if (NATIVE.stowed === true && !NATIVE.open) return e(RestoreChip, null)
    /* 外壳内嵌无框（flush：无描边 / 无阴影 / 无圆角），这里只管内容与几何。 */
    if (!NATIVE.open || !NATIVE.rect) return null
    /* 会话视图被卸掉了（点了侧栏的「插件」「自动化任务」）：浮窗里已经没内容可显示，
     * 硬留着就是一块空壳压在插件页上。跟着会话一起消失，回到会话时再出来。 */
    if (NATIVE.alive === false) return null
    /* 侧栏折叠成窄轨：座位 / 面板 / 壳全藏（CSS 也藏，这里连壳的 React 节点都不画）。 */
    if (NATIVE.sidebarLost) return null
    /* 画的是「夹进视口」那份；记着的那份不动 —— 窗口拉回原尺寸时它才回得到原位。 */
    /* 壳没有任何理由对几何有独立意见：面板在哪儿，壳就包在哪儿（见 nativeFrameRect）。 */
    var rect = nativeFrameRect()

    /* 窗口本身就是 dsh 那份会话面板；外壳还是统一那枚 WindowFrame，但副窗走 flush 内嵌档：
     * 无描边 / 无阴影 / 无圆角，面板底色取侧栏自己的底色（paintNative/sidebarBackdrop），
     * 看起来就是侧栏本体里的一段，而不是一扇浮窗。位置由 nativeDockRect 从侧栏列推出来
     * （全出血同宽、底边贴输入框顶边），不拖、不缩放、没有把手。
     * 关闭 / 恢复走 API（__CAPYCLAW_NATIVE_CHAT__）与本包自己的召回按钮（RestoreChip）。 */
    var Frame = WindowFrame
    return e(Frame, {
      variant: 'native',
      flush: true,
      embedded: true,
      rect: rect,
      title: '会话',
      z: 'auto',
    })
  }

  /* 窗口外壳（flush 内嵌档：无描边 / 阴影 / 圆角）就是上面那份 `WindowFrame`：
   * 本包现在只有会话副窗这一扇走它；表面窗一律嵌主区，不再画浮窗壳。 */

  function NativePortal() {
    var host = React.useState(0)
    host[1]
    if (!ReactDOM || typeof ReactDOM.createPortal !== 'function') return e(NativeLayer, null)
    /* 真·同层：壳挂进侧栏槽（与面板同一图层）；侧栏不在时退回 body（lost 闸会藏）。 */
    var target = null
    try { target = dockSlot() } catch (error) { target = null }
    return ReactDOM.createPortal(e(NativeLayer, null), target || document.body)
  }

  /* 会话浮窗对外的入口：内容与键名跟以前 `__CAPYCLAW_NATIVE_CHAT__` 一字不差，
   * 只是现在定义在本文件里 —— 主区舞台在 @capyclaw/portal-hud，两包靠 capyclaw:dock
   * 事件协调（本包广播 stowed，召回按钮由本包自己画，不依赖对方的清单）。 */
  var nativeChat = {
    open: nativeOpen,
    close: nativeClose,
    toggle: nativeToggle,
    isOpen: function () { return NATIVE.open },
    swap: ensureMainForm,
    /* 收拾上一次装载留下的钉子（换代码 / 热更只换脚本不换 DOM 时，DOM 会一直歪着）。
     * 界面看着不对、又不想整页刷新时，控制台里 `__CAPYCLAW_NATIVE_CHAT__.heal()`。 */
    heal: healStalePin,
    /* 现场诊断用：输入框到底被谁改成了什么样。用户报「改了没生效」时先看这个，
     * 不用猜是代码没加载、规则没匹配、还是内联被谁清了。 */
    diagnostics: function () {
      var pane = NATIVE.el
      var seat = composerSeat(pane)
      var rule = typeof document !== 'undefined' && typeof document.getElementById === 'function'
        ? document.getElementById(CHAT_WINDOW_STYLE_ID)
        : null
      var paneBox = pane && typeof pane.getBoundingClientRect === 'function' ? pane.getBoundingClientRect() : null
      var seatBox = seat && typeof seat.getBoundingClientRect === 'function' ? seat.getBoundingClientRect() : null
      return {
        open: NATIVE.open,
        pinned: !!(NATIVE.el && (!document.contains || document.contains(NATIVE.el))),
        home: NATIVE.home,
        box: paneBox ? { x: Math.round(paneBox.left), y: Math.round(paneBox.top), w: Math.round(paneBox.width), h: Math.round(paneBox.height) } : null,
        seatBox: seatBox ? { x: Math.round(seatBox.left), y: Math.round(seatBox.top), w: Math.round(seatBox.width), h: Math.round(seatBox.height) } : null,
        seatPosition: seat && seat.style ? seat.style.position : null,
        /* 停泊位：副窗该在哪儿（现推的）、记着的那份偏好、上一次真正画到 DOM 上的那份。
         * 「它怎么没贴在输入框上面」先看这三个数对不对得上。 */
        dock: nativeDockRect(NATIVE.rect && NATIVE.rect.h),
        preference: NATIVE.rect,
        paintedRect: NATIVE.paintRect,
        /* 壳子要画的那块。**它必须等于 paintedRect** —— 不相等就是「壳比面板宽」，用户看到的
         * 就是两边各一条透明空带（透明壳，背后内容直接透出来）。 */
        frameRect: nativeFrameRect(),
        cardRect: NATIVE.cardRect,
        /* 「两条空框还在」时看这两个数：textGap 是正文列左边到面板左边的实际像素
         * （副窗态该等于 DOCK_TEXT_INSET，现值 0）；textPatched 说明到底有没有找到正文列。 */
        textGap: NATIVE.textCol && NATIVE.el ? textLeftGap(NATIVE.textCol, NATIVE.el) : null,
        textPatched: !!(NATIVE.textBox && NATIVE.textCol),
        /* 侧栏几何真源：列矩形 + 底行顶边；sidebarLost=折叠隐藏标记；spaceP=列表预留 padding。 */
        sidebar: (function () {
          var sb = typeof WINDOW_KIT.sidebarPanel === 'function' ? WINDOW_KIT.sidebarPanel() : null
          if (!sb) return null
          return { col: { left: Math.round(sb.rect.left), top: Math.round(sb.rect.top), width: Math.round(sb.rect.width), height: Math.round(sb.rect.height) }, footTop: Math.round(sb.footRect.top) }
        })(),
        sidebarLost: NATIVE.sidebarLost,
        spaceP: NATIVE.spaceP,
        rule: rule ? rule.textContent : null
      }
    },
    /* 报出去的是「屏幕上现在这个矩形」（夹过视口的），对面包照它摆另一扇窗才不会又摆到屏外。
     * 停泊态直接给画出来的那份：现算一次可能正好量不到输入框，报出去的会是另一块。 */
    rect: function () {
      var now = nativeFrameRect()
      return now ? { x: now.x, y: now.y, w: now.w, h: now.h } : null
    },
    /* 会话被钉走之前占的那块地方（换回来时用它回原位）。 */
    homeRect: function () { return NATIVE.home || null },
    /* 副窗现在是不是真的画在屏幕上：会话视图被卸掉（点「插件」）时它是 false，
     * 换回会话时又会自己好起来。别的入口拿它判断「该不该把它一起藏掉」。 */
    visible: function () { return NATIVE.open && NATIVE.alive !== false && !!NATIVE.rect },
    /* 会话被收起（本包右下角召回按钮）了没有：主区形态下关掉小窗就是这种状态 ——
     * 聊天区那页继续满屏，会话只剩一枚召回按钮可点。 */
    stowed: function () { return NATIVE.stowed === true && !NATIVE.open },
    /* 把会话叫回副窗：回到上次摆的那个矩形（夹过视口），并通知所有看客。 */
    restore: function () {
      if (NATIVE.open) return true
      var opened = nativeOpen()
      NATIVE.stowed = false
      /* 叫回来就让它真的看得见：把焦点送进输入框（面板常显，不再靠焦点展开）。 */
      if (opened && NATIVE.el && typeof NATIVE.el.querySelector === 'function') {
        var input = NATIVE.el.querySelector('[data-composer-input]')
        if (input && typeof input.focus === 'function') { try { input.focus() } catch (error) { /* 忽略 */ } }
      }
      nativeNotify()
      return opened
    }
  }

  /* 装填时拿到、卸载时要还回去的三样东西（账本管不到的语义收尾）。 */
  var overlayDisposer = null
  var unsubscribeDock = null

  /*
   * 装填：把会话面板钉进侧栏底部。全部页面改动都登记在 `page`（window-kit 的账本）上，
   * 卸载时倒序回滚 —— 见 @capyclaw/window-kit README「页面改动契约」。
   */
  function mountDock(ctx) {
    /* 上一次装载可能留下钉子（模块状态重置、DOM 不会）：先收拾。 */
    try { healStalePin() } catch (error) { /* 收拾不了也不能拖垮 boot */ }
    overlayDisposer = WINDOW_KIT.mountOverlay(ctx, SLOT, [
      { spec: { name: SLOT, id: 'capyclaw-chat-dock', order: 93 }, render: NativePortal },
    ])
    /* 每次 nativeNotify 都把副窗状态广播出去（通用状态；主区只消费 hello）。 */
    var off = nativeSubscribe(emitDock)
    unsubscribeDock = typeof off === 'function' ? off : null
    /* 固定存在：装载即内嵌侧栏（会话节点没挂载就重试到钉上）。 */
    try { ensurePermanentDock() } catch (error) { /* 忽略 */ }
    /* peek 已退役：只清理旧版可能残留的 document 监听（热更兼容），不再装新监听。 */
    try { removeLegacyPeekListeners() } catch (error) { /* 忽略 */ }
    /* 听主区舞台：顶层面板一变就钉/放副窗。 */
    function onStage(ev) { applyStage(ev && ev.detail) }
    if (PAGE) PAGE.on(window, 'capyclaw:stage', onStage)
    else { try { window.addEventListener('capyclaw:stage', onStage) } catch (error) { /* 忽略 */ } }
    /* 装载序两可：本包可能晚于主区。发一声 hello，主区听到会重发当前舞台。 */
    try { window.dispatchEvent(new CustomEvent('capyclaw:dock', { detail: { hello: true } })) } catch (error) { /* 忽略 */ }
    /* 对外全局名照旧（外部探针只查 typeof / 调 API），卸载时账本按身份归还。 */
    if (PAGE) {
      PAGE.global('__CAPYCLAW_WINDOW_FRAME__', WindowFrame)
      PAGE.global('__CAPYCLAW_WINDOW_KIT__', WINDOW_KIT)
      PAGE.global('__CAPYCLAW_NATIVE_CHAT__', nativeChat)
    } else {
      window.__CAPYCLAW_WINDOW_FRAME__ = WindowFrame
      window.__CAPYCLAW_WINDOW_KIT__ = WINDOW_KIT
      window.__CAPYCLAW_NATIVE_CHAT__ = nativeChat
    }
    return onStage
  }

  /*
   * 卸载：把装填时对页面做过的每一件事收回去。停用客户端插件时宿主会走这条路 ——
   * 不需要重启、不需要刷新，界面必须回到 apply 之前的样子。
   *
   * 以前做不到的原因：apply 只挂不收，插件被摘掉后 <style>、侧栏列 position、
   * 三个 window 全局、舞台监听都留在页面上，只有刷新才复位。差别不在 DSH
   * （plugin_manager 对两边都回 `application: "applied"`），在这一份对称的拆卸。
   */
  function unmountDock(onStage) {
    /* 先按语义收尾：面板搬回原父、侧栏预留放开（releasePin 只管钉子本身）。 */
    try { releasePin() } catch (error) { /* 收尾失败也要继续把账结了 */ }
    /* 观察器与 resize 监听不在 releasePin 里：常驻态 nativeClose 短路，唯一的活释放点就是这里。
     * 不摘的话，卸载后 MO 仍盯着 document.body（每次 DOM 变动都白跑回调）、resize 监听仍在，
     * 热更时旧实例的闭包永远留在页面上。watching / watchingSize 一并复位，重挂载才重建。 */
    if (NATIVE.observer) {
      try { NATIVE.observer.disconnect() } catch (error) { /* 忽略 */ }
      NATIVE.observer = null
      NATIVE.watching = false
    }
    if (NATIVE.watchingSize) {
      try { window.removeEventListener('resize', NATIVE.onResize) } catch (error) { /* 忽略 */ }
      NATIVE.watchingSize = false
      NATIVE.onResize = null
    }
    if (typeof overlayDisposer === 'function') {
      try { overlayDisposer() } catch (error) { /* 忽略 */ }
    }
    overlayDisposer = null
    if (typeof unsubscribeDock === 'function') {
      try { unsubscribeDock() } catch (error) { /* 忽略 */ }
    }
    unsubscribeDock = null
    if (permanentBootTimer && typeof window.clearTimeout === 'function') {
      try { window.clearTimeout(permanentBootTimer) } catch (error) { /* 忽略 */ }
    }
    permanentBootTimer = 0
    if (NATIVE.hideTimer && typeof window.clearTimeout === 'function') {
      try { window.clearTimeout(NATIVE.hideTimer) } catch (error) { /* 忽略 */ }
    }
    NATIVE.hideTimer = 0
    NATIVE.open = false
    NATIVE.stowed = false
    NATIVE.alive = true
    NATIVE.rect = null
    NATIVE.cardRect = null
    NATIVE.dockRect = null
    /* 上一轮画过的矩形 / 换下的旧节点 / 主区原位也作废：prevPinEl 攥着脱挂节点不放就是内存滞留。 */
    NATIVE.paintRect = null
    NATIVE.prevPinEl = null
    NATIVE.home = null
    PINNED_SURFACE_ID = null
    lastStage = null
    /* 舞台监听：账本撤过一遍，这里再摘一次（无账本的旧路径、以及幂等重入）。 */
    if (onStage) { try { window.removeEventListener('capyclaw:stage', onStage) } catch (error) { /* 忽略 */ } }
    /* 没有账本时（老宿主 / 单测直接调 apply）自己把这几样收干净。 */
    if (!PAGE) {
      try { if (window.__CAPYCLAW_NATIVE_CHAT__ === nativeChat) delete window.__CAPYCLAW_NATIVE_CHAT__ } catch (error) { /* 忽略 */ }
      try { if (window.__CAPYCLAW_WINDOW_FRAME__ === WindowFrame) delete window.__CAPYCLAW_WINDOW_FRAME__ } catch (error) { /* 忽略 */ }
      try { if (window.__CAPYCLAW_WINDOW_KIT__ === WINDOW_KIT) delete window.__CAPYCLAW_WINDOW_KIT__ } catch (error) { /* 忽略 */ }
      try {
        var stale = typeof document.getElementById === 'function' ? document.getElementById(CHAT_WINDOW_STYLE_ID) : null
        if (stale && stale.parentElement === document.head) document.head.removeChild(stale)
      } catch (error) { /* 忽略 */ }
    }
    try { nativeNotify() } catch (error) { /* 忽略 */ }
  }

  module.exports = {
    name: 'chat-dock',
    inject: ['slots'],
    apply: function (ctx) {
      /* 底座不在：上面已经告警过，这里安静缺席（不炸 boot、不影响其它插件）。 */
      if (!WINDOW_KIT) return null
      /* 新主人：@capyclaw/caption-map 用包内分块做同一件事（更轻，纯前端搬迁）。
       * 它已经在场就整个让位，两个包同时启用时只有一个去搬面板。 */
      try {
        if (window.__CAPYCLAW_CHAT_DOCK_OWNER__) {
          console.info('[chat-dock] 聊天窗停靠已由 ' + window.__CAPYCLAW_CHAT_DOCK_OWNER__ + ' 接管，本包让位（可以停用本插件）。')
          return null
        }
      } catch (error) { /* 忽略 */ }
      /* 装填与拆卸成对登记：宿主停用插件 = 调这里的 disposer，页面就地复原。 */
      var book = WINDOW_KIT.effect(ctx, 'chat-dock: 侧栏内嵌', function (page) {
        PAGE = page
        var onStage = mountDock(ctx)
        return function () {
          try { unmountDock(onStage) } finally { if (PAGE === page) PAGE = null }
        }
      })
      return book
    },
    __internals: {
      WINDOW_KIT: WINDOW_KIT,
      WindowFrame: WindowFrame,
      NATIVE: NATIVE,
      NATIVE_KEY: NATIVE_KEY,
      nativeChat: nativeChat,
      nativeOpen: nativeOpen,
      ensurePermanentDock: ensurePermanentDock,
      mountDock: mountDock,
      unmountDock: unmountDock,
      PERMANENT: PERMANENT,
      dockSlot: dockSlot,
      adoptIntoSidebar: adoptIntoSidebar,
      returnFromSidebar: returnFromSidebar,
      detachFromSidebar: detachFromSidebar,
      DOCK_SLOT_ATTR: DOCK_SLOT_ATTR,
      nativeClose: nativeClose,
      nativePin: nativePin,
      nativeMoveTo: nativeMoveTo,
      nativeToggle: nativeToggle,
      nativeFrameRect: nativeFrameRect,
      nativePaintRect: nativePaintRect,
      nativeDockRect: nativeDockRect,
      paintNative: paintNative,
      nativeSubscribe: nativeSubscribe,
      healStalePin: healStalePin,
      ensureMainForm: ensureMainForm,
      setRect: setRect,
      NativeLayer: NativeLayer,
      NativePortal: NativePortal,
      RestoreChip: RestoreChip,
      viewportArea: viewportArea,
      clampToViewport: clampToViewport,
      defaultRect: defaultRect,
      readRect: readRect,
      /* 契约入口：测试直接灌舞台快照 / 收 dock 广播。 */
      applyStage: applyStage,
      releaseChatIfOrphaned: releaseChatIfOrphaned,
      emitDock: emitDock,
      pinnedId: function () { return PINNED_SURFACE_ID },
      lastStage: function () { return lastStage },
      /* peek 已退役：仅留 PEEK_ATTR（旧 DOM 清理）与 removeLegacyPeekListeners（热更兼容）。 */
      PEEK_ATTR: PEEK_ATTR,
      removeLegacyPeekListeners: removeLegacyPeekListeners,
      SIDEBAR_LOST_ATTR: SIDEBAR_LOST_ATTR,
      setSidebarLost: setSidebarLost,
      composerBox: composerBox,
      reserveSidebarSpace: reserveSidebarSpace,
      releaseSidebarSpace: releaseSidebarSpace,
    },
  }

  return module.exports
}})
