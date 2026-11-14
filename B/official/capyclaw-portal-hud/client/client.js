/**
 * portal-hud 浏览器半。
 *
 * 装载协议与其它 dsh 客户端插件一致：`window.__ModuleLoader__.load({ id, factory })`，
 * factory 里用 CJS 组装 Cordis 插件并返回 module.exports。
 *
 * 两半：
 *   - `Hud`            挂 `shell.overlay`：右下角浮标 + 界面清单（这个工作区有哪些页面）；
 *   - `PortalWindows`  挂 `shell.overlay`：点一行就在这里开一扇浮窗，跟着窗口层走，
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
  /*
   * v5：窗口键从「服务 id」变成「会话/条目」（例如
   * `session-6624299d…/f/report.html`）。v4 记的是老式直连地址的几何，
   * 与现在的同源路径键对不上，直接丢弃比留下一堆错位的空窗口干净。
   */
  var STORE_KEY = 'capyclaw.portalHud.v5'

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

  /*
   * 面板上给「这一扇窗到底是什么」的一行地址。
   *
   * 所有地址都是同源相对路径（`/s/<会话id>/…`、`/capyclaw/<名字>/`），
   * 所以直接显示路径本身就是最准的说法；会话产物前面加上短会话号，
   * 一眼能看出是哪个会话的东西。
   */
  function endpointLabel(one) {
    if (!one) return ''
    var label = ''
    var path = String(one.path || '').trim()
    var url = String(one.url || '').trim()
    /* 带会话段的工作台地址就显示地址本身：这是窗口真正打开的位置，用户能一眼
     * 核对「我以为在这个会话，实际打开的是哪个会话」。网关产物仍按「短号 · 名字」说，
     * 它本来就在会话分组下，没必要展开成长路径。 */
    var shownStage = one.kind === 'surface' && url && url.indexOf('/s/') >= 0 ? url : ''
    if (shownStage) {
      label = shownStage
    } else if (path) {
      label = path
    } else {
      var short = String(one.sessionShort || '').trim()
      var name = String(one.name || '').trim()
      if (short && name) label = short + ' · ' + name
      else if (short) label = short
      else if (name) label = name
      else label = String(one.url || '')
    }
    /* 工作台行是「按会话归属」的：地址后面缀一个短会话号，一眼看出这扇窗属于谁。
     * 会话产物行本来就在会话分组下，不用重复。 */
    if (label && one.kind === 'surface' && one.sessionId) {
      label += ' · 会话 ' + shortSessionId(one.sessionId)
    }
    return label
  }

  /** 网关条目的地址是相对的，开窗前补成绝对地址（iframe/窗口都需要完整 URL）。 */
  function absoluteUrl(value) {
    var text = String(value || '')
    if (!text) return ''
    if (/^[a-z]+:\/\//i.test(text)) return text
    try {
      var base = (window && window.location && window.location.href) || ''
      if (!base) return text
      return new URL(text, base).href
    } catch (error) {
      return text
    }
  }

  /*
   * 「一扇窗 = 当前会话的舞台」。
   *
   * 工作台窗口不是「每个会话各留一扇、谁也不动」，而是跟着会话走的**同一个舞台**：
   *   - 窗键就是工作台 id（`ppt-workbench`），永远只有一扇；
   *   - 地址是 `<路径>/s/<会话id>/`，会话换了就把地址换掉，iframe 重新加载到新会话；
   *   - 内容在服务端按会话持久化（`<sessionsHome>/<会话id>/deck.json`），重载不丢，
   *     切回去还是上次那份。
   *
   * 这就是会话窗口本身的体验：切到哪个会话，眼前就是哪个会话的舞台。
   */
  /*
   * 「当前会话」的快照有两种形状：侧栏给字符串，聊天视图给 Session 绑定对象
   * （`{ key: sessionId, ... }`，absent 时 key 是 undefined）。统一在这里认。
   */
  function sessionIdOfSnapshot(value) {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object' && typeof value.key === 'string') return value.key
    return ''
  }

  function shortSessionId(sid) {
    var text = String(sid || '').trim()
    if (!text) return ''
    var match = text.match(/([0-9a-f]{8})-[0-9a-f]{4}/i)
    if (match) return match[1]
    return text.slice(0, 8)
  }

  /*
   * 窗口的稳定键：工作台 id（或路径）。**不带会话**——会话写在地址里（见
   * surfaceWindowUrl），所以换会话只会换地址，不会多出一扇窗。
   */
  function surfaceWindowId(one, sid) {
    if (!one) return ''
    return String(one.id || one.path || one.url || '')
  }

  /*
   * 会话写在地址里，不写在 query 里：`/capyclaw/ppt/s/<会话id>/`。
   *
   * 服务宿主（service-host）在挂载前缀之后允许再挂一层 `/s/<会话id>`，会把它剥掉
   * 再交给工作台自己的路由，所以相对资源（`./app.js`）和相对 API（`api/...`）
   * 一行都不用改；页面只要读自己的 pathname 就知道「我属于哪个会话」。
   * 复制链接、刷新、在新标签页打开，会话归属都还在——query 形式做不到这点，
   * 它只在地址本来就没法拼路径段时（例如带 query 的第三方地址）才退回。
   */
  function surfaceWindowUrl(one, sid) {
    if (!one) return ''
    var text = String(one.path || one.url || '')
    if (!text) return ''
    var raw = text
    var query = ''
    var hash = ''
    var cut = text.indexOf('#')
    if (cut >= 0) { hash = text.slice(cut); text = text.slice(0, cut) }
    cut = text.indexOf('?')
    if (cut >= 0) { query = text.slice(cut); text = text.slice(0, cut) }
    /* 已经带了会话段就先摘掉：换会话时这个函数会被重新调用，必须能反复收敛，
     * 否则会拼成 `/s/A/s/B/`。 */
    var base = text.replace(/\/s\/[A-Za-z0-9][A-Za-z0-9._~-]{0,127}(?=\/|$)/, '').replace(/\/+$/, '')
    var session = String(sid || '').trim()
    /* 不知道会话就原样返回：尾斜杠、query、hash 都是宿主给的地址，不要去动它。 */
    if (!session) return raw
    return base + '/s/' + encodeURIComponent(session) + '/' + query + hash
  }

  /*
   * 换会话：把已经在开的工作台窗**指向新会话**（窗还是那一扇，地址换掉）。
   *
   * 键不变、只换 `meta.sessionId` 与 `meta.url`，所以不会多出一扇窗；iframe 会重新
   * 加载到 `/capyclaw/<名字>/s/<新会话id>/`。内容是服务端按会话存的，重载不丢。
   *
   * 旧窗（改动前开的、meta 里没有 kind/sessionId）也一起指过来：路径与某个工作台
   * 对上就算它。会话产物窗走网关路径（`/s/<会话id>/f/…`），对不上，不会被动到。
   */
  function retargetSurfaces(state, sid, surfaces) {
    if (!state || !state.panels) return null
    var session = String(sid || '').trim()
    if (!session) return null
    var surfacePaths = (Array.isArray(surfaces) ? surfaces : []).map(function (one) {
      return String((one && one.path) || '').replace(/\/+$/, '')
    }).filter(Boolean)
    function isSurface(meta) {
      if (meta.kind) return meta.kind === 'surface'
      var tray = String(meta.path || '').replace(/\/+$/, '')
      return !!tray && surfacePaths.indexOf(tray) >= 0
    }
    var changed = false
    var panels = {}
    Object.keys(state.panels).forEach(function (id) {
      var panel = state.panels[id]
      var meta = (panel && panel.meta) || {}
      if (!isSurface(meta)) { panels[id] = panel; return }
      var url = surfaceWindowUrl({ path: meta.path || meta.url, url: meta.url }, session)
      if (String(meta.sessionId || '') === session && String(meta.url || '') === url) {
        panels[id] = panel
        return
      }
      changed = true
      panels[id] = Object.assign({}, panel, {
        meta: Object.assign({}, meta, { sessionId: session, url: url }),
      })
    })
    if (!changed) return null
    return Object.assign({}, state, { panels: panels })
  }

  /*
   * iframe 的 sandbox 分档。
   *
   * 以前窗口指 `http://127.0.0.1:<port>` 是**跨源**的，浏览器白送一层隔离。
   * 统一入口把地址搬到 `/s/<会话id>/` 之后变成**同源**：托管的 HTML 里
   * 一行 `parent.localStorage` 就能摸到主界面的登录态。所以：
   *   - 静态产物 / 目录 / 第三方页面：只给 `allow-scripts`，**绝不给
   *     allow-same-origin**（给了就等于没沙箱）；
   *   - 自家工作台（`path` 行，或 app 条目）：**根本不要 sandbox 属性**。
   *     工作台和宿主同源，启动时就要读自己的 localStorage / cookie；
   *     套一个不带 allow-same-origin 的沙箱，它第一行就读崩
   *     （SecurityError: The document is sandboxed and lacks the 'allow-same-origin' flag），
   *     页面永远停在「正在装载编辑器…」。
   */
  function sandboxFor(one) {
    if (!one) return ''
    if (one.path) return ''
    if (one.itemKind === 'app') {
      return 'allow-scripts allow-same-origin allow-forms allow-downloads allow-popups'
    }
    return 'allow-scripts allow-forms allow-popups'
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

  /** 把 /state 归一成三种视图状态；宿主报错必须透出，不能伪装成空列表。 */
  function stateView(data) {
    var error = data && data.ok === false ? String(data.error || '宿主半不可用') : ''
    var sessions = data && Array.isArray(data.sessions) ? data.sessions : []
    var surfaces = data && Array.isArray(data.surfaces) ? data.surfaces : []
    if (error) return { kind: 'error', error: error, sessions: [], surfaces: [] }
    if (sessions.length === 0 && surfaces.length === 0) {
      return { kind: 'empty', error: '', sessions: [], surfaces: [] }
    }
    return { kind: 'list', error: '', sessions: sessions, surfaces: surfaces }
  }

  /** 徽标上的数字：会话页 + 它的产物 + 工作台，都是「能点开的东西」。 */
  function surfaceCount(view) {
    if (!view || view.kind !== 'list') return 0
    var total = view.surfaces.length
    for (var i = 0; i < view.sessions.length; i += 1) total += 1 + view.sessions[i].items.length
    return total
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

  /* 面板里可能存着半残几何（旧版本把 undefined 的字段写丢了）：四个数不全是有限数，就当它没有。 */
  function finiteRect(panel) {
    if (!panel) return null
    var keys = ['x', 'y', 'w', 'h']
    for (var i = 0; i < keys.length; i++) {
      if (typeof panel[keys[i]] !== 'number' || !isFinite(panel[keys[i]])) return null
    }
    return { x: panel.x, y: panel.y, w: panel.w, h: panel.h }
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
      var panels = parsed.panels && typeof parsed.panels === 'object' ? parsed.panels : {}
      var order = Array.isArray(parsed.order) ? parsed.order : []
      /*
       * 自愈：0.1.12 的 openPanel 会把没有 x/y/w/h 的面板写进 localStorage（undefined 被
       * JSON.stringify 丢掉）。这种面板在 fitRect 里会变成 NaNpx：窗口掉到左上角、正好压在
       * dsh 的标题栏拖拽条里，✕ 点不动，刷新也回不来。读回来时补回默认落位。
       */
      var vp = null
      order.forEach(function (id, index) {
        var one = panels[id]
        if (!one || finiteRect(one)) return
        vp = vp || viewport()
        panels[id] = Object.assign({}, one, initialRect(index, vp))
      })
      /*
       * 会话窗不再用 iframe 复刻页：surface-suite 能把 dsh 自己的会话面板整块搬进浮窗
       * （`__CAPYCLAW_NATIVE_CHAT__`），那才是「完全照搬 dsh 自己的会话窗口」——同一个
       * React 节点、同一套消息渲染、同一套主题。旧版本开过的 chatbox iframe 窗读回来时
       * 直接丢掉，别让它每次刷新都重新张开；点那一行会重开（宿主没装 surface-suite 时
       * 仍退回 iframe 窗）。
       */
      order = order.filter(function (id) {
        var meta = (panels[id] && panels[id].meta) || {}
        var path = String(meta.path || meta.url || '')
        var legacy = String(meta.id || '') === 'chatbox' || path.indexOf('/capyclaw/chatbox') >= 0
        if (legacy) delete panels[id]
        return !legacy
      })
      return {
        panels: panels,
        order: order,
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

  /* 「回主窗」：把浮窗里的这块内容交回主区（surface-suite 把它铺满主窗），再关掉浮窗。
   * 主区和浮窗只是载体 —— 同一份内容、同一套存储，换的只是它现在画在哪。 */
  function sendToMain(one, id) {
    var ui = typeof window !== 'undefined' ? window.__CAPYCLAW_SURFACE_UI__ : null
    var target = String((one && (one.baseId || one.id)) || '')
    if (target && ui && typeof ui.promote === 'function') ui.promote(target)
    removePanel(id)
  }

  /* 「⇄ 互换」：整体换位交给 surface-suite（它同时够得着会话与主窗），
   * 它不在（没装）时退回「把这一页交回主区」这套老行为，至少不会点了没反应。 */
  function swapCarrier(one, id) {
    var ui = typeof window !== 'undefined' ? window.__CAPYCLAW_SURFACE_UI__ : null
    if (ui && typeof ui.swap === 'function' && ui.swap()) return
    sendToMain(one, id)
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

  /**
   * 打开（或提到最上面）一扇窗。放在模块作用域是为了能单测：
   * 它以前长在 Hud 里，几何继承那段写错了字段名也没人测得到（0.1.12 的左上角回归）。
   */
  function openPanelWith(one, surface, sid, rect) {
    /* 工作台窗的键就是工作台 id：一扇窗、跟着会话换地址（见表面注释）。 */
    var id = surface ? surfaceWindowId(one) : (one.id || one.path || one.url)
    if (!id) return null
    var current = store.get()
    var panels = Object.assign({}, current.panels)
    var order = current.order.slice()
    /*
     * 表面之间**共用一扇窗**：ppt 工作台与会话小窗是同一个窗口资源，不是两扇。
     * 点开一个新的表面，就把它前面那扇表面关掉，只保留几何位置 —— 用户看到的是
     * 「同一扇窗换了内容」，而不是越来越多的小窗。
     */
    var inherited = null
    if (surface) {
      order.forEach(function (other) {
        if (other === id) return
        var otherMeta = (panels[other] && panels[other].meta) || {}
        if (otherMeta.kind !== 'surface') return
        /* 几何按面板真实的字段名（x/y/w/h）继承；以前写成了 left/top/width/height，
         * 拿到四个 undefined 却仍是真值，反而把 initialRect 的兜底整个跳过。 */
        var box = finiteRect(panels[other])
        if (!inherited && box) inherited = box
        delete panels[other]
      })
      order = order.filter(function (x) { return panels[x] !== undefined || x === id })
    }
    var existing = panels[id]
    var placed = finiteRect(rect) || inherited || initialRect(order.length, viewport())
    panels[id] = existing
      ? Object.assign({}, existing, { folded: false }, finiteRect(rect) || {})
      : Object.assign(placed, {
        folded: false,
        max: false,
        /* meta 里带上 path/itemKind：窗口标题、iframe 地址与 sandbox 档位都要靠它。
         * 工作台行再带 kind/baseId/sessionId，换会话时才知道该把哪扇窗搬走。 */
        meta: {
          id: id,
          kind: surface ? 'surface' : '',
          baseId: surface ? String(one.id || one.path || '') : '',
          sessionId: surface ? sid : String(one.sessionId || ''),
          title: one.title || '',
          url: surface ? surfaceWindowUrl(one, sid) : (one.url || one.path || ''),
          path: one.path || '',
          itemKind: one.itemKind || '',
          sessionShort: one.sessionShort || '',
          name: one.name || '',
        },
      })
    /* order 上面已按表面的合并规则过滤过，这里只保证 id 排在最后（最上面一扇）：
     * 以前又写了一次 `var order = current.order.filter(...)`，用同名 var 覆盖掉前面
     * 已经算好的结果（见 git 里的 b836a875）。 */
    order = order.filter(function (x) { return x !== id && panels[x] !== undefined })
    order.push(id)
    var next = { panels: panels, order: order, open: false }
    store.set(next)
    return next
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
      }, one.title || one.path || one.id || '界面'),
      e('span', { style: { fontSize: '11px', color: C.muted, whiteSpace: 'nowrap' } }, endpointLabel(one))),
    e('span', { style: { display: 'flex', alignItems: 'center', gap: '2px', flex: '0 0 auto' } },
      controlButton('fold', 'fold', box.folded ? '展开' : '折叠', box.folded ? '▾' : '▬'),
      controlButton('max', 'maximize', box.max ? '还原大小' : '最大化', box.max ? '❐' : '□'),
      controlButton('close', 'close', '关闭', '✕', true)))

    /* 工作台不套沙箱（它要读自己的存储），静态产物才套 —— 见 sandboxFor。 */
    var sandbox = sandboxFor(one)
    var frameProps = {
      src: absoluteUrl(one.url),
      referrerPolicy: 'no-referrer',
      title: (one.title || one.path || one.id || 'surface') + ' 预览',
      style: { width: '100%', height: '100%', border: '0', display: 'block', background: C.base },
    }
    if (sandbox) frameProps.sandbox = sandbox
    var body = box.folded
      ? null
      : e('div', { style: { position: 'relative', flex: '1 1 auto', minHeight: 0, background: C.base } },
        e('iframe', frameProps))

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

    /* 统一的窗口外壳（surface-suite 提供，`window.__CAPYCLAW_WINDOW_FRAME__`）：
     * 会话原生浮窗、PPT 工作台浮窗、以后任何子窗都是同一套 —— 同一圈描边和投影、
     * 同一条「指针贴上沿才浮出」的胶囊（⠿ 拖动 / 回主窗 / 收起 / 最大化 / ✕）、
     * 同一个右下角缩放手柄。没有它（没装 surface-suite）才退回下面那套自带表头的窗。 */
    var Frame = typeof window !== 'undefined' ? window.__CAPYCLAW_WINDOW_FRAME__ : null
    if (Frame) {
      var frameActions = []
      if (one.kind === 'surface' && (one.baseId || one.id)) {
        frameActions.push({
          key: 'swap',
          label: '⇄ 互换',
          title: '和主窗（聊天区里的会话）互换位置',
          onClick: function () { swapCarrier(one, one.id) },
        })
      }
      frameActions.push({
        key: 'fold',
        label: box.folded ? '展开' : '收起',
        title: box.folded ? '展开' : '收起',
        onClick: onFold,
      })
      if (!box.folded) {
        frameActions.push({
          key: 'maximize',
          label: box.max ? '还原' : '最大化',
          title: box.max ? '还原大小' : '最大化',
          onClick: onMax,
        })
      }
      return e(Frame, {
        variant: 'frame',
        rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
        title: one.title || one.path || one.id || '界面',
        subtitle: endpointLabel(one),
        z: z,
        background: C.base,
        surfaceColor: C.layer,
        surfaceTextColor: C.text,
        radius: 16,
        folded: box.folded,
        foldedHeight: W.foldedHeight,
        /* 折叠成一指高的条时没有内容可认，胶囊常驻，标题和按钮都还看得见。 */
        pinned: box.folded,
        maximized: box.max,
        onFocus: onFocus,
        onCommit: onCommit,
        moveRect: function (start, dx, dy) { return moveRect(start, dx, dy, viewport(), box.folded) },
        resizeRect: function (start, dx, dy) { return resizeRect(start, 'se', dx, dy, viewport(), box.folded) },
        actions: frameActions,
        onClose: onClose,
        children: box.folded ? null : e('div', {
          /* 外壳换了，这枚标记不能丢：调试、截图与自动化都靠它认「这扇是 portal-hud 的窗」。 */
          'data-capyclaw-portal-card': one.id || one.url || '',
          'aria-label': (one.title || one.path || one.id || '界面') + ' · ' + endpointLabel(one),
          style: { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column' },
        }, e('iframe', frameProps)),
      })
    }

    return e('section', {
      'data-capyclaw-portal-card': one.id || one.url || '',
      'data-interaction': interaction || undefined,
      'aria-label': (one.title || one.path || one.id || '界面') + ' · ' + endpointLabel(one),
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
        /* 最后一层兜底：几何不全就不 fit 它，退回默认落位。宁可错位，也不出 NaNpx。 */
        : fitRect(finiteRect(box) || initialRect(order.indexOf(id), vp), vp, box.folded)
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

  /*
   * 当前会话 id。
   *
   * 宿主把「现在在看哪个会话」放在两个地方：`uiSession.adapter.current`（聊天视图
   * 当前绑定的 Session，快照的 `key` 就是会话 id）和 `sidebarRight.mounted`
   * （侧栏认为在屏上的会话，右栏有活动面板时会被置空）。先读前者，读不到再读后者，
   * 两个都没有才返回空串——工作台退回「全局一扇窗」，不能让一块可选能力把整个
   * 浮标拖下水。
   *
   * 走 `ctx.get()` 而不是 `ctx.sidebarRight`：Cordis 的 ctx 是 Proxy，没在
   * `inject` 里声明过的服务直接点属性会抛错（docs/reports/real-dsh-verification.md
   * §3.2），而 `ctx.get()` 对没装配的服务只返回 undefined。
   */
  function useActiveSession(ctx) {
    var pair = React.useState('')
    var sid = pair[0]
    var setSid = pair[1]
    React.useEffect(function () {
      function service(name) {
        try {
          return ctx && typeof ctx.get === 'function' ? ctx.get(name) : null
        } catch (error) {
          return null
        }
      }
      /* 第一优先：`uiSession.adapter.current` —— 聊天视图当前绑定的那个会话。
       * 它的快照是 Session 绑定对象，`key` 就是会话 id（absent 时 key 为 undefined）。
       *
       * 第二优先：`sidebarRight.mounted`。它**不能单独用**：宿主的同步逻辑是
       * `show(panelInfo.activePanelId === null ? selected?.sessionId : void 0)`，
       * 右栏有活动面板时会被置成 undefined —— 只看它，浮标会以为「不知道在哪个会话」，
       * 舞台就一直停在旧会话那一页。 */
      var sources = []
      var ui = service('uiSession')
      var current = ui && ui.adapter && ui.adapter.current
      if (current && typeof current.getSnapshot === 'function') sources.push(current)
      var sidebar = service('sidebarRight')
      var mounted = sidebar && sidebar.mounted
      if (mounted && typeof mounted.getSnapshot === 'function') sources.push(mounted)
      if (!sources.length) return undefined
      function pick(source) {
        var value
        try { value = source.getSnapshot() } catch (error) { return '' }
        return sessionIdOfSnapshot(value)
      }
      function read() {
        var chosen = ''
        for (var index = 0; index < sources.length; index += 1) {
          chosen = pick(sources[index])
          if (chosen) break
        }
        setSid(chosen)
      }
      read()
      var unsubscribes = []
      for (var index = 0; index < sources.length; index += 1) {
        if (typeof sources[index].subscribe === 'function') unsubscribes.push(sources[index].subscribe(read))
      }
      return function () {
        for (var at = 0; at < unsubscribes.length; at += 1) {
          if (typeof unsubscribes[at] === 'function') unsubscribes[at]()
        }
      }
    }, [])
    return sid
  }

  /* 自诊：浮标住在本会话的窗口里，用户看到的和它知道的不一致时，光靠截图猜不动。
     把「我这半读到了什么」上报给宿主半的 /__portal_hud__/diag，排障时能直接读。 */
  function diagPost(payload) {
    try {
      var body = JSON.stringify(payload || {})
      if (typeof fetch !== 'function') return
      fetch('/__portal_hud__/diag', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: body,
        keepalive: true,
      }).catch(function () {})
    } catch (error) {
      /* 自诊失败不能影响浮标本身 */
    }
  }

  /* 把「当前会话」的几种可能来源都读一遍：谁有值、谁为空，一眼能看出是哪一层没接上。 */
  function probeSessionSources(ctx) {
    var out = {}
    function service(name) {
      try {
        return ctx && typeof ctx.get === 'function' ? ctx.get(name) : null
      } catch (error) {
        out[name + 'Error'] = String((error && error.message) || error)
        return null
      }
    }
    try {
      var sidebar = service('sidebarRight')
      var mounted = sidebar && sidebar.mounted
      out.mounted = mounted && typeof mounted.getSnapshot === 'function' ? String(mounted.getSnapshot() || '') : ''
    } catch (error) {
      out.mountedError = String((error && error.message) || error)
    }
    try {
      var ui = service('uiSession')
      var current = ui && ui.adapter && ui.adapter.current
      var snapshot = current && typeof current.getSnapshot === 'function' ? current.getSnapshot() : null
      out.uiSessionKey = snapshot ? String(snapshot.key || '') : ''
    } catch (error) {
      out.uiSessionError = String((error && error.message) || error)
    }
    try {
      var layout = service('layout')
      var panel = layout && layout.panelInfo
      var info = panel && typeof panel.getSnapshot === 'function' ? panel.getSnapshot() : null
      out.activePanelId = info && info.activePanelId ? String(info.activePanelId) : ''
    } catch (error) {
      out.panelError = String((error && error.message) || error)
    }
    return out
  }

  /*
   * 「会话小窗」这一行进哪条路？
   *
   * 以前是开一扇 iframe 窗，指到 `/capyclaw/chatbox/` —— 那是 chatbox-suite 另画的
   * 一个聊天页：自己的标题行、自己的气泡、自己的输入框。长得像，但**不是** dsh 自己的
   * 渲染（工具卡、思考块、markdown、模型选择全不一样），用户一眼就看出「不是复刻」。
   *
   * surface-suite 提供了另一条路：把 dsh 正在渲染的那块会话面板（标题 + 页签 + 消息 +
   * 输入框）整块 `position:fixed` 钉到浮窗位置上，内容是**原样的 React 节点**。
   * 只要它在，会话行就走这条；不在（没装/被禁用）就退回 iframe 窗，至少还能看。
   */
  function nativeChatFor(one, surface) {
    if (!surface || !one) return null
    var path = String(one.path || one.url || '')
    var conversation = String(one.id || '') === 'chatbox' || path.indexOf('/capyclaw/chatbox') === 0
    if (!conversation) return null
    var api = typeof window !== 'undefined' ? window.__CAPYCLAW_NATIVE_CHAT__ : null
    if (!api || typeof api.open !== 'function') return null
    return api
  }

  /* 当前会话 id 的副本：主区「收进浮窗」从一个异步点击里进来，拿不到 Hook 的闭包。 */
  var hudSid = ''

  /*
   * 主区「收进浮窗」的入口（surface-suite 的主窗工具条调的）：把手上的表面交给窗口层，
   * 按同一条规则开窗 —— 工作台之间共用一扇窗，地址跟着当前会话走。
   */
  function openSurfaceWindow(surfaceLike) {
    if (!surfaceLike) return null
    var id = String(surfaceLike.id || surfaceLike.path || '')
    if (!id) return null
    var one = {
      id: id,
      title: String(surfaceLike.label || surfaceLike.title || id),
      path: String(surfaceLike.route || surfaceLike.path || ''),
    }
    var surface = { id: id, label: one.title, route: one.path, kind: String(surfaceLike.kind || 'workbench') }
    /* rect 是互换位置时给的落点：会话腾出来的那块地方，开着就是它。 */
    return openPanelWith(one, surface, hudSid, finiteRect(surfaceLike.rect))
  }

  /* 最上面那扇表面窗：互换位置时要知道「副窗现在是谁、占着哪儿」。 */
  function currentSurfaceWindow() {
    var state = store.get()
    var order = (state && state.order) || []
    for (var i = order.length - 1; i >= 0; i--) {
      var id = order[i]
      var box = state.panels && state.panels[id]
      if (!box || !box.meta || box.meta.kind !== 'surface') continue
      return {
        id: id,
        title: box.meta.title || id,
        route: box.meta.path || box.meta.url || '',
        rect: finiteRect(box),
      }
    }
    return null
  }

  function Hud(props) {
    var ctx = props && props.ctx
    var state = useStore()
    var sid = useActiveSession(ctx)
    var open = !!state.open
    var dataState = React.useState({ ok: true, sessions: [], surfaces: [] })
    var data = dataState[0]; var setData = dataState[1]

    /* 会话一换，舞台就换：把已开的工作台窗指向新会话（见 retargetSurfaces）。
     * 第一次拿到会话 id 时也走这里，把改动前开的旧窗一起指过来。 */
    React.useEffect(function () {
      hudSid = sid
      var current = store.get()
      /* surfaces 只用来认出「改动前开的旧窗」（meta 里还没 kind），拿宿主给的那份就够。 */
      var next = retargetSurfaces(current, sid, data && data.surfaces)
      if (next) store.set(next)
      var probe = probeSessionSources(ctx)
      probe.from = 'hud'
      probe.sid = sid
      probe.href = String(location.href || '')
      probe.panels = Object.keys((current && current.panels) || {}).join(',')
      diagPost(probe)
    }, [sid])

    function setOpen(next) {
      store.set(Object.assign({}, store.get(), { open: next }))
    }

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

    function openPanel(one, surface) {
      /* 会话行：把 dsh 自己的会话面板搬进浮窗，而不是开一扇复刻页。再点一次收回去。 */
      var native = nativeChatFor(one, surface)
      if (native) {
        var already = typeof native.isOpen === 'function' && native.isOpen()
        if (already && typeof native.close === 'function') {
          native.close()
          setOpen(false)
          return
        }
        /* 现场没有会话面板（比如停在别的页面）时 open() 会返回 false：那时退回 iframe 窗，
         * 至少点得开，而不是「点了没反应」。 */
        if (native.open() !== false) {
          setOpen(false)
          return
        }
      }
      openPanelWith(one, surface, sid)
    }

    var view = stateView(data)
    var total = surfaceCount(view)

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
      title: '界面（这个工作区现在有哪些页面）',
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

    function rowOf(one, surface) {
      var key = surface ? surfaceWindowId(one) : (one.id || one.path || one.url)
      var opened = !!state.panels[key]
      var folded = opened && state.panels[key].folded
      /* 工作台行按「当前会话」显示：标签里带短会话号，开窗也开在这个会话下。 */
      var shown = surface && sid ? Object.assign({}, one, { kind: 'surface', sessionId: sid }) : one
      var trailing = Number(one.itemCount) > 0
        ? e('span', {
          style: {
            flex: '0 0 auto', minWidth: '26px', padding: '1px 6px', borderRadius: '9px',
            background: C.layer2, color: C.text, fontSize: '11px', fontWeight: 600, textAlign: 'center',
          },
        }, badgeText(one.itemCount))
        : null
      /* 会话页和工作台都是「表面」：点这里把它换到主窗那块大区域上（surface-suite 提供）。 */
      var surfaceSheetId = surface
        ? 'workbench:' + String(one.id || '').replace(/-workbench$/i, '')
        : (one.sessionId || sid ? 'conversation:' + (one.sessionId || sid) : '')
      var mainButton = surfaceSheetId
        ? e('span', {
          role: 'button',
          tabIndex: 0,
          title: '放到主窗（主窗和浮窗只是载体，可以互相搬）',
          onClick: function (event) {
            event.stopPropagation()
            var ui = window.__CAPYCLAW_SURFACE_UI__
            if (!ui) { setHint('表面层还没就绪：请确认 @capyclaw/surface-suite 已启用'); return }
            ui.promote(surfaceSheetId)
            setOpen(false)
          },
          style: {
            flex: '0 0 auto', padding: '2px 7px', borderRadius: '9px', border: '1px solid ' + C.border2,
            color: C.muted, fontSize: '11px', cursor: 'pointer', userSelect: 'none',
          },
        }, '主窗')
        : null
      /* 会话行多一个入口：把 dsh 自己的会话窗口整块搬进浮窗（surface-suite 提供）。 */
      var nativeButton = !surface && (one.sessionId || sid)
        ? e('span', {
          role: 'button',
          tabIndex: 0,
          title: '把原生会话窗口搬进浮窗（标题、页签、消息、输入框都是原生的）',
          onClick: function (event) {
            event.stopPropagation()
            var api = window.__CAPYCLAW_NATIVE_CHAT__
            if (!api) return
            api.open()
            setOpen(false)
          },
          style: {
            flex: '0 0 auto', padding: '2px 7px', borderRadius: '9px', border: '1px solid ' + C.border2,
            color: C.muted, fontSize: '11px', cursor: 'pointer', userSelect: 'none',
          },
        }, '浮窗')
        : null
      return e('button', {
        key: key,
        type: 'button',
        onClick: function () { openPanel(one, surface) },
        title: endpointLabel(shown) + '\n点一下打开/还原窗口',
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
        }, one.title || endpointLabel(shown) || key),
        e('div', {
          style: { fontSize: '11px', color: C.muted, marginTop: '2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
        }, endpointLabel(shown) + (one.lastAt ? ' · ' + timeLabel(one.lastAt) : '') +
           (folded ? ' · 已折叠' : opened ? ' · 已打开' : ''))),
      mainButton,
      nativeButton,
      trailing)
    }

    var groups = []
    if (view.kind === 'list') {
      /* 工作台排在最前，并且标题写明「属于哪个会话」：切会话时这一行会立刻变，
       * 不再是「一个和会话无关的全局入口」。 */
      if (view.surfaces.length) {
        groups.push({
          key: 'surface',
          title: sid ? '工作台 · 会话 ' + shortSessionId(sid) : '工作台（未识别会话）',
          rows: view.surfaces,
          surface: true,
        })
      }
      view.sessions.forEach(function (session) {
        var pageRow = {
          id: session.sessionId + '/page',
          title: session.label || ('会话 ' + session.sessionShort),
          url: session.pageUrl,
          itemKind: 'file',
          sessionShort: session.sessionShort,
          itemCount: Number(session.itemCount) || 0,
          lastAt: session.updatedAt,
          name: '这一页',
        }
        /* 「当前」只认真正的当前会话（客户端侧栏），不认服务端按 updatedAt 的猜测。 */
        var current = sid ? session.sessionId === sid : !!session.current
        groups.push({
          key: 'session:' + session.sessionId,
          title: session.sessionShort + (current ? ' · 当前' : ''),
          rows: [pageRow].concat(session.items),
        })
      })
    }

    var rows = view.kind === 'error'
      ? e('div', { style: { padding: '14px 12px', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', lineHeight: 1.5 } }, view.error)
      : view.kind === 'empty'
      ? e('div', { style: { padding: '18px 12px', color: C.muted, fontSize: '12px', textAlign: 'center', lineHeight: 1.6 } },
        '这个工作区还没有界面。发一次产物、或打开一次工作台，这里就会出现。')
      : groups.map(function (group) {
        return e('div', { key: group.key },
          e('div', {
            style: { fontSize: '10px', color: C.muted, padding: '6px 4px 2px', letterSpacing: '.04em' },
          }, group.title),
          group.rows.map(function (one) { return rowOf(one, group.surface) }))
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
      e('span', { style: { fontSize: '13px', fontWeight: 600 } }, '界面'),
      e('span', {
        style: { fontSize: '11px', color: C.muted, padding: '1px 6px', borderRadius: '9px', background: C.layer2 },
      }, '共 ' + total + ' 个' + (openedCount > 0 ? ' · ' + openedCount + ' 扇窗口' : '')),
      e('span', { style: { flex: '1 1 auto' } })),
      e('div', { style: { padding: '8px', overflowY: 'auto', flex: '1 1 auto' } }, rows),
      e('div', {
        style: { padding: '7px 12px', borderTop: '1px solid ' + C.border, fontSize: '11px', color: C.muted, minHeight: '14px' },
      }, '点一行在这里开一扇窗口'))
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
      /* 浮标要知道当前会话，才能把工作台窗口挂到会话名下；这里只多传一个 ctx。 */
      function HudWithContext() { return e(Hud, { ctx: ctx }) }
      try {
        ctx.slots.inject(SLOT, function () {
          var disposers = [
            ctx.slots.register({ name: SLOT, id: 'capyclaw-portal-hud', order: 90 }, HudWithContext),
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
      /* 给同一页里的其它插件（主窗工具条的「收进浮窗」、快捷键、控制台）一个入口：
       * 打开/关闭的是同一批窗口，走的是同一套几何与合窗规则。 */
      window.__CAPYCLAW_PORTAL_HUD__ = {
        open: function (surfaceLike) { return openSurfaceWindow(surfaceLike) },
        close: function (id) { if (id) removePanel(id) },
        list: function () { return store.get().order.slice() },
        current: function () { return currentSurfaceWindow() },
        swap: function (one) { swapCarrier(one || currentSurfaceWindow(), null) },
      }
    },
    __internals: {
      W: W,
      STORE_KEY: STORE_KEY,
      badgeText: badgeText,
      endpointLabel: endpointLabel,
      surfaceCount: surfaceCount,
      /* 网关条目的是相对地址，且同源之后要靠 sandbox 把隔离要回来 —— 这两件事
       * 都是纯函数，单独暴露出来以便渲染测试直接断言。 */
      absoluteUrl: absoluteUrl,
      sandboxFor: sandboxFor,
      /* 「一扇窗 = 当前会话的舞台」的三件套：短名、窗口键（不含会话）、窗口地址
       * （会话写在地址里）；换会话时靠 retargetSurfaces 把地址指过去。 */
      shortSessionId: shortSessionId,
      /* 「当前会话」的两种快照形状（字符串 / Session 绑定对象）都在这里认。 */
      sessionIdOfSnapshot: sessionIdOfSnapshot,
      surfaceWindowId: surfaceWindowId,
      surfaceWindowUrl: surfaceWindowUrl,
      retargetSurfaces: retargetSurfaces,
      stateView: stateView,
      viewport: viewport,
      fitRect: fitRect,
      finiteRect: finiteRect,
      initialRect: initialRect,
      moveRect: moveRect,
      resizeRect: resizeRect,
      readStored: readStored,
      store: store,
      /* 开窗的状态迁移（几何继承 + 表面合窗 + order 提顶），单测直接调它。 */
      openPanel: openPanelWith,
      /* 会话行该不该走「原生搬入」而不是 iframe 复刻页（宿主装了 surface-suite 才走）。 */
      nativeChatFor: nativeChatFor,
      /* 主区 ↔ 浮窗的换位：互换（交给 surface-suite 整体搬）与「收进浮窗」（按表面开窗）。 */
      sendToMain: sendToMain,
      swapCarrier: swapCarrier,
      currentSurfaceWindow: currentSurfaceWindow,
      openSurfaceWindow: openSurfaceWindow,
      /* 窗口层本体（不含 portal 外壳）：SSR 里 portal 不渲染，测试直接渲染这一层。 */
      WindowsLayer: WindowsLayer,
      PortalLayer: PortalLayer,
      portalsToBody: !!(ReactDOM && typeof ReactDOM.createPortal === 'function'),
    },
  }

  return module.exports
}})
