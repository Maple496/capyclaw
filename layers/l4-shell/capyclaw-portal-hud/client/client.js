/**
 * portal-hud 浏览器半（0.4.0 起是「纯主区舞台」，不再有浮标清单）。
 *
 * 装载协议与其它 dsh 客户端插件一致：`window.__ModuleLoader__.load({ id, factory })`，
 * factory 里用 CJS 组装 Cordis 插件并返回 module.exports。
 *
 * 两半，都在这一份里：
 *   - `StageDriver`    挂 `shell.overlay`（order 90）：**无界面**的舞台大脑——轮询宿主
 *     `/state` 拿这个会话有哪些工作台、按内容闸自动摆窗、发 `capyclaw:stage`；渲染返回 null。
 *   - `PortalWindows`  挂 `shell.overlay`（order 91）：把页面嵌进主区（EmbeddedPanel）。
 *     **形态只有一种**：页面铺满主区，没有浮窗态、没有形态切换。
 *
 * 产物页/工作台怎么开进舞台：不再靠浮标清单，而是**通用链接拦截**——聊天里（或任何地方）
 * 点一个同源链接，只要它指向会话产物（`/s/<会话id>/…`）或已注册的工作台挂载路径，
 * 就拦下默认跳转、改在主区舞台里开一扇窗（见 `onStageLinkClick`）。修饰键/新标签意图放行。
 * 这是单一通用机制，不为某个特例单开端点或接口。
 *
 * 会话副窗（输入框正上方那扇）现在由 `@capyclaw/chat-slot` 接管（2026-11-30 从 caption-map 的
 * chat 半拆出；更早的 `@capyclaw/chat-dock` 已于 2026-11-28 退役）。chat-slot 通过 CSS 变量与
 * `data-capyclaw-chat-panel` 属性做 position:fixed 投影，不搬 DOM、不消费舞台协议，挂载时立起
 * `__CAPYCLAW_CHAT_DOCK_OWNER__` 让位标记。几何底座是 `@capyclaw/window-kit`（两包 require
 * 同一份，模块系统保证单实例）。本包与 chat-slot 互不 require：会话副窗停靠归 chat-slot，
 * 两包没有事件契约。本包只对外广播 window CustomEvent：
 *   - `capyclaw:stage` {topId,rect,count,sid}：账本顶层面板一变就发，这是通用通知，
 *     当前没有消费方（chat-dock 退役后停用），保留是为了新停靠实现能直接接上。
 *
 * 窗口方案照搬 univer-office 的 `uvf_*`：一个 fixed inset:0 z-index:1200 pointer-events:none
 * 的根层，窗口自身 pointer-events:auto；视口顶部让出 --dsh-frame-top-clearance（顶栏高度）。
 * 几何常量与算式（gutter/默认尺寸/层叠/夹算式/DOM 探针）全在 window-kit，本包只引用。
 *
 * 业务侧不声明窗口几何：工作台就绪只把编辑地址记进活动台账，开不开窗由本包的
 * 内容闸（hasContent）与通用链接拦截决定。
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
  /*
   * React 18 起 `createRoot` 不在 `react-dom` 里，而在 `react-dom/client`：
   * 只 require('react-dom') 时 createRoot 是 undefined，自建 body 根的降级路径会
   * 静默什么都不渲染（noteMount('failed')），主区就永远空着——2026-12-13 那次
   * 「重启后一片黑、重载又偶尔正常」的真正分水岭就在这一行。
   * createPortal 仍在 `react-dom` 上，所以两者要合起来用：createRoot 取 client，
   * createPortal 取 legacy，缺哪个就退哪个。
   */
  var ReactDOM = (function () {
    var legacy = null
    var modern = null
    try { legacy = require('react-dom') } catch (error) { legacy = null }
    try { modern = require('react-dom/client') } catch (error) { modern = null }
    if (modern && typeof modern.createRoot === 'function') {
      if (legacy && typeof legacy.createPortal === 'function' && typeof modern.createPortal !== 'function') {
        try { modern.createPortal = legacy.createPortal } catch (error) { /* 只读对象就退回 legacy */ }
      }
      return typeof modern.createPortal === 'function' ? modern : legacy
    }
    return legacy
  })()


  /* 几何算式与 dsh DOM 探针的唯一底座（@capyclaw/window-kit）。chat-dock 也 require
   * 同一份 —— 模块系统保证 provider 先装载且记忆化，两个消费者拿到同一个实例。
   * 本包不再自带 WINDOW_KIT 定义，也不再有第二份算式。 */
  var WINDOW_KIT = require('@capyclaw/window-kit')

  /*
   * 两半都挂同一个整帧浮层插槽（框架级，不随会话切换卸载）：
   * 舞台大脑与窗口层只是同层里两个注册项，窗口层再用 createPortal 送到 body。
   * 早先窗口层挂 conversation.input.dock，被插槽祖先的 transform 当成
   * containing block，窗口因此被钉在屏幕底部（见 README「挂载」）。
   */
  var SLOT = 'shell.overlay'
  var PREFIX = '/__portal_hud__'
  var POLL_MS = 1500
  /* 冷启动排查探针：模块装载 / apply / 挂载结果各留一条落盘记录。
     页面一旦被判 hidden，DevTools 控制台就不可靠；而 localStorage 会立刻进 leveldb，
     事后可以直接从磁盘读出来，判断「重启后到底走到哪一步就停了」。 */
  function markPhase(name, extra) {
    try {
      window.localStorage.setItem('capy.phase.' + name, String(Date.now()) + (extra ? '|' + extra : ''))
    } catch (error) { /* 忽略 */ }
  }
  markPhase('module')
  /* StageDriver 是否真的被渲染过（slots 登记成功 ≠ 壳会渲染）。 */
  var stageAlive = false
  /* 保底空态墙的节点 id（见 apply 里的 ensureImperativeWall）。 */
  var IMPERATIVE_WALL_ID = 'capyclaw-imperative-wall'
  /* 挂载形态写进显式注册表：slots（0.2 浮层插槽）/ fallback（0.3 自建 body 根）/ failed。
     0.3 上这是「主区为什么空着」唯一能一眼看到的自证信息。 */
  function noteMount(mode, error) {
    try {
      var ns = window.__capyclaw || (window.__capyclaw = {})
      if (!ns.boot) ns.boot = {}
      ns.boot.portalHud = {
        mount: mode,
        error: error ? String((error && error.message) || error) : '',
        at: Date.now(),
      }
      markPhase('mount', mode)
    } catch (ignored) { /* 诊断记录失败不影响主流程 */ }
  }
  /*
   * v5：窗口键从「服务 id」变成「会话/条目」。v4 记的是老式直连地址的几何，
   * 与现在的同源路径键对不上，直接丢弃比留下一堆错位的空窗口干净。
   */
  var STORE_KEY = 'capyclaw.portalHud.v5'

  /* 窗口层用到的主题色（只有这两项；浮标/清单删掉后其余色不再有人用）。
   * 全走 dsh 主题变量，不写死色值——iframe 底色与提示文字亮暗主题都跟得上。 */
  var C = {
    base: 'var(--dsw-alias-bg-base)',
    muted: 'var(--dsw-alias-label-secondary)',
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
  function surfaceWindowId(one) {
    if (!one) return ''
    return String(one.id || one.path || one.url || '')
  }

  /* 窗口键与表面目录的 id 是**两套写法**：窗是 `ppt-workbench`，表面是 `workbench:ppt`。
   * 互换要两边都说得通，所以这一对转换只写在这里：`current()` 报出去、`open()` 认回来，
   * 别处不许各算一套 —— 算错的那个方向不会报错，只是浮窗里出现一块空白。 */
  function surfaceSheetId(one) {
    var id = String((one && (one.id || one.path)) || '')
    if (!id) return ''
    return 'workbench:' + id.replace(/-workbench$/i, '')
  }

  function surfaceWindowKey(id) {
    var text = String(id || '')
    if (text.indexOf('workbench:') === 0) return text.slice('workbench:'.length) + '-workbench'
    return text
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

  /* 拆出工作台基路径与会话段，供「就地换会话」判定用（与 surfaceWindowUrl 同一条收敛正则）。 */
  function surfaceBaseAndSession(url) {
    var text = String(url || '')
    var m = text.match(/\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/)
    var sid = m ? m[1] : ''
    var base = text.replace(/\/s\/[A-Za-z0-9][A-Za-z0-9._~-]{0,127}(?=\/|$)/, '').replace(/\/+$/, '')
    return { base: base, sid: sid }
  }

  /*
   * 换地址时决定「就地换会话」还是「硬重载」—— 切换提速的核心判定。
   * 整页重载要把 4.6MB 的编辑器 bundle 重新解析/挂载，是换会话慢的大头；
   * 同一工作台只换会话段时改发 postMessage，让已挂载的编辑器就地换 deck，免重载。
   * 仅当：无沙箱（同源工作台）、iframe 已装载、基路径相同、只有会话段变化，才就地。
   */
  function sessionSwitchPlan(prevUrl, nextUrl, loaded, sandbox) {
    if (prevUrl === nextUrl) return { mode: 'none', sid: '' }
    var a = surfaceBaseAndSession(prevUrl)
    var b = surfaceBaseAndSession(nextUrl)
    if (!sandbox && loaded && a.base && a.base === b.base && a.sid && b.sid && a.sid !== b.sid) {
      return { mode: 'post', sid: b.sid }
    }
    return { mode: 'reload', sid: b.sid }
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
   * 切到「没内容」的会话：把工作台窗收掉，露出宿主自己的主题背景板。
   * 只删表面窗（meta.kind==='surface'，或旧窗按 path 对工作台行认出来的），
   * 会话产物窗（网关 /s/<id>/f/… ）不动。没有可删的返回 null（不产生新状态）。
   */
  function dropSurfaceWindows(state, surfaces) {
    if (!state || !state.panels) return null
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
      if (isSurface(meta)) { changed = true; return }
      panels[id] = panel
    })
    if (!changed) return null
    var order = (state.order || []).filter(function (id) { return panels[id] !== undefined })
    return Object.assign({}, state, { panels: panels, order: order })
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

  /** 把 /state 归一成三种视图状态；宿主报错必须透出，不能伪装成空列表。
   *  舞台大脑只关心 surfaces（这个会话有哪些工作台）；产物页靠链接拦截开，不占清单。 */
  function stateView(data) {
    var error = data && data.ok === false ? String(data.error || '宿主半不可用') : ''
    var surfaces = data && Array.isArray(data.surfaces) ? data.surfaces : []
    /* 会话绑定的主区模式（宿主半从 work-store 会话模式锁读出）：选择由它驱动。
     * 三种视图都带上它，换会话/内容闸判定都要用。读不到就是 ''（无绑定 → 聊天窗）。 */
    var mode = String((data && data.mode) || '')
    if (error) return { kind: 'error', error: error, surfaces: [], mode: mode }
    if (!surfaces.length) return { kind: 'empty', error: '', surfaces: [], mode: mode }
    return { kind: 'list', error: '', surfaces: surfaces, mode: mode }
  }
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
        return WINDOW_KIT.FALLBACK_CLEARANCE_WINDOWS
      }
      if (html && html.getAttribute && html.getAttribute('data-platform') === 'darwin') {
        return WINDOW_KIT.FALLBACK_CLEARANCE_DARWIN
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
      top: WINDOW_KIT.GUTTER + frameTopClearance(),
    }
  }

  /*
   * 把窗口收进「这块地盘」：整块矩形收在视口内（尺寸大过它就先缩）。
   *
   * **只有这一份算式**：`WINDOW_KIT.fitRect`。会话浮窗（表面层的 `clampToViewport`）调的是
   * 同一个函数，两扇窗的边界不会在某个边角上分开。差别只有 `vp.top`：窗口层的窗要让出 dsh 顶栏。
   */
  function fitRect(rect, vp) {
    return WINDOW_KIT.fitRect(rect, vp)
  }

  /* 矩形判据用底座那一份（chat-dock 也是同一份）：面板里可能存着半残几何
   * （旧版本把 undefined 的字段写丢了），四个数不全是有限数就当它没有。 */
  function finiteRect(panel) {
    return WINDOW_KIT.finiteRect(panel)
  }

  function initialRect(index, vp) {
    var areaW = Math.max(1, vp.width - WINDOW_KIT.GUTTER * 2)
    var areaH = Math.max(1, vp.height - vp.top - WINDOW_KIT.GUTTER)
    var width = Math.min(WINDOW_KIT.DEFAULT_WIDTH, areaW)
    var height = Math.min(WINDOW_KIT.DEFAULT_HEIGHT, areaH)
    return fitRect({
      x: vp.width - WINDOW_KIT.GUTTER - width - (index || 0) * WINDOW_KIT.CASCADE,
      y: vp.top + (index || 0) * WINDOW_KIT.CASCADE,
      w: width,
      h: height,
    }, vp)
  }

  /* ---------------- 跨插槽共享的状态 ---------------- */

  function readStored() {
    try {
      var raw = localStorage.getItem(STORE_KEY)
      if (!raw) return { panels: {}, order: [] }
      var parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return { panels: {}, order: [] }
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
       * 只有一种形态：每一页都铺满主区（`layer: 'main'`），会话钉成停泊副窗。
       * 旧账本可能还留着浮窗形态（layer 空）或「换回原位」的 from —— 读回来一律
       * 升成主区、抹掉旧形态的标记。刷新丢掉的只是会话那枚 DOM 钉子，内容闸
       * 探回来之后会发 stage，chat-dock 听到就把会话重新钉上（见 StageDriver 里的 emitStage）。
       */
      order.forEach(function (id) {
        var one = panels[id]
        if (!one) return
        panels[id] = Object.assign({}, one, {
          layer: 'main',
          from: undefined,
          stowed: undefined,
          stowedBefore: undefined,
        })
      })
      /*
       * 会话副窗整块在 @capyclaw/chat-dock（同一个 React 节点、同一套消息渲染）。
       * 旧版本用 iframe 复刻会话页开过的 chatbox 窗读回来时直接丢掉，别让它每次刷新
       * 都重新张开；会话的钉/放/召回现在都归 chat-dock 管。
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
      }
    } catch (error) {
      return { panels: {}, order: [] }
    }
  }

  function persist(state) {
    try {
      var panels = {}
      Object.keys(state.panels).forEach(function (id) {
        var one = state.panels[id]
        panels[id] = {
          x: one.x, y: one.y, w: one.w, h: one.h,
          meta: one.meta || undefined,
        }
      })
      localStorage.setItem(STORE_KEY, JSON.stringify({ panels: panels, order: state.order }))
    } catch (error) { /* 隐私模式忽略 */ }
  }

  /* 空态由「这个会话有没有内容」决定（内容闸）：宿主半探会话级 /status，给每个工作台
   * 行挂 hasContent（ppt 即 has_deck，见 index.js withContent）；客户端 autoOpenPlan
   * 据此决定摆不摆窗 —— 有内容就展示，没内容露宿主自己的主题背景板。不再在浏览器侧
   * 记「用过哪扇」的小账：那份小账只认「开过」，认不出「这个会话到底有没有东西可看」。 */

  /**
   * 极简 store：舞台大脑与窗口半不在同一个渲染树里，靠它共享账本。
   * `set()` 落盘并广播；窗口层用 useStore 订阅它重渲染。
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

  /*
   * 关掉一扇窗 —— **只留给 API**（`api.close(id)`，别的插件或宿主直调）。
   *
   * 界面上没有走到这里来的路了：胶囊上没有 `✕`，也没有形态可翻。
   * 理由就是用户说的「已经不存在副窗口处于关闭的状态了」—— 这一扇窗是当前会话的舞台，
   * 它该一直在。保留这个入口是因为外部调用方（测试、宿主脚本）仍需要能把它清掉；
   * 清掉之后也不再自动摆回来（`autoOpenSpent`）。
   *
   * 舞台没了，钉着的会话副窗也就没有存在的理由：放它回主区正常布局
   * （这不是「关闭副窗」那个 stowed 态 —— 那是用户主动关副窗、PPT 继续满屏）。
   */
  function removePanel(id) {
    autoOpenSpent = true
    var state = store.get()
    var panels = Object.assign({}, state.panels)
    delete panels[id]
    store.set({
      panels: panels,
      order: state.order.filter(function (one) { return one !== id }),
    })
    emitStage()
  }

  /* ── 只有一种形态：页面铺满主区 ──────────────────
   * 用户的要求：「这个形态能不能改成只有一种，默认只有 ppt-suite 作为主窗口的那种形态，
   * 不再有原始形态，也不再支持切换」。所以：
   *
   *   每一页（工作台 / 产物）一律 `layer: 'main'`，挂进主区（见 EmbeddedPanel）。
   *   会话面板钉成停泊副窗那半截在 @capyclaw/chat-dock：本包发 capyclaw:stage，它听→钉/放。
   *
   * 没有右上角浮窗态，也没有「翻回去」这条路：开窗即主区（openPanelWith / placePanel），
   * 刷新读回来也是主区（readStored），内容闸探回来后发 stage，chat-dock 把会话重新钉上。
   * chat-dock 没装载时照旧只铺页面 —— 不算失败（两包互不依赖）。
   *
   * 「关闭副窗」是 chat-dock 的 API（nativeClose）：会话收起（stowed），召回按钮由
   * chat-dock 自己画（本包不再代管清单）。收起 / 展开（⠿ 单击）已随单形态定稿删掉：
   * 副窗没有把手，开着就是钉在输入框正上方。
   */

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
     * **只有一扇窗**：这一页就是工作台。换一个页面 = 这扇窗换内容，不是又叠一扇。
     * 所以按 id 之前先把别的窗全收掉，只留下几何位置 —— 换页不该把用户摆好的
     * 落点重置回默认层叠位（形态只有一种，但几何要继承）。
     */
    var inherited = null
    order.forEach(function (other) {
      if (other === id) return
      var otherPanel = panels[other]
      if (!otherPanel) return
      /* 几何按面板真实的字段名（x/y/w/h）继承；以前写成了 left/top/width/height，
       * 拿到四个 undefined 却仍是真值，反而把 initialRect 的兜底整个跳过。 */
      var box = finiteRect(otherPanel)
      if (!inherited && box) inherited = box
      delete panels[other]
    })
    order = order.filter(function (x) { return panels[x] !== undefined })
    var existing = panels[id]
    /* 落位一律过一遍 fitRect：传进来的矩形可能来自大窗口时的记忆（或另一个包），
     * 不夹的话状态里留着越界值，`current()` 报出去、同步照着摆就又把越界传下去。 */
    var asked = finiteRect(rect)
    var fitted = asked ? fitRect(asked, viewport()) : null
    var placed = fitted || inherited || initialRect(order.length, viewport())
    var base = existing
      ? Object.assign({}, existing, fitted || {})
      : Object.assign({}, placed, {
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
    /* 只有一种形态：开出来的每一页都铺满主区。会话副窗由 chat-dock 听 stage 跟着钉上。 */
    base.layer = 'main'
    base.from = undefined
    panels[id] = base
    /* order 上面已按表面的合并规则过滤过，这里只保证 id 排在最后（最上面一扇）：
     * 以前又写了一次 `var order = current.order.filter(...)`，用同名 var 覆盖掉前面
     * 已经算好的结果（见 git 里的 b836a875）。 */
    order = order.filter(function (x) { return x !== id && panels[x] !== undefined })
    order.push(id)
    var next = { panels: panels, order: order }
    store.set(next)
    /* 页面进了主区，会话就该钉成副窗（幂等：已钉着就不动）。 */
    emitStage()
    return next
  }

  /* ---------------- 单个窗口 ---------------- */

  /*
   * 换位：把一扇**已经开着**的窗挪到另一个矩形上。
   *
   * 同一扇窗、同一份地址换地方，不换内容，也不在账本里多长一扇。
   * （iframe 会跟着宿主重挂一次：地址照旧，服务端状态照旧。）
   *
   * 形态只有一种：落点一律 `layer: 'main'`（嵌进主区，见 EmbeddedPanel）。
   * 主区态下矩形不参与渲染（主区自己决定布局），只作为账本里的几何记录。
   */
  function placePanel(id, rect) {
    var state = store.get()
    var box = state.panels[id]
    var next = finiteRect(rect)
    if (!box || !next) return null
    /* 落点也夹一次：外部报来的矩形可能比本窗口的视口还大。 */
    var target = fitRect(next, viewport())
    var patched = patchPanel(state, id, {
      x: target.x, y: target.y, w: target.w, h: target.h,
      layer: 'main',
      from: undefined,
    })
    /* 刚挪过去的那扇是用户要看的主内容：提到最上面。 */
    var order = patched.order.filter(function (one) { return one !== id })
    order.push(id)
    var final = Object.assign({}, patched, { order: order })
    store.set(final)
    return final
  }

  function PortalWindow(props) {
    var one = props.one
    /* EmbeddedPanel 经 cloneElement 注入的 visibility 桥（可空：单独渲染 / 底座缺失时）。 */
    var bridge = props.visibilityBridge

    /* 工作台不套沙箱（它要读自己的存储），静态产物才套 —— 见 sandboxFor。 */
    var sandbox = sandboxFor(one)
    var targetUrl = absoluteUrl(one.url || one.path)
    /* iframe 的 src 与「账本地址」解耦：src 只在硬重载时更新；同一工作台只换会话
     * 时保持 src 不动、改发 postMessage 让编辑器就地换 deck（免整页重载，切换提速）。 */
    var srcPair = React.useState(targetUrl)
    var frameSrc = srcPair[0]; var setFrameSrc = srcPair[1]
    var frameRef = React.useRef(null)
    var loadedRef = React.useRef(false)
    var prevUrlRef = React.useRef(targetUrl)
    var pendingRef = React.useRef(null)
    /* 阶段2：detached=iframe 已摘除（宿主久藏卸载，渲染面停）；reloadTick 换 key 重挂
     * iframe 实现兜底硬重载。frameSrc 状态不动，重建时原地址（含会话段）自然还原。 */
    var detachedPair = React.useState(false)
    var detached = detachedPair[0]; var setDetached = detachedPair[1]
    var reloadPair = React.useState(0)
    var reloadTick = reloadPair[0]; var setReloadTick = reloadPair[1]

    /* 把本窗 iframe 指向的会话登记给宿主 driver（visibility 信号要带 sid）。
     * 声明在换地址 effect 之前：同一提交里先更新 sid，post 换会话补发状态才带对新 sid。 */
    React.useEffect(function () {
      if (bridge) bridge.setSid(surfaceBaseAndSession(targetUrl).sid)
    }, [bridge, targetUrl])

    /* 阶段2：把卸载/重建/兜底重载钩子登记给宿主 driver（driver 住 EmbeddedPanel，
     * iframe 在本组件，经桥回调）。卸载只摘 iframe：宿主容器与窗口账本（几何真源
     * capyclaw.portalHud.v5）不动；重建还原 frameSrc 原地址；兜底重载换 key 重挂。
     * 编辑器状态是服务端权威（journal+租约），重载后 claimLoop 自动重连，不缓存内部态。 */
    React.useEffect(function () {
      if (!bridge) return undefined
      bridge.detachFrame = function () { loadedRef.current = false; setDetached(true) }
      bridge.rehydrateFrame = function () { setDetached(false) }
      bridge.reloadFrame = function () {
        loadedRef.current = false
        setReloadTick(function (n) { return n + 1 })
      }
      bridge.isLoaded = function () { return loadedRef.current }
      return function () {
        bridge.detachFrame = null
        bridge.rehydrateFrame = null
        bridge.reloadFrame = null
        bridge.isLoaded = null
      }
    }, [bridge])

    /* 子窗口就地换会话成功的回执：清掉兜底重载定时器。 */
    React.useEffect(function () {
      function onMsg(ev) {
        var d = ev.data
        if (!d || d.type !== 'capyclaw:workbench:session-ack') return
        var p = pendingRef.current
        if (p && p.sid === d.sid) { clearTimeout(p.timer); pendingRef.current = null }
      }
      window.addEventListener('message', onMsg)
      return function () { window.removeEventListener('message', onMsg) }
    }, [])

    /* 地址变化：同一工作台只换会话 → postMessage 就地换；否则硬重载。
     * 子窗口不应答（旧 bundle 没有就地换能力）600ms 后兜底硬重载，绝不卡在旧会话。 */
    React.useEffect(function () {
      var prev = prevUrlRef.current
      prevUrlRef.current = targetUrl
      var plan = sessionSwitchPlan(prev, targetUrl, loadedRef.current, sandbox)
      if (plan.mode === 'none') return
      if (plan.mode === 'post') {
        var win = frameRef.current && frameRef.current.contentWindow
        if (win) {
          var timer = setTimeout(function () {
            if (pendingRef.current && pendingRef.current.sid === plan.sid) {
              pendingRef.current = null
              loadedRef.current = false
              setFrameSrc(targetUrl)
            }
          }, 600)
          pendingRef.current = { sid: plan.sid, timer: timer }
          win.postMessage({ type: 'capyclaw:workbench:session', sid: plan.sid }, location.origin)
          /* 就地换了会话：给新会话补发一份当前 visibility 状态（免它等到下次状态变化）。 */
          if (bridge) bridge.notifyLoad()
          /* 卸载 / 再换地址：撤掉这条兜底定时器，别留一个延迟回调打进已卸载的组件。
           * 身份校验（p.timer === timer）确保只清自己这条，不误清后续新挂的。 */
          return function () {
            var p = pendingRef.current
            if (p && p.timer === timer) { clearTimeout(timer); pendingRef.current = null }
          }
        }
      }
      loadedRef.current = false
      setFrameSrc(targetUrl)
    }, [targetUrl, sandbox])

    var frameProps = {
      /* key 随 reloadTick 变：兜底硬重载靠换 key 重挂 iframe（src 不变也整页重装载，
       * onLoad 自然走 notifyLoad 补发当前态）。 */
      key: 'hud-frame-' + reloadTick,
      /* 老面板只记了 path（没记带会话段的 url）：退回 path 也好过一扇空白窗。 */
      src: frameSrc,
      ref: function (el) { frameRef.current = el; if (bridge) bridge.bindFrame(el) },
      onLoad: function () {
        loadedRef.current = true
        /* 观测：墙的 iframe 什么时候真正装载完（排查「加载慢 / 闪一下」用）。 */
        try { localStorage.setItem('capy.t.frame', String(Math.round(typeof performance !== 'undefined' ? performance.now() : 0))) } catch (error) { /* 忽略 */ }
        if (bridge) bridge.notifyLoad()
      },
      referrerPolicy: 'no-referrer',
      title: (one.title || one.path || one.id || 'surface') + ' 预览',
      style: { width: '100%', height: '100%', border: '0', display: 'block', background: C.base },
    }
    if (sandbox) frameProps.sandbox = sandbox
    /* 没有地址就别画 iframe：`src=""` 会解析成当前页，窗口里塞进一份 dsh 自己，
     * 看上去就是一整块黑的空壳。宁可写清楚「这扇窗没有地址」。
     * detached（阶段2 久藏卸载）：摘掉 iframe 释放渲染面资源，只留同底色占位——
     * 宿主容器与窗口账本条目都在，回可见时原 src 重建（P4）。 */
    var content
    if (!frameSrc) {
      content = e('div', {
        style: {
          padding: '16px', fontSize: '12px', lineHeight: 1.6, color: C.muted,
          wordBreak: 'break-all',
        },
      }, '这扇窗没有地址：表面「' + (one.title || one.id || '') + '」没给出路由。')
    } else if (detached) {
      content = e('div', { style: { width: '100%', height: '100%', background: C.base } })
    } else {
      content = e('iframe', frameProps)
    }
    var body = e('div', { style: { position: 'relative', flex: '1 1 auto', minHeight: 0, background: C.base } },
      content)

    /*
     * 只有一种形态：这一页**根本不是一扇窗**，它嵌进主区 —— 没有外框、没有胶囊、
     * 不按视口定位。由主区容器给尺寸（见 EmbeddedPanel），这里只把内容铺满 ——
     * 于是它跟主区内容同一套布局、裁剪与层叠，dsh 自己的浮标/弹层天然在它上面，
     * 窗口缩放也自动跟着。浮窗外壳那条路已经删掉；会话副窗的外壳（WindowFrame）
     * 现在住在 @capyclaw/chat-dock，本包不画任何窗框。
     */
    /*
     * 卡片的定位必须**只依赖宿主**，不能依赖祖先有没有定位：
     * 之前是 `position:absolute; inset:0`，一旦宿主的祖先链上没有定位元素，
     * 它的包含块就一路上溯到 `_frame`（那块把聊天列也包进去的大盒子），
     * 于是页面「跑到左侧聊天区」；`_frame` 上再有浮层，就变成「跑到涂层后面」；
     * 宿主被 React 换掉时又「不显示」。三种症状是同一个依赖造成的。
     * 现在用文档流 + 100%×100%：盒子由宿主决定，跟祖先有没有定位无关。
     */
    return e('div', {
      'data-capyclaw-embedded-card': one.id || one.url || '',
      style: {
        position: 'relative', width: '100%', height: '100%', display: 'flex',
        flexDirection: 'column', background: C.base, overflow: 'hidden',
      },
    }, body)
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

  /*
   * 嵌进主区的那一页会一路铺到输入框底下（宿主 div 是 `inset:0` 铺满主区的），
   * 而 dsh 的输入框底座 `[data-composer-seat]` 自己画了一层
   * `linear-gradient(transparent 0, var(--dsw-alias-bg-base) 36px)` —— 暗色主题下
   * 那就是输入框下方一道纯黑底，把这一页整块盖掉，看着像「底部有块黑边」。
   *
   * 底色只在 dsh 把正文滚到输入框底下时才需要（用它把正文压暗、防止文字从输入框两侧
   * 透出来）；这一页躺在主区里时正文根本不在屏幕上，这层底色只剩副作用。所以这一页
   * 在的时候把底座底色摘掉，只留输入框自己那层卡片浮在页面上。
   *
   * 开关是 `<html>` 上的一枚属性，由 EmbeddedPanel 挂/摘 —— 属性在，样式才生效，
   * 不碰「浮窗」态，也不碰普通聊天。dsh 换掉这枚属性名时最坏结果是这条样式失效，
   * 不会伤到别的东西。
   *
   * 第二件事是层叠。宿主 div 只是主区里的一个 absolute 子节点、**没有 z 值**，而 dsh 聊天区
   * 自己的浮标是带层号的（「回到底部」那枚圆钮 `z-index:8`，正文交互层 `z-index:6`）——
   * 于是它们照旧盖在这一页上，页面看着像被挖了两个洞（用户：「为什么有两个不属于正常面板的
   * 内容」）。这一页在的时候就得把话说明白：**页面独占这一块，只有输入框浮在它上面**。
   * 所以宿主抬到 9、输入框底座在同一枚属性下抬到 10（底座本来就在 `z-index:9`，见
   * `.an3WzG_root[data-phase=active] .an3WzG_composerSeat`，不抬就会被 9 的页面盖掉）。
   * dsh 自己的弹层、菜单、对话框基本都是 portal 到 body 的，层号远高于 9，不受影响。
   */
  var SEAT_ATTR = 'data-capyclaw-page-under-composer'
  var HOST_Z = '9'
  var SEAT_CSS_ID = '@capyclaw/portal-hud/embedded-composer.css'
  var SEAT_CSS = 'html[' + SEAT_ATTR + '] [data-composer-seat]{background:none!important;z-index:10!important}'

  function ensureSeatCss() {
    if (typeof document === 'undefined' || !document.head) return
    if (document.querySelector('style[data-plugin-css=' + JSON.stringify(SEAT_CSS_ID) + ']') !== null) return
    var tag = document.createElement('style')
    tag.dataset.plugin = '@capyclaw/portal-hud'
    tag.dataset.pluginCss = SEAT_CSS_ID
    tag.textContent = SEAT_CSS
    document.head.appendChild(tag)
  }

  function setSeatUnderPage(on) {
    if (typeof document === 'undefined' || !document.documentElement) return
    try {
      if (on) document.documentElement.setAttribute(SEAT_ATTR, '')
      else document.documentElement.removeAttribute(SEAT_ATTR)
    } catch (error) { /* 属性摘不掉也只是多一层底色，不该让这一页渲染失败 */ }
  }

  /*
   * 把一页**真正嵌进**聊天区：在主区容器里挂一个 absolute 的宿主 div，再用 portal 把内容
   * 渲染进去。于是它和主区内容同一套布局、裁剪与层叠 —— dsh 的弹层、对话框天然在它上面，
   * 窗口缩放、侧栏开合也自动跟着，不需要任何跟随计时器。
   *
   * 唯一的例外是聊天区自己那几枚带层号的浮标（「回到底部」8、正文交互层 6）：它们挂在
   * 聊天视图里，而宿主是主区的子节点，不抬层号就压不住。所以这一页在的时候，宿主抬到
   * `HOST_Z`、输入框底座抬到 10（见 SEAT_CSS 上面的注释）。
   *
   * 这正是「浮层」永远做不到的那件事：只要它是 body 上的一块 fixed，就得跟 dsh 的层号
   * 抢位置，怎么调都会盖住点什么。
   */
  /*
   * 会话正文还在屏幕上吗？
   *
   * 判据本身在 kit 里（`conversationShown` / `conversationRoot`）—— 表面层判断「会话浮窗该不该
   * 跟着消失」用的是同一个函数。以前两边各写一份，一处按 `parentElement` 取、一处按尺寸判，
   * 「会话还在不在」就会有两种答案。
   *
   * 挑「看得见、够大」的那份：切过会话之后 DOM 里会留着尺寸 0 的隐藏副本，
   * 直接 querySelector 取第一个会误判成「会话还在」。
   */
  function conversationShown() {
    /* 判据只有一份（`WINDOW_KIT.conversationShown`）：表面层藏浮窗时读的是同一个函数。
     * 两处各自按尺寸判，「会话还在不在」就会有两个答案，一扇窗藏了、另一扇还盖着。 */
    return WINDOW_KIT.conversationShown()
  }

  /*
   * 主区是不是正被「别的页面」（插件市场 / 离线 ddr0 / 自动化任务…）占着？
   *
   * 不能再用「会话还在不在屏幕上」判让位：chat-dock 把会话正文搬进侧栏副窗后，那份
   * [data-conversation-content] 脱离了 React 容器、宿主切页也卸不掉它，于是
   * conversationShown() 恒真 → 嵌入的工作台永远不让位 → 用户点侧栏按钮画面不切换。
   * 改看主区容器里除「会话 / 我们自己的嵌入宿主」之外，还有没有一块看得见的别页内容：
   * 有 → 主区被别页占着，嵌入页让位（藏）；没有（主区是会话、或会话被搬走后留下的空壳）
   * → 嵌入页照常铺满主区。
   *
   * 2026-11-18 补：那一页并不直接是主区容器的子节点 —— dsh 在中间套了一层
   * `display: contents` 的壳（壳自己量出来 0×0，真正的页面在壳下面铺 1000×772）。
   * 只量直接子节点，插件市场 / 离线 ddr0 就永远判成「没占着」，嵌入的工作台一直
   * 压在上面（用户第三次报「点按钮画面不切换」）。所以往下挖几层找真正的盒子；
   * 深度有上限，免得每次轮询都去扫一整页。
   */
  var OTHER_PAGE_MIN_WIDTH = 120
  var OTHER_PAGE_MIN_HEIGHT = 80
  /* 0.3 的全局面板把页面包在更深的 display:contents 壳里，挖三层到不了真正的盒子（macOS 上
   * 插件页与展示墙抢主区），加深到五层；有上限，免得每次轮询扫一整页。 */
  var OTHER_PAGE_MAX_DEPTH = 5

  /* 这块节点（或它下面几层）铺出够大一块看得见的盒子吗？
   * 会话正文与自己的嵌入宿主都不算「别页」：前者是主区本来该有的东西，
   * 后者是被让位的那一方。 */
  function subtreeShowsPage(node, depth) {
    if (!node || node.nodeType !== 1) return false
    if (node.hasAttribute && node.hasAttribute('data-capyclaw-embedded-host')) return false
    if (node.hasAttribute && node.hasAttribute('data-conversation-content')) return false
    /* 包着会话正文的容器整体不算：切过会话后 DOM 里会留这种外壳，它够大但不是「别页」。 */
    if (node.querySelector && node.querySelector('[data-conversation-content]')) return false
    var box = null
    try { box = node.getBoundingClientRect() } catch (error) { box = null }
    if (box && isFinite(box.width) && isFinite(box.height) &&
      box.width >= OTHER_PAGE_MIN_WIDTH && box.height >= OTHER_PAGE_MIN_HEIGHT) return true
    if (depth <= 0 || !node.children) return false
    var kids = node.children
    for (var i = 0; i < kids.length; i += 1) {
      if (subtreeShowsPage(kids[i], depth - 1)) return true
    }
    return false
  }

  /*
   * 选「主区这一列」的容器。
   *
   * kit.mainPanel() 取的是**面积最大**的 `[class*="_mainPanel"]`，这在 0.3 里不够稳：
   * 打开插件市场 / 离线页时，那一页自己的根节点同样带 `_mainPanel`，面积比聊天列大，
   * 于是舞台宿主被塞进一个**横跨聊天列**的宽盒子 —— 用户看到的就是「背景跑到左侧
   * 聊天区」。宿主再按 100%×100% 铺满，正好把聊天盖掉。
   *
   * 这里收紧一步：先按「不和侧栏列横向重叠」过滤（主区在侧栏右边），再取面积最大；
   * 过滤后一个都不剩（侧栏收起 / 主区就是整片）才退回 kit.mainPanel()。
   */
  function pickStagePanel() {
    var kit = WINDOW_KIT
    var fallback = typeof kit.mainPanel === 'function' ? kit.mainPanel() : null
    var nodes = null
    try { nodes = document.querySelectorAll('[class*="_mainPanel"]') } catch (error) { nodes = null }
    if (!nodes || !nodes.length) return fallback
    /*
     * 舞台区域的锚点用**聊天列**，不用侧栏：`[data-conversation-content]` 是 0.3 官方的
     * 会话正文节点（会话 id 也挂在它身上），它一定在聊天列里。往上走到「还没横跨整窗」
     * 的最宽祖先，就是聊天列；它的右边缘就是主区的左边界。
     * 之前用 sidebarPanel 的右边缘：空会话/侧栏收起时那个值不可靠，主区被误排除，
     * 于是「面积最大」选回了聊天列——墙跑到左边的观感就是这么来的。
     */
    var chatRight = null
    try {
      var probe = document.querySelector('[data-conversation-content]')
      var viewport = (typeof window !== 'undefined' && window.innerWidth) || 0
      var cursor = probe
      while (probe && cursor && cursor !== document.body && cursor.parentElement) {
        var cb = cursor.getBoundingClientRect()
        if (!cb || !isFinite(cb.width)) break
        if (viewport > 0 && cb.width > viewport * 0.75) break
        chatRight = cb.right
        cursor = cursor.parentElement
      }
    } catch (error) { chatRight = null }
    var best = null
    var rightmost = null
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i]
      var box = null
      try { box = node.getBoundingClientRect() } catch (error) { box = null }
      if (!box || !isFinite(box.width) || !isFinite(box.height)) continue
      if (box.width < 160 || box.height < 120) continue
      if (!rightmost || box.left > rightmost.left + 4) rightmost = { node: node, area: box.width * box.height, left: box.left }
      /* 落在聊天列里（或横跨聊天列）⇒ 不是主区。 */
      if (chatRight !== null && box.left < chatRight - 8) continue
      var area = box.width * box.height
      /* 主区是聊天列右边那块**最大**的区域。 */
      if (!best || area > best.area) {
        best = { node: node, area: area, left: box.left }
      }
    }
    /* 量不到聊天列（宿主页还没画出来）时退回「最右那列」：右侧永远是主区方向，
     * 而「面积最大」在空会话里会选回聊天列——那是这次墙跑到左边的直接原因。 */
    if (!best) return rightmost ? rightmost.node : fallback
    return best ? best.node : fallback
  }

  /*
   * 舞台区域：**容器 + 左边界 + 上边界**，全部按几何量出来，不认类名。
   * 容器优先取应用内容框架 `[class*="_frame"]`；量不到就沿聊天节点往上找「横跨整窗」的祖先。
   * 左边界取聊天列右边缘；聊天列 = `[data-conversation-content]` 往上、还没横跨整窗的最宽祖先。
   * 量不到聊天列时返回 left:null，由调用方取框架宽度的 45% —— 宁可靠右，不靠左。
   */
  function stageRegion() {
    var frame = null
    try { frame = document.querySelector('[class*="_frame"]') } catch (error) { frame = null }
    var chat = null
    try { chat = document.querySelector('[data-conversation-content]') } catch (error) { chat = null }
    var chatBox = chat && typeof chat.getBoundingClientRect === 'function' ? chat.getBoundingClientRect() : null
    var viewport = (typeof window !== 'undefined' && window.innerWidth) || 0
    if (!frame && chat) {
      var el = chat
      while (el && el !== document.body && el.parentElement) {
        var b = el.getBoundingClientRect()
        if (viewport > 0 && b.width >= viewport * 0.85) { frame = el; break }
        el = el.parentElement
      }
    }
    if (!frame || typeof frame.getBoundingClientRect !== 'function') return null
    var frameBox = frame.getBoundingClientRect()
    if (!frameBox || !isFinite(frameBox.width) || frameBox.width < 300 || frameBox.height < 200) return null
    var left = null
    if (chatBox && isFinite(chatBox.right) && chatBox.right > frameBox.left + 40 && chatBox.right < frameBox.right - 120) {
      left = chatBox.right
    }
    var top = frameBox.top
    if (chatBox && isFinite(chatBox.top) && chatBox.top > frameBox.top && chatBox.top < frameBox.top + frameBox.height) {
      top = chatBox.top
    }
    return { frame: frame, box: frameBox, left: left, top: top }
  }

  function mainShowingOtherPage() {
    /* 全局面板激活（插件页等）时主区必然被占：AppFrame 的 MainPanel 此时带 data-global-panel，
     * 布局服务 panelInfo.activePanelId 也非空。显式判据优先，免得子节点几何量不出来就漏判。 */
    if (globalPanelActive()) return true
    var kit = WINDOW_KIT
    var panel = pickStagePanel()
    if (!panel || !panel.children) return false
    var kids = panel.children
    for (var i = 0; i < kids.length; i += 1) {
      if (subtreeShowsPage(kids[i], OTHER_PAGE_MAX_DEPTH)) return true
    }
    return false
  }

  function EmbeddedPanel(props) {
    var pair = React.useState(null)
    var host = pair[0]
    var setHost = pair[1]
    var showPair = React.useState(true)
    var shown = showPair[0]
    var setShown = showPair[1]
    /* 宿主节点镜像：probe 判「host 已挂载」用（attach/重挂/卸载处同步，闭包不读旧 host）。 */
    var hostRef = React.useRef(null)
    /* visibility 桥：driver 住在 EmbeddedPanel，iframe 却在子组件 PortalWindow 里，
     * 经 cloneElement 把这只桥注入子组件，登记 iframe / 会话 / onLoad，信号才发得进那扇窗。 */
    var bridgeRef = React.useRef(null)
    if (!bridgeRef.current) {
      var b = { frame: null, sid: '', driver: null, send: null, ackTimeouts: 0, detached: false }
      b.bindFrame = function (el) { b.frame = el || null }
      b.setSid = function (sid) { b.sid = sid || '' }
      /* 阶段2 钩子：由 PortalWindow 登记（单独渲染 / 底座缺失时为空，谁也不调）。
       * detachFrame 摘 iframe、rehydrateFrame 还原、reloadFrame 兜底硬重载、isLoaded 报装载态。 */
      b.detachFrame = null
      b.rehydrateFrame = null
      b.reloadFrame = null
      b.isLoaded = null
      /* 新 iframe 装载（含换会话硬重载）需要一份当前状态：driver 只在变化时发，这里显式补发。 */
      b.notifyLoad = function () {
        var d = b.driver
        if (!d || typeof b.send !== 'function') return
        var st = typeof d.state === 'function' ? d.state() : d.state
        if (st) b.send(st)
      }
      bridgeRef.current = b
    }

    /*
     * 主区是不是被别页占着？占着就让位。
     *
     * 点侧栏的「插件」「插件市场」「离线 ddr0」时，dsh 把主区换成那一页；而我们的宿主
     * div 是 append 进主区容器的，会留在原地压在新页面上（用户：「点左上角按钮画面不
     * 切换」）。判据用 mainShowingOtherPage() 而非 conversationShown()：会话被 chat-dock
     * 搬进侧栏后 conversationShown 恒真，会让嵌入页永不退场。藏用 display 不卸载：iframe 不重载。
     */
    React.useEffect(function () {
      /* visibility driver 在场时由它统一轮询（probe 顺带刷 display），这条旧轮询退位；
       * 底座缺失（WINDOW_KIT.visibility 未落地）则原样跑 200ms display 轮询，行为不变。 */
      var visKit = WINDOW_KIT && WINDOW_KIT.visibility
      if (visKit && typeof visKit.createDriver === 'function') return
      /* yielded 本地镜像 shown：check 是唯一改 shown 的地方，闭包里读它判降频。 */
      var yielded = false
      function check() {
        var next = !mainShowingOtherPage()
        yielded = !next
        setShown(function (prev) { return prev === next ? prev : next })
      }
      check()
      var tick = 0
      function onTick() {
        /* 整页隐藏（切走应用/标签）：跳过 getBoundingClientRect 强制布局遍历。
           回到可见由 visibilitychange 立即补判一次，不必等下一拍。 */
        if (typeof document !== 'undefined' && document.hidden) return
        tick++
        /* 已让位（别页占着主区）时降频：每 2 拍≈400ms 查一次即可，别 5Hz 强制布局；
           仍在展示时每拍（200ms）查，保证切走即时让位。让位→回归延迟≤400ms，可接受。 */
        if (yielded && (tick % 2 !== 0)) return
        check()
      }
      function onVis() {
        if (typeof document !== 'undefined' && !document.hidden) check()
      }
      var canVis = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
      if (canVis) document.addEventListener('visibilitychange', onVis)
      var timer = typeof window.setInterval === 'function' ? window.setInterval(onTick, 200) : 0
      return function () {
        if (timer) window.clearInterval(timer)
        if (canVis) document.removeEventListener('visibilitychange', onVis)
      }
    }, [])

    React.useEffect(function () {
      if (!host || !host.style) return
      host.style.display = shown ? 'block' : 'none'
      /* 这一页盖在输入框底下时，底座那层黑底摘掉（见 SEAT_CSS）。藏起来时还回去。 */
      ensureSeatCss()
      setSeatUnderPage(shown)
    }, [host, shown])

    React.useEffect(function () {
      var el = null
      /* 补过 position 的主区：记下 {panel, prev}，卸载 / 换主区时还回去。
       * 旧实现只写 dataset 标记 + relative 却从不还原 ⇒ 停用后主区被永久改成 relative。 */
      var marked = null
      function unmark() {
        if (!marked) return
        try {
          if (marked.panel.style) marked.panel.style.position = marked.prev
          if (marked.panel.dataset) delete marked.panel.dataset.capyclawPosition
        } catch (error) { /* 忽略 */ }
        marked = null
      }
      /* 主区必须是定位元素，宿主的 absolute 子内容才有确定的包含块。
       * 用 try/catch 单独成函数：react 重渲染会把内联 style 打回去，所以每拍都要复核一次。 */
      function ensurePositioned(panel) {
        if (!panel || !panel.style) return
        try {
          if (window.getComputedStyle(panel).position !== 'static') return
        } catch (error) { /* 拿不到计算样式就按需要补一次 */ }
        if (marked && marked.panel === panel) {
          try { panel.style.position = 'relative' } catch (error) { /* 忽略 */ }
          return
        }
        try {
          var prevPos = panel.style.position || ''
          panel.style.position = 'relative'
          if (panel.dataset) panel.dataset.capyclawPosition = '1'
          marked = { panel: panel, prev: prevPos }
        } catch (error) { /* 忽略 */ }
      }
      function attach() {
        var panel = pickStagePanel()
        if (!panel) return null
        /* 主区被换掉（切会话）：先把旧主区上补的 relative 还回去，别留在脱挂节点上。 */
        if (marked && marked.panel !== panel) unmark()
        ensurePositioned(panel)
        var node = document.createElement('div')
        node.setAttribute('data-capyclaw-embedded-host', '')
        /*
         * 舞台区域**由我们自己定**，不再靠 `_mainPanel` 这个类名去猜：
         *  - 容器 = 应用内容框架（`[class*="_frame"]`，量不到就沿聊天节点往上找「横跨整窗」的祖先）；
         *  - 左边界 = 聊天列的右边缘（聊天列 = `[data-conversation-content]` 往上、还没横跨整窗
         *    的最宽祖先）；量不到聊天列时取框架宽度的 45%，宁可靠右也不靠左；
         *  - 上边界 = 聊天列的顶边，右/下贴满框架。
         * 这样即使壳把 `_mainPanel` 换到别处、或者空会话时根本没有会话正文节点，舞台也只会出现在
         * 「聊天列右侧那块」，不会落进聊天列（那正是反复报障的「墙跑到左边」）。
         */
        var region = stageRegion()
        var container = region ? region.frame : panel
        if (region) {
          var regionLeft = region.left !== null ? region.left : (region.box.left + region.box.width * 0.45)
          node.style.position = 'absolute'
          node.style.left = Math.round(regionLeft - region.box.left) + 'px'
          node.style.top = Math.round(Math.max(0, region.top - region.box.top)) + 'px'
          node.style.right = '0'
          node.style.bottom = '0'
        } else {
          /* 兜底：量不到框架时退回「占位铺满主区」。
           * 用 relative + 100% 而不是 absolute inset:0——后者在主区没有定位祖先时会以更外层
           * 盒子为基准，舞台会跑到聊天列上。 */
          node.style.position = 'relative'
          node.style.width = '100%'
          node.style.height = '100%'
          node.style.top = '0'
          node.style.left = '0'
        }
        node.style.boxSizing = 'border-box'
        node.style.overflow = 'hidden'
        /* 裁剪 + 独立布局：即使里面画得比盒子大，也不会溢出到聊天列。 */
        node.style.contain = 'layout paint'
        /* 独立层叠上下文：里面的 z-index 永远出不了这个区域。 */
        node.style.isolation = 'isolate'
        /* 宿主自己先铺一层底：墙打开前那一瞬不会透出壳的底色，看上去就不闪。 */
        node.style.background = C.base
        /* 抬到 dsh 聊天浮标之上（「回到底部」是 8）、输入框底座之下（底座由 SEAT_CSS 抬到 10）。
         * 见 SEAT_CSS 上面的注释：这一页在的时候，页面独占这块地方。 */
        node.style.zIndex = HOST_Z
        ensurePositioned(container)
        container.appendChild(node)
        /*
         * 区域隔离的运行时断言：宿主盒必须**落在聊天列右侧、框架之内**（容差 4px）。
         * 不满足就不画——让重试 / 保底墙接住。错了就静默画上去是最难查的那种。
         */
        try {
          var hostBox = node.getBoundingClientRect ? node.getBoundingClientRect() : null
          var frameBox = container.getBoundingClientRect ? container.getBoundingClientRect() : null
          if (hostBox && frameBox && hostBox.width > 0) {
            var tooLeft = region && region.left !== null && hostBox.left < region.left - 4
            var outOfFrame = hostBox.left < frameBox.left - 4 || hostBox.right > frameBox.right + 4
            if (tooLeft || outOfFrame) {
              if (node.parentNode === container) container.removeChild(node)
              return null
            }
          }
        } catch (error) { /* 量不到几何就按通过处理，不因断言把功能关掉 */ }
        return node
      }
      el = attach()
      hostRef.current = el
      setHost(el)
      /* 主区容器被 React 换掉过（切会话）：重新挂一次，别渲染进一个脱离文档的宿主。
       * 判据从「在文档里」收紧到「仍然是当前主区的子节点」——切会话时旧主区可能整块
       * 还在文档里（只是不再显示），只判 isConnected 会一直挂着一个看不见的宿主。 */
      var timer = typeof window.setInterval === 'function'
        ? window.setInterval(function () {
          /* 整页隐藏时不查 isConnected：反正看不见，回到可见后下一拍（≤500ms）再补挂。 */
          if (typeof document !== 'undefined' && document.hidden) return
          var region = stageRegion()
          var holder = region ? region.frame : pickStagePanel()
          /* 每拍复核一次「容器是不是定位元素」：react 重渲染会把它打回 static，
           * 一旦打回，absolute 子内容就会跑出容器（“背景跑到聊天区”那条报障）。 */
          ensurePositioned(holder)
          /* 布局变了（窗口缩放 / 侧栏开合）就同步一次区域边界，别等窗口事件。 */
          if (region && el && el.style) {
            var regionLeft = region.left !== null ? region.left : (region.box.left + region.box.width * 0.45)
            el.style.left = Math.round(regionLeft - region.box.left) + 'px'
            el.style.top = Math.round(Math.max(0, region.top - region.box.top)) + 'px'
          }
          if (el && el.isConnected && holder && el.parentNode === holder) return
          if (el && el.parentNode) el.parentNode.removeChild(el)
          el = attach()
          hostRef.current = el
          setHost(el)
        }, 500)
        : 0
      return function () {
        if (timer) window.clearInterval(timer)
        hostRef.current = null
        setHost(null)
        if (el && el.parentNode) el.parentNode.removeChild(el)
        /* 把补过的主区 position 还回去，别把 relative + dataset 标记留在页面上。 */
        unmark()
        /* 这一页没了：底座的底色换回去，别把属性留在 <html> 上。 */
        setSeatUnderPage(false)
      }
    }, [])

    /*
     * 表面生命周期信号（docs/SURFACE-LIFECYCLE-STANDARD.md §4，阶段1 接线 + 阶段2 落地）：
     * 用 WINDOW_KIT.visibility.createDriver 取代旧 200ms display 轮询 —— probe 顺带刷
     * display（仍按 shown 切换，background 仍可见），state 经 postMessage 发进 iframe。
     * 阶段2：detached 真卸载 iframe（onDetach）、回可见重建（send 里 rehydrate）、
     * ack 超时兜底强制重载（onAckTimeout，同态一次 + 冷却护栏）。
     * 底座缺失时此 effect 空转，退回上面那条原 display 轮询（不崩）。
     */
    React.useEffect(function () {
      var vis = WINDOW_KIT && WINDOW_KIT.visibility
      if (!vis || typeof vis.createDriver !== 'function') return
      var bridge = bridgeRef.current
      var lastShown = true
      var tick = 0
      /* 回可见那一拍强制量一次（不受让位降频摆布），对齐旧 onVis 立即补判。 */
      var force = false
      function probe() {
        var tabHidden = typeof document !== 'undefined' && !!document.hidden
        var focused = typeof document !== 'undefined' && typeof document.hasFocus === 'function'
          ? document.hasFocus() : true
        /* 整页隐藏：跳过 getBoundingClientRect 强制布局，回可见由 visibilitychange 立即补判。 */
        if (tabHidden) return { shown: lastShown, tabHidden: true, focused: focused }
        tick++
        /* 已让位时降频：每 2 拍≈400ms 量一次布局；仍在展示时每拍量，切走即时让位。 */
        var measure = force || lastShown || (tick % 2 === 0)
        force = false
        if (!measure) return { shown: lastShown, tabHidden: false, focused: focused }
        var next = !mainShowingOtherPage() && !!hostRef.current
        lastShown = next
        setShown(function (prev) { return prev === next ? prev : next })
        return { shown: next, tabHidden: false, focused: focused }
      }
      function send(state) {
        /* 回可见且曾卸载：先重建 iframe（P4 回来即重建，还原原 src）。此刻窗还没挂载，
         * 信号不往空窗发，等 onLoad 经 notifyLoad 补发当前态。 */
        if (bridge.detached && (state === 'foreground' || state === 'background')) {
          bridge.detached = false
          if (typeof bridge.rehydrateFrame === 'function') bridge.rehydrateFrame()
        }
        /* detached：iframe 已卸载（contentWindow 已空），宿主不再向它发信号。 */
        if (bridge.detached) return
        var frame = bridge.frame
        var w = frame && frame.contentWindow
        if (!w) return
        try {
          w.postMessage({ type: vis.MESSAGE, state: state, sid: bridge.sid || '' }, location.origin)
        } catch (error) { /* 窗已拆卸 / 跨域：忽略 */ }
      }
      bridge.send = send
      /* 用宿主 window 的定时器（浏览器里与全局等价；测试桩里可控、不泄漏 Node 全局句柄）。
         四件不全则交回底座默认（全局），不硬塞 undefined。 */
      var hostTimers = null
      if (typeof window !== 'undefined' && typeof window.setTimeout === 'function'
        && typeof window.clearTimeout === 'function' && typeof window.setInterval === 'function'
        && typeof window.clearInterval === 'function') {
        hostTimers = {
          setTimeout: function (fn, ms) { return window.setTimeout(fn, ms) },
          clearTimeout: function (id) { return window.clearTimeout(id) },
          setInterval: function (fn, ms) { return window.setInterval(fn, ms) },
          clearInterval: function (id) { return window.clearInterval(id) },
        }
      }
      /* 注入时钟：detach 预算与兜底冷却共用同一份 now（默认 Date.now，测试可钉）。 */
      var now = function () { return Date.now() }
      /* 兜底防循环护栏：同一状态只兜底重载一次（收到该状态 ack 即复位标记）；
       * 两次兜底重载之间冷却 ≥5s，跨状态也不许连环重载。 */
      var BAIL_COOLDOWN_MS = 5000
      var bailedState = null
      var bailedAt = 0
      var driver = vis.createDriver({
        probe: probe,
        send: send,
        /* 阶段2 真卸载：摘除 iframe 释放渲染面资源（保留宿主容器与窗口账本条目，
         * 几何真源 capyclaw.portalHud.v5 不动）；标记 detached 后不再向该 iframe 发信号。
         * 租约心跳随之停 → 影子编辑器按既有机制补位（标准 §3），AI 路径不断。 */
        onDetach: function () {
          if (bridge.detached) return
          bridge.detached = true
          if (typeof bridge.detachFrame === 'function') bridge.detachFrame()
        },
        /* 阶段2 兜底：发某状态后 visibilityAckTimeoutMs 内无 ack → 对该 iframe 强制重载
         * 一次（reload 后 onLoad 自然补发当前态）。护栏：同态只兜底一次、冷却 ≥5s、
         * iframe 已 detached/未加载时跳过。ackTimeouts 计数照旧。 */
        onAckTimeout: function (state) {
          bridge.ackTimeouts++
          if (bridge.detached) return
          var loaded = typeof bridge.isLoaded === 'function' ? bridge.isLoaded() : !!bridge.frame
          if (!bridge.frame || !loaded) return
          if (bailedState === state) return
          if (bailedAt && now() - bailedAt < BAIL_COOLDOWN_MS) return
          bailedState = state
          bailedAt = now()
          if (typeof bridge.reloadFrame === 'function') bridge.reloadFrame()
        },
        pollMs: 200,
        now: now,
        timers: hostTimers || undefined,
      })
      bridge.driver = driver
      function onAck(ev) {
        if (!ev || ev.origin !== location.origin) return
        var d = ev.data
        if (!d || d.type !== vis.ACK_MESSAGE) return
        driver.notifyAck(d.state)
        /* 页面回执了：复位该状态的「只兜底一次」标记，页面恢复后允许日后再次兜底。 */
        if (bailedState === d.state) bailedState = null
      }
      function onVis() {
        if (typeof document !== 'undefined' && !document.hidden) { force = true; driver.tick() }
      }
      /* ACK / visibilitychange 监听走页面账本登记，卸载倒序摘除（拆卸对称，teardown 会查）。 */
      var book = typeof WINDOW_KIT.page === 'function' ? WINDOW_KIT.page() : null
      if (book) {
        book.on(window, 'message', onAck)
        if (typeof document !== 'undefined') book.on(document, 'visibilitychange', onVis)
      } else {
        window.addEventListener('message', onAck)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis)
      }
      driver.start()
      /* 含初始：start 后再补一拍，确保新挂载的 iframe 立刻拿到当前 state（变化才发，不重复）。 */
      driver.tick()
      return function () {
        driver.stop()
        bridge.driver = null
        bridge.send = null
        if (book) book.undo()
        else {
          window.removeEventListener('message', onAck)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis)
        }
      }
    }, [])

    if (!host || !ReactDOM || typeof ReactDOM.createPortal !== 'function') return null
    var child = props.children
    var bridge = bridgeRef.current
    /* 只给组件子节点注入桥（DOM 子节点不认这个 prop，别塞出告警）。 */
    if (bridge && React.isValidElement(child) && typeof child.type === 'function') {
      child = React.cloneElement(child, { visibilityBridge: bridge })
    }
    return ReactDOM.createPortal(child, host)
  }

  function WindowsLayer() {
    var state = useStore()
    var order = state.order

    /* 只有一种形态：每一页都挂进主区容器（EmbeddedPanel），跟内容同一套布局，
     * 不进固定定位的浮层，也不需要 z-index。没有浮窗分支，也没有 Esc 翻形态 ——
     * 这一扇窗就是「当前会话的舞台」，它一直在。主区自己跟随窗口缩放，
     * 这里不需要 resize 重算落位。 */
    var windows = order.map(function (id) {
      var box = state.panels[id]
      if (!box) return null
      return e(EmbeddedPanel, { key: id },
        e(PortalWindow, {
          key: id,
          one: box.meta || { id: id, title: id, url: '' },
          box: Object.assign({}, box, { embedded: true }),
        }))
    }).filter(Boolean)

    return e('div', {
      'data-capyclaw-portal-layer': '',
      style: {
        position: 'fixed', inset: 0, zIndex: WINDOW_KIT.zBase,
        pointerEvents: 'none', contain: 'layout style',
      },
    }, windows)
  }

  function PortalWindows() {
    return e(PortalLayer, null, e(WindowsLayer))
  }

  /* ---------------- 舞台大脑（无界面） ---------------- */

  /*
   * 当前会话 id。
   *
   * 宿主把「现在在看哪个会话」放在两个地方：`uiSession.adapter.current`（聊天视图
   * 当前绑定的 Session，快照的 `key` 就是会话 id）和 `sidebarRight.mounted`
   * （侧栏认为在屏上的会话，右栏有活动面板时会被置空）。先读前者，读不到再读后者，
   * 两个都没有才返回空串——工作台退回「全局一扇窗」，不能让一块可选能力把整个
   * 浮标拖下水。
   *
   * 按路径取而不是 `ctx.sidebarRight`：Cordis 的 ctx 是 Proxy，没在 inject 里
   * 声明过的服务直接点属性会抛错；`ctx.reflect.get(name, false)` 是 Cordis 自带的
   * 「按服务名读取、不受 inject 门禁」入口（缺服务给 undefined），单段名再退 ctx.get。
   */
  function useActiveSession(ctx) {
    var pair = React.useState('')
    var sid = pair[0]
    var setSid = pair[1]
    React.useEffect(function () {
      /*
       * 按「首段取服务、其余段按属性走」解析，不能把整条点分名交给 reflect。
       *
       * Cordis 的 `reflect.get(name)` 是**字面量键查找**（`ctx[symbols.isolate][name]`），
       * 不展开点路径：`reflect.get('uiSession.adapter.current')` 恒 undefined。
       * 2026-12-13 事故：这里传完整路径 ⇒ 两个来源都取不到 ⇒ sources 为空 ⇒
       * `sid` 恒 '' ⇒ autoOpenPlan 每 1.5s 空转 ⇒ 主区一扇窗都不开，整片黑且不报错。
       * 首段名（`uiSession`）由 reflect 取，既避开 inject 门禁，后续属性在已解析对象上走。
       */
      function service(name) {
        var segs = String(name || '').split('.')
        if (!segs[0]) return null
        var value = null
        try {
          var reflect = ctx && ctx.reflect
          if (reflect && typeof reflect.get === 'function') value = reflect.get(segs[0], false) || null
        } catch (error) { /* 老宿主：落到 ctx.get */ }
        if (!value) {
          try {
            value = ctx && typeof ctx.get === 'function' ? ctx.get(segs[0]) : null
          } catch (error) {
            value = null
          }
        }
        for (var at = 1; at < segs.length && value; at += 1) {
          try { value = value[segs[at]] } catch (error) { return null }
        }
        return value || null
      }
      /* 第一优先：`uiSession.adapter.current` —— 聊天视图当前绑定的那个会话。
       * 它的快照是 Session 绑定对象，`key` 就是会话 id（absent 时 key 为 undefined）。
       *
       * 第二优先：`sidebarRight.mounted`。它**不能单独用**：宿主的同步逻辑是
       * `show(panelInfo.activePanelId === null ? selected?.sessionId : void 0)`，
       * 右栏有活动面板时会被置成 undefined —— 只看它，浮标会以为「不知道在哪个会话」，
       * 舞台就一直停在旧会话那一页。 */
      /*
       * 第三来源（也是兜底）：0.3 把「这一屏是哪个会话」直接写在正文节点上——
       * `[data-conversation-content][data-conversation-session]`。它和锚点解析用的是
       * 同一个记号，**不依赖任何 Cordis 服务**，服务名/门禁再变也不会把 sid 打空。
       * 2026-12-13 事故：两个服务来源都取不到时这里原本直接 return，`sid` 永久为空，
       * autoOpenPlan 每 1.5s 空转、主区一扇窗都不开（整片黑且零报错）。
       */
      function domSid() {
        return sessionIdFromDom()
      }
      function serviceSid() {
        var current = service('uiSession.adapter.current')
        if (current && typeof current.getSnapshot === 'function') {
          var value = ''
          try { value = sessionIdOfSnapshot(current.getSnapshot()) } catch (error) { value = '' }
          if (value) return value
        }
        var mounted = service('sidebarRight.mounted')
        if (mounted && typeof mounted.getSnapshot === 'function') {
          var other = ''
          try { other = sessionIdOfSnapshot(mounted.getSnapshot()) } catch (error) { other = '' }
          if (other) return other
        }
        return ''
      }
      /*
       * 每 500ms 重算一次，只有变了才 setState。不用 `subscribe`：客户端插件可能在
       * `uiSession` 供给之前就 apply（本插件 inject: []，不等待任何服务），订阅一次拿到的
       * 可能是空壳；轮询同时覆盖「服务来源晚到」和「宿主换了正文节点」两种情形。
       */
      function tick() {
        /* 任一步抛错都不许把 effect 带走：effect 一旦抛，React 就不装 500ms 定时器，
         * sid 会永久停在 ''，主区整片黑且只在控制台留一条没人看的错。 */
        var next = ''
        try { next = serviceSid() || domSid() || '' } catch (error) { next = '' }
        if (!next) {
          try { next = sessionIdFromDom() } catch (error) { next = '' }
        }
        /* 诊断出口：重启后主区空着时，先看这两个值就能分清「effect 没跑」和「sid 取空」。 */
        try {
          window.__CAPYCLAW_SID = next || ''
          window.__CAPYCLAW_SID_AT = Date.now()
        } catch (error) { /* 忽略 */ }
        setSid(function (prev) { return prev === next ? prev : next })
      }
      tick()
      var timer = typeof window.setInterval === 'function' ? window.setInterval(tick, 500) : 0
      return function () {
        if (timer) window.clearInterval(timer)
      }
    }, [])
    return sid
  }

  /* 当前会话 id 的副本：开窗从一个异步点击里进来，拿不到 Hook 的闭包。 */
  var hudSid = ''
  /* apply 收到的 ctx：异步路径（轮询 / 兜底墙 / 判据函数）拿不到 Hook 闭包，靠它读宿主服务。 */
  var hudCtx = null
  /* 兜底墙的实现挂在 apply 闭包里，单测经 __internals.ensureImperativeWall() 直接驱动。 */
  var imperativeWallRef = null

  /*
   * 按「首段取服务、其余段按属性走」解析宿主服务（与 useActiveSession 里的 service(name) 同一逻辑）。
   * Cordis 的 reflect.get(name) 是字面量键查找、不展开点路径，所以首段交给 reflect（避开 inject 门禁），
   * 后续属性在已解析对象上走；ctx.get 兜底老宿主。
   */
  function resolveService(ctx, name) {
    var segs = String(name || '').split('.')
    if (!segs[0]) return null
    var value = null
    try {
      var reflect = ctx && ctx.reflect
      if (reflect && typeof reflect.get === 'function') value = reflect.get(segs[0], false) || null
    } catch (error) { /* 老宿主：落到 ctx.get */ }
    if (!value) {
      try {
        value = ctx && typeof ctx.get === 'function' ? ctx.get(segs[0]) : null
      } catch (error) {
        value = null
      }
    }
    for (var at = 1; at < segs.length && value; at += 1) {
      try { value = value[segs[at]] } catch (error) { return null }
    }
    return value || null
  }

  /*
   * 主区是不是被全局面板占着（插件页 / 插件市场等）？
   *
   * 优先读宿主布局服务的 panelInfo 快照：activePanelId !== null && !== undefined 即为激活。
   * 依据：DSH 0.3 AppFrame 的 MainPanel 在 activePanelId !== null 时渲染 data-global-panel 属性；
   * chat-slot client.js 的 globalPanelActive（约 L750-759）用同一判据。读不到服务再退回 DOM
   * 上的 [data-global-panel]（AppFrame 直接渲染的属性）。整段 try/catch：判据失败只当没有。
   */
  function globalPanelActive() {
    try {
      var layout = resolveService(hudCtx, 'layout')
      var panelInfo = layout && layout.panelInfo
      if (panelInfo && typeof panelInfo.getSnapshot === 'function') {
        var info = panelInfo.getSnapshot()
        var id = info ? info.activePanelId : null
        if (id !== null && id !== undefined) return true
      }
    } catch (error) { /* 读不到布局服务就退回 DOM 判据 */ }
    try {
      return !!(typeof document !== 'undefined' && typeof document.querySelector === 'function' &&
        document.querySelector('[data-global-panel]'))
    } catch (error) { return false }
  }

  /*
   * 0.3 把「这一屏是哪个会话」直接写在正文节点上：
   * `[data-conversation-content][data-conversation-session]`。
   * 它不依赖任何 Cordis 服务，是 sid 最靠得住的一来源，也是 Hook 之外的第二道兜底
   * （StageDriver 直接读它，免得 effect 没跑起来时整条链一起哑掉）。
   */
  function sessionIdFromDom() {
    try {
      var node = document.querySelector('[data-conversation-content]')
      var attr = node && node.getAttribute ? node.getAttribute('data-conversation-session') : ''
      return attr ? String(attr) : ''
    } catch (error) { return '' }
  }

  /* /state 里最近一次的「这个工作区有哪些表面」：外部只给 id 的那一趟（api.open），
   * 标题和地址要按 id 从这份快照里补回来，否则开出来的是一扇空窗。 */
  var knownSurfaces = []

  /*
   * 对外开窗入口（控制台、快捷键可以调）：把手上的表面交给窗口层，
   * 按同一条规则开窗 —— 工作台之间共用一扇窗，地址跟着当前会话走，一律铺满主区。
   *
   * 传进来的 id 可能是窗口键（`ppt-workbench`），也可能是表面目录的 id
   * （`workbench:ppt`）：两套写法都认，窗口键统一在这里算。
   */
  function openSurfaceWindow(surfaceLike) {
    if (!surfaceLike) return null
    var raw = String(surfaceLike.id || surfaceLike.surfaceId || surfaceLike.path || '')
    var id = surfaceWindowKey(raw)
    if (!id) return null
    /* 只拿到 id、没有标题/地址时，用 /state 里最近一次的表面行补齐：
     * 少了地址，开出来的就是一扇「标题是一串 id、里面全黑」的空窗 —— 用户看到的就是界面没了。 */
    var known = null
    var rows = Array.isArray(knownSurfaces) ? knownSurfaces : []
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i]
      if (!row) continue
      if (surfaceWindowKey(row.id || row.path) === id || surfaceSheetId(row) === raw) { known = row; break }
    }
    var one = {
      id: id,
      title: String(surfaceLike.label || surfaceLike.title || (known && (known.title || known.label)) || id),
      path: String(surfaceLike.route || surfaceLike.path || (known && (known.path || known.route)) || ''),
    }
    var surface = { id: id, label: one.title, route: one.path, kind: String(surfaceLike.kind || 'workbench') }
    /* rect 是调用方给的落点偏好（会话腾出来的那块地方）；开窗一律主区，落点只作记账参考。 */
    return openPanelWith(one, surface, hudSid, finiteRect(surfaceLike.rect))
  }

  /* 最上面那扇表面窗：emitStage 要知道「主区现在是谁、占着哪儿」。
   * 两个 id 都给：窗口键用来开/关这扇窗，表面 id 用来把它铺到主区，
   * 少给一个，听 stage 的 chat-dock 就认不出自己是谁。 */
  function currentSurfaceWindow() {
    var state = store.get()
    var order = (state && state.order) || []
    for (var i = order.length - 1; i >= 0; i--) {
      var id = order[i]
      var box = state.panels && state.panels[id]
      if (!box || !box.meta || box.meta.kind !== 'surface') continue
      return {
        id: id,
        surfaceId: surfaceSheetId({ id: box.meta.id || id }),
        title: box.meta.title || id,
        route: box.meta.path || box.meta.url || '',
        /* 报给外面的矩形就是账本里那份：单形态下每扇窗都是 layer:'main'，
         * 大小归主区容器，没有视口矩形可夹。 */
        rect: finiteRect(box),
        /* 单形态下恒为 null（不再有「铺满之前的浮窗位」）；字段保留，对外契约不变。 */
        from: finiteRect(box.from),
        /* 'main' = 它正躺在聊天区铺满主区：跟着布局走的那半边靠它认身份。 */
        layer: box.layer || '',
      }
    }
    return null
  }

  /*
   * 「默认」那一页：当前会话**绑定的模式**对应、且**注册了**的工作台（ppt / browser /
   * canvas …都一样）。
   *
   * 形态只有一种（历史决定）：装载后（内容闸允许时）直接把工作台摆成铺满主区的
   * 那扇窗，会话跟着钉成副窗。**摆哪扇由会话绑定的模式决定**（宿主半从 work-store
   * 会话模式锁读出 mode），不由「装了哪些工作台 + 谁最近用过」决定 —— 后者会让装上
   * browser-suite 后所有会话的主区都被最新那扇抢走。surfaces 只列这个 profile 注册了
   * 的工作台，不硬编码某个具体类型；绑定的脚本没注册，就露背景板。
   *
   * 空态兜底（展示墙）：会话没绑定模式（mode=''）时，若注册了带 idleDefault 标记的
   * 工作台（选择器，列出已注册类型让用户点选认领），就摆它而不是露背景板。
   * 只认标记不认类型；它是空态占位，会话一旦认领真实模式必须让位（见内容闸 effect）。
   *
   * 只挑工作台，不挑会话产物：产物是用户自己发布的东西，没人叫它的时候不该自己
   * 弹出来。没有可摆的工作台就返回 null —— 主区露宿主主题背景板（聊天窗），
   * 用户点聊天里的产物/工作台链接时由链接拦截开进舞台。
   */
  /* 工作台行 → 模式 slug：宿主半已带 slug；旧数据/台账兜底用 id 去掉 -workbench 后缀。
   * 类型无关：认的是这个不透明 slug，不硬编码 ppt/browser/canvas 任何一个。 */
  function surfaceSlug(row) {
    if (!row) return ''
    if (row.slug) return String(row.slug)
    return String(row.id || '').replace(/-workbench$/i, '')
  }

  function defaultSurfaceRow(view, sid) {
    if (!view || view.kind !== 'list') return null
    var surfaces = Array.isArray(view.surfaces) ? view.surfaces : []
    if (!surfaces.length) return null
    /* **选择由会话绑定的模式驱动**，不由「装了哪些工作台 + 谁最近用过」驱动：
     *   - 会话没绑定模式（mode=''）→ 有 idleDefault（展示墙）就摆它，没有则 null 露聊天窗；
     *   - 绑定的那扇脚本没注册（surfaces 里没有同 slug 的）→ null，露聊天窗；
     *   - 注册着 → 挑它。摆不摆再由内容闸（autoOpenPlan 看 hasContent）决定。
     * 这样装没装 browser-suite 都不会把别的会话的主区抢走——每个会话只认自己绑定的那扇。 */
    var mode = String(view.mode || '')
    if (!mode) {
      for (var j = 0; j < surfaces.length; j++) {
        if (surfaces[j] && surfaces[j].idleDefault) return { one: surfaces[j], surface: true, sid: sid }
      }
      return null
    }
    var one = null
    for (var i = 0; i < surfaces.length; i++) {
      if (surfaceSlug(surfaces[i]) === mode) { one = surfaces[i]; break }
    }
    if (!one) return null
    return { one: one, surface: true, sid: sid }
  }

  /* 「默认就是主窗」这一下每次装载只做一次。界面上已经没有「关掉」这个动作了，
   * 会让它不再自动摆窗的只剩外部 `api.close(id)`；刷新算新的一次。
   * 换会话时会重置（见会话切换 effect）：新会话重新给一次自动恢复的机会。 */
  var autoOpenSpent = false

  /*
   * 装载后这一下要不要自己摆一扇窗 —— 判定单独写出来，好照着测。
   *
   * **按内容判定**：这一页这个会话有内容（hasContent !== false，ppt 即 has_deck）
   * 才自动摆窗；没内容就露宿主自己的主题背景板。不再由「台账里谁最新」决定 ——
   * 那份台账是全局的，装配即记账，会让每个会话一装载就被摆上 ppt。
   *
   * 返回 `{ done, pick }`：
   *   - `pick` 非空 → 把这一页摆成铺满主区的窗（会话跟着钉成副窗）；
   *   - `done` 为真 → 这一下之后不必再试（已经有窗、或做过了）；
   *   - `done` 为假 → 还差东西（没认出会话 / 工作台没探通 / 内容还没建出来），下一轮再试。
   */
  function autoOpenPlan(state, view, sid, spent) {
    if (spent) return { done: true, pick: null }
    if (state && state.order && state.order.length) return { done: true, pick: null }
    /* 还没认出会话：等内容闸能按会话探，再决定。 */
    if (!sid) return { done: false, pick: null }
    var pick = defaultSurfaceRow(view, sid)
    if (!pick) {
      var surfaces = (view && view.kind === 'list' && Array.isArray(view.surfaces)) ? view.surfaces : []
      /* 模式锁还没认领（mode=''）：别把这一次机会烧掉 —— 模式是首次用工具时才懒认领的，
       * 往往晚于页面装载；在这里记 done 会让认领成功后本次装载永远不再自动摆窗
       * （真实报障：订票会话主区一直是聊天背景板）。保持没做过，等下一轮轮询再判。 */
      if (!String((view && view.mode) || '')) return { done: false, pick: null }
      /* 探通了、模式也绑了，但绑的那扇没注册 → 露板、不再试。 */
      return surfaces.length ? { done: true, pick: null } : { done: false, pick: null }
    }
    /* 内容闸：这一页这个会话没内容（has_deck=false）→ 不摆窗、露板；
     * 内容之后建出来了（下一轮探到 has_deck=true）再自动摆。 */
    /* 内容闸只管「真工作台」：空态墙（idleDefault）由 StageDriver 的 2.5s 兜底单独摆，
     * 不从这里走，免得把「没内容就别自动摆窗」这条产品契约改掉。 */
    if (pick.one && pick.one.hasContent === false) return { done: false, pick: null }
    return { done: true, pick: pick }
  }

  /*
   * 舞台大脑：**无界面**。只负责轮询 /state、按内容闸自动摆窗、换会话时收/指窗、
   * 末尾幂等发 capyclaw:stage。渲染返回 null —— 它不画任何东西，界面只有窗口层。
   * 产物页/工作台的手动入口是通用链接拦截（onStageLinkClick），不在这里。
   */
  function StageDriver(props) {
    var ctx = props && props.ctx
    /* 「我真的被渲染出来了」的自证：apply 里登记 slots 只代表 inject 成功，
       冷启动时壳可能压根不渲染这个插槽（entry 登记成功、树永远不挂 —— 主区全黑的真因）。
       这个 effect 一跑就置 true，apply 侧据此判断要不要撤掉 slots 改挂 body 根。 */
    stageAlive = true
    /* Hook 取不到时直接读正文节点的会话记号：重启后 Effect 还没跑、或服务来源晚到，
     * 这一拍也不许把 sid 当成 ''（那会让 autoOpenPlan 一直等，主区空着）。 */
    var sid = useActiveSession(ctx) || sessionIdFromDom()
    var dataState = React.useState({ ok: true, surfaces: [] })
    var data = dataState[0]; var setData = dataState[1]

    /* 会话一换：记下当前会话（轮询按它探内容）、重新给一次自动摆窗的机会。
     * 真正的「收掉 / 指向新会话 / 按内容恢复」放在下面的内容闸 effect —— 那里
     * 拿到的是「为这个会话探过的」数据，不会用旧会话的内容旗标误判。 */
    React.useEffect(function () {
      hudSid = sid
      /* 换会话 = 重新给一次自动恢复的机会（autoOpenSpent 本是每装载一次）。 */
      autoOpenSpent = false
      /* 卸载 / 再换会话守卫：这一探的异步回调晚到时不再 setData / 改 knownSurfaces，
       * 别把状态写进已卸载的组件、也别用旧会话的内容旗标污染新会话。 */
      var cancelled = false
      /* 提速：换会话立刻探一次新会话的 /state，不等下一轮 1.5s 轮询，
       * 让内容闸 / 换地址在一个往返内就发生；常规轮询照常继续兜底。 */
      if (sid) {
        fetch(PREFIX + '/state?sid=' + encodeURIComponent(sid), { headers: { accept: 'application/json' } })
          .then(function (res) { return res.json() })
          .then(function (body) {
            if (cancelled) return
            if (body && typeof body === 'object' && body.sid === sid) {
              setData(body)
              if (Array.isArray(body.surfaces)) knownSurfaces = body.surfaces
            }
          })
          .catch(function () { /* 立即探失败由常规轮询兜底 */ })
      }
      return function () { cancelled = true }
    }, [sid])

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
        fetch(PREFIX + '/state' + (hudSid ? '?sid=' + encodeURIComponent(hudSid) : ''), { headers: { accept: 'application/json' } })
          .then(function (res) { return res.json() })
          .then(function (body) {
            if (!stopped && body && typeof body === 'object') {
              setData(body)
              if (Array.isArray(body.surfaces)) knownSurfaces = body.surfaces
            }
            delay = POLL_MS
          })
          .catch(function () { delay = Math.min(15000, delay * 2) })
          .then(function () { inflight = false; schedule(delay) })
      }
      run()
      return function () { stopped = true; if (timer) clearTimeout(timer) }
    }, [])

    /*
     * **内容闸 + 默认主窗。** 只认「为当前会话探过的」那份数据（宿主回 echo sid）：
     * 换会话后旧数据先别动窗，等这一会话的内容旗标探回来再决定。
     *
     *   - 换会话：摆着的那扇在新会话没内容 → 收掉露板（会话副窗跟着放回主区）；有内容 → 指向新会话；
     *   - 同一会话：不强行收窗（用户手动开的窗不被内容变化关掉）；唯一例外是模式认领
     *     （''→某种类）时空态展示墙让位——它是占位不是用户请来的窗；
     *   - 一扇窗都没开且这个会话有内容 → 自动摆成铺满主区的窗（autoOpenPlan）。
     * 摆出来就是唯一形态（页面主区 + 会话副窗），没有第三种形态可收。
     * 每次轮询末尾 emitStage() 幂等同步：刷新后重钉会话副窗也走这里。
     * `data` 每次轮询都是新对象，所以内容晚一点才建出来也能补上这一下。
     */
    var lastSidRef = React.useRef(null)
    var lastModeRef = React.useRef(null)
    /*
     * 兜底：装载后 2.5s 主区还空着，就把内置空态墙摆上。
     *
     * 正常路径是「轮询 /state → 内容闸 → autoOpenPlan」，但重启后这条链上任何一环
     * 慢一拍（数据没回来、echo 的 sid 还没对齐、页面隐藏时轮询让位），用户看到的就是
     * 一片黑——2026-12-13 反复复发的就是这个形态。空态墙只是「这个会话还没挑工作台」
     * 的占位，摆上去永远比空着正确；真工作台认领后上面的模式认领分支会把它收掉。
     */
    /*
     * 摆空态墙的兜底动作，可重入：
     *  - 装载后 2.5s 摆一次；
     *  - **每次换会话也重新摆一次**（之前只挂在 mount 上，所以「有些会话显示、有些不显示」：
     *    切过去的会话如果没内容、墙又被内容闸收过，就再也不会被摆回来）。
     */
    function armIdleWall(delayMs) {
      return setTimeout(function () {
        try {
          try { localStorage.setItem('capy.fallback.at', String(Date.now())) } catch (error) { /* 忽略 */ }
          if (store.get().order.length) return
          openSurfaceWindow({
            id: 'wall-builtin',
            title: '选择要做什么',
            path: '/__portal_hud__/wall/',
            idleDefault: true,
            hasContent: true,
          })
          try { localStorage.setItem('capy.t.wall', String(Math.round(performance.now()))) } catch (error) { /* 忽略 */ }
          try { localStorage.setItem('capy.fallback.list', String(store.get().order.length)) } catch (error) { /* 忽略 */ }
        } catch (error) { /* 兜底失败不报死：正常那条路径继续跑 */ }
      }, delayMs)
    }
    /*
     * 兜底改成「每 300ms 看一眼、空着就摆」，而不是一次性 setTimeout：
     * 一次性定时器挂在 [sid] 上，换会话 / sid 晚到都会把它清掉重排，实测墙要 3 秒才出来
     * （用户报「加载这么慢」）。现在装载 900ms 后只要主区还空着就摆，摆上就自然停下；
     * 换会话后空着也会补摆——这正是「有些会话不显示」的那条。
     */
    React.useEffect(function () {
      /* 有限次重试，不是永久 interval：每会话最多试 6 次（0.3~8s），成或不成都会停。
       * 永久 interval 会把测试进程吊住不退出（实测挂死 200s+），而且页面关掉才随文档销毁。 */
      var timers = []
      var attempts = [300, 700, 1400, 2600, 5000, 8000]
      var cancelled = false
      function tryOnce() {
        if (cancelled) return
        if (store.get().order.length) return
        if (lastModeRef.current) return /* 已认领工作台：等真工作台，别先闪一张空态墙 */
        /* 会话 id 取「内存里的」或「DOM 上的」，任一有就够：只用 hudSid 会在服务晚到 /
         * 轮询没跑起来时永远为空，墙就永远不摆（用户看到的「直接不显示」）。 */
        if (!(hudSid || sessionIdFromDom())) return
        try { localStorage.setItem('capy.t.wall', String(Math.round(performance.now()))) } catch (error) { /* 忽略 */ }
        try {
          openSurfaceWindow({
            id: 'wall-builtin',
            title: '选择要做什么',
            path: '/__portal_hud__/wall/',
            idleDefault: true,
            hasContent: true,
          })
        } catch (error) { /* 兜底失败不报死：正常那条路径继续跑 */ }
      }
      for (var i = 0; i < attempts.length; i += 1) timers.push(setTimeout(tryOnce, attempts[i]))
      return function () {
        cancelled = true
        for (var j = 0; j < timers.length; j += 1) clearTimeout(timers[j])
      }
    }, [sid])

    React.useEffect(function () {
      var dataSid = (data && data.sid) || ''
      if (dataSid !== (sid || '')) return /* 旧会话的数据，等内容闸探回来 */
      var switched = lastSidRef.current !== sid
      lastSidRef.current = sid
      var view = stateView(data)
      var rows = (view.kind === 'list' && Array.isArray(view.surfaces)) ? view.surfaces : []
      var modeNow = String(view.mode || '')
      if (switched) {
        var current = store.get()
        var shown = currentSurfaceWindow()
        if (shown) {
          var shownRow = null
          for (var i = 0; i < rows.length; i++) {
            if (surfaceWindowId(rows[i]) === shown.id) { shownRow = rows[i]; break }
          }
          /* 展示墙例外：新会话也没绑定模式时，墙跟着指过去（它是空态占位，不是模式窗）。 */
          var idleKeep = !!(shownRow && shownRow.idleDefault) && !modeNow
          /* 空态墙同样豁免内容闸（同上：它是占位，不是该会话的内容窗）。 */
          var contentOk = !(shownRow && shownRow.hasContent === false) || idleKeep
          if (!shownRow || !contentOk || (surfaceSlug(shownRow) !== modeNow && !idleKeep)) {
            /* 那扇窗现在没注册（不在 surfaces 里）、新会话没内容、或新会话绑定的模式不是它：
             * 收掉露背景板。没注册还留着旧窗，就违背「按注册呈现、没注册露 dsh 背景」；
             * 模式不符还 retarget，就会把 browser 窗硬塞进 ppt 会话——正是要修的框架病。 */
            var dropped = dropSurfaceWindows(current, rows)
            if (dropped) store.set(dropped)
          } else {
            /* 注册着、有内容、且正是新会话绑定的那扇（或同为空态的展示墙）：把这扇窗指向新会话。 */
            var retargeted = retargetSurfaces(current, sid, rows)
            if (retargeted) store.set(retargeted)
          }
        }
      }
      /* 同会话内模式认领（''→某种类，展示墙点选或工具懒认领）：空态展示墙必须让位。
       * 模式锁终生固化，同会话只会从无到有；摆着的是 idleDefault 占位就收掉，并重新给
       * 真实工作台一次自动摆窗机会（显式认领已豁免内容闸，宿主半给 hasContent=true）。
       * 用户手动开的窗（非 idleDefault）不动——同会话不强行收窗的旧语义保留。 */
      if (!switched && lastModeRef.current !== null && lastModeRef.current !== modeNow && modeNow) {
        var cur = store.get()
        var shownNow = currentSurfaceWindow()
        var shownRowNow = null
        if (shownNow) {
          for (var m = 0; m < rows.length; m++) {
            if (surfaceWindowId(rows[m]) === shownNow.id) { shownRowNow = rows[m]; break }
          }
        }
        if (!shownNow || (shownRowNow && shownRowNow.idleDefault)) {
          if (shownNow) {
            var droppedIdle = dropSurfaceWindows(cur, rows)
            if (droppedIdle) store.set(droppedIdle)
          }
          autoOpenSpent = false
        }
      }
      lastModeRef.current = modeNow
      var plan = autoOpenPlan(store.get(), view, sid, autoOpenSpent)
      if (plan.done) autoOpenSpent = true
      if (plan.pick) openPanelWith(plan.pick.one, plan.pick.surface, sid)
      /* 单形态的同步点：有页面在主区就把会话钉成副窗（刷新后重新钉上也走这里）；
       * 页面被收掉了（切到没内容的会话）就把会话放回主区。幂等，每次轮询都可调。 */
      emitStage()
    }, [data, sid])

    /* 无界面：舞台大脑不画任何东西。 */
    return null
  }

  /* ── 对外广播：发 stage（不再有 dock 事件契约）──────────────────────────────
   * 会话副窗停靠归 chat-slot（更早的 chat-dock 已退役），两包互不 require、无事件契约。
   * 本包只在账本顶层面板变化时广播 capyclaw:stage {topId,rect,count,sid}，当前无消费方，
   * 保留这个通用通知是为了将来新停靠实现能直接接上。几何的真源仍是本包的账本。
   */

  /* 账本里最上面那扇主区窗（表面窗或产物窗都算）：副窗跟着它存在。 */
  function topMainPanel() {
    var state = store.get()
    for (var at = state.order.length - 1; at >= 0; at -= 1) {
      var id = state.order[at]
      var box = state.panels[id]
      if (box && box.layer === 'main') return { id: String(id), box: box }
    }
    return null
  }

  /* 主→副：把当前舞台广播出去（幂等，开窗 / 收窗 / 轮询末尾都可调）。
   * 没有主区窗时发 topId:null，副窗据此把钉着的会话放回主区正常布局。 */
  function emitStage() {
    var top = topMainPanel()
    var state = store.get()
    var detail = top
      ? { topId: top.id, rect: finiteRect(top.box) || initialRect(0, viewport()), count: state.order.length, sid: hudSid }
      : { topId: null, rect: null, count: 0, sid: hudSid }
    try { window.dispatchEvent(new CustomEvent('capyclaw:stage', { detail: detail })) } catch (error) { /* 没有 CustomEvent 的环境忽略 */ }
  }

  /* 单形态的「确保」动作（对外仍叫 swap，兼容旧调用方）：重发一次舞台，
   * 让副窗按当前账本重钉。幂等；没有主区窗时返回 false。 */
  function ensureMainForm() {
    var top = topMainPanel()
    if (!top) return false
    emitStage()
    return true
  }

  /* ── 通用链接拦截：产物页 / 工作台链接 → 主区舞台 ──────────────────
   * 浮标清单删掉之后，「把一页开进舞台」的手动入口就是**点链接**：聊天里发布的产物、
   * 工作台地址本来就是同源 markdown 链接。这里在 document 上挂一个捕获阶段的 click，
   * 认出指向舞台的链接就拦下默认跳转、改在主区开一扇窗。
   *
   * 这是单一通用机制，按**路径形状**认，不为某个特例单开端点：
   *   - 会话产物：`/s/<会话id>/f/<名字>`、`/s/<会话id>/app/<名字>`、`/s/<会话id>/`（会话页本身）；
   *   - 工作台：已注册表面的挂载路径（knownSurfaces 里的 path）前缀。
   * 修饰键 / 中键 / download / 跨源 / 非 anchor 一律放行（用户要新标签就让他新标签）。
   */

  /** 纯函数：把一个同源 pathname 解析成「能开进舞台的一页」，认不出返回 null。 */
  function parseStagePath(pathname) {
    var path = String(pathname || '')
    /* 会话产物 / 会话页：/s/<sid>/… */
    var m = path.match(/^\/s\/([^/]+)(?:\/(.*))?$/)
    if (m && m[1]) {
      var sid = m[1]
      var rest = m[2] || ''
      var fm = rest.match(/^(f|app)\/(.+)$/)
      if (fm) {
        var bucket = fm[1]
        var name = fm[2]
        return {
          kind: 'artifact',
          one: {
            id: sid + '/' + bucket + '/' + name,
            title: name,
            name: name,
            url: path,
            itemKind: bucket === 'app' ? 'app' : 'file',
            sessionId: sid,
          },
        }
      }
      /* 会话页本身（/s/<sid>/ 或 /s/<sid>）：开成目录窗。 */
      if (rest === '' || rest === 'index.html') {
        return {
          kind: 'artifact',
          one: {
            id: sid + '/page',
            title: '会话 ' + shortSessionId(sid),
            name: '会话页',
            url: '/s/' + sid + '/',
            itemKind: 'dir',
            sessionId: sid,
          },
        }
      }
      return null
    }
    return null
  }

  /** 这个 pathname 是不是某个已注册工作台的挂载路径（前缀匹配）；是则返回那一行。 */
  function matchStageSurface(pathname) {
    var path = String(pathname || '')
    var rows = Array.isArray(knownSurfaces) ? knownSurfaces : []
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i]
      var base = String((row && (row.path || row.route)) || '').replace(/\/+$/, '')
      if (!base) continue
      if (path === base || path.indexOf(base + '/') === 0) return row
    }
    return null
  }

  /** 捕获阶段的 click 处理：命中舞台链接就开进主区，否则放行。 */
  function onStageLinkClick(ev) {
    if (!ev || ev.defaultPrevented) return
    if (ev.button !== undefined && ev.button !== 0) return
    if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return
    var target = ev.target
    var anchor = target && typeof target.closest === 'function' ? target.closest('a[href]') : null
    if (!anchor) return
    if (anchor.hasAttribute && anchor.hasAttribute('download')) return
    var href = anchor.getAttribute ? anchor.getAttribute('href') : ''
    if (!href) return
    var base = (window && window.location && window.location.href) || ''
    var url
    try { url = new URL(href, base) } catch (error) { return }
    /* 同源判定：有宿主源就严格比 origin；拿不到宿主源（无 location 的环境）时
     * 只认相对地址（new URL 解不出 origin 的绝对地址一律放行）。 */
    if (base && url.origin !== new URL(base).origin) return
    if (!base && /^[a-z]+:\/\//i.test(href)) return
    var parsed = parseStagePath(url.pathname)
    if (parsed) {
      if (ev.preventDefault) ev.preventDefault()
      if (ev.stopPropagation) ev.stopPropagation()
      openPanelWith(parsed.one, null, parsed.one.sessionId || hudSid)
      return
    }
    var surface = matchStageSurface(url.pathname)
    if (surface) {
      if (ev.preventDefault) ev.preventDefault()
      if (ev.stopPropagation) ev.stopPropagation()
      /* 工作台按当前会话开（地址里带上 hudSid），与自动摆窗同一条规则。 */
      openSurfaceWindow(surface)
    }
  }

  module.exports = {
    name: 'portal-hud',
    /* 0.3：**不得**把 slots 写进 inject。DSH 0.3 没有 slots 服务（asar 里 "slots" 零命中），
       写成必需注入 ⇒ 本插件永久 pending、主区舞台宿主根本不创建（零日志、零窗口）。
       插槽改运行时 ctx.get('slots') 可空获取；缺席时降级为自建 body 根渲染同一棵 React 树。 */
    inject: [],
    apply: function (ctx) {
      markPhase('apply')
      hudCtx = ctx
      /* 已经删掉的那个「主区画布」留下的账本键：读都没人读了，直接清掉。 */
      try { window.localStorage.removeItem('capyclaw.surface.main.v2') } catch (error) { /* 忽略 */ }
      /* 舞台大脑（order 90，无界面）+ 窗口层（order 91）挂整帧浮层；窗口层自己 portal 到 body。
       * 会话副窗（order 93）现在由 @capyclaw/chat-dock 自己挂，本包不再注册它。 */
      function StageDriverWithContext() { return e(StageDriver, { ctx: ctx }) }
      /* mountOverlay 经 ctx.slots.inject 登记（cordis 随 ctx 卸载自动撤），另返回一个幂等
       * 手动 disposer：收下来在卸载 effect 里再调一次，确保即使脱离 ctx 自动拆卸也收干净。
       * 这里不直接调，交给下面的 attemptMount()（需要重试，见那段注释）。 */
      var overlayDisposer = null
      /* 插槽缺席的降级：舞台大脑 + 窗口层只需要一个 React 根，插槽只是「根挂哪」。
         自建 body 根渲染同一棵树；窗口层与 EmbeddedPanel 自己 portal 到主区/body，
         所以行为与插槽版一致（0.3 上这是唯一可走的路）。挂不上时留可见记录。 */
      var fallbackEl = null
      var fallbackRoot = null
      /*
       * 2026-12-13 的两次事故把这里逼成「必须重试」：
       *  - 冷启动时本插件 apply 得早，`ctx.get('slots')` 往往还拿不到 ⇒ mountOverlay 返回 null；
       *    退到自建 body 根，而这份壳给的 `react-dom` 上没有 createRoot（React 18 起在
       *    react-dom/client），于是 `typeof createRoot !== 'function'`，静默什么都没挂上：
       *    主区全黑、连 localStorage 标记都写不出来。
       *  - 手动 reload 时 slots 已经就绪 ⇒ 走插槽 ⇒ 一切正常。这就是「刚才是好的、重启又黑」。
       * 所以：插槽优先、自建根兜底，两者都没挂上就每 500ms 重试一次（最多 20s）。
       * 一旦挂上任何一条就停止重试，保证永远只有一棵树。
       */
      function mountViaSlots() {
        if (overlayDisposer) return true
        var disposer = WINDOW_KIT.mountOverlay(ctx, SLOT, [
          { spec: { name: SLOT, id: 'capyclaw-portal-hud', order: 90 }, render: StageDriverWithContext },
          { spec: { name: SLOT, id: 'capyclaw-portal-windows', order: 91 }, render: PortalWindows },
        ])
        if (!disposer) return false
        overlayDisposer = disposer
        noteMount('slots')
        return true
      }
      function mountViaBody() {
        if (fallbackRoot) return true
        if (!ReactDOM) return false
        try {
          fallbackEl = document.createElement('div')
          fallbackEl.setAttribute('data-capyclaw-portal-fallback', '')
          fallbackEl.style.cssText = 'position:fixed;inset:0;width:0;height:0;overflow:visible;pointer-events:none;'
          document.body.appendChild(fallbackEl)
          var tree = e(React.Fragment, null, e(StageDriverWithContext), e(PortalWindows))
          if (typeof ReactDOM.createRoot === 'function') {
            fallbackRoot = ReactDOM.createRoot(fallbackEl)
            fallbackRoot.render(tree)
          } else if (typeof ReactDOM.render === 'function') {
            /* 这套壳里若只给到 react-dom（没有 react-dom/client），createRoot 就是 undefined，
             * 但 legacy `render` 仍在（React 18 保留）。用它挂同一棵树，效果一样，
             * 只是控制台会有一条 legacy 警告——比「主区永远空着」强。 */
            ReactDOM.render(tree, fallbackEl)
            fallbackRoot = { legacy: true }
          } else {
            try { document.body.removeChild(fallbackEl) } catch (error) { /* 忽略 */ }
            fallbackEl = null
            return false
          }
          noteMount('fallback')
          return true
        } catch (error) {
          noteMount('failed', error)
          return false
        }
      }
      /*
       * 只登记一次，登记成功就不再动它。
       *
       * 曾经加过「1.5s 没渲染就撤掉改挂 body 根」的自愈：实测有害——壳对我们的插槽是
       * 延迟渲染的，1.5s 撤掉正好把马上要渲染的那条登记删了，表现为「重启后主区一直空」。
       * 壳没给 createRoot / render（react-dom 只有 createPortal），body 根这条路本来也挂不上，
       * 所以这里退回最朴素的行为：slots 拿不到就重试，拿到就停。
       */
      var mountTries = 0
      function pump() {
        if (stageAlive || overlayDisposer) return true
        if (mountViaSlots()) return true
        return mountViaBody()
      }
      pump()
      /*
       * ── 可见性保底：React 那条路（slots 登记 / 自建根）没起来时，用自己的 DOM 摆空态墙 ──
       *
       * 为什么需要它：冷启动（整机重启应用，不是刷新页面）时壳经常**根本不渲染**我们登记进
       * `shell.overlay` 的那两条 entry —— 登记成功、树永远不挂，主区全黑；刷新页面又正常。
       * 墙本身只是一个 iframe（`/__portal_hud__/wall/s/<sid>/`），不需要 React 也能画。
       * React 那条路一旦真的挂上（出现 `data-capyclaw-embedded-host`），这里立刻把
       * 保底节点摘掉，保证任何时刻主区只有一层。
       */
      /*
       * 舞台面的**唯一摆放函数**：React 宿主和原生墙都走这里，坐标口径只有一套
       * （`stageRegion()` 的容器 + 左/上边界；量不到时由调用方给的退化区域显式标 fixed）。
       */
      function placeStageNode(node, region) {
        if (!node || !node.style || !region || !region.frame) return false
        if (typeof region.frame.appendChild !== 'function') return false
        if (region.fixed) {
          node.style.position = 'fixed'
          node.style.left = Math.round(region.left) + 'px'
          node.style.top = Math.round(region.top) + 'px'
        } else {
          node.style.position = 'absolute'
          var anchor = region.left !== null ? region.left : (region.box.left + region.box.width * 0.45)
          node.style.left = Math.round(anchor - region.box.left) + 'px'
          node.style.top = Math.round(Math.max(0, region.top - region.box.top)) + 'px'
        }
        node.style.right = '0'
        node.style.bottom = '0'
        node.style.zIndex = HOST_Z
        if (node.parentNode !== region.frame) region.frame.appendChild(node)
        return true
      }

      function fallbackStageRegion() {
        var vw = (typeof window !== 'undefined' && window.innerWidth) || 1280
        var vh = (typeof window !== 'undefined' && window.innerHeight) || 800
        var body = typeof document !== 'undefined' ? document.body : null
        return {
          frame: body,
          box: { left: 0, top: 0, width: vw, height: vh, right: vw, bottom: vh },
          left: Math.round(vw * 0.45),
          top: 76,
          fixed: true,
        }
      }

      function ensureImperativeWall() {
        try {
          /* 测试用的是极简假 DOM，连 getElementById 都未必有；这里全程按「能力探测」写，
           * 缺哪个 API 就当这条路不可用，绝不往测试进程里抛异步异常。 */
          var node = typeof document.getElementById === 'function'
            ? document.getElementById(IMPERATIVE_WALL_ID)
            : (typeof document.querySelector === 'function' ? document.querySelector('#' + IMPERATIVE_WALL_ID) : null)
          /*
           * 所有者判定只有一条：React 宿主**画出了内容**才算数。
           * 只「存在节点」不算——空壳宿主存在时主区照样是黑的，那正是之前的假阳性。
           */
          var host = typeof document.querySelector === 'function'
            ? document.querySelector('[data-capyclaw-embedded-host]') : null
          var hostReady = !!(host && host.childNodes && host.childNodes.length > 0)
          var region = null
          try { region = stageRegion() } catch (error) { region = null }
          if (hostReady) {
            if (region) placeStageNode(host, region)
            if (node && node.parentNode) node.parentNode.removeChild(node)
            return
          }
          /* 全局面板（插件页等）激活或主区被别页占着：原生兜底墙也让位，不跟主区抢。
           * 此前这条兜底路径没有让位判断，插件页上会叠出「选择要做什么」。 */
          if (globalPanelActive() || mainShowingOtherPage()) {
            if (node && node.parentNode) node.parentNode.removeChild(node)
            return
          }
          if (document.querySelector('[data-capyclaw-portal-fallback]')) return
          /* 量不到区域不再「换一套定位」，而是让 region 自己退化成 fixed 口径（仍然只有一套摆放函数）。 */
          if (!region) region = fallbackStageRegion()
          var container = region && region.frame
          if (!container || typeof container.appendChild !== 'function' || typeof document.createElement !== 'function') return
          var sid = hudSid || sessionIdFromDom()
          var url = PREFIX + '/wall/' + (sid ? 's/' + encodeURIComponent(sid) + '/' : '')
          if (!node) {
            node = document.createElement('div')
            node.id = IMPERATIVE_WALL_ID
            node.setAttribute('data-capyclaw-imperative-wall', '')
            node.style.cssText = 'box-sizing:border-box;overflow:hidden;background:' + C.base
            var frame = document.createElement('iframe')
            frame.setAttribute('data-capyclaw-imperative-frame', '')
            frame.style.cssText = 'width:100%;height:100%;border:0;display:block;background:' + C.base
            frame.src = url
            node.appendChild(frame)
          }
          if (!placeStageNode(node, region)) return
          var child = node.firstChild
          if (child && child.getAttribute && sid && child.getAttribute('src') !== url) child.setAttribute('src', url)
        } catch (error) { /* 保底路径自身失败：正常那条路径继续跑，不把异常抛给宿主 */ }
      }
      imperativeWallRef = ensureImperativeWall
      /*
       * 舞台面的**唯一刷新通道**：一个 700ms 的 reconciler。
       *
       * 之前这里是三条通道（首次调用 / MutationObserver / 有限定时器链），每条都带自己的
       * 早退条件（hasHost、hasWall、12 秒期限）。切换标签时壳会重建主区、把我们的节点摘掉，
       * 三条通道那时早已各自停下，于是主区黑到下次刷新 —— 用户看到的「切几次标签又黑」。
       *
       * 现在只有一个循环、每次重新对齐、不记「已经挂过」这种结论：
       *   宿主画出来 → 宿主当所有者；没画出来 → 原生墙占位。两者用同一个 placeStageNode()。
       *
       * 用 setTimeout 而不是 rAF：窗口被盖住 / 最小化时 Chromium 会停 rAF（DevTools 一开就是）。
       * 测试环境没有 window.requestAnimationFrame，整段跳过，不会把 `node --test` 吊住。
       */
      try { ensureImperativeWall() } catch (error) { /* 忽略 */ }
      try {
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          var stageTicker = 0
          var stageTick = function () {
            try { ensureImperativeWall() } catch (error) { /* 忽略 */ }
            stageTicker = setTimeout(stageTick, 700)
          }
          stageTicker = setTimeout(stageTick, 700)
          ctx.effect(function () {
            return function () { try { clearTimeout(stageTicker) } catch (error) { /* 忽略 */ } }
          })
        }
      } catch (error) { /* 忽略 */ }
      if (!stageAlive) {
        var mountTimer = setInterval(function () {
          mountTries += 1
          var done = pump()
          if (done || mountTries > 40) clearInterval(mountTimer)
        }, 500)
        try {
          ctx.effect(function () {
            return function () { try { clearInterval(mountTimer) } catch (error) { /* 忽略 */ } }
          })
        } catch (error) { /* 忽略 */ }
      }
      /* 通用链接拦截：产物页 / 工作台链接点一下开进主区舞台（捕获阶段，修饰键放行）。
       * 同上：清理放进 return 的函数，否则装载当场就把刚加的 click 监听摘掉、拦截永不生效。 */
      try {
        document.addEventListener('click', onStageLinkClick, true)
        ctx.effect(function () {
          return function () {
            try { document.removeEventListener('click', onStageLinkClick, true) } catch (error) { /* 忽略 */ }
          }
        })
      } catch (error) { /* 忽略 */ }
      emitStage()
      /* 给同一页里的其它插件（快捷键、控制台、探针）的入口。几何底座照发（与 chat-dock
       * 发的是同一引用）；会话副窗的 API 原由 chat-dock 自己发（该包已归档）。 */
      window.__CAPYCLAW_WINDOW_KIT__ = WINDOW_KIT
      var surfaceUi = {
        catalog: function () { return Promise.resolve(knownSurfaces.slice()) },
        swap: ensureMainForm,
      }
      var portalHud = {
        open: function (surfaceLike) { return openSurfaceWindow(surfaceLike) },
        close: function (id) { if (id) removePanel(id) },
        place: function (id, rect) { return id ? placePanel(String(id), rect) : null },
        list: function () { return store.get().order.slice() },
        current: function () { return currentSurfaceWindow() },
        /* 旧名字保留，语义只剩「确保页面铺满主区 + 会话副窗」：重发舞台，幂等。 */
        swap: function () { return ensureMainForm() },
      }
      window.__CAPYCLAW_SURFACE_UI__ = surfaceUi
      window.__CAPYCLAW_PORTAL_HUD__ = portalHud
      /* 卸载：撤浮层 entry + 归还本包独占的全局名（身份校验：只滚自己那份，二次装载不误删）。
       * __CAPYCLAW_WINDOW_KIT__ 与 chat-dock 发的是同一引用，归还由 chat-dock 的页面账本管，
       * 这里删会误伤对方仍在用的几何底座，故不动（见审计报告遗留项）。
       * 清理放进 return 的函数（cordis ctx.effect 立即执行 cb、收返回值当卸载清理）。 */
      try {
        ctx.effect(function () {
          return function () {
            if (typeof overlayDisposer === 'function') {
              try { overlayDisposer() } catch (error) { /* 忽略 */ }
            }
            try { if (fallbackRoot) { fallbackRoot.unmount(); fallbackRoot = null } } catch (error) { /* 忽略 */ }
            try { if (fallbackEl && fallbackEl.parentNode) fallbackEl.parentNode.removeChild(fallbackEl) } catch (error) { /* 忽略 */ }
            try { if (window.__CAPYCLAW_SURFACE_UI__ === surfaceUi) delete window.__CAPYCLAW_SURFACE_UI__ } catch (error) { /* 忽略 */ }
            try { if (window.__CAPYCLAW_PORTAL_HUD__ === portalHud) delete window.__CAPYCLAW_PORTAL_HUD__ } catch (error) { /* 忽略 */ }
          }
        })
      } catch (error) { /* 忽略 */ }
    },
    __internals: {
      /* 几何底座只有 WINDOW_KIT 这一份表（require 自 @capyclaw/window-kit）。 */
      WINDOW_KIT: WINDOW_KIT,
      STORE_KEY: STORE_KEY,
      absoluteUrl: absoluteUrl,
      sandboxFor: sandboxFor,
      shortSessionId: shortSessionId,
      sessionIdOfSnapshot: sessionIdOfSnapshot,
      surfaceWindowId: surfaceWindowId,
      surfaceSlug: surfaceSlug,
      surfaceSheetId: surfaceSheetId,
      surfaceWindowKey: surfaceWindowKey,
      surfaceWindowUrl: surfaceWindowUrl,
      surfaceBaseAndSession: surfaceBaseAndSession,
      sessionSwitchPlan: sessionSwitchPlan,
      rememberSurfaces: function (rows) { knownSurfaces = Array.isArray(rows) ? rows : [] },
      /* 只读快照：单测验证「卸载守卫挡住晚到的 /state 写入」时拿它对照。 */
      knownSurfaces: function () { return knownSurfaces.slice() },
      conversationShown: conversationShown,
      /* 「主区被别页占着」的判据：嵌入页让位就靠它，单测直接调这一条。 */
      mainShowingOtherPage: mainShowingOtherPage,
      globalPanelActive: globalPanelActive,
      resolveService: resolveService,
      /* 原生兜底墙的单测入口（实现在 apply 闭包里）。 */
      ensureImperativeWall: function () { return imperativeWallRef ? imperativeWallRef() : undefined },
      retargetSurfaces: retargetSurfaces,
      dropSurfaceWindows: dropSurfaceWindows,
      stateView: stateView,
      defaultSurfaceRow: defaultSurfaceRow,
      autoOpenPlan: autoOpenPlan,
      viewport: viewport,
      fitRect: fitRect,
      finiteRect: finiteRect,
      initialRect: initialRect,
      readStored: readStored,
      store: store,
      openPanel: openPanelWith,
      placePanel: placePanel,
      topMainPanel: topMainPanel,
      currentSurfaceWindow: currentSurfaceWindow,
      openSurfaceWindow: openSurfaceWindow,
      WindowsLayer: WindowsLayer,
      EmbeddedPanel: EmbeddedPanel,
      PortalWindow: PortalWindow,
      PortalLayer: PortalLayer,
      portalsToBody: !!(ReactDOM && typeof ReactDOM.createPortal === 'function'),
      /* 单形态的同步：发舞台 / 确保主区。 */
      emitStage: emitStage,
      ensureMainForm: ensureMainForm,
      /* 通用链接拦截（产物页 / 工作台 → 主区舞台）。 */
      parseStagePath: parseStagePath,
      matchStageSurface: matchStageSurface,
      onStageLinkClick: onStageLinkClick,
      StageDriver: StageDriver,
    },
  }

  return module.exports
}})
