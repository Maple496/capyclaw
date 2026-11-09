/**
 * dsh-portal-hud 浏览器半。
 *
 * 装载协议与其它 dsh 客户端插件一致：`window.__ModuleLoader__.load({ id, factory })`，
 * factory 里用 CJS 组装 Cordis 插件并返回 module.exports。
 *
 * 两半：
 *   - `Hud`            挂 `shell.overlay`：右下角浮标 + 端口活动面板（形态不变）；
 *   - `PortalWindows`  挂 `conversation.input.dock`：端口窗口**跟着会话窗口走**，
 *     和 `dsh-univer-office` 的浮窗同一套方案（常量见 W）。
 *
 * 窗口方案照搬 univer-office 的 `uvf_*`（其 `lib/client.js:22788` 起）：
 *   - 一个 `position:fixed; inset:0; z-index:1200; pointer-events:none` 的根层，
 *     窗口自身 `pointer-events:auto`；
 *   - 视口顶部让出 `--dsh-frame-top-clearance`（dsh 顶栏高度）；
 *   - gutter 12、默认 560×420、最小 360×260、折叠高 48、层叠 24；
 *   - 拖动/缩放用 pointer capture + 交互期间盖一层透明遮罩挡住 iframe；
 *   - 八向手柄，折叠后只留左右两个；最大化用 inset + clearance 铺满；
 *   - 标题栏 `data-window-control` 上的点击不触发拖动。
 *
 * 业务侧（services.json 的 `window`）只是可选提示，窗口行为不用声明。
 */
