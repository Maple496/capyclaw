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

    if (!mainId) return null

    var title = (surface && surface.label) || mainId
    var kind = (surface && surface.kind) || ''
    var route = (surface && surface.route) || ''
    var src = route ? route + (route.indexOf('?') >= 0 ? '&' : '?') + 'surface=main&n=' + nonce : ''

    return e('div', {
      style: {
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
          style: buttonStyle({ cursor: 'default', opacity: 0.6 }),
          title: '主窗和浮窗只是载体：收进浮窗后，同一份内容还在同一套存储里'
        }, '收进浮窗'),
        e('button', {
          style: buttonStyle({ background: 'rgba(91,155,213,0.22)', borderColor: 'rgba(91,155,213,0.5)' }),
          onClick: demote
        }, '回到会话')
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
   * 消息流、输入框、模型选择）整块搬到浮窗的位置上。
   *
   * 做法：那棵 DOM 仍然留在 React 树里（移动 DOM 会让合成事件失效），
   * 只把它的定位改成 position:fixed，钉在浮窗的矩形上；浮窗的边框、拖拽手柄由浮层画。
   * 关掉时把原来的 style 还原。
   *
   * 锚点：`[data-conversation-content]` 是会话正文（含滚动区与输入框），
   * 它的父节点就是「标题 + 三个页签 + 正文」这一整块 —— 也就是截图里要搬的那一区。
   */

  var NATIVE = { open: false, rect: null, el: null, saved: '', watching: false }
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

  function paintNative() {
    var el = NATIVE.el
    if (!el || !NATIVE.rect) return
    var rect = NATIVE.rect
    el.style.setProperty('position', 'fixed', 'important')
    el.style.setProperty('left', rect.x + 'px', 'important')
    el.style.setProperty('top', rect.y + 'px', 'important')
    el.style.setProperty('width', rect.w + 'px', 'important')
    el.style.setProperty('height', rect.h + 'px', 'important')
    el.style.setProperty('margin', '0', 'important')
    el.style.setProperty('z-index', '1146', 'important')
    el.style.setProperty('border-radius', '12px', 'important')
    el.style.setProperty('overflow', 'hidden', 'important')
    el.style.setProperty('box-shadow', '0 24px 64px rgba(0,0,0,.55)', 'important')
    el.style.setProperty('background', '#161b22', 'important')
    NATIVE.painted = el.getAttribute('style') || ''
  }

  function nativeOpen() {
    if (NATIVE.open) return true
    var el = findConversationRoot()
    if (!el) return false
    NATIVE.el = el
    NATIVE.saved = el.getAttribute('style') || ''
    NATIVE.rect = readRect() || defaultRect()
    NATIVE.open = true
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
    if (el) {
      if (NATIVE.saved) el.setAttribute('style', NATIVE.saved)
      else el.removeAttribute('style')
    }
    NATIVE.el = null
    NATIVE.saved = ''
    if (NATIVE.observer) { NATIVE.observer.disconnect(); NATIVE.watching = false }
    nativeNotify()
  }

  function nativeToggle() {
    if (NATIVE.open) nativeClose()
    else nativeOpen()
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
    if (!NATIVE.open || !NATIVE.rect) return null
    var rect = NATIVE.rect

    function startDrag(event, mode) {
      event.preventDefault()
      var startX = event.clientX
      var startY = event.clientY
      var base = { x: rect.x, y: rect.y, w: rect.w, h: rect.h }
      function move(ev) {
        var dx = ev.clientX - startX
        var dy = ev.clientY - startY
        var next = { x: base.x, y: base.y, w: base.w, h: base.h }
        if (mode === 'move') {
          next.x = Math.max(-rect.w + 160, Math.min(window.innerWidth - 120, base.x + dx))
          next.y = Math.max(0, Math.min(window.innerHeight - 80, base.y + dy))
        } else {
          next.w = Math.max(360, base.w + dx)
          next.h = Math.max(280, base.h + dy)
        }
        setRect(next)
      }
      function up() {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    }

    return e('div', {
      style: {
        position: 'fixed',
        left: rect.x,
        top: rect.y,
        width: rect.w,
        height: rect.h,
        zIndex: 1147,
        pointerEvents: 'none',
        borderRadius: 12,
        border: '1px solid rgba(255,255,255,0.14)',
        boxShadow: '0 24px 64px rgba(0,0,0,.55)'
      }
    },
      e('div', {
        onPointerDown: function (event) { startDrag(event, 'move') },
        style: {
          position: 'absolute',
          left: 0,
          top: -36,
          height: 32,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '0 10px',
          borderRadius: 8,
          background: '#11161d',
          border: '1px solid rgba(255,255,255,0.14)',
          color: '#e6edf3',
          fontSize: 12,
          cursor: 'move',
          pointerEvents: 'auto',
          userSelect: 'none',
          whiteSpace: 'nowrap'
        }
      },
        e('span', { style: { opacity: 0.55 } }, '浮窗'),
        e('strong', { style: { fontWeight: 600 } }, '原生会话'),
        e('span', { style: { flex: 1 } }),
        e('span', {
          role: 'button',
          title: '回到主窗',
          onClick: nativeClose,
          style: { cursor: 'pointer', padding: '2px 8px', borderRadius: 6, border: '1px solid rgba(255,255,255,0.16)' }
        }, '回主窗'),
        e('span', {
          role: 'button',
          title: '关闭浮窗（会话回主窗）',
          onClick: nativeClose,
          style: { cursor: 'pointer', padding: '2px 8px', borderRadius: 6, border: '1px solid rgba(255,255,255,0.16)' }
        }, '×')
      ),
      e('div', {
        onPointerDown: function (event) { startDrag(event, 'resize') },
        style: {
          position: 'absolute',
          right: 0,
          bottom: 0,
          width: 18,
          height: 18,
          cursor: 'nwse-resize',
          pointerEvents: 'auto',
          background: 'linear-gradient(135deg, transparent 50%, rgba(255,255,255,0.28) 50%)',
          borderBottomRightRadius: 12
        }
      })
    )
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
    inject: ['slots'],
    apply: function (ctx) {
      ctx.slots.register({ name: SLOT, id: 'capyclaw-surface-main', order: 92 }, SheetLayer)
      ctx.slots.register({ name: SLOT, id: 'capyclaw-surface-native', order: 93 }, NativePortal)
      window.__CAPYCLAW_SURFACE_UI__ = {
        promote: promote,
        demote: demote,
        current: function () { return state.mainId },
        catalog: function () { return loadCatalog() },
        subscribe: subscribe
      }
      /* 原生会话搬到浮窗：别的入口（浮标、控制台、快捷键）都从这里进。 */
      window.__CAPYCLAW_NATIVE_CHAT__ = {
        open: nativeOpen,
        close: nativeClose,
        toggle: nativeToggle,
        isOpen: function () { return NATIVE.open }
      }
    }
  }

  module.exports = context
  return module.exports
} })
