/**
 * surface-suite 浏览器半：让任何一种表面都能占「主窗」。
 *
 * 前提（用户澄清过的事实）：dsh 里没有主窗/副窗之分，**只有载体不同**——
 *   - 主窗 = 点进任意会话后看到的那块大区域；
 *   - 副窗 = 右下角按钮点开后的浮窗（portal-hud 在管）。
 * 所以这里不做「谁是主」的判定，只做一件事：把一个表面（会话页 / 工作台 / 文档）
 * 铺到主窗那块区域上，并且随时能撤掉。谁想占主窗，谁就调 promote(id)。
 *
 * 对外接口（同页其它插件、控制台都能用）：
 *   window.__CAPYCLAW_SURFACE_UI__.promote(id)   把表面铺到主窗
 *   window.__CAPYCLAW_SURFACE_UI__.demote()      撤掉，回到原来的会话视图
 *   window.__CAPYCLAW_SURFACE_UI__.current()     当前占主窗的表面 id
 *   window.__CAPYCLAW_SURFACE_UI__.swap()        主窗（会话）↔ 副窗（工作台浮窗）互换位置
 * 事件：`capyclaw:surface-changed`（detail: { mainId }），浮窗那边可以跟着联动。
 */

window.__ModuleLoader__.load({ id: '@capyclaw/surface-suite', factory: (require) => {
  var module = { exports: {} }; var exports = module.exports

  var React = require('react')
  var ReactDOM = (function () {
    try { return require('react-dom') } catch (error) { return null }
  })()
  var e = React.createElement

  var SLOT = 'shell.overlay'
  var API = '/capyclaw/surface/api'
  var STORE_KEY = 'capyclaw.surface.main.v1'

  var state = { mainId: '' }

  function readStored() {
    try {
      var raw = window.localStorage.getItem(STORE_KEY)
      if (!raw) return ''
      var parsed = JSON.parse(raw)
      return String((parsed && parsed.id) || '')
    } catch (error) { return '' }
  }

  function writeStored(id) {
    try {
      if (id) window.localStorage.setItem(STORE_KEY, JSON.stringify({ id: id, at: Date.now() }))
      else window.localStorage.removeItem(STORE_KEY)
    } catch (error) { /* 隐私模式下写不进去也不影响这一次 */ }
  }

  state.mainId = readStored()

  var listeners = []
  function notify() {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i]() } catch (error) { /* 单个订阅者出错不影响别人 */ }
    }
    try {
      window.dispatchEvent(new CustomEvent('capyclaw:surface-changed', { detail: { mainId: state.mainId } }))
    } catch (error) { /* 老浏览器没有 CustomEvent 就算了 */ }
  }

  function subscribe(fn) {
    listeners.push(fn)
    return function () {
      var index = listeners.indexOf(fn)
      if (index >= 0) listeners.splice(index, 1)
    }
  }

  function promote(id) {
    var next = String(id || '')
    if (next === state.mainId) return
    state.mainId = next
    writeStored(next)
    notify()
  }

  function demote() { promote('') }

  var catalog = { at: 0, rows: [] }

  function loadCatalog() {
    var now = Date.now()
    if (now - catalog.at < 3000) return Promise.resolve(catalog.rows)
    return fetch(API + '/list?refresh=1', { credentials: 'include' })
      .then(function (res) { return res.json() })
      .then(function (json) {
        catalog.at = Date.now()
        catalog.rows = (json && json.surfaces) || []
        return catalog.rows
      })
      .catch(function () { return catalog.rows })
  }

  function useMain() {
    var pair = React.useState(state.mainId)
    var mainId = pair[0]; var setMainId = pair[1]
    React.useEffect(function () {
      var off = subscribe(function () { setMainId(state.mainId) })
      return off
    }, [])
    return mainId
  }

  function useSurface(id) {
    var pair = React.useState(null)
    var surface = pair[0]; var setSurface = pair[1]
    React.useEffect(function () {
      if (!id) { setSurface(null); return undefined }
      var alive = true
      loadCatalog().then(function (rows) {
        if (!alive) return
        var found = null
        for (var i = 0; i < rows.length; i++) if (rows[i].id === id) found = rows[i]
        setSurface(found)
      })
      return function () { alive = false }
    }, [id])
    return surface
  }

  function frameTopClearance() {
    try {
      var value = window.getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-top-clearance')
      var number = parseFloat(value)
      if (Number.isFinite(number) && number > 0) return number + 'px'
    } catch (error) { /* 拿不到就用默认值 */ }
    return '44px'
  }

  function buttonStyle(extra) {
    return Object.assign({
      height: 26,
      padding: '0 10px',
      border: '1px solid rgba(255,255,255,0.16)',
      borderRadius: 6,
      background: 'rgba(255,255,255,0.06)',
      color: '#e6edf3',
      fontSize: 12,
      lineHeight: '24px',
      cursor: 'pointer'
    }, extra || {})
  }

  /** 主窗载体：一块铺在大区域上的画布，里面嵌表面自己的页面。 */
  var MainSheet = function MainSheet() {
    var mainId = useMain()
    var surface = useSurface(mainId)
    var frame = React.useState(0)
    var nonce = frame[0]; var setNonce = frame[1]
    /* 主窗 = 聊天区那块地方：量出来再贴上去，别整屏盖住侧栏（互换时用户要看见「换了个位置」）。 */
    var areaState = React.useState(null)
    var area = areaState[0]; var setArea = areaState[1]

    React.useEffect(function () {
      if (!mainId) return undefined
      function measure() {
        /* 会话已经钉成浮窗时，主区那块容器可能被摘空 —— 用它钉住之前量下的原位。 */
        var native = typeof window !== 'undefined' ? window.__CAPYCLAW_NATIVE_CHAT__ : null
        var home = native && typeof native.homeRect === 'function' ? native.homeRect() : null
        if (home && home.w > 160 && home.h > 120) { setArea(home); return }
        var host = document.querySelector('[class*="_mainPanel"]')
        if (!host || typeof host.getBoundingClientRect !== 'function') { setArea(null); return }
        var box = host.getBoundingClientRect()
        if (box.width < 160 || box.height < 120) { setArea(null); return }
        setArea({
          x: Math.round(box.left), y: Math.round(box.top),
          w: Math.round(box.width), h: Math.round(box.height)
        })
      }
      measure()
      window.addEventListener('resize', measure)
      return function () { window.removeEventListener('resize', measure) }
    }, [mainId])

    if (!mainId) return null

    var title = (surface && surface.label) || mainId
    var kind = (surface && surface.kind) || ''
    var route = (surface && surface.route) || ''
    var src = route ? route + (route.indexOf('?') >= 0 ? '&' : '?') + 'surface=main&n=' + nonce : ''

    return e('div', {
      style: area ? {
        position: 'fixed',
        top: area.y,
        left: area.x,
        width: area.w,
        height: area.h,
        zIndex: 1150,
        display: 'flex',
        flexDirection: 'column',
        background: '#0d1117',
        pointerEvents: 'auto'
      } : {
        position: 'fixed',
        top: frameTopClearance(),
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 1150,
        display: 'flex',
        flexDirection: 'column',
        background: '#0d1117',
        pointerEvents: 'auto'
      }
    },
      e('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          height: 38,
          padding: '0 12px',
          borderBottom: '1px solid rgba(255,255,255,0.1)',
          background: '#11161d',
          color: '#e6edf3',
          fontSize: 13,
          flex: '0 0 auto'
        }
      },
        e('span', { style: { opacity: 0.55, fontSize: 11 } }, '主窗'),
        e('strong', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '45vw' } }, title),
        kind ? e('span', {
          style: {
            fontSize: 11,
            padding: '1px 7px',
            borderRadius: 999,
            background: 'rgba(91,155,213,0.18)',
            color: '#8ab4f8'
          }
        }, kind) : null,
        e('span', { style: { flex: 1 } }),
        e('button', { style: buttonStyle(), onClick: function () { setNonce(nonce + 1) } }, '刷新'),
        e('button', {
          style: buttonStyle({ background: 'rgba(91,155,213,0.22)', borderColor: 'rgba(91,155,213,0.5)' }),
          title: '会话回聊天区，这一页换到浮窗（同一个位置来回换）',
          onClick: function () {
            /* 按钮只有一个功能：主窗 ↔ 副窗互换位置。换不成（没有会话可搬）就退回撤掉主窗。 */
            if (!swapCarriers()) demote()
          }
        }, '⇄ 互换')
      ),
      route
        ? e('iframe', {
            src: src,
            title: title,
            style: { flex: 1, width: '100%', border: 0, background: '#ffffff' }
          })
        : e('div', { style: { padding: 24, color: '#8b949e', fontSize: 13 } }, '这个表面还没有可打开的地址：' + mainId)
    )
  }

  /* ── 原生会话进浮窗 ─────────────────────────────────────────────
   * 这里不做「另造一个聊天页」，而是把 dsh 自己的会话窗口（标题行、对话/轨迹/上下文三个页签、
   * 消息流、输入框、模型选择）整块搬到浮窗的位置上 —— 里面那部分是原样的 React 节点，
   * 所以外观、交互、主题都跟主窗完全一致。
   *
   * 做法：那棵 DOM 仍然留在 React 树里（移动 DOM 会让合成事件失效），
   * 只把它的定位改成 position:fixed，钉在浮窗的矩形上；窗口标题条、拖拽、缩放手柄由浮层画。
   * 关掉时把原来的 style 还原。
   *
   * 重要：**不要给会话面板刷背景色**。它自己带着当前主题的底色（浅色=白、深色=深），
   * 之前写死 #161b22 会让浅色主题下的深色文字变成「黑底黑字」，整块看起来是坏的。
   *
   * 锚点：`[data-conversation-content]` 是会话正文（含滚动区与输入框），
   * 它的父节点就是「标题 + 三个页签 + 正文」这一整块 —— 也就是截图里要搬的那一区。
   */

  var NATIVE = { open: false, rect: null, home: null, el: null, saved: '', surface: '', watching: false, chrome: false, dragging: false }
  /* 不给窗口加任何自己的标题条：会话面板就是窗口本身（完全等同 dsh 主窗里那份），
   * 拖动/关闭手柄只在指针贴到窗口上沿时浮出来。 */
  var NATIVE_REVEAL = 18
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

  function findConversationRoot() {
    var body = document.querySelector('[data-conversation-content]')
    if (!body) return null
    return body.parentElement || body
  }

  /* 取会话面板所处位置的底色：面板自己通常有主题底色（浅色白/深色深），
   * 拿不到就沿祖先链找第一个不透明的背景，再退回 body。窗口外壳用它来打底。 */
  function nativeSurfaceColor(el) {
    var node = el
    while (node && node !== document.documentElement) {
      var bg = window.getComputedStyle(node).backgroundColor
      if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') return bg
      node = node.parentElement
    }
    return window.getComputedStyle(document.body).backgroundColor || '#ffffff'
  }

  function paintNative() {
    var el = NATIVE.el
    if (!el || !NATIVE.rect) return
    var rect = NATIVE.rect
    el.style.setProperty('position', 'fixed', 'important')
    el.style.setProperty('left', rect.x + 'px', 'important')
    el.style.setProperty('top', rect.y + 'px', 'important')
    el.style.setProperty('width', rect.w + 'px', 'important')
    el.style.setProperty('height', Math.max(180, rect.h) + 'px', 'important')
    el.style.setProperty('margin', '0', 'important')
    /* 1151：压住主窗画布（1150），否则互换后会话浮窗会被工作台那一整块盖住；
     * 外壳本身在 1152，胶囊 1153 —— 面板在壳里，壳的按钮才点得到。 */
    el.style.setProperty('z-index', '1151', 'important')
    el.style.setProperty('border-radius', '10px', 'important')
    el.style.setProperty('overflow', 'hidden', 'important')
    el.style.setProperty('box-shadow', 'none', 'important')
    /* 不设 background：面板自带主题底色，盖掉它就会出现黑底黑字 */
    el.style.removeProperty('background')
    NATIVE.painted = el.getAttribute('style') || ''
  }

  function nativeOpen(rectOverride) {
    if (NATIVE.open) return true
    var el = findConversationRoot()
    if (!el) return false
    NATIVE.el = el
    NATIVE.saved = el.getAttribute('style') || ''
    NATIVE.surface = nativeSurfaceColor(el)
    /* 互换位置时由调用方指定落点（副窗现在那块地方），否则用记着的/默认的。 */
    NATIVE.rect = (rectOverride && Number.isFinite(rectOverride.x) && Number.isFinite(rectOverride.w))
      ? { x: rectOverride.x, y: rectOverride.y, w: rectOverride.w, h: rectOverride.h }
      : (readRect() || defaultRect())
    /* 会话原来占的那块地方：它一旦 position:fixed 就被摘出文档流，主区可能塌成 0；
     * 互换后要把工作台铺回这块地方，所以钉住之前先量一次。 */
    if (!NATIVE.home) {
      try {
        var host = document.querySelector('[class*="_mainPanel"]')
        var box = (host || el).getBoundingClientRect()
        if (box && box.width > 160 && box.height > 120) {
          NATIVE.home = { x: Math.round(box.left), y: Math.round(box.top), w: Math.round(box.width), h: Math.round(box.height) }
        }
      } catch (error) { NATIVE.home = null }
    }
    NATIVE.open = true
    NATIVE.chrome = false
    paintNative()
    if (!NATIVE.watching && typeof MutationObserver === 'function') {
      NATIVE.watching = true
      NATIVE.observer = new MutationObserver(function () {
        if (!NATIVE.open) return
        var live = document.querySelector('[data-conversation-content]')
        if (!live) return
        var root = live.parentElement || live
        if (root !== NATIVE.el) {
          /* 会话重挂载过：把这个新节点接着钉住 */
          NATIVE.el = root
          NATIVE.saved = root.getAttribute('style') || ''
          NATIVE.surface = nativeSurfaceColor(root)
          NATIVE.rect = NATIVE.rect || defaultRect()
          paintNative()
          nativeNotify()
          return
        }
        if (NATIVE.el.getAttribute('style') !== NATIVE.painted) paintNative()
      })
      NATIVE.observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] })
    }
    nativeNotify()
    return true
  }

  function nativeClose() {
    if (!NATIVE.open) return
    var el = NATIVE.el
    NATIVE.open = false
    NATIVE.chrome = false
    if (el) {
      if (NATIVE.saved) el.setAttribute('style', NATIVE.saved)
      else el.removeAttribute('style')
    }
    NATIVE.el = null
    NATIVE.saved = ''
    NATIVE.surface = ''
    if (NATIVE.observer) { NATIVE.observer.disconnect(); NATIVE.watching = false }
    nativeNotify()
  }

  function nativeToggle() {
    if (NATIVE.open) nativeClose()
    else nativeOpen()
  }

  /*
   * 主窗 ↔ 副窗互换位置（用户要的那个按钮，就这一个功能）：
   *   主窗 = 聊天区里那份会话面板；副窗 = 工作台（ppt-suite 之类）的浮窗。
   * 互换 = 会话搬到浮窗那块矩形上，工作台搬到聊天区；再按一次换回来，位置也跟着换。
   *
   * 谁在浮窗、矩形是多少，只有 portal-hud 知道（它管窗口层），所以这里向它要
   * `current()`，并通过它的 `open({rect})` / `close(id)` 搬动那扇副窗。
   */
  function swapCarriers() {
    var hud = typeof window !== 'undefined' ? window.__CAPYCLAW_PORTAL_HUD__ : null
    var sub = hud && typeof hud.current === 'function' ? hud.current() : null

    if (NATIVE.open) {
      /* 会话在浮窗：会话回聊天区；原本占着聊天区的那扇表面落到会话腾出的位置上。 */
      var back = state.mainId ? String(state.mainId) : ''
      var here = NATIVE.rect ? { x: NATIVE.rect.x, y: NATIVE.rect.y, w: NATIVE.rect.w, h: NATIVE.rect.h } : null
      demote()
      nativeClose()
      if (back && here && hud && typeof hud.open === 'function') {
        hud.open({ id: back, rect: here })
      }
      return true
    }

    /* 会话在聊天区：先把它钉到副窗那块矩形上，再把副窗的内容提到聊天区。 */
    var target = (sub && sub.rect) ? sub.rect : (readRect() || defaultRect())
    if (!nativeOpen(target)) return false
    if (sub && sub.id) {
      if (typeof hud.close === 'function') hud.close(String(sub.id))
      promote(String(sub.id))
    }
    return true
  }

  function setRect(next) {
    NATIVE.rect = next
    try { window.localStorage.setItem(NATIVE_KEY, JSON.stringify(next)) } catch (error) { /* 忽略 */ }
    paintNative()
    nativeNotify()
  }

  function NativeLayer() {
    var pair = React.useState(0)
    var tick = pair[0]; var bump = pair[1]
    React.useEffect(function () {
      return nativeSubscribe(function () { bump(function (n) { return n + 1 }) })
    }, [])
    /* 手柄的浮出/隐藏由统一的窗口外壳负责（见 WindowFrame），这里只管内容与几何。 */
    if (!NATIVE.open || !NATIVE.rect) return null
    var rect = NATIVE.rect

    /* 窗口本身就是 dsh 那份会话面板；拖动/缩放/互换/关闭全部由统一外壳提供。 */
    return e(WindowFrame, {
      variant: 'native',
      rect: rect,
      title: '会话',
      surfaceColor: NATIVE.surface,
      z: 1152,
      resizeRect: function (start, dx, dy) { return frameResize(start, dx, dy) },
      onCommit: setRect,
      actions: [
        { key: 'swap', label: '⇄ 互换', title: '和主窗（聊天区里的工作台）互换位置', onClick: swapCarriers }
      ],
      onClose: nativeClose
    },
      /* 会话搬走后主区会空着，给一个能点回来的落点，别让用户以为界面坏了 */
      hintTile(rect)
    )
  }

  function actionStyle(extra) {
    return Object.assign({
      cursor: 'pointer',
      padding: '2px 8px',
      borderRadius: 6,
      fontSize: 12,
      color: 'inherit',
      border: '1px solid rgba(127,127,127,0.35)',
      background: 'rgba(127,127,127,0.08)'
    }, extra || {})
  }

  /* ── 统一的窗口外壳（原生浮窗与 iframe 子窗共用这一份） ─────────────
   * 用户的原话：「他和子窗口 副窗口 应该用一样的实现」。所以窗口长什么样，不再由每个
   * 插件各画一套标题栏决定，只剩这一份：
   *   - 一圈极淡的描边 + 投影 + 圆角，让内容看得出是浮起来的窗口；
   *   - 平时没有标题栏，指针贴到窗口上沿才浮出胶囊（⠿ 拖动 / 回主窗 / 收起 / 关闭）；
   *   - 右下角一个缩放手柄。
   * 两种载体只差内容：
   *   variant 'native' —— 内容在下面那层 DOM 里（dsh 自己的会话面板），外壳透明、不吃指针；
   *   variant 'frame'  —— 内容就是 children（iframe 工作台），外壳是实心容器。
   * portal-hud 的子窗也走这里（`window.__CAPYCLAW_WINDOW_FRAME__`），于是「会话浮窗」和
   * 「工作台浮窗」从手感、描边到拖拽/回主窗都是同一套。
   */
  function frameMove(start, dx, dy) {
    return {
      x: Math.max(-start.w + 160, Math.min(window.innerWidth - 120, start.x + dx)),
      y: Math.max(0, Math.min(window.innerHeight - 80, start.y + dy)),
      w: start.w,
      h: start.h
    }
  }

  function frameResize(start, dx, dy) {
    return {
      x: start.x,
      y: start.y,
      w: Math.max(360, start.w + dx),
      h: Math.max(280, start.h + dy)
    }
  }

  function actionButton(spec) {
    if (!spec) return null
    return e('span', {
      key: spec.key || spec.label,
      role: 'button',
      title: spec.title || spec.label,
      'data-window-action': spec.key || '',
      onClick: spec.onClick,
      onPointerDown: function (event) { event.stopPropagation() },
      style: actionStyle(spec.danger ? { color: 'var(--dsw-alias-state-error-primary)' } : null)
    }, spec.label)
  }

  function WindowFrame(props) {
    var box = props.rect || { x: 0, y: 0, w: 480, h: 320 }
    var liveValue = React.useState(null)
    var live = liveValue[0]
    var setLive = liveValue[1]
    var liveRef = React.useRef(null)
    var cancelRef = React.useRef(function () {})
    var hotValue = React.useState(0)
    var bumpHot = hotValue[1]
    var hotRef = React.useRef(false)
    var dragValue = React.useState(false)
    var dragging = dragValue[0]
    var setDragging = dragValue[1]

    React.useEffect(function () { return function () { cancelRef.current() } }, [])

    var rect = live || box
    var maximized = !!props.maximized
    var folded = !!props.folded
    var radius = props.radius == null ? 10 : props.radius
    var z = props.z || 1147

    /* 拖动/缩放：指针在哪一层按下由外壳决定，矩形怎么夹由调用方给（原生浮窗与
     * portal-hud 的规则不一样：前者按视口夹，后者还要让出顶栏拖拽条）。 */
    function begin(event, mode) {
      if (event.button !== 0 || maximized) return
      event.preventDefault()
      event.stopPropagation()
      if (typeof props.onFocus === 'function') props.onFocus()
      cancelRef.current()
      var view = event.currentTarget.ownerDocument && event.currentTarget.ownerDocument.defaultView
      if (!view) return
      var pointerId = event.pointerId
      var originX = event.clientX
      var originY = event.clientY
      var start = { x: box.x, y: box.y, w: box.w, h: box.h }
      var element = event.currentTarget
      setDragging(true)
      try { element.setPointerCapture(pointerId) } catch (error) { /* 忽略 */ }
      function move(ev) {
        if (ev.pointerId !== pointerId) return
        var dx = ev.clientX - originX
        var dy = ev.clientY - originY
        var next = mode === 'move'
          ? (props.moveRect || frameMove)(start, dx, dy)
          : (props.resizeRect || frameResize)(start, dx, dy)
        liveRef.current = next
        setLive(next)
      }
      function finish(ev) {
        if (ev.pointerId !== pointerId) return
        cleanup()
        setDragging(false)
        var final = liveRef.current
        liveRef.current = null
        setLive(null)
        if (final && typeof props.onCommit === 'function') props.onCommit(final)
      }
      function cleanup() {
        view.removeEventListener('pointermove', move)
        view.removeEventListener('pointerup', finish)
        view.removeEventListener('pointercancel', finish)
        cancelRef.current = function () {}
        try { element.releasePointerCapture(pointerId) } catch (error) { /* 忽略 */ }
      }
      cancelRef.current = cleanup
      view.addEventListener('pointermove', move)
      view.addEventListener('pointerup', finish)
      view.addEventListener('pointercancel', finish)
    }

    React.useEffect(function () {
      function onMove(event) {
        if (dragging) return
        var near = !maximized && event.clientY >= rect.y - 26 && event.clientY <= rect.y + 16 &&
          event.clientX >= rect.x - 8 && event.clientX <= rect.x + rect.w + 8
        var onPill = !!(event.target && event.target.closest && event.target.closest('[data-capyclaw-window-chrome]'))
        var next = near || onPill
        if (next !== hotRef.current) {
          hotRef.current = next
          bumpHot(function (n) { return n + 1 })
        }
      }
      window.addEventListener('pointermove', onMove)
      return function () { window.removeEventListener('pointermove', onMove) }
    }, [dragging, rect.x, rect.y, rect.w, rect.h, maximized])

    var actions = []
    if (Array.isArray(props.actions)) {
      for (var index = 0; index < props.actions.length; index += 1) {
        actions.push(actionButton(props.actions[index]))
      }
    }
    if (typeof props.onClose === 'function') {
      actions.push(actionButton({ key: 'close', label: '✕', title: '关闭', onClick: props.onClose, danger: props.dangerClose !== false }))
    }

    var pill = (hotRef.current || props.pinned) ? e('div', {
      'data-capyclaw-window-chrome': '1',
      onPointerDown: function (event) { begin(event, 'move') },
      style: {
        position: 'absolute',
        left: '50%',
        top: -13,
        transform: 'translateX(-50%)',
        height: 26,
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '0 8px',
        borderRadius: 13,
        border: '1px solid rgba(127,127,127,0.35)',
        background: props.surfaceColor || 'rgba(22,24,28,0.94)',
        boxShadow: '0 6px 18px rgba(0,0,0,0.25)',
        color: props.surfaceTextColor || 'inherit',
        fontSize: 12,
        cursor: maximized ? 'default' : 'move',
        pointerEvents: 'auto',
        userSelect: 'none',
        whiteSpace: 'nowrap',
        zIndex: z + 1
      }
    },
      e('span', { style: { opacity: 0.45, fontSize: 13 } }, '⠿'),
      e('span', { style: { opacity: 0.72, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis' } }, props.title || '窗口'),
      /* 第二行信息（「哪个会话 / 哪个地址」）并进同一枚胶囊，别为它再造一条标题栏。 */
      props.subtitle ? e('span', {
        style: { opacity: 0.42, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', fontVariantNumeric: 'tabular-nums' }
      }, props.subtitle) : null,
      actions
    ) : null

    return e('div', {
      'data-capyclaw-window-frame': props.variant || 'frame',
      style: {
        position: 'fixed',
        left: rect.x,
        top: rect.y,
        width: rect.w,
        height: folded && props.foldedHeight ? props.foldedHeight : rect.h,
        zIndex: z,
        boxSizing: 'border-box',
        borderRadius: radius,
        border: '1px solid ' + (props.borderColor || 'rgba(127,127,127,0.22)'),
        boxShadow: props.shadow === false ? 'none' : '0 18px 48px rgba(0,0,0,0.22)',
        background: props.variant === 'native' ? 'transparent' : (props.background || '#ffffff'),
        pointerEvents: props.variant === 'native' ? 'none' : 'auto',
        /* 外壳自己不能裁：胶囊挂在 top:-13，裁了就等于把「回主窗 / 关闭」一起剪掉。
         * 内容由里面那层 inset:0 + overflow:hidden 收边，圆角靠 borderRadius 管。 */
        overflow: 'visible',
        color: 'inherit'
      }
    },
      props.variant === 'native' ? null : e('div', {
        style: { position: 'absolute', inset: 0, overflow: 'hidden', borderRadius: 'inherit' }
      }, props.children),
      pill,
      props.resizable === false || maximized || folded ? null : e('div', {
        onPointerDown: function (event) { begin(event, 'resize') },
        style: {
          position: 'absolute',
          right: 0,
          bottom: 0,
          width: 16,
          height: 16,
          cursor: 'nwse-resize',
          pointerEvents: 'auto',
          opacity: hotRef.current ? 0.9 : 0.35,
          background: 'linear-gradient(135deg, transparent 50%, rgba(127,127,127,0.35) 50%)',
          borderBottomRightRadius: radius
        }
      }),
      props.variant === 'native' ? props.children : null
    )
  }

  /* 浮窗盖不到的那块主区中央，放一句「会话在浮窗里 · 点这里收回」 */
  function hintTile(rect) {
    var host = document.querySelector('[class*="_mainPanel"]')
    if (!host) return null
    var area = host.getBoundingClientRect()
    if (area.width < 160 || area.height < 120) return null
    var visible = Math.min(rect.x, area.x + area.width) - area.x
    if (visible < 140) return null
    return e('div', {
      onClick: nativeClose,
      title: '会话现在只显示在浮窗里，点这里收回主窗',
      style: {
        position: 'fixed',
        left: Math.round(area.x + visible / 2),
        top: Math.round(area.y + area.height / 2),
        transform: 'translate(-50%, -50%)',
        padding: '10px 14px',
        borderRadius: 10,
        fontSize: 12,
        color: 'inherit',
        opacity: 0.65,
        cursor: 'pointer',
        pointerEvents: 'auto',
        border: '1px dashed rgba(127,127,127,0.4)',
        background: 'transparent',
        whiteSpace: 'nowrap',
        zIndex: 1147
      }
    }, '会话在浮窗里 · 点这里收回')
  }

  function NativePortal() {
    var host = React.useState(0)
    host[1]
    if (!ReactDOM || typeof ReactDOM.createPortal !== 'function') return e(NativeLayer, null)
    return ReactDOM.createPortal(e(NativeLayer, null), document.body)
  }

  function SheetLayer() {
    if (!ReactDOM || typeof ReactDOM.createPortal !== 'function') return e(MainSheet, null)
    return ReactDOM.createPortal(e(MainSheet, null), document.body)
  }

  var context = {
    name: 'surface-suite',
    inject: ['slots'],
    apply: function (ctx) {
      /* 挂载必须等「声明方」把 shell.overlay 的 children 表注册出来，不能直接 register：
       * 本插件的客户端条目比 ui-layout 先激活（third-party 条目排在官方 bundle 之后启动，
       * 但 register 是同步校验的），此时 ctx.slots.register 会抛
       * `slot "shell.overlay" is not declared`，而客户端条目 apply 抛错 = 整页 web boot 失败。
       * 用 ctx.slots.inject 等声明出现再注册，回调里的登记随声明塌陷一起回收。 */
      try {
        ctx.slots.inject(SLOT, function () {
          var disposers = [
            ctx.slots.register({ name: SLOT, id: 'capyclaw-surface-main', order: 92 }, SheetLayer),
            ctx.slots.register({ name: SLOT, id: 'capyclaw-surface-native', order: 93 }, NativePortal),
          ]
          return function () {
            for (var index = 0; index < disposers.length; index += 1) {
              if (typeof disposers[index] === 'function') disposers[index]()
            }
          }
        })
      } catch (error) {
        /* 插槽不可用只应让这块浮层缺席，不该把整个应用带崩。 */
        console.warn('[surface-suite] 浮层插槽不可用：', error && error.message)
      }
      /* 统一的窗口外壳：portal-hud 的子窗也用它，两处窗口从此不是两套实现。 */
      window.__CAPYCLAW_WINDOW_FRAME__ = WindowFrame
      window.__CAPYCLAW_SURFACE_UI__ = {
        promote: promote,
        demote: demote,
        current: function () { return state.mainId },
        catalog: function () { return loadCatalog() },
        subscribe: subscribe,
        swap: swapCarriers
      }
      /* 原生会话搬到浮窗：别的入口（浮标、控制台、快捷键）都从这里进。 */
      window.__CAPYCLAW_NATIVE_CHAT__ = {
        open: nativeOpen,
        close: nativeClose,
        toggle: nativeToggle,
        isOpen: function () { return NATIVE.open },
        swap: swapCarriers,
        /* 会话被钉走之前占的那块地方（互换后工作台要铺回这儿）。 */
        homeRect: function () { return NATIVE.home || null }
      }
    }
  }

  module.exports = context
  return module.exports
} })