window.__ModuleLoader__.load({ id: '@capyclaw/portal-hud', factory: (require) => {
  var module = { exports: {} }; var exports = module.exports

  var React = require('react')
  var e = React.createElement
  /*
   * react-dom 由宿主的模块装载器提供（dshmarket、@xmanrui/dsh-im 都这么 require），
   * 用来把窗口层 createPortal 到 document.body —— 见下方 PortalLayer 的注释。
   * 拿不到它时退回原地渲染，功能不至于整块消失。
   */
  var ReactDOM = (function () {
    try { return require('react-dom') } catch (error) { return null }
  })()

  /*
   * 两半都挂同一个整帧浮层插槽（框架级，不随会话切换卸载）：
   * 浮标与窗口层只是同层里两个注册项，窗口层再用 createPortal 送到 body。
   * 早先窗口层挂 conversation.input.dock，被插槽祖先的 transform 当成
   * containing block，窗口因此被钉在屏幕底部（见 README「挂载」）。
   */
  var SLOT = 'shell.overlay'
  var PREFIX = '/__portal_hud__'
  var POLL_MS = 1500
  var MAX_BADGE = 99
  var STORE_KEY = 'capyclaw.portalHud.v4'

  /** 窗口几何常量：与 univer-office 的浮窗一致。 */
  var W = {
    gutter: 12,
    defaultWidth: 560,
    defaultHeight: 420,
    minWidth: 360,
    minHeight: 260,
    foldedHeight: 48,
    cascade: 24,
    headerHeight: 48,
    zBase: 1200,
    /* 最大化的窗口压在所有普通窗口之上（univer 的 `.uvf_win_max` 就是 1300）。 */
    zMaxBase: 1310,
    /* 万一宿主没发布顶栏高度，也不能把 dsh 自己的标题栏盖死。 */
    fallbackClearanceWindows: 32,
    fallbackClearanceDarwin: 48,
  }
  var RESIZE_DIRECTIONS = ['nw', 'n', 'ne', 'w', 'e', 'sw', 's', 'se']
  var FOLDED_RESIZE_DIRECTIONS = ['w', 'e']

  var C = {
    surface: 'var(--dsw-alias-bg-overlay)',
    base: 'var(--dsw-alias-bg-base)',
    layer: 'var(--dsw-alias-bg-layer-1)',
    layer2: 'var(--dsw-alias-bg-layer-2)',
    border: 'var(--dsw-alias-border-l1)',
    border2: 'var(--dsw-alias-border-l2)',
    brand: 'var(--dsw-alias-brand-primary)',
    text: 'var(--dsw-alias-label-primary)',
    muted: 'var(--dsw-alias-label-secondary)',
  }

  function badgeText(total) {
    var value = Number(total) || 0
    return value > MAX_BADGE ? MAX_BADGE + '+' : String(value)
  }

  function endpointLabel(one) {
    if (one.port) return '127.0.0.1:' + one.port
    var hit = String(one.url || '').match(/^https?:\/\/([^/]+)/i)
    return hit ? hit[1] : String(one.url || '')
  }

  function timeLabel(iso) {
    if (!iso) return ''
    var at = Date.parse(iso)
    if (!isFinite(at)) return ''
    var delta = Math.floor((Date.now() - at) / 1000)
    if (delta < 5) return '刚刚'
    if (delta < 60) return delta + ' 秒前'
    if (delta < 3600) return Math.floor(delta / 60) + ' 分钟前'
    if (delta < 86400) return Math.floor(delta / 3600) + ' 小时前'
    return Math.floor(delta / 86400) + ' 天前'
  }

  function post(path, body) {
    return fetch(PREFIX + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (res) {
      return res.json().catch(function () { return {} }).then(function (json) {
        if (!res.ok || (json && json.ok === false)) {
          var error = new Error((json && json.error) || ('HTTP ' + res.status))
          error.body = json
          throw error
        }
        return json
      })
    })
  }

  /** 把 /state 归一成三种视图状态；宿主报错必须透出，不能伪装成空列表。 */
  function stateView(data) {
    var error = data && data.ok === false ? String(data.error || '宿主半不可用') : ''
    var ports = data && Array.isArray(data.ports) ? data.ports : []
    if (error) return { kind: 'error', error: error, ports: [] }
    if (ports.length === 0) return { kind: 'empty', error: '', ports: [] }
    return { kind: 'list', error: '', ports: ports }
  }

  /* ---------------- 视口与几何（univer 的算法规格） ---------------- */

  /**
   * dsh 顶栏（窗口控制条）占掉的高度。
   *
   * 宿主在 `html` 上发布 `--dsh-frame-top-clearance`（macOS 48px，Windows 是标题栏高度）；
   * 拿不到时按 `--dsh-windows-titlebar-height`、再按平台属性兜底。
   * 这一步是「最大化不许盖住 dsh 自己的窗口按钮」的唯一依据，宁可多留也不能留 0。
   */
  function frameTopClearance() {
    function px(name) {
      try {
        if (typeof getComputedStyle !== 'function') return 0
        var raw = getComputedStyle(document.documentElement).getPropertyValue(name)
        var value = parseFloat(raw)
        return isFinite(value) && value > 0 ? value : 0
      } catch (error) {
        return 0
      }
    }
    var value = px('--dsh-frame-top-clearance') ||
      px('--dsh-windows-titlebar-height') ||
      px('--dsh-frame-chrome-top')
    if (value > 0) return Math.min(160, value)

    /* 宿主没发布：按平台标记兜底，Windows 桌面版有标题栏就不能当 0。 */
    try {
      var html = document.documentElement
      if (html && html.hasAttribute && html.hasAttribute('data-windows-titlebar')) {
        return W.fallbackClearanceWindows
      }
      if (html && html.getAttribute && html.getAttribute('data-platform') === 'darwin') {
        return W.fallbackClearanceDarwin
      }
    } catch (error) { /* 忽略 */ }

    /* 最后的启发式：窗口比页面高出来的部分就是系统标题栏。 */
    try {
      var chrome = (window.outerHeight || 0) - (window.innerHeight || 0)
      if (isFinite(chrome) && chrome > 0 && chrome < 160) return chrome
    } catch (error) { /* 忽略 */ }

    return 0
  }

  function viewport() {
    return {
      width: Math.max(1, (window.innerWidth || 1280)),
      height: Math.max(1, (window.innerHeight || 800)),
      top: W.gutter + frameTopClearance(),
    }
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value))
  }

  function fitRect(rect, vp, folded) {
    var areaW = Math.max(1, vp.width - W.gutter * 2)
    var areaH = Math.max(1, vp.height - vp.top - W.gutter)
    var width = clamp(rect.w, Math.min(W.minWidth, areaW), areaW)
    var height = clamp(rect.h, Math.min(W.minHeight, areaH), areaH)
    return {
      x: clamp(rect.x, W.gutter, Math.max(W.gutter, vp.width - W.gutter - width)),
      y: clamp(rect.y, vp.top, Math.max(vp.top, vp.height - W.gutter - (folded ? W.foldedHeight : height))),
      w: width,
      h: height,
    }
  }

  function initialRect(index, vp) {
    var areaW = Math.max(1, vp.width - W.gutter * 2)
    var areaH = Math.max(1, vp.height - vp.top - W.gutter)
    var width = Math.min(W.defaultWidth, areaW)
    var height = Math.min(W.defaultHeight, areaH)
    return fitRect({
      x: vp.width - W.gutter - width - (index || 0) * W.cascade,
      y: vp.top + (index || 0) * W.cascade,
      w: width,
      h: height,
    }, vp)
  }

  function moveRect(start, dx, dy, vp, folded) {
    return fitRect({ x: start.x + dx, y: start.y + dy, w: start.w, h: start.h }, vp, folded)
  }

  function resizeRect(start, direction, dx, dy, vp, folded) {
    var fitted = fitRect(start, vp, folded)
    var minW = Math.min(W.minWidth, Math.max(1, vp.width - W.gutter * 2))
    var minH = Math.min(W.minHeight, Math.max(1, vp.height - vp.top - W.gutter))
    var left = fitted.x
    var right = fitted.x + fitted.w
    var top = fitted.y
    var bottom = fitted.y + fitted.h
    if (direction.indexOf('w') >= 0) left = clamp(fitted.x + dx, W.gutter, right - minW)
    if (direction.indexOf('e') >= 0) right = clamp(right + dx, left + minW, vp.width - W.gutter)
    if (direction.indexOf('n') >= 0) top = clamp(fitted.y + dy, vp.top, bottom - minH)
    if (direction.indexOf('s') >= 0) bottom = clamp(bottom + dy, top + minH, vp.height - W.gutter)
    return { x: left, y: top, w: right - left, h: bottom - top }
  }

  /* ---------------- 跨插槽共享的状态 ---------------- */

  function readStored() {
    try {
      var raw = localStorage.getItem(STORE_KEY)
      if (!raw) return { panels: {}, order: [], open: false }
      var parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return { panels: {}, order: [], open: false }
      return {
        panels: parsed.panels && typeof parsed.panels === 'object' ? parsed.panels : {},
        order: Array.isArray(parsed.order) ? parsed.order : [],
        open: parsed.open === true,
      }
    } catch (error) {
      return { panels: {}, order: [], open: false }
    }
  }

  function persist(state) {
    try {
      var panels = {}
      Object.keys(state.panels).forEach(function (id) {
        var one = state.panels[id]
        panels[id] = {
          x: one.x, y: one.y, w: one.w, h: one.h,
          folded: !!one.folded, max: !!one.max,
          prev: one.prev || undefined,
          meta: one.meta || undefined,
        }
      })
      localStorage.setItem(STORE_KEY, JSON.stringify({ panels: panels, order: state.order, open: !!state.open }))
    } catch (error) { /* 隐私模式忽略 */ }
  }

  /**
   * 极简 store：浮标半与窗口半不在同一个插槽里，靠它共享。
   * `set()` 会落盘并广播；`touch()` 只广播（拖动过程中每帧都写 localStorage 太费）。
   */
  function createStore() {
    var state = readStored()
    var listeners = new Set()
    function emit() { listeners.forEach(function (fn) { fn() }) }
    return {
      get: function () { return state },
      set: function (next) {
        state = next
        persist(state)
        emit()
      },
      touch: function (next) {
        state = next
        emit()
      },
      subscribe: function (fn) {
        listeners.add(fn)
        return function () { listeners.delete(fn) }
      },
    }
  }

  var store = createStore()

  function useStore() {
    if (typeof React.useSyncExternalStore === 'function') {
      return React.useSyncExternalStore(store.subscribe, store.get, store.get)
    }
    var pair = React.useState(store.get())
    React.useEffect(function () {
      return store.subscribe(function () { pair[1](store.get()) })
    }, [])
    return pair[0]
  }

  function patchPanel(state, id, patchValue) {
    if (!state.panels[id]) return state
    var panels = Object.assign({}, state.panels)
    panels[id] = Object.assign({}, panels[id], patchValue)
    return Object.assign({}, state, { panels: panels })
  }

  function removePanel(id) {
    var state = store.get()
    var panels = Object.assign({}, state.panels)
    delete panels[id]
    store.set({
      panels: panels,
      order: state.order.filter(function (one) { return one !== id }),
      open: state.open,
    })
  }

  function toggleFolded(id) {
    var state = store.get()
    var one = state.panels[id]
    if (!one) return
    store.set(patchPanel(state, id, { folded: !one.folded, max: false }))
  }

  function toggleMax(id) {
    var state = store.get()
    var one = state.panels[id]
    if (!one) return
    if (one.max) {
      var back = one.prev ? fitRect(one.prev, viewport(), false) : initialRect(0, viewport())
      store.set(patchPanel(state, id, { x: back.x, y: back.y, w: back.w, h: back.h, max: false, prev: undefined, folded: false }))
      return
    }
    store.set(patchPanel(state, id, {
      prev: { x: one.x, y: one.y, w: one.w, h: one.h },
      max: true, folded: false,
    }))
  }

  function raise(id) {
    var state = store.get()
    if (state.order[state.order.length - 1] === id) return
    var order = state.order.filter(function (one) { return one !== id })
    order.push(id)
    store.set(Object.assign({}, state, { order: order }))
  }

  function commitRect(id, rect) {
    var state = store.get()
    if (!state.panels[id]) return
    store.set(patchPanel(state, id, { x: rect.x, y: rect.y, w: rect.w, h: rect.h }))
  }

  /* ---------------- 单个窗口 ---------------- */

  function PortalWindow(props) {
    var one = props.one
    var box = props.box
    var z = props.z
    var onClose = props.onClose
    var onFold = props.onFold
    var onMax = props.onMax
    var onFocus = props.onFocus
    var onCommit = props.onCommit

    /* 拖动/缩放期间的实时矩形；松手后交回 store。 */
    var liveState = React.useState(null)
    var live = liveState[0]; var setLive = liveState[1]
    var liveRef = React.useRef(null)
    var cancelRef = React.useRef(function () {})
    var interactionState = React.useState(null)
    var interaction = interactionState[0]; var setInteraction = interactionState[1]

    React.useEffect(function () { return function () { cancelRef.current() } }, [])

    var rect = live || box

    function begin(event, kind) {
      if (event.button !== 0 || box.max) return
      event.preventDefault()
      event.stopPropagation()
      onFocus()
      cancelRef.current()
      var view = event.currentTarget.ownerDocument.defaultView
      if (!view) return
      var pointerId = event.pointerId
      var origin = { x: event.clientX, y: event.clientY }
      var start = { x: rect.x, y: rect.y, w: rect.w, h: rect.h }
      var element = event.currentTarget
      setInteraction(kind)
      try { element.setPointerCapture(pointerId) } catch (error) { /* 忽略 */ }
      function move(next) {
        if (next.pointerId !== pointerId) return
        var dx = next.clientX - origin.x
        var dy = next.clientY - origin.y
        var vp = viewport()
        var result = kind === 'move'
          ? moveRect(start, dx, dy, vp, box.folded)
          : resizeRect(start, kind, dx, dy, vp, box.folded)
        liveRef.current = result
        setLive(result)
      }
      function cleanup() {
        view.removeEventListener('pointermove', move)
        view.removeEventListener('pointerup', finish)
        view.removeEventListener('pointercancel', finish)
        cancelRef.current = function () {}
        try { element.releasePointerCapture(pointerId) } catch (error) { /* 忽略 */ }
      }
      function finish(next) {
        if (next.pointerId !== pointerId) return
        cleanup()
        setInteraction(null)
        var finalRect = liveRef.current
        liveRef.current = null
        setLive(null)
        if (finalRect) onCommit(finalRect)
      }
      cancelRef.current = cleanup
      view.addEventListener('pointermove', move)
      view.addEventListener('pointerup', finish)
      view.addEventListener('pointercancel', finish)
    }

    var control = {
      border: 'none', background: 'transparent', color: C.muted,
      width: '30px', height: '30px', borderRadius: '8px', cursor: 'pointer',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      fontSize: '13px', lineHeight: 1, padding: 0,
    }

    function controlButton(key, action, title, glyph, danger) {
      return e('button', {
        key: key,
        type: 'button',
        title: title,
        'aria-label': title,
        'data-window-control': '',
        'data-window-action': action,
        onClick: function (event) {
          event.stopPropagation()
          if (action === 'fold') onFold()
          else if (action === 'maximize') onMax()
          else onClose()
        },
        style: Object.assign({}, control, danger ? { color: 'var(--dsw-alias-state-error-primary)' } : null),
      }, glyph)
    }

    var header = e('header', {
      onPointerDown: function (event) {
        if (event.target.closest && event.target.closest('[data-window-control]')) return
        begin(event, 'move')
      },
      onDoubleClick: function (event) {
        if (event.target.closest && event.target.closest('[data-window-control]')) return
        onMax()
      },
      style: {
        display: 'flex', alignItems: 'center', gap: '10px',
        height: W.headerHeight + 'px', flex: 'none',
        padding: '0 8px 0 12px',
        cursor: box.max ? 'default' : 'grab',
        touchAction: 'none', userSelect: 'none',
        background: C.layer2,
        borderBottom: box.folded ? 'none' : '1px solid ' + C.border,
        borderTopLeftRadius: '16px', borderTopRightRadius: '16px',
      },
    },
    e('span', {
      style: {
        width: '8px', height: '8px', borderRadius: '50%', flex: '0 0 auto',
        background: 'var(--dsw-alias-state-success-primary)',
      },
    }),
    e('span', { style: { display: 'flex', flexDirection: 'column', minWidth: 0, flex: '1 1 auto' } },
      e('span', {
        style: {
          fontSize: '13px', fontWeight: 600, whiteSpace: 'nowrap',
          overflow: 'hidden', textOverflow: 'ellipsis',
        },
      }, one.title || one.id || '端口'),
      e('span', { style: { fontSize: '11px', color: C.muted, whiteSpace: 'nowrap' } }, endpointLabel(one))),
    e('span', { style: { display: 'flex', alignItems: 'center', gap: '2px', flex: '0 0 auto' } },
      controlButton('fold', 'fold', box.folded ? '展开' : '折叠', box.folded ? '▾' : '▬'),
      controlButton('max', 'maximize', box.max ? '还原大小' : '最大化', box.max ? '❐' : '□'),
      controlButton('close', 'close', '关闭', '✕', true)))

    var body = box.folded
      ? null
      : e('div', { style: { position: 'relative', flex: '1 1 auto', minHeight: 0, background: C.base } },
        e('iframe', {
          src: one.url,
          title: (one.title || one.id || 'port') + ' 预览',
          style: { width: '100%', height: '100%', border: '0', display: 'block', background: C.base },
        }))

    /* 交互期间盖一层透明遮罩：iframe 拿不到指针，鼠标怎么划都不会中断拖动。 */
    var shield = interaction
      ? e('span', { style: { position: 'absolute', inset: 0, zIndex: 18, background: 'transparent' } })
      : null

    var handles = box.max
      ? []
      : (box.folded ? FOLDED_RESIZE_DIRECTIONS : RESIZE_DIRECTIONS).map(function (direction) {
        var style = { position: 'absolute', zIndex: 20, display: 'block', touchAction: 'none' }
        if (direction === 'n' || direction === 's') {
          style.left = '16px'; style.right = '16px'; style.height = '10px'; style.cursor = 'ns-resize'
        }
        if (direction === 'w' || direction === 'e') {
          style.top = '16px'; style.bottom = '16px'; style.width = '10px'; style.cursor = 'ew-resize'
        }
        if (direction.indexOf('n') >= 0) style.top = '0'
        if (direction.indexOf('s') >= 0) style.bottom = '0'
        if (direction.indexOf('w') >= 0) style.left = '0'
        if (direction.indexOf('e') >= 0) style.right = '0'
        if (direction.length === 2) {
          style.width = '18px'; style.height = '18px'
          style.cursor = (direction === 'nw' || direction === 'se') ? 'nwse-resize' : 'nesw-resize'
        }
        return e('span', {
          key: 'handle-' + direction,
          'data-direction': direction,
          onPointerDown: function (event) { begin(event, direction) },
          style: style,
        })
      })

    var style = box.max
      ? {
        /* 最大化只吃「顶栏以下」的区域：dsh 自己的窗口按钮永远露在外面，关不掉是这个 bug 的底线。 */
        position: 'fixed',
        left: (W.gutter) + 'px',
        right: (W.gutter) + 'px',
        top: (W.gutter + frameTopClearance()) + 'px',
        bottom: (W.gutter) + 'px',
        width: 'auto',
        height: 'auto',
        zIndex: z,
      }
      : {
        position: 'fixed',
        left: rect.x + 'px',
        top: rect.y + 'px',
        width: rect.w + 'px',
        height: (box.folded ? W.foldedHeight : rect.h) + 'px',
        zIndex: z,
      }

    return e('section', {
      'data-capyclaw-portal-card': one.id || one.url || '',
      'data-interaction': interaction || undefined,
      'aria-label': (one.title || one.id || '端口') + ' · ' + endpointLabel(one),
      style: Object.assign({}, style, {
        pointerEvents: 'auto',
        display: 'flex', flexDirection: 'column',
        minWidth: '1px', minHeight: '1px', overflow: 'hidden',
        isolation: 'isolate',
        color: C.text, background: C.base,
        border: '1px solid ' + C.border2,
        borderRadius: box.max ? '18px' : '16px',
        boxShadow: '0 1px 2px rgba(13,22,38,.08), 0 18px 48px rgba(13,22,38,.2)',
        transition: 'border-color .16s ease, box-shadow .16s ease',
      }),
    },
    header,
    body,
    shield,
    handles)
  }

  /* ---------------- 窗口层：整帧浮层 + createPortal 到 body ---------------- */

  /*
   * 窗口的几何全是按视口算的（pointer 坐标、innerWidth/innerHeight、clearance），
   * 所以窗口层的 containing block 必须是视口。
   *
   * 挂进插槽做不到这件事：宿主给插槽套的容器只要带 transform / contain /
   * will-change / filter，`position: fixed` 的 containing block 就变成那一条容器。
   * 那时窗口按「容器顶部 + y」画出来，而 y 又被夹在 `>= gutter + clearance`，
   * 于是窗口永远贴在屏幕底部、往上拖也拖不动 —— 这是用户报的 bug。
   *
   * univer-office 与 dshmarket 的做法都是 createPortal 到 document.body：
   * 脱离插槽的坐标系，fixed 才真的是视口。
   */
  function PortalLayer(props) {
    var hostState = React.useState(null)
    var host = hostState[0]
    var setHost = hostState[1]

    React.useEffect(function () {
      if (!ReactDOM || typeof ReactDOM.createPortal !== 'function') return undefined
      var el = document.createElement('div')
      el.setAttribute('data-capyclaw-portal-host', '')
      /* 别让浏览器的整页翻译改写窗口文本/布局（dshmarket 也这么干）。 */
      el.setAttribute('translate', 'no')
      el.classList.add('notranslate')
      /* 放到 body 末尾：与 dshmarket 一样，保证在宿主自己 portal 出去的弹层之后。 */
      document.body.appendChild(el)
      setHost(el)
      return function () {
        setHost(null)
        if (el.parentNode) el.parentNode.removeChild(el)
      }
    }, [])

    if (!ReactDOM || typeof ReactDOM.createPortal !== 'function') {
      /* 没有 react-dom：原地渲染（会退回插槽坐标系，但至少窗口在）。 */
      return props.children
    }
    if (!host) return null
    return ReactDOM.createPortal(props.children, host)
  }

  function WindowsLayer() {
    var state = useStore()
    var order = state.order

    React.useEffect(function () {
      function onKey(event) {
        if (event.key !== 'Escape') return
        var current = store.get()
        if (current.order.length === 0) return
        removePanel(current.order[current.order.length - 1])
      }
      window.addEventListener('keydown', onKey)
      return function () { window.removeEventListener('keydown', onKey) }
    }, [])

    var vp = viewport()
    var windows = order.map(function (id) {
      var box = state.panels[id]
      if (!box) return null
      var fitted = box.max
        ? { x: W.gutter, y: vp.top, w: vp.width - W.gutter * 2, h: vp.height - vp.top - W.gutter }
        : fitRect(box, vp, box.folded)
      return e(PortalWindow, {
        key: id,
        one: box.meta || { id: id, title: id, url: '' },
        box: Object.assign({}, box, fitted),
        z: (box.max ? W.zMaxBase : W.zBase) + order.indexOf(id),
        onClose: function () { removePanel(id) },
        onFold: function () { toggleFolded(id) },
        onMax: function () { toggleMax(id) },
        onFocus: function () { raise(id) },
        onCommit: function (rect) { commitRect(id, rect) },
      })
    }).filter(Boolean)

    return e('div', {
      'data-capyclaw-portal-layer': '',
      style: {
        position: 'fixed', inset: 0, zIndex: W.zBase,
        pointerEvents: 'none', contain: 'layout style',
      },
    }, windows)
  }

  function PortalWindows() {
    return e(PortalLayer, null, e(WindowsLayer))
  }

  /* ---------------- 浮标（整帧浮层） ---------------- */

  function Hud() {
    var state = useStore()
    var open = !!state.open
    var dataState = React.useState({ ok: true, total: 0, ports: [] })
    var data = dataState[0]; var setData = dataState[1]
    var flashState = React.useState('')
    var flash = flashState[0]; var setFlash = flashState[1]

    function setOpen(next) {
      store.set(Object.assign({}, store.get(), { open: next }))
    }

    React.useEffect(function () {
      if (!flash) return
      var timer = setTimeout(function () { setFlash('') }, 2200)
      return function () { clearTimeout(timer) }
    }, [flash])

    React.useEffect(function () {
      var stopped = false
      var timer = null
      var inflight = false
      var delay = POLL_MS
      function schedule(next) { if (!stopped) timer = setTimeout(run, next) }
      function run() {
        if (stopped) return
        if (document.hidden) { schedule(POLL_MS); return }
        if (inflight) { schedule(delay); return }
        inflight = true
        fetch(PREFIX + '/state', { headers: { accept: 'application/json' } })
          .then(function (res) { return res.json() })
          .then(function (body) {
            if (!stopped && body && typeof body === 'object') setData(body)
            delay = POLL_MS
          })
          .catch(function () { delay = Math.min(15000, delay * 2) })
          .then(function () { inflight = false; schedule(delay) })
      }
      run()
      return function () { stopped = true; if (timer) clearTimeout(timer) }
    }, [])

    function openPanel(one) {
      var id = one.id || one.url
      if (!id) return
      var current = store.get()
      var panels = Object.assign({}, current.panels)
      var existing = panels[id]
      panels[id] = existing
        ? Object.assign({}, existing, { folded: false })
        : Object.assign(initialRect(current.order.length, viewport()), {
          folded: false,
          max: false,
          meta: { id: id, title: one.title || '', url: one.url, port: one.port },
        })
      var order = current.order.filter(function (x) { return x !== id })
      order.push(id)
      store.set({ panels: panels, order: order, open: false })
    }

    function clearCounts() {
      post('/clear', {})
        .then(function (body) {
          if (!body || body.ok !== true) { setFlash('清空失败'); return }
          setFlash('计数已清空')
          setData({ ok: true, total: 0, ports: [] })
        })
        .catch(function (error) { setFlash('清空失败：' + (error && error.message ? error.message : error)) })
    }

    var view = stateView(data)
    var ports = view.ports
    var total = Number(data.total) || 0

    var badge = e('span', {
      style: {
        position: 'absolute', top: '-4px', right: '-4px',
        minWidth: '18px', height: '18px', padding: '0 4px',
        borderRadius: '9px', background: 'var(--dsw-alias-state-error-primary)',
        color: '#fff', fontSize: '11px', lineHeight: '18px', fontWeight: 600,
        textAlign: 'center', boxShadow: '0 0 0 2px ' + C.surface,
      },
    }, badgeText(total))

    var button = e('button', {
      type: 'button',
      title: '端口活动（点开查看最近被操作的端口）',
      onClick: function () { setOpen(!open) },
      style: {
        position: 'relative', width: '46px', height: '46px', borderRadius: '50%',
        border: '1px solid ' + C.border2, background: C.layer,
        color: C.text, cursor: 'pointer', boxShadow: '0 6px 18px rgba(0,0,0,.18)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      },
    },
    e('span', { style: { fontSize: '18px', lineHeight: 1 } }, '⧉'),
    total > 0 ? badge : null)

    var rows = view.kind === 'error'
      ? e('div', { style: { padding: '14px 12px', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', lineHeight: 1.5 } }, view.error)
      : view.kind === 'empty'
      ? e('div', { style: { padding: '18px 12px', color: C.muted, fontSize: '12px', textAlign: 'center' } }, '还没有端口活动')
      : ports.map(function (one) {
        var key = one.id || one.url
        var opened = !!state.panels[key]
        var folded = opened && state.panels[key].folded
        return e('button', {
          key: key,
          type: 'button',
          onClick: function () { openPanel(one) },
          title: (one.url || '') + '\n点一下打开/还原窗口',
          style: {
            display: 'flex', alignItems: 'center', gap: '10px', width: '100%',
            padding: '8px 10px', margin: '0 0 4px 0', borderRadius: '8px',
            border: '1px solid ' + (opened ? C.border2 : 'transparent'),
            background: opened ? C.layer2 : 'transparent',
            color: C.text, textAlign: 'left', cursor: 'pointer',
          },
        },
        e('div', { style: { flex: '1 1 auto', minWidth: 0 } },
          e('div', {
            style: { fontSize: '13px', fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
          }, one.title || key),
          e('div', {
            style: { fontSize: '11px', color: C.muted, marginTop: '2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
          }, endpointLabel(one) + (one.lastAt ? ' · ' + timeLabel(one.lastAt) : '') +
             (folded ? ' · 已折叠' : opened ? ' · 已打开' : ''))),
        e('span', {
          style: {
            flex: '0 0 auto', minWidth: '26px', padding: '1px 6px', borderRadius: '9px',
            background: C.layer2, color: opened ? C.brand : C.text,
            fontSize: '11px', fontWeight: 600, textAlign: 'center',
          },
        }, badgeText(one.count)))
      })

    var openedCount = state.order.length

    var panel = open
      ? e('div', {
        style: {
          position: 'absolute', right: 0, bottom: '54px', width: '320px',
          maxHeight: '420px', display: 'flex', flexDirection: 'column',
          background: C.surface, color: C.text, border: '1px solid ' + C.border,
          borderRadius: '12px', boxShadow: '0 14px 40px rgba(0,0,0,.24)',
          overflow: 'hidden', pointerEvents: 'auto',
        },
      },
      e('div', {
        style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 12px', borderBottom: '1px solid ' + C.border },
      },
      e('span', { style: { fontSize: '13px', fontWeight: 600 } }, '端口活动'),
      e('span', {
        style: { fontSize: '11px', color: C.muted, padding: '1px 6px', borderRadius: '9px', background: C.layer2 },
      }, '共 ' + total + ' 次' + (openedCount > 0 ? ' · ' + openedCount + ' 扇窗口' : '')),
      e('span', { style: { flex: '1 1 auto' } }),
      e('button', {
        type: 'button',
        onClick: clearCounts,
        style: { border: 'none', background: 'transparent', color: C.muted, fontSize: '11px', cursor: 'pointer', padding: '2px 4px' },
      }, '清空')),
      e('div', { style: { padding: '8px', overflowY: 'auto', flex: '1 1 auto' } }, rows),
      e('div', {
        style: { padding: '7px 12px', borderTop: '1px solid ' + C.border, fontSize: '11px', color: C.muted, minHeight: '14px' },
      }, flash || '点端口在会话窗口里开一扇窗口'))
      : null

    return e('div', {
      style: {
        position: 'fixed', right: '20px', bottom: '58px',
        display: 'flex', flexDirection: 'column', alignItems: 'flex-end',
        pointerEvents: 'none', zIndex: 40,
      },
    },
    panel,
    e('div', { style: { pointerEvents: 'auto' } }, button))
  }

  module.exports = {
    name: 'portal-hud',
    inject: ['slots'],
    apply: function (ctx) {
      /* 浮标（order 90）+ 窗口层（order 91）都挂整帧浮层，窗口层自己 portal 到 body。 */
      try {
        ctx.slots.inject(SLOT, function () {
          var disposers = [
            ctx.slots.register({ name: SLOT, id: 'capyclaw-portal-hud', order: 90 }, Hud),
            ctx.slots.register({ name: SLOT, id: 'capyclaw-portal-windows', order: 91 }, PortalWindows),
          ]
          return function () {
            for (var i = 0; i < disposers.length; i += 1) {
              if (typeof disposers[i] === 'function') disposers[i]()
            }
          }
        })
      } catch (error) {
        console.warn('[portal-hud] 浮层插槽不可用:', error && error.message)
      }
    },
    __internals: {
      W: W,
      STORE_KEY: STORE_KEY,
      badgeText: badgeText,
      endpointLabel: endpointLabel,
      stateView: stateView,
      viewport: viewport,
      fitRect: fitRect,
      initialRect: initialRect,
      moveRect: moveRect,
      resizeRect: resizeRect,
      readStored: readStored,
      store: store,
      /* 窗口层本体（不含 portal 外壳）：SSR 里 portal 不渲染，测试直接渲染这一层。 */
      WindowsLayer: WindowsLayer,
      PortalLayer: PortalLayer,
      portalsToBody: !!(ReactDOM && typeof ReactDOM.createPortal === 'function'),
    },
  }

  return module.exports
}})
