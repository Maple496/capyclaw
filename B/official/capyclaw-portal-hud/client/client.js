/**
 * portal-hud 浏览器半。
 *
 * 装载协议与其它 dsh 客户端插件一致：`window.__ModuleLoader__.load({ id, factory })`，
 * factory 里用 CJS 组装 Cordis 插件并返回 module.exports。
 *
 * 三半，都在这一份里（窗口外壳 / 会话浮窗以前分在两个包，现在只有这一个插件）：
 *   - `Hud`            挂 `shell.overlay`：右下角浮标 + 界面清单（这个工作区有哪些页面）；
 *   - `PortalWindows`  挂 `shell.overlay`：点一行就在这里开一扇浮窗，跟着窗口层走，
 *     和 `dsh-univer-office` 的浮窗同一套方案（常量见 W）；
 *   - `NativePortal`   挂 `shell.overlay`：把 dsh 自己的会话面板钉成一扇浮窗，并负责
 *     「会话 ↔ 工作台」两扇窗互换（`swapCarriers`）。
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
    cascade: 24,
    zBase: 1200,
    /* 万一宿主没发布顶栏高度，也不能把 dsh 自己的标题栏盖死。 */
    fallbackClearanceWindows: 32,
    fallbackClearanceDarwin: 48,
  }

  /* ── 窗口的几何与外壳（全工程只有这一份） ────────────────────────
   * 工作台那扇窗、会话那扇窗画的是同一个 `WindowFrame`，几何算式也只有这里一套。
   * 以前这套在另一个包（私有的 `@capyclaw/surface-suite`）里、后来又反过来靠
   * `window.__CAPYCLAW_WINDOW_KIT__` 在包之间传递；两个包合成一个之后，就没有
   * 「谁先装载」「探不到对方的全局就什么都不做」这类跨包约定了。
   */
    var WINDOW_KIT = {
      GUTTER: 12,
      MIN_WIDTH: 360,
      MIN_HEIGHT: 260,
      DEFAULT_WIDTH: 560,
      DEFAULT_HEIGHT: 420,
      /*
       * 一个契约：数值大小就是层次，改这里等于改全局的「谁盖谁」。
       *
       * 注意这里**没有**「躺在聊天区的那一页」的层号 —— 它现在不画在浮层里，而是真的挂进
       * 主区容器（见 portal-hud 的 EmbeddedPanel）。以前给它一个 1149/1 之类的 z 都只是在
       * 跟 dsh 自己的浮层抢位置：高了盖住浮标/弹层，低了被主区盖住。
       * 也没有「主区画布」那一层了 —— 那块中间态整个删掉了（见文件头）。
       */
      Z: { nativePanel: 1151, nativeFrame: 1152 },

      /*
       * 收起态那枚 `⠿`。窗口层与会话浮窗（就在本文件里）共用这**同一个**组件：
       * 两边各画一份一定会长得不一样，而用户的要求是「属性也差不多」。
       */
      StowedPill: StowedPill,


      /*
       * 浮窗不许跑到 dsh 窗口外面：整块矩形收进视口，尺寸大过视口就先缩，再夹位置。
       *
       * **全工程只有这一份。** 以前窗口层（portal-hud 的 `fitRect`）和会话浮窗（本包的
       * `clampToViewport`）各写了一个几乎一样的函数，两边的最小尺寸与「让出顶栏」差一点点，
       * 于是同一块屏幕上两扇窗的边界不一样 —— 用户的原话是「说明存在多重实现」。
       * 现在只是参数不同：`area.top` 给出这块地盘的净空上沿（会话浮窗贴视口顶，窗口层的
       * 窗要让出 dsh 顶栏），其余规则一个字都不差。
       */
      fitRect: function (rect, area, options) {
        var opts = options || {}
        var gutter = opts.gutter == null ? WINDOW_KIT.GUTTER : opts.gutter
        var top = area.top == null ? gutter : area.top
        var areaW = Math.max(1, area.width - gutter * 2)
        var areaH = Math.max(1, area.height - top - gutter)
        var minW = Math.min(opts.minWidth == null ? WINDOW_KIT.MIN_WIDTH : opts.minWidth, areaW)
        var minH = Math.min(opts.minHeight == null ? WINDOW_KIT.MIN_HEIGHT : opts.minHeight, areaH)
        var w = Math.round(Math.min(Math.max(rect.w, minW), areaW))
        var h = Math.round(Math.min(Math.max(rect.h, minH), areaH))
        return {
          x: Math.round(Math.min(Math.max(rect.x, gutter), Math.max(gutter, area.width - gutter - w))),
          y: Math.round(Math.min(Math.max(rect.y, top), Math.max(top, area.height - gutter - h))),
          w: w,
          h: h
        }
      },

      /*
       * 窗口画在哪儿：只有这一条规则。
       *
       * 拖动**不改窗口**：窗口留在原地不动，屏幕上跟着指针走的是一个虚框（见 WindowFrame
       * 的 `data-capyclaw-drag-ghost`），松手才把窗口挪过去。这样一场拖动里 iframe / 会话
       * 面板一次都不用重排重绘 —— 用户的原话是「拖动显示一个虚拟框随指针，松手窗口才移过去，
       * 请用后面这种」。
       */
      frameLayout: function (box, live) {
        var base = live || box
        return { x: base.x, y: base.y, w: base.w, h: base.h }
      },

      /*
       * 从一堆同标记的节点里挑「看得见、占地方最大的那个」。
       *
       * 同一枚标记在页面上可能不止一份：切会话后旧面板没立刻卸载、预渲染的那份也在 DOM 里，
       * 隐藏的那些节点带同一个标记。以前两个包各写一份（`nodesOf` + `largestVisible` 在
       * 表面层、一段 for 循环在窗口层），判据迟早漂开 —— 现在只有这一份。
       */
      largestVisible: function (selector, minWidth, minHeight, map) {
        var list = []
        try {
          list = document.querySelectorAll ? Array.prototype.slice.call(document.querySelectorAll(selector)) : []
        } catch (error) { list = [] }
        if (!list.length) {
          var single = null
          try { single = document.querySelector(selector) } catch (error) { single = null }
          if (single) list = [single]
        }
        var best = null
        for (var index = 0; index < list.length; index += 1) {
          var node = map ? map(list[index]) : list[index]
          if (!node) continue
          var box = null
          try { box = node.getBoundingClientRect() } catch (error) { box = null }
          if (!box || box.width < minWidth || box.height < minHeight) continue
          var area = box.width * box.height
          if (!best || area > best.area) best = { node: node, box: box, area: area }
        }
        return best
      },

      /*
       * 主区容器（可能有多份，取看得见的那份）。
       *
       * 窗口层要靠它把一页**真正嵌进**聊天区：挂成主区的子节点，跟内容同一套布局、裁剪与层叠，
       * 而不是 body 上的一块 fixed 浮层 —— 浮层永远得跟 dsh 自己的 z-index 抢，怎么调都不对。
       */
      mainPanel: function () {
        var hit = WINDOW_KIT.largestVisible('[class*="_mainPanel"]', 160, 120)
        return hit ? hit.node : null
      },

      /*
       * 会话面板的根节点（「标题 + 页签 + 正文」那一整块）。
       *
       * 两件事靠它：表面层把这块搬进浮窗，窗口层判断「会话还在不在屏幕上」。判据必须同一个 ——
       * 以前两边各写一份，一处按 `parentElement` 取、一处按 `getBoundingClientRect` 判，
       * 「会话不在屏幕上」就会有两种答案（于是点「插件」时一扇窗藏了、另一扇还盖着）。
       */
      conversationRoot: function () {
        var hit = WINDOW_KIT.largestVisible('[data-conversation-content]', 120, 80, function (body) {
          return body.parentElement || body
        })
        return hit ? hit.node : null
      },

      /* 会话还在屏幕上吗（点侧栏的「插件」「自动化任务」时 dsh 会把整个会话视图卸掉）。 */
      conversationShown: function () {
        return !!WINDOW_KIT.conversationRoot()
      },

      /*
       * 拖动：起点加上位移，再整块收进视口。窗口层、表面层都调它（以前是两个函数）。
       * `area` 的形状与 fitRect 一样：`{ width, height, top? }`。
       */
      dragRect: function (start, dx, dy, area, options) {
        return WINDOW_KIT.fitRect({
          x: start.x + dx,
          y: start.y + dy,
          w: start.w,
          h: start.h
        }, area, options)
      },

      /*
       * 缩放：按方向夹住「不动的那条边」。八向拖动与右下角手柄走的是同一套算式，
       * 所以窗口层那扇（八个手柄）和表面层那扇（一个角）不会算出两种边界。
       */
      resizeRect: function (start, direction, dx, dy, area, options) {
        var opts = options || {}
        var gutter = opts.gutter == null ? WINDOW_KIT.GUTTER : opts.gutter
        var top = area.top == null ? gutter : area.top
        var minW = Math.min(opts.minWidth == null ? WINDOW_KIT.MIN_WIDTH : opts.minWidth, Math.max(1, area.width - gutter * 2))
        var minH = Math.min(opts.minHeight == null ? WINDOW_KIT.MIN_HEIGHT : opts.minHeight, Math.max(1, area.height - top - gutter))
        var fitted = WINDOW_KIT.fitRect(start, area, options)
        var left = fitted.x
        var right = fitted.x + fitted.w
        var upper = fitted.y
        var lower = fitted.y + fitted.h
        var dir = String(direction || 'se')
        if (dir.indexOf('w') >= 0) left = Math.min(Math.max(fitted.x + dx, gutter), Math.max(gutter, right - minW))
        if (dir.indexOf('e') >= 0) right = Math.max(Math.min(right + dx, area.width - gutter), left + minW)
        if (dir.indexOf('n') >= 0) upper = Math.min(Math.max(fitted.y + dy, top), Math.max(top, lower - minH))
        if (dir.indexOf('s') >= 0) lower = Math.max(Math.min(lower + dy, area.height - gutter), upper + minH)
        return {
          x: Math.round(left),
          y: Math.round(upper),
          w: Math.round(right - left),
          h: Math.round(lower - upper)
        }
      },

      /*
       * 浮层注册的样板：等声明方把 `shell.overlay` 的 children 表注册出来再登记。
       *
       * 直接 `register` 会抛 `slot "shell.overlay" is not declared`（本插件的客户端条目比
       * ui-layout 先激活），而客户端条目 apply 抛错 = 整页 web boot 失败。两个包以前各抄一份
       * 这段，连注释都一样。
       */
      mountOverlay: function (ctx, slot, entries) {
        var list = entries || []
        /* 同一页里**只能有一份**。宿主把本插件 apply 两次（重复登记、热更没清干净）时，
         * 两份浮层会各画一层窗口 —— 用户看到的就是「同一个窗口有两个把手，点一次不够」。
         * 见过的 id 记在 ctx 上：两个模块实例共用同一个 ctx，也认得出彼此。 */
        var seen = null
        try {
          if (ctx) seen = ctx.__capyclawMountedIds || (ctx.__capyclawMountedIds = Object.create(null))
        } catch (error) { seen = null }
        try {
          ctx.slots.inject(slot, function () {
            var disposers = []
            for (var index = 0; index < list.length; index += 1) {
              var one = list[index]
              var key = one.spec && one.spec.id
              if (seen && key) {
                if (seen[key]) continue
                seen[key] = true
              }
              disposers.push(ctx.slots.register(one.spec, one.render))
            }
            return function () {
              for (var index = 0; index < disposers.length; index += 1) {
                if (typeof disposers[index] === 'function') disposers[index]()
              }
            }
          })
        } catch (error) {
          /* 插槽不可用只应让这块浮层缺席，不该把整个应用带崩。 */
          console.warn('[' + (ctx && ctx.name ? ctx.name : 'surface') + '] 浮层插槽不可用：', error && error.message)
        }
      },

      /*
       * 胶囊上的按钮。窗口层的 iframe 窗、表面层的会话窗都调它，别再各拼一份。
       *
       * **现在一颗都不返回**：胶囊上只剩窗壳自己画的那枚 `⠿`。
       * 用户的原话：「互换和关闭的X 按钮都删了 只保留点点按钮 并且 这个点点按钮的作用
       * 两边都是一样的 用一套实现就可以了」—— 两扇窗的胶囊一模一样，收起 / 展开 / 挪窗
       * 全在那枚 `⠿` 上（单击收起、拖动挪窗），互换走右下角浮标，没有「关掉」这条路。
       *
       * 留着这个函数（而不是删掉）是因为 `__CAPYCLAW_WINDOW_KIT__.actions` 是对外契约：
       * 表面层按它组装按钮，返回空数组就是「除了把手指头没有别的」，语义比返回 undefined 清楚。
       */
      actions: function () {
        return []
      }
    }

    /* ── 统一的窗口外壳（原生浮窗与 iframe 子窗共用这一份） ─────────────
     * 用户的原话：「他和子窗口 副窗口 应该用一样的实现」。所以窗口长什么样，不再由每个
     * 插件各画一套标题栏决定，只剩这一份：
     *   - 一圈极淡的描边 + 投影 + 圆角，让内容看得出是浮起来的窗口；
     *   - 平时没有标题栏，只有贴在窗口左上角的那枚胶囊（⠿ 拖动 / ⇄ 互换）；
     *   - 右下角一个缩放手柄。
     * 两种载体只差内容：
     *   variant 'native' —— 内容在下面那层 DOM 里（dsh 自己的会话面板），外壳透明、不吃指针；
     *   variant 'frame'  —— 内容就是 children（iframe 工作台），外壳是实心容器。
     * portal-hud 的子窗也走这里（`window.__CAPYCLAW_WINDOW_FRAME__`），于是「会话浮窗」和
     * 「工作台浮窗」从手感、描边到拖拽/互换都是同一套。
     */
    /* 拖动、缩放都不再各写一份：算式在 `WINDOW_KIT.dragRect` / `WINDOW_KIT.resizeRect`，
     * 窗口层（八向手柄）与这里（右下角）走的是同一个函数。宿主给了 `moveRect` / `resizeRect`
     * 就用宿主的（工作台那扇窗由窗口层自己夹），没给就用 kit 的默认实现。 */

    /* 外壳自己的默认拖动/缩放（宿主没给 `moveRect` / `resizeRect` 时用）：就是 kit 里那两套算式。 */
    function defaultMove(start, dx, dy) {
      return WINDOW_KIT.dragRect(start, dx, dy, viewport())
    }

    function defaultResize(start, dx, dy) {
      return WINDOW_KIT.resizeRect(start, 'se', dx, dy, viewport(), {
        minWidth: WINDOW_KIT.MIN_WIDTH,
        minHeight: WINDOW_KIT.MIN_HEIGHT
      })
    }

    /*
     * 胶囊上不再有按钮，所以连按钮的样式表、`span` 工厂一起摘掉。
     *
     * 用户的原话：「互换和关闭的X 按钮都删了 只保留点点按钮 并且 这个点点按钮的作用两边都
     * 是一样的 用一套实现就可以了」。留着工厂只会让下一个人以为「还能加一颗」。
     * `WINDOW_KIT.actions` 还在（对外契约），但它现在恒定返回空数组。
     */

    /*
     * 那枚 `⠿` 的胶囊**只有一份样式**：展开时挂在窗壳左上角，收起时单独飘在那儿。
     *
     * 用户的原话：「这个收起来 或者展开 本质上应该是同一个ui,为什么ui发生变化了呢?」——
     * 以前两处各写一份（padding 8 与 10、字色不同），收起来那枚就比展开那枚略扁。
     * 现在两处都从这个对象展开；位置 / 底色 / 层级各自补，其余一个像素都不许差。
     */
    var CAPSULE_STYLE = {
      height: 26,
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      padding: '0 8px',
      borderRadius: 13,
      border: '1px solid rgba(127,127,127,0.35)',
      boxShadow: '0 6px 18px rgba(0,0,0,0.25)',
      fontSize: 12,
      cursor: 'move',
      pointerEvents: 'auto',
      userSelect: 'none',
      whiteSpace: 'nowrap'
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
      /* 'move' / 'resize'：前者只画虚框（窗口不动），后者必须真的改宽高 —— 两条渲染路径。 */
      var modeValue = React.useState('')
      var mode = modeValue[0]
      var setMode = modeValue[1]
      /* 松手到父层把新矩形发回来之间，画面先钉在松手那一刻：否则会看见
       * 「先弹回旧位置、再跳过去」。父层一确认就撤（见下面那个 effect）。 */
      var settleValue = React.useState(null)
      var settle = settleValue[0]
      var setSettle = settleValue[1]

      React.useEffect(function () { return function () { cancelRef.current() } }, [])

      /* 父层把新矩形发回来了，这层临时位置就该撤；万一没发（父层自己又夹了一道），
       * 两百多毫秒后也撤，不把窗口钉死在半路上。 */
      React.useEffect(function () {
        if (!settle) return undefined
        var target = settle.rect
        if (target && target.x === box.x && target.y === box.y && target.w === box.w && target.h === box.h) {
          setSettle(null)
          return undefined
        }
        var timer = setTimeout(function () { setSettle(null) }, 240)
        return function () { clearTimeout(timer) }
      }, [settle, box.x, box.y, box.w, box.h])

      var rect = live || (settle && settle.rect) || box
      var radius = props.radius == null ? 10 : props.radius
      /* 没显式给 z 时按窗壳那一层画（正经调用方都会传 z）。 */
      var z = props.z || WINDOW_KIT.Z.nativeFrame

      /* 拖动/缩放：指针在哪一层按下由外壳决定，矩形怎么夹由调用方给（原生浮窗与
       * portal-hud 的规则不一样：前者按视口夹，后者还要让出顶栏拖拽条）。 */
      function begin(event, kind) {
        if (event.button !== 0) return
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
        /* 一共走了多远：松手时用它区分「拖动」与「单击」。 */
        var travel = 0
        var element = event.currentTarget
        setDragging(true)
        setMode(kind)
        try { element.setPointerCapture(pointerId) } catch (error) { /* 忽略 */ }
        /* 指针事件比屏幕刷新快得多（高回报率鼠标一次拖动上百个事件，同一帧里能来七八个）。
         * 每个事件都 setState => 同一帧里重复布局重绘，iframe 窗最吃亏。合并到一帧画一次。 */
        var pending = null
        var frame = 0
        function flush() {
          frame = 0
          if (!pending) return
          setLive(pending)
        }
        function move(ev) {
          if (ev.pointerId !== pointerId) return
          var dx = ev.clientX - originX
          var dy = ev.clientY - originY
          travel = Math.max(travel, Math.abs(dx) + Math.abs(dy))
          var next = kind === 'move'
            ? (props.moveRect || defaultMove)(start, dx, dy)
            : (props.resizeRect || defaultResize)(start, dx, dy)
          liveRef.current = next
          pending = next
          if (typeof view.requestAnimationFrame === 'function') {
            if (!frame) frame = view.requestAnimationFrame(flush)
          } else {
            flush()
          }
        }
        function finish(ev) {
          if (ev.pointerId !== pointerId) return
          cleanup()
          setDragging(false)
          setMode('')
          /* 按下去又原地松开 = 单击：把手有两件事，拖动挪窗，单击收起（见 StowedPill）。
           * 这一点点位移（4px 内）不算拖，否则手抖一下窗就跟着挪了一格。 */
          if (ev.type === 'pointerup' && kind === 'move' && travel < 4 && typeof props.onChromeClick === 'function') {
            liveRef.current = null
            setLive(null)
            setSettle(null)
            props.onChromeClick()
            return
          }
          var final = liveRef.current
          liveRef.current = null
          setLive(null)
          setSettle(final ? { rect: final, mode: kind } : null)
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
          var near = event.clientY >= rect.y - 26 && event.clientY <= rect.y + 40 &&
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
      }, [dragging, rect.x, rect.y, rect.w, rect.h])

      /*
       * 胶囊上只剩那枚 `⠿` —— 用户的原话：「互换和关闭的X 按钮都删了 只保留点点按钮
       * 并且 这个点点按钮的作用两边都是一样的 用一套实现就可以了」。
       *
       * 所以这里不再有按钮表：`WINDOW_KIT.actions()` 恒返回空数组（对外的那个契约还在），
       * 外壳也不再认 `onSwap` / `onClose` —— 留着参数就会有人再传，传了又没人画，
       * 两扇窗最后又会在某个边角上分开。互换走右下角浮标，`Esc` 在主区态就是「换回去」。
       */

      /* chrome: false = 这扇窗此刻**不是窗**（互换之后它躺在聊天区，接替了那页内容）。
       * 胶囊是「一扇浮窗」的把手：拖动，原地单击收起 / 展开。嵌进去之后这些动作
       * 都不该存在，留一枚盖在应用标题条上的按钮只会碍事。要换回来，就点右下角那颗浮标。
       *
       * 位置：**窗口左上角、窗口里面**（left: 8 / top: 6）。以前居中的 top:-13 一半悬在窗口外、
       * 压着 dsh 自己的标题条，还正好遮住页面自己的工具条；用户的原话是「这个按钮位置稍微再
       * 下降一点，放到这个窗口内容」「这个按钮能不能放到屏幕的左上角」。
       *
       * 而且它**常驻**：不再跟着指针出现/消失。用户的原话是「并且稳定存在 不会消失了」——
       * 一扇窗的把手应该是固定在那儿的东西，不该让用户去找。 */
      var pill = props.chrome !== false ? e('div', {
        'data-capyclaw-window-chrome': '1',
        title: typeof props.onChromeClick === 'function' ? '拖动：挪动窗口\n单击：收起' : '拖动：挪动窗口',
        onPointerDown: function (event) { begin(event, 'move') },
        style: Object.assign({
          position: 'absolute',
          left: 8,
          top: 6,
          background: props.surfaceColor || 'rgba(22,24,28,0.94)',
          color: props.surfaceTextColor || 'inherit',
          zIndex: z + 1
        }, CAPSULE_STYLE)
      },
        e('span', { style: { opacity: 0.45, fontSize: 13 } }, '⠿')
      ) : null

      /* 拖动时窗口不动，只有下面那个虚框跟着指针；缩放才真的改几何。 */
      var shown = (live && mode === 'resize') ? live : (settle ? settle.rect : null)
      var layout = WINDOW_KIT.frameLayout(box, shown)
      /* 虚框：拖动中唯一会动的东西。它没有内容，改几个坐标不触发任何重排重绘 ——
       * 这正是「PPT 那扇窗明显更卡」的解法：iframe 在拖动期间一帧都不动。 */
      var ghostRect = (dragging && mode === 'move' && live)
        ? WINDOW_KIT.frameLayout(box, live)
        : null

      return e(React.Fragment, null,
        ghostRect ? e('div', {
          'data-capyclaw-drag-ghost': '1',
          style: {
            position: 'fixed',
            left: ghostRect.x,
            top: ghostRect.y,
            width: ghostRect.w,
            height: ghostRect.h,
            boxSizing: 'border-box',
            border: '2px dashed rgba(127,127,127,0.75)',
            background: 'rgba(127,127,127,0.06)',
            borderRadius: radius,
            pointerEvents: 'none',
            zIndex: z + 2,
            transition: 'none'
          }
        }) : null,
        e('div', {
        'data-capyclaw-window-frame': props.variant || 'frame',
        /* 标题不上屏，但还得让读屏和自动化认得这是哪一扇窗。 */
        'aria-label': props.title || '窗口',
        style: {
          position: 'fixed',
          left: layout.x,
          top: layout.y,
          width: layout.w,
          height: layout.h,
          zIndex: z,
          boxSizing: 'border-box',
          borderRadius: radius,
          border: '1px solid ' + (props.borderColor || 'rgba(127,127,127,0.22)'),
          boxShadow: props.shadow === false ? 'none' : '0 18px 48px rgba(0,0,0,0.22)',
          background: props.variant === 'native' ? 'transparent' : (props.background || '#ffffff'),
          pointerEvents: props.variant === 'native' ? 'none' : 'auto',
          /* 外壳自己不能裁：胶囊挂在窗口里面靠左上、且常驻，裁了会把胶囊一起剪掉。
           * 内容由里面那层 inset:0 + overflow:hidden 收边，圆角靠 borderRadius 管。 */
          overflow: 'visible',
          color: 'inherit'
        }
      },
        props.variant === 'native' ? null : e('div', {
          style: { position: 'absolute', inset: 0, overflow: 'hidden', borderRadius: 'inherit' }
        }, props.children),
        pill,
        props.resizable === false || props.chrome === false ? null : e('div', {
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
      ))
    }

  /*
   * 收起来的那颗把手。
   *
   * 用户的原话：「这个图标有两个作用 拖动的时候能够拖动窗口，但是单击的话就会让这个副窗口
   * 收起来，就只显示这个点点图标，再点一下这个点点图标这个窗口又会出现」。
   *
   * 收起来时窗壳、iframe、内容一个都不画，屏幕上只剩胶囊里那枚 `⠿`；它落在窗口**原来**的
   * 左上角（胶囊本来就在那儿），所以收起不是「窗口忽然跑到别处」，展开也回到原样。它仍然是
   * 同一枚把手：拖着走 = 挪那扇窗（几何照旧记进账本），原地单击 = 展开。
   */
  function StowedPill(props) {
    var box = props.box
    var offsetValue = React.useState(null)
    var offset = offsetValue[0]
    var setOffset = offsetValue[1]
    var cancelRef = React.useRef(function () {})
    React.useEffect(function () { return function () { cancelRef.current() } }, [])

    function begin(event) {
      if (event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
      if (typeof props.onFocus === 'function') props.onFocus()
      cancelRef.current()
      var view = event.currentTarget.ownerDocument && event.currentTarget.ownerDocument.defaultView
      if (!view) return
      var pointerId = event.pointerId
      var originX = event.clientX
      var originY = event.clientY
      var travel = 0
      var element = event.currentTarget
      try { element.setPointerCapture(pointerId) } catch (error) { /* 忽略 */ }
      function move(ev) {
        if (ev.pointerId !== pointerId) return
        setOffset({ dx: ev.clientX - originX, dy: ev.clientY - originY })
        travel = Math.max(travel, Math.abs(ev.clientX - originX) + Math.abs(ev.clientY - originY))
      }
      function finish(ev) {
        if (ev.pointerId !== pointerId) return
        cleanup()
        setOffset(null)
        if (ev.type !== 'pointerup') return
        /* 原地松开 = 展开这扇窗；拖出去 = 这扇窗换了个地方（还是收着）。 */
        if (travel < 4) {
          if (typeof props.onExpand === 'function') props.onExpand()
          return
        }
        if (typeof props.onCommit === 'function') {
          props.onCommit({ x: box.x + (ev.clientX - originX), y: box.y + (ev.clientY - originY), w: box.w, h: box.h })
        }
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

    /* 夹的是「这枚把手自己」（28×28），不是整扇窗的尺寸。用 560×420 去夹，
     * 把手会被推回视口里一大截 —— 收起后想让它停在浮标旁边就永远停不住。 */
    /* 收起来的那一枚就待在窗口原来的左上角（窗的 x+8 / y+6）。 */
    var at = WINDOW_KIT.fitRect(box, viewport()) || box
    return e('div', {
      'data-capyclaw-window-chrome': '1',
      'data-capyclaw-window-stowed': props.id || '',
      title: '拖动：挪动窗口\n单击：展开窗口',
      onPointerDown: begin,
      /* 同一份 CAPSULE_STYLE：和展开时窗壳上那枚一模一样（用户：「本质上应该是同一个ui」）。 */
      style: Object.assign({
        position: 'fixed',
        left: at.x + 8 + (offset ? offset.dx : 0),
        top: at.y + 6 + (offset ? offset.dy : 0),
        background: props.surfaceColor || 'rgba(22,24,28,0.94)',
        color: props.surfaceTextColor || '#e8eaed',
        zIndex: props.z || WINDOW_KIT.Z.nativeFrame,
      }, CAPSULE_STYLE),
    }, e('span', { style: { opacity: 0.45, fontSize: 13 } }, '⠿'))
  }

  /*
   * 窗口的几何 / 层号 / 胶囊按钮 / 外壳只有**这一份**（上面的 `WINDOW_KIT` 与 `WindowFrame`）。
   * 以前 kit 在另一个客户端条目里，本包 `window.__CAPYCLAW_WINDOW_KIT__` 探测不到就得自带一套
   * 表头窗（约 250 行）；两边都画一遍，就会「会话那扇很好、工作台那扇很卡」。合并之后只剩这里，
   * 全局 `window.__CAPYCLAW_WINDOW_KIT__` / `__FRAME__` 仍照发（外部探针用），但本文件内部
   * 一律直接引用本地实现，不再有「谁先装载」「探不到就降级」这类分支。
   */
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
    /* 「有没有东西可点」只看行数：只有会话、却一个产物都没发布过，就是空列表
     * （会话本身不再单独占一行，见 panelGroups）。 */
    var rows = 0
    for (var i = 0; i < sessions.length; i += 1) {
      var items = sessions[i] && sessions[i].items
      rows += Array.isArray(items) ? items.length : 0
    }
    if (rows === 0 && surfaces.length === 0) {
      return { kind: 'empty', error: '', sessions: [], surfaces: [] }
    }
    return { kind: 'list', error: '', sessions: sessions, surfaces: surfaces }
  }

  /** 徽标上的数字：每个会话产物 + 每个探得通的工作台，都是「能点开的东西」。 */
  function surfaceCount(view) {
    if (!view || view.kind !== 'list') return 0
    var total = view.surfaces.length
    for (var i = 0; i < view.sessions.length; i += 1) {
      var items = view.sessions[i] && view.sessions[i].items
      total += Array.isArray(items) ? items.length : 0
    }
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

  /*
   * 把窗口收进「这块地盘」：整块矩形收在视口内（尺寸大过它就先缩）。
   *
   * **只有这一份算式**：`WINDOW_KIT.fitRect`。会话浮窗（表面层的 `clampToViewport`）调的是
   * 同一个函数，两扇窗的边界不会在某个边角上分开。差别只有 `vp.top`：窗口层的窗要让出 dsh 顶栏。
   */
  function fitRect(rect, vp) {
    return WINDOW_KIT.fitRect(rect, vp)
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

  function moveRect(start, dx, dy, vp) {
    /* 算式在 kit 里（`dragRect`）：表面层那扇窗拖动时调的是同一个函数。 */
    return WINDOW_KIT.dragRect(start, dx, dy, vp)
  }

  function resizeRect(start, direction, dx, dy, vp) {
    /* 八向缩放也走 kit：表面层那扇只有右下角手柄，但它俩算的是同一套边界。 */
    return WINDOW_KIT.resizeRect(start, direction, dx, dy, vp)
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
       * 刷新发生在「互换」中间：窗口还躺在聊天区（`layer: 'main'`），会话却已经回聊天区了
       * （会话浮窗是 DOM 上的临时定位，刷新就没了）。这时把它放回换过去之前的位置 ——
       * 刷新之后不存在这次交换，别留一扇盖住聊天区的大窗。
       */
      order.forEach(function (id) {
        var one = panels[id]
        if (!one || one.layer !== 'main') return
        var back = finiteRect(one.from)
        /* 收着的状态跟着这扇窗回来：交换前是收着的，刷新之后还是收着的。 */
        var stillStowed = wantStowed(one)
        panels[id] = Object.assign({}, one, back || {}, {
          layer: undefined,
          from: undefined,
          stowed: stillStowed ? true : undefined,
          stowedBefore: undefined,
        })
      })
      /*
       * 会话窗不再用 iframe 复刻页：本包现在自己就能把 dsh 的会话面板整块搬进浮窗
       * （见下面的「会话浮窗」段与 `__CAPYCLAW_NATIVE_CHAT__`），那才是「完全照搬 dsh 自己的
       * 会话窗口」——同一个 React 节点、同一套消息渲染、同一套主题。旧版本开过的 chatbox
       * iframe 窗读回来时直接丢掉，别让它每次刷新都重新张开；点那一行会用会话浮窗重开。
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
        /* 清单是右键叫出来的临时东西，不跨刷新：刷新回来只该看见那颗球。 */
        open: false,
      }
    } catch (error) {
      return { panels: {}, order: [], open: false }
    }
  }

  /* 「这一扇现在是不是该收着」。收着 / 展开是**持久状态**（用户要的）：
   * 收起来 → 铺满主区 → 收回右上角，回来还是收着的；刷新也一样（`stowedBefore` 跟着落盘）。
   * 唯一例外是正铺满主区的时候：那时候必须展开（`stowed` 清掉、状态记在 `stowedBefore` 里）。 */
  function wantStowed(box) {
    return !!(box && (box.stowed || box.stowedBefore))
  }

  function persist(state) {
    try {
      var panels = {}
      Object.keys(state.panels).forEach(function (id) {
        var one = state.panels[id]
        panels[id] = {
          x: one.x, y: one.y, w: one.w, h: one.h,
          meta: one.meta || undefined,
          stowed: wantStowed(one) ? true : undefined,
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

  /*
   * 关掉一扇窗 —— **只留给 API**（`api.close(id)`，别的插件或宿主直调）。
   *
   * 界面上没有走到这里来的路了：胶囊上没有 `✕`，`Esc` 也只会收回 / 展开 / 收起。
   * 理由就是用户说的「已经不存在副窗口处于关闭的状态了」—— 这一扇窗是当前会话的舞台，
   * 它该一直在，只是可以收成一枚把手。保留这个入口是因为外部调用方（测试、宿主脚本）
   * 仍需要能把它清掉；清掉之后也不再自动摆回来（`autoOpenSpent`）。
   */
  function removePanel(id) {
    autoOpenSpent = true
    var state = store.get()
    var panels = Object.assign({}, state.panels)
    delete panels[id]
    store.set({
      panels: panels,
      order: state.order.filter(function (one) { return one !== id }),
      open: state.open,
    })
  }

  /* 收起 / 展开：只动「要不要收」这一个状态，几何一点都不碰 —— 展开回来还在原处。
   * 这两个字段跟着落盘（见 `persist`），换形态、切会话、刷新都不会把它忘掉。 */
  function setStowed(id, value) {
    var state = store.get()
    if (!state.panels[id]) return null
    var next = patchPanel(state, id, { stowed: value ? true : undefined, stowedBefore: undefined })
    store.set(next)
    return next
  }

  /* ── 两种形态：谁在主区，谁是小窗 ────────────────────────────
   * 这一页（ppt-suite 的工作台）和会话是**一对**，翻的就是这两个位置：
   *
   *   浮窗态  工作台是右上角那扇浮窗（`layer` 空），会话在主区里照常显示；
   *   主区态  工作台挂进主区（`layer:'main'`，见 EmbeddedPanel），会话变成那扇副窗 ——
   *           会话面板整块钉到工作台刚才那个矩形上（见 `swapCarriers()`）。
   *
   * 用户要的就是这个对称：「能不能让聊天窗口 也变成 这样的副窗口 在 主窗口变成
   * ppt-suite所用的那个窗口的时候」。所以主区态里聊天并没有消失，它换了一份工作：
   * 从主区搬到右上角，仍旧可以拖、可以聊、可以再换回来。
   *
   * 切换是**同一扇窗挪地方**：同一个窗口键、同一份地址、同一份几何，两态各由自己的宿主渲染
   * （浮层 `WindowFrame` / 主区 `EmbeddedPanel` 卡片）。iframe 会跟着重挂一次 —— 地址不变、
   * 服务端状态照旧，丢的只是页面里没落盘的临时态。
   * 换回来时工作台回到它铺满之前那个矩形（`from`），会话也回到主区，两次点击之后屏幕回到原样。
   *
   * 会话那半截由本文件的「会话浮窗」那段负责（`nativeOpen` / `nativePin` /
   * MutationObserver 跟着会话重挂）。这里只在翻的时候叫它一声；会话面板探不到时
   * 照旧只挪工作台 —— 两种结果都不算失败。
   */
  /* 互换：只有「两扇窗换矩形」这一件事，函数就在本文件（`swapCarriers`）。
   * 会话面板探不到时它返回 false，调用方走老路。 */
  function swapWithChat(entering) {
    if (typeof swapCarriers !== 'function') return false
    /* 从主区收回时，只有会话那扇副窗真的开着才走互换这条路 —— 用户已经按 ✕ 关掉它的话，
     * 回程只剩「把工作台收回浮窗」一件事，再去 nativeOpen 一次等于把它又叫回来。 */
    if (!entering) {
      var chat = nativeChat
      if (!chat || typeof chat.isOpen !== 'function' || !chat.isOpen()) return false
    }
    return swapCarriers() === true
  }

  function toggleSurfaceMain(id) {
    var state = store.get()
    var box = state.panels[id]
    if (!box) return null
    var current = currentSurfaceWindow()
    var isCurrent = !!(current && current.id === id)
    var was = box.layer === 'main'
    /*
     * 互换交给 `swapCarriers()`，但**不信它说成功**。
     *
     * 它认「换过去 / 换回来」靠的是模块内存里的 `SWAP_SUB`；页面重载、插件热更都会让它失忆。
     * 失忆之后它会把「换回来」当成「换过去」再钉一次 —— 钉的是同一个矩形、同一个 `layer`，
     * 账本一点没动，返回的却是 true。用户看到的就是「这颗球点了没反应」。
     *
     * 所以只在**账本真的变了**之后才认这一声 yes；没变就自己动手（`placePanel`），
     * 保证这颗球在任何脏账本下都必然有动作。
     */
    if (isCurrent && swapWithChat(!was)) {
      var now = store.get()
      var after = now.panels && now.panels[id]
      if (after && (after.layer === 'main') === !was) return true
    }
    if (was) {
      /* 收回：工作台回到铺满之前那个矩形（会话那半截由 swap 负责，这里只管自己）。 */
      var back = finiteRect(box.from) || initialRect(0, viewport())
      return placePanel(id, back, { layer: 'normal' })
    }
    /* 进主区：会话面板探不到（或它没换动）时只铺满工作台。 */
    return placePanel(id, finiteRect(box) || initialRect(0, viewport()), { layer: 'main' })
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
    /* 用户自己拖过 / 缩过的窗就不再是「躺在聊天区那一块」了：回到普通窗口层。 */
    store.set(patchPanel(state, id, { x: rect.x, y: rect.y, w: rect.w, h: rect.h, layer: undefined, from: undefined }))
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
     * **只有一扇窗**：这一页就是工作台。换一个页面 = 这扇窗换内容，不是又叠一扇。
     * 所以按 id 之前先把别的窗全收掉，只留下几何位置、以及「它是不是正铺满主区」
     * 这个状态 —— 形态跟着窗口走，不跟着页面走。
     */
    var inherited = null
    var inheritedLayer = ''
    order.forEach(function (other) {
      if (other === id) return
      var otherPanel = panels[other]
      if (!otherPanel) return
      /* 几何按面板真实的字段名（x/y/w/h）继承；以前写成了 left/top/width/height，
       * 拿到四个 undefined 却仍是真值，反而把 initialRect 的兜底整个跳过。 */
      var box = finiteRect(otherPanel)
      if (!inherited && box) inherited = box
      if (!inheritedLayer && otherPanel.layer === 'main') inheritedLayer = 'main'
      delete panels[other]
    })
    order = order.filter(function (x) { return panels[x] !== undefined })
    var existing = panels[id]
    /* 落位一律过一遍 fitRect：传进来的矩形可能来自大窗口时的记忆（或另一个包），
     * 不夹的话状态里留着越界值，`current()` 报出去、互换照着摆就又把越界传下去。 */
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
    /* 上一扇窗正铺满主区时，换进来的这一页也接着铺满 —— 形态是「这扇窗的样子」，
     * 不该因为用户换了个页面就自己弹回浮窗。 */
    if (inheritedLayer === 'main' && base.layer !== 'main') {
      base.layer = 'main'
      base.from = finiteRect(base) || placed
    }
    panels[id] = base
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

  /*
   * 换位：把一扇**已经开着**的窗挪到另一个矩形上。
   *
   * 互换就用它 —— 同一扇窗、同一份地址换地方，不换内容，也不在账本里多长一扇。
   * （iframe 会跟着宿主重挂一次：地址照旧，服务端状态照旧。）
   * 以前互换走的是「关掉这扇窗，再按地址在主区开一页」：那会在主区多出一条工具条，
   * 并且 iframe 重新加载（滚动位置、页面里的临时状态全丢），看起来就不是同一扇窗了。
   *
   * 只有两个字段：矩形，以及可选的 `layer`（'main' = 嵌进聊天区）。
   */
  function placePanel(id, rect, flags) {
    var state = store.get()
    var box = state.panels[id]
    var next = finiteRect(rect)
    if (!box || !next) return null
    /* 落点也夹一次：互换是「两扇窗换矩形」，对面报来的矩形可能比本窗口的视口还大。 */
    var target = fitRect(next, viewport())
    /* 铺满主区时必须展开，但「用户本来是收着的」这件事要记住（`stowedBefore`）：
     * 收回右上角时原样还给他，不因为是「换了一次形态」就忘掉。 */
    var toMain = !!(flags && flags.layer === 'main')
    var wantedStowed = wantStowed(box)
    var patched = patchPanel(state, id, {
      x: target.x, y: target.y, w: target.w, h: target.h,
      /* layer: 'main' = 这一页要嵌进聊天区（不下发到浮层，见 EmbeddedPanel）。
       * 铺满主区时一定展开：收着的一枚把手和「完全呈现 ppt」是两回事。 */
      layer: toMain ? 'main' : undefined,
      stowed: toMain ? undefined : (wantedStowed ? true : undefined),
      stowedBefore: toMain && wantedStowed ? true : undefined,
      /* 记下挪过去之前的位置：刷新会把会话浮窗丢掉，读回来时靠它把窗放回原处。
       * 已经在聊天区里（互换后被布局重铺）就别覆盖 —— 那会把它自己的家弄丢。 */
      from: (flags && flags.layer === 'main' && box.layer !== 'main')
        ? { x: box.x, y: box.y, w: box.w, h: box.h }
        : box.from,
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
    var box = props.box
    var z = props.z
    var onFocus = props.onFocus
    var onCommit = props.onCommit

    /* 窗口的位置由账本（store）给；拖动、缩放、落位全在外壳（WindowFrame）里，
     * 这里的 `onCommit` 只是把松手后的矩形写回去。以前这段在 PortalWindow 自己实现了一遍
     * （拖动 + 缩放 + 表头 + 八枚手柄），和外壳是两套窗 —— 现在只剩外壳这一份。 */
    var rect = box

    /* 工作台不套沙箱（它要读自己的存储），静态产物才套 —— 见 sandboxFor。 */
    var sandbox = sandboxFor(one)
    var frameProps = {
      /* 老面板只记了 path（没记带会话段的 url）：退回 path 也好过一扇空白窗。 */
      src: absoluteUrl(one.url || one.path),
      referrerPolicy: 'no-referrer',
      title: (one.title || one.path || one.id || 'surface') + ' 预览',
      style: { width: '100%', height: '100%', border: '0', display: 'block', background: C.base },
    }
    if (sandbox) frameProps.sandbox = sandbox
    /* 没有地址就别画 iframe：`src=""` 会解析成当前页，窗口里塞进一份 dsh 自己，
     * 看上去就是一整块黑的空壳。宁可写清楚「这扇窗没有地址」。 */
    var content = frameProps.src
      ? e('iframe', frameProps)
      : e('div', {
        style: {
          padding: '16px', fontSize: '12px', lineHeight: 1.6, color: C.muted,
          wordBreak: 'break-all',
        },
      }, '这扇窗没有地址：表面「' + (one.title || one.id || '') + '」没给出路由。')
    var body = e('div', { style: { position: 'relative', flex: '1 1 auto', minHeight: 0, background: C.base } },
      content)

    /*
     * 嵌进聊天区的那一页**根本不是一扇窗**：没有外框、没有胶囊、不按视口定位。
     * 它由主区容器给尺寸（见 EmbeddedPanel），这里只把内容铺满 —— 于是它跟主区内容
     * 同一套布局、裁剪与层叠，dsh 自己的浮标/弹层天然在它上面，窗口缩放也自动跟着。
     */
    if (box.embedded) {
      return e('div', {
        'data-capyclaw-embedded-card': one.id || one.url || '',
        style: {
          position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
          background: C.base, overflow: 'hidden',
        },
      }, body)
    }

    /* 窗口外壳只剩这一份（本文件的 `WindowFrame`）：拖动、缩放、胶囊、关闭都在里面。
     * 以前这里还有一套自带表头的窗（约 250 行），是给「外面那个包里才有 kit」的日子兜底的；
     * 合并之后不存在那种情形，那套降级已经删干净。 */
    return e(WindowFrame, {
      variant: 'frame',
      rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
      title: one.title || one.path || one.id || '界面',
      subtitle: endpointLabel(one),
      z: z,
      background: C.base,
      surfaceColor: C.layer,
      surfaceTextColor: C.text,
      /* 躺在聊天区时去掉圆角和投影：它是「嵌进去的一页」，不是浮在上面的另一扇窗。
       * 其余情况不给 radius，用外壳那份默认值 —— 两扇窗的圆角必须一样。 */
      radius: box.layer === 'main' ? 0 : undefined,
      shadow: box.layer === 'main' ? false : undefined,
      /* 躺在聊天区时它已经不是「窗」了：胶囊（拖动/互换/关闭）整个不画，
       * 否则就有一枚按钮盖在应用标题条上；要换回来按小窗上的「⇄ 互换」。 */
      chrome: box.layer !== 'main',
      onFocus: onFocus,
      onCommit: onCommit,
      moveRect: function (start, dx, dy) { return moveRect(start, dx, dy, viewport()) },
      resizeRect: function (start, dx, dy) { return resizeRect(start, 'se', dx, dy, viewport()) },
      /* 胶囊上只留拖动。形态切换撤掉了那枚 `⤢ 主区`：
       * 右下角那颗浮标点一下就是同一个动作，而且铺满后它还在 —— 胶囊上的按钮只会在
       * 两种形态之间多出一个和浮标重复的入口，用户的原话是「和底部的按钮重复了」。
       * 关闭按钮也撤了（见 WindowFrame：只有原生窗还留 ✕）。
       * 这枚把手还有第二个作用：原地单击 = 把这扇窗收起来（只剩它自己）。 */
      onChromeClick: props.onStow,
      children: e('div', {
        /* 这枚标记不能丢：调试、截图与自动化都靠它认「这扇是 portal-hud 的窗」。 */
        'data-capyclaw-portal-card': one.id || one.url || '',
        'aria-label': (one.title || one.path || one.id || '界面') + ' · ' + endpointLabel(one),
        style: { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column' },
      }, content),
    })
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
   * 这一页上还浮着谁？（临时诊断，定位完就删）
   *
   * 用户报「页面中部那条 `css` 深色横条」不属于页面：它可能是聊天区里带层号的组件，也可能
   * 根本长在这一页自己的 iframe 里 —— 后者在 portal-hud 这侧怎么改都没用。静态读源码没能
   * 把它认出来，只能在真窗口里问一次 DOM：这一页的地盘上，现在压着哪些元素、各自的层号与
   * 底色，以及若干个采样点最上面那几层是谁。答案 POST 到 `/__portal_hud__/diag`，
   * 宿主那侧 GET 就能读回来（插件没有别的回传通道）。
   */
  var OVERLAY_PROBE = true
  var PROBE_TAG = 'overlay-probe'
  var probeDone = false

  function probeDescribe(el) {
    var cs = window.getComputedStyle(el)
    var r = el.getBoundingClientRect()
    return {
      t: el.tagName.toLowerCase(),
      c: String(el.getAttribute('class') || '').slice(0, 120),
      a: Array.prototype.map.call(el.attributes || [], function (at) {
        return at.name + '=' + String(at.value).slice(0, 28)
      }).slice(0, 6),
      z: cs.zIndex,
      p: cs.position,
      bg: cs.backgroundColor,
      r: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
      x: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 48),
    }
  }

  function probePaint(rgb) {
    var m = /rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?/.exec(rgb || '')
    if (!m) return null
    var alpha = m[4] === undefined ? 1 : Number(m[4])
    var lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255
    return { alpha: alpha, dark: lum < 0.35 }
  }

  function probePost(payload) {
    try {
      if (typeof fetch !== 'function') return
      fetch(PREFIX + '/diag', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(function () {})
    } catch (error) { /* 诊断发不出去不影响这一页 */ }
  }

  function probeOverlay(host) {
    if (!OVERLAY_PROBE || probeDone || !host) return
    probeDone = true
    try {
      var hr = host.getBoundingClientRect()
      var out = {
        tag: PROBE_TAG,
        vp: [window.innerWidth, window.innerHeight],
        host: [Math.round(hr.left), Math.round(hr.top), Math.round(hr.width), Math.round(hr.height)],
        hostZ: window.getComputedStyle(host).zIndex,
        seat: null,
        over: [],
        dark: [],
        at: [],
      }
      var seat = document.querySelector('[data-composer-seat]')
      if (seat) {
        var scs = window.getComputedStyle(seat)
        out.seat = { z: scs.zIndex, bg: scs.backgroundColor, p: scs.position }
      }
      var nodes = document.body.querySelectorAll('*')
      for (var i = 0; i < nodes.length && i < 8000; i += 1) {
        var el = nodes[i]
        if (el === host || host.contains(el)) continue
        var r = el.getBoundingClientRect()
        if (r.width < 8 || r.height < 8) continue
        if (!(r.left < hr.right && r.right > hr.left && r.top < hr.bottom && r.bottom > hr.top)) continue
        var cs = window.getComputedStyle(el)
        var paint = probePaint(cs.backgroundColor)
        var floating = (cs.position === 'fixed' || cs.position === 'absolute' || cs.position === 'sticky')
          && cs.zIndex !== 'auto' && cs.zIndex !== '0'
        if (floating && out.over.length < 12) out.over.push(probeDescribe(el))
        /* 那条横条的样子：深色、够宽、厚度在 18–90 之间 —— 不管它现在压在哪一层。 */
        if (paint && paint.dark && paint.alpha > 0.4
          && r.width > hr.width * 0.35 && r.height >= 18 && r.height <= 96
          && out.dark.length < 12) out.dark.push(probeDescribe(el))
      }
      /* 采样点：横条大致在页面中部偏下，圆钮在右下，各点最上面几层是谁。 */
      var xs = [0.35, 0.5, 0.62]
      var ys = [0.12, 0.2, 0.3, 0.42, 0.5, 0.62, 0.72, 0.82]
      for (var yi = 0; yi < ys.length; yi += 1) {
        for (var xi = 0; xi < xs.length; xi += 1) {
          var px = Math.round(hr.left + hr.width * xs[xi])
          var py = Math.round(hr.top + hr.height * ys[yi])
          var stack = document.elementsFromPoint(px, py) || []
          out.at.push({
            pt: [px, py],
            s: Array.prototype.slice.call(stack, 0, 4).map(function (e) {
              var c = window.getComputedStyle(e)
              return e.tagName.toLowerCase() + '|' + String(e.getAttribute('class') || '').slice(0, 60)
                + '|z' + c.zIndex + '|' + c.backgroundColor
            }),
          })
        }
      }
      out.iframes = []
      var frames = host.querySelectorAll('iframe')
      for (var f = 0; f < frames.length && f < 3; f += 1) {
        var doc = null
        try { doc = frames[f].contentDocument } catch (error) { doc = null }
        var src = String(frames[f].getAttribute('src') || '').slice(0, 80)
        out.iframes.push({ src: src, same: !!doc, nodes: doc ? doc.querySelectorAll('*').length : -1 })
      }
      probePost(out)
    } catch (error) {
      probePost({ tag: PROBE_TAG, error: String((error && error.message) || error) })
    }
  }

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

  function EmbeddedPanel(props) {
    var pair = React.useState(null)
    var host = pair[0]
    var setHost = pair[1]
    var showPair = React.useState(true)
    var shown = showPair[0]
    var setShown = showPair[1]

    /*
     * 主区现在显示的是不是会话？
     *
     * 点侧栏的「插件」「自动化任务」时，dsh 会把会话视图整个卸掉，主区换成那一页；
     * 而我们的宿主 div 是 append 进主区容器的，它会留在原地 —— 于是嵌进来的这一页
     * 压在新页面上（用户：「我点击左上角那个插件按钮，插件不能正常显示」）。
     * 会话不在屏幕上，这一页就跟着藏起来（用 display 而不是卸载：iframe 不重载）。
     */
    React.useEffect(function () {
      function check() {
        var next = conversationShown()
        setShown(function (prev) { return prev === next ? prev : next })
      }
      check()
      var timer = typeof window.setInterval === 'function' ? window.setInterval(check, 200) : 0
      return function () { if (timer) window.clearInterval(timer) }
    }, [])

    React.useEffect(function () {
      if (!host || !host.style) return
      host.style.display = shown ? 'block' : 'none'
      /* 这一页盖在输入框底下时，底座那层黑底摘掉（见 SEAT_CSS）。藏起来时还回去。 */
      ensureSeatCss()
      setSeatUnderPage(shown)
      /* 临时诊断：等这一页真的铺开（dsh 把会话视图布置好）再问一次 DOM 谁浮在上面。 */
      if (!shown || !OVERLAY_PROBE) return
      var probe = typeof window.setTimeout === 'function'
        ? window.setTimeout(function () { probeOverlay(host) }, 2500)
        : 0
      return function () { if (probe) window.clearTimeout(probe) }
    }, [host, shown])

    React.useEffect(function () {
      var el = null
      function attach() {
        var kit = WINDOW_KIT
        var panel = typeof kit.mainPanel === 'function' ? kit.mainPanel() : null
        if (!panel) return null
        var node = document.createElement('div')
        node.setAttribute('data-capyclaw-embedded-host', '')
        /* 宿主铺满主区；主区若不是定位元素就补一个 relative（卸载时还回去）。 */
        node.style.position = 'absolute'
        node.style.inset = '0'
        /* 抬到 dsh 聊天浮标之上（「回到底部」是 8）、输入框底座之下（底座由 SEAT_CSS 抬到 10）。
         * 见 SEAT_CSS 上面的注释：这一页在的时候，页面独占这块地方。 */
        node.style.zIndex = HOST_Z
        try {
          if (panel.style && window.getComputedStyle(panel).position === 'static') {
            panel.dataset ? (panel.dataset.capyclawPosition = '1') : null
            panel.style.position = 'relative'
          }
        } catch (error) { /* 拿不到计算样式就算了，主区多数本来就是定位元素 */ }
        panel.appendChild(node)
        return node
      }
      el = attach()
      setHost(el)
      /* 主区容器被 React 换掉过（切会话）：重新挂一次，别渲染进一个脱离文档的宿主。 */
      var timer = typeof window.setInterval === 'function'
        ? window.setInterval(function () {
          if (el && el.isConnected) return
          if (el && el.parentNode) el.parentNode.removeChild(el)
          el = attach()
          setHost(el)
        }, 500)
        : 0
      return function () {
        if (timer) window.clearInterval(timer)
        setHost(null)
        if (el && el.parentNode) el.parentNode.removeChild(el)
        /* 这一页没了：底座的底色换回去，别把属性留在 <html> 上。 */
        setSeatUnderPage(false)
      }
    }, [])

    if (!host || !ReactDOM || typeof ReactDOM.createPortal !== 'function') return null
    return ReactDOM.createPortal(props.children, host)
  }

  /*
   * 渲染用的矩形 = 记着的矩形夹进当前视口。
   *
   * 这是「只夹画出来的那份，不改状态」。以前 resize 时把收敛结果写回 store，
   * 看起来是对的，但那个矩形一去不回：dsh 窗口拖窄，窗被挤进来；窗口再拉回去，
   * 它留在被挤过的位置 —— 用户看到「拉回原来大小，子窗口回不到原来的位置了」。
   * 所以状态里永远存用户最后摆的那个矩形，越界与否交给渲染这一层每次现算。
   * 落位那几条路（open / place / 互换）各自还有一次 fitRect，越界值不会被摆到屏外。
   */
  function paintedRect(box, vp, order, id) {
    /* 最后一层兜底：几何不全就不 fit 它，退回默认落位。宁可错位，也不出 NaNpx。 */
    return fitRect(finiteRect(box) || initialRect(order.indexOf(id), vp), vp)
  }

  function WindowsLayer() {
    var state = useStore()
    var order = state.order


    React.useEffect(function () {
      function onKey(event) {
        if (event.key !== 'Escape') return
        var current = store.get()
        /* 只有一扇窗。`Esc` 一路都**不会把它关掉** —— 「一扇窗都没有」这一态已经删了：
         *   主区 → 收回成浮窗；收成一枚把手 → 展开；浮窗 → 收起成那枚把手。
         * 关上它等于造出第三态，而这一扇窗就是「当前会话的舞台」，它一直在。 */
        for (var at = current.order.length - 1; at >= 0; at -= 1) {
          var id = current.order[at]
          var box = current.panels[id]
          if (!box) continue
          if (box.layer === 'main') { toggleSurfaceMain(id); return }
          setStowed(id, !box.stowed)
          return
        }
      }
      window.addEventListener('keydown', onKey)
      return function () { window.removeEventListener('keydown', onKey) }
    }, [])

    /*
     * 窗口被拉动大小时重算落位：不然贴着右边/底边的窗会留在屏幕外，用户看到的是「跑出去了」。
     *
     * 只重渲染，不改 store：收敛是渲染层每次现算的（paintedRect），状态里那份还是
     * 用户最后摆的位置。所以窗口缩小时窗被挤进来，再拉回原尺寸，它自己回到原来的位置。
     * 早先这里把收敛结果写回 store，位置就被永久改写、回不去了。
     *
     * 跟随必须**每个 resize 事件都做一次**，和会话那扇窗一个字都不差（那边的
     * `NativeLayer` 也是 `resize` 一到就重画）。以前这里是 `setTimeout(80)` 的合并，于是
     * 拖动窗口大小的整段时间里浮窗一动不动，松手才「啪」地跳过去 —— 用户的原话是
     * 「PPT 那扇子窗非常卡，聊天那扇很好」。
     */
    var bumpState = React.useState(0)
    var bump = bumpState[1]
    React.useEffect(function () {
      function onResize() {
        bump(function (n) { return n + 1 })
      }
      window.addEventListener('resize', onResize)
      return function () {
        window.removeEventListener('resize', onResize)
      }
    }, [])

    var vp = viewport()
    var windows = order.map(function (id) {
      var box = state.panels[id]
      if (!box) return null
      /*
       * 躺在聊天区的那一页不是窗：它挂进主区容器里（EmbeddedPanel），跟内容同一套布局。
       * 所以它不进这一层固定定位的浮层，也不需要任何 z-index。
       */
      if (box.layer === 'main') {
        return e(EmbeddedPanel, { key: id },
          e(PortalWindow, {
            key: id,
            one: box.meta || { id: id, title: id, url: '' },
            box: Object.assign({}, box, { embedded: true }),
          }))
      }
      /*
       * 收起来的那一扇：窗壳、iframe、内容都不画，只剩那枚 `⠿` 把手（StowedPill）。
       * 单击展开、拖动挪窗，几何都还在账本里，所以展开时一点没动。
       */
      if (box.stowed) {
        var at = WINDOW_KIT.fitRect(box, vp) || box
        return e(StowedPill, {
          key: id,
          id: id,
          box: Object.assign({}, box, at),
          z: W.zBase + order.indexOf(id),
          onFocus: function () { raise(id) },
          onExpand: function () { setStowed(id, false) },
          onCommit: function (rect) { commitRect(id, rect) },
        })
      }
      var fitted = paintedRect(box, vp, order, id)
      return e(PortalWindow, {
        key: id,
        one: box.meta || { id: id, title: id, url: '' },
        box: Object.assign({}, box, fitted),
        z: W.zBase + order.indexOf(id),
        /* 不传 onClose：表面窗没有「关掉」这个动作了（见 removePanel 的注释）。 */
        onStow: function () { setStowed(id, true) },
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
   * 浮标要站在**最上面**，不能只是「在自己的插槽里靠前」。
   *
   * 用户的原话：「这个浮动按钮 还是按不了 不行你把这个按钮 的 图层放到最上面 这样就可以避免按不到了」。
   * 浮标原来画在 `shell.overlay` 插槽里、`z-index: 40`：窗口层 portal 到 body 是 1200，浮标却在
   * 宿主的层里 —— 只要有任何东西铺到右下角（会话被钉成副窗时那条 `position: fixed` 的输入框整条、
   * dsh 自己的弹层），就在它上面，看着好好的、点下去落不到它身上。
   *
   * 所以浮标也 portal 到 body，宿主层比窗口层再高 400：谁都压不住。
   * 宿主只在真 DOM 里建（`document.body.tagName` 有值）；SSR / 测试里的假 body 没有 tagName，
   * 走回原地渲染那条路 —— 结构测试照样能读 HTML。
   */
  function hudHost() {
    if (typeof document === 'undefined' || !document.body || !document.body.tagName) return null
    var el = typeof document.getElementById === 'function' ? document.getElementById('capyclaw-hud-host') : null
    if (el && el.parentNode === document.body) {
      /* 复用上一次的宿主（换代码 / 热更时它还在）：层号照样刷一遍，别留着旧版本的值。 */
      el.style.zIndex = String((WINDOW_KIT.zBase || 1200) + 400)
      el.style.pointerEvents = 'none'
      return el
    }
    if (el && el.parentNode) el.parentNode.removeChild(el)
    el = document.createElement('div')
    el.id = 'capyclaw-hud-host'
    el.setAttribute('data-capyclaw-hud-host', '')
    el.setAttribute('translate', 'no')
    el.style.position = 'fixed'
    el.style.inset = '0'
    el.style.zIndex = String((WINDOW_KIT.zBase || 1200) + 400)
    el.style.pointerEvents = 'none'
    document.body.appendChild(el)
    return el
  }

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

  /* 当前会话 id 的副本：主区「收进浮窗」从一个异步点击里进来，拿不到 Hook 的闭包。 */
  var hudSid = ''

  /* /state 里最近一次的「这个工作区有哪些表面」：互换换回来的那一趟只带 id 与落点，
   * 标题和地址要按 id 从这份快照里补回来，否则开出来的是一扇空窗。 */
  var knownSurfaces = []

  /*
   * 「收进浮窗」的入口（控制台、快捷键可以调）：把手上的表面交给窗口层，
   * 按同一条规则开窗 —— 工作台之间共用一扇窗，地址跟着当前会话走。
   *
   * 传进来的 id 可能是窗口键（`ppt-workbench`），也可能是表面目录的 id
   * （`workbench:ppt`）：两套写法都认，窗口键统一在这里算。
   */
  function openSurfaceWindow(surfaceLike) {
    if (!surfaceLike) return null
    var raw = String(surfaceLike.id || surfaceLike.surfaceId || surfaceLike.path || '')
    var id = surfaceWindowKey(raw)
    if (!id) return null
    /* 只拿到 id、没有标题/地址（互换换回来的那一趟）时，用 /state 里最近一次的表面行补齐：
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
    /* rect 是互换位置时给的落点：会话腾出来的那块地方，开着就是它。 */
    return openPanelWith(one, surface, hudSid, finiteRect(surfaceLike.rect))
  }

  /* 报给外面的矩形就是屏幕上那个：记着的先夹进视口再报。
   * 不夹的话，dsh 窗口缩小时账本里还是屏外的值，对面包照它去摆另一扇窗。 */
  function onScreenRect(box, vp, order, id) {
    /* 躺主区那扇没有视口矩形：大小归容器，记账本里的原值。 */
    if (box && box.layer === 'main') return finiteRect(box)
    if (!finiteRect(box)) return null
    return paintedRect(box, vp, order, id)
  }

  /* 最上面那扇表面窗：互换位置时要知道「副窗现在是谁、占着哪儿」。
   * 两个 id 都给：窗口键用来开/关这扇窗，表面 id 用来把它铺到主区 —— 互换是双向的，
   * 少给一个，换过去的那半边就认不出自己是谁。 */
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
        rect: onScreenRect(box, viewport(), order, id),
        /* 铺满之前它在哪儿：互换「换回来」时按这个还原，不靠调用方自己记。 */
        from: finiteRect(box.from),
        /* 'main' = 它正躺在聊天区（互换中）：跟着布局走的那半边靠它认身份。 */
        layer: box.layer || '',
      }
    }
    return null
  }

  /*
   * 面板里的分组：工作台一组，每个会话一组，组里只列**会话真发布出来的页面**。
   *
   * 以前每个会话还多一行「这一页」（`/s/<会话id>/` 本身）：它列不出任何东西，
   * 点开只是把用户已经在看的那个会话再开一扇窗，纯噪音，已经去掉。会话身份由
   * 分组标题（短会话号 · 当前）来认；于是一个产物都没有的会话没有行可画，
   * 整组一起不出现，面板里不留一行光秃秃的标题。
   */
  function panelGroups(view, sid) {
    var groups = []
    if (!view || view.kind !== 'list') return groups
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
      var rows = session && Array.isArray(session.items) ? session.items : []
      if (!rows.length) return
      /* 「当前」只认真正的当前会话（客户端侧栏），不认服务端按 updatedAt 的猜测。 */
      var current = sid ? session.sessionId === sid : !!session.current
      groups.push({
        key: 'session:' + session.sessionId,
        title: session.sessionShort + (current ? ' · 当前' : ''),
        rows: rows,
      })
    })
    return groups
  }

  /*
   * 「默认」那一页：当前会话的工作台（ppt-suite 的舞台）。
   *
   * 用户的原话是「这个形态也删除了」「默认是直接有浮窗的形态，点击一下就直接进入
   * 那个 ppt-suite 主窗口的那个形式了」「也就是说只有这两种形态」—— 于是
   * 「一扇窗都没有」不再是一种形态：装载后先把工作台摆成右上角那扇浮窗。
   *
   * 只挑工作台，不挑会话产物：产物是用户自己发布的东西，没人叫它的时候不该自己
   * 弹出来。没有工作台（没装、探不通）就返回 null —— 球仍然只有 ⤢，点一下才开。
   */
  function defaultSurfaceRow(view, sid) {
    if (!view || view.kind !== 'list') return null
    var surfaces = Array.isArray(view.surfaces) ? view.surfaces : []
    if (!surfaces.length) return null
    return { one: surfaces[0], surface: true, sid: sid }
  }

  /* 「默认就是浮窗」这一下每次装载只做一次。界面上已经没有「关掉」这个动作了，
   * 会让它不再自动摆窗的只剩外部 `api.close(id)`；刷新算新的一次。 */
  var autoOpenSpent = false

  /*
   * 装载后这一下要不要自己摆一扇窗 —— 判定单独写出来，好照着测。
   *
   * 返回 `{ done, pick }`：
   *   - `pick` 非空 → 把这一页摆成浮窗；
   *   - `done` 为真 → 这一下之后不必再试（已经有窗、或已经做过了）；
   *   - `done` 为假 → 还差东西（工作台没探通），下一次轮询再试。
   */
  function autoOpenPlan(state, view, sid, spent) {
    if (spent) return { done: true, pick: null }
    if (state && state.order && state.order.length) return { done: true, pick: null }
    var pick = defaultSurfaceRow(view, sid)
    return pick ? { done: true, pick: pick } : { done: false, pick: null }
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
     * **默认就是浮窗。** 装载后第一次拿到工作台，就替用户把那扇窗摆到右上角 ——
     * 于是屏幕上一开始就是「浮窗」这一态，点一下浮标直接铺满主区，
     * 不用先点一次「把某一页开成窗」。
     *
     * 三个前提，缺一不可：
     *   - 一扇窗都没开（账本里有窗就说明用户/上次已经摆好了，别动）；
     *   - 还没做过（`autoOpenSpent`）：外部 `api.close(id)` 关过之后不许自己弹回来；
     *   - 真有一个探得通的工作台（`defaultSurfaceRow`）：没装或探不通时不开空窗。
     * `data` 每次轮询都是新对象，所以工作台晚一点才探通也能补上这一下。
     */
    React.useEffect(function () {
      var plan = autoOpenPlan(store.get(), stateView(data), sid, autoOpenSpent)
      if (plan.done) autoOpenSpent = true
      if (plan.pick) {
        openPanelWith(plan.pick.one, plan.pick.surface, sid)
        /* 但**默认是收起来的**（用户原话：「我需要 这个窗口默认是收起来的」）：
         * 装载后只露那枚 ⠿，聊天区不被那扇窗占着。点一下浮标直接铺满主区，
         * 点一下那枚把手原样展开 —— 收起只是「现在不挡路」，不是关掉。 */
        var opened = currentSurfaceWindow()
        if (opened) setStowed(opened.id, true)
      }
    }, [data, sid])

    /* 点一行 = 让这一页进那**唯一**一扇窗（右上角）。再点已打开的那一行不会关窗：
     * 窗口的开关只有两个地方（窗上的 ✕、铺满时右下角那颗浮标），列表面板只管「给窗换内容」。 */
    function openPanel(one, surface) {
      openPanelWith(one, surface, sid)
      setOpen(false)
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

    /*
     * 这颗球是**形态开关**，只有一个动作：翻。
     *   - 有页面在右上角（或收成一枚把手）→ 铺满主区（⤢）；
     *   - 有页面正铺满主区 → 收回右上角（⇲）。
     *
     * 「一扇窗都没有」不再是第三态，也不再有走到那一态的路：胶囊上没有 `✕`，
     * `Esc` 也只会「收回成浮窗 / 展开 / 收起成把手」，永远不会把窗关掉。所以这个图标
     * 无论什么时候都一定能互换主副窗，不需要先问「现在有没有窗」。
     *
     * 唯一的例外是**外部** `close(id)`（别的插件 / 宿主直调的 API）关掉之后：这时点它
     * 直接把工作台开成「铺满主区」，而不是先摆一扇浮窗再让用户点第二下 —— 图标上画的就是
     * 「进主区」。宿主连工作台都没探到（没有可翻的东西）才退回清单，把空态说明白。
     */
    var openedSurface = currentSurfaceWindow()
    var inMain = !!(openedSurface && openedSurface.layer === 'main')

    function flipFromBall() {
      var one = currentSurfaceWindow()
      try {
        if (one) { toggleSurfaceMain(one.id); setOpen(false); return }
        var pick = defaultSurfaceRow(view, sid)
        if (pick) {
          openPanel(pick.one, pick.surface)
          toggleSurfaceMain(surfaceWindowId(pick.one))
          return
        }
        setOpen(true)
      } catch (error) {
        /*
         * 互换那一半在 `swapCarriers()`：它抛一次就轮到这颗球背锅 —— 点了没反应。
         * 所以这里兜一层：出错就退回「自己摆」这条路，屏幕上至少要有变化。
         */
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[portal-hud] 互换没走通，退回直接摆放：', error && error.message)
        }
        if (one) {
          placePanel(one.id, finiteRect(one.from) || initialRect(0, viewport()),
            { layer: one.layer === 'main' ? 'normal' : 'main' })
          return
        }
        setOpen(true)
      }
    }

    var button = e('button', {
      type: 'button',
      'data-capyclaw-hud-ball': inMain ? 'main' : 'window',
      title: inMain
        ? '收回窗口：这一页回右上角，对话回到主区\n右键：换一页'
        : '铺满主区：这一页盖住对话，只留底部输入框\n右键：换一页',
      onClick: flipFromBall,
      /* 列表退到右键：主路径上只留「翻形态」这一个动作，不先弹清单挡路。 */
      onContextMenu: function (ev) {
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault()
        if (ev && ev.stopPropagation) ev.stopPropagation()
        setOpen(!open)
      },
      style: {
        position: 'relative', width: '46px', height: '46px', borderRadius: '50%',
        border: '1px solid ' + (inMain ? C.text : C.border2),
        background: inMain ? C.layer2 : C.layer,
        color: C.text, cursor: 'pointer', boxShadow: '0 6px 18px rgba(0,0,0,.18)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      },
    },
    e('span', { style: { fontSize: '18px', lineHeight: 1 } }, inMain ? '⇲' : '⤢'),
    total > 0 ? badge : null)

    function rowOf(one, surface) {
      var key = surface ? surfaceWindowId(one) : (one.id || one.path || one.url)
      var opened = !!state.panels[key]
      /* 工作台行按「当前会话」显示：标签里带短会话号，开窗也开在这个会话下。 */
      var shown = surface && sid ? Object.assign({}, one, { kind: 'surface', sessionId: sid }) : one
      return e('button', {
        key: key,
        type: 'button',
        onClick: function () { openPanel(one, surface) },
        title: endpointLabel(shown) + '\n点一下在这扇窗里打开',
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
           (opened ? ' · 已打开' : ''))))
    }

    var groups = panelGroups(view, sid)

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
      }, '共 ' + total + ' 个' + (openedCount > 0 ? ' · 已打开一扇窗' : '')),
      e('span', { style: { flex: '1 1 auto' } })),
      e('div', { style: { padding: '8px', overflowY: 'auto', flex: '1 1 auto' } }, rows),
      e('div', {
        style: { padding: '7px 12px', borderTop: '1px solid ' + C.border, fontSize: '11px', color: C.muted, minHeight: '14px' },
      }, '点一行：这一页在那扇窗里打开（右上角）· 右键浮标换页'))
      : null

    var shell = e('div', {
      style: {
        position: 'fixed', right: '20px', bottom: '58px',
        display: 'flex', flexDirection: 'column', alignItems: 'flex-end',
        pointerEvents: 'none', zIndex: 40,
      },
    },
    panel,
    e('div', { style: { pointerEvents: 'auto' } }, button))

    /* 送到 body 顶上那一层（见 `hudHost()` 的注释）—— 否则任何铺到底部的东西都能盖住它。 */
    if (typeof ReactDOM !== 'undefined' && typeof ReactDOM.createPortal === 'function') {
      var host = hudHost()
      if (host) return ReactDOM.createPortal(shell, host)
    }
    return shell
  }

  /* ── 会话浮窗：把 dsh 自己的会话面板钉到浮窗矩形上 ──────────────────
   * 这一段以前是独立插件（私有的 `@capyclaw/surface-suite`）的客户端半，现在并进
   * 本文件：窗口外壳、几何、会话钉住、互换全在一份里实现。
   */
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

  /* 窗口只有三种状态：开着、被拖到别处、关掉。没有「收起」「最大化」——
   * 用户点名的原话是「请帮我删掉 收起和展开的实现」「还有最大化」，
   * 胶囊上只留 ⠿（拖动 / 单击收起）。 */
  var NATIVE = { open: false, rect: null, home: null, el: null, saved: '', surface: '', watching: false, chrome: false, dragging: false, alive: true, hideTimer: 0, stowed: false, collapsed: false, rememberCollapsed: false, composerHome: null, watchingComposer: false, onComposerResize: null, composerObserver: null }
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

  /* 视口就是一整块地盘：`WINDOW_KIT.fitRect` 要的 `area` 形状。 */
  function viewportArea() {
    return { width: Math.max(0, window.innerWidth), height: Math.max(0, window.innerHeight) }
  }

  /* 挑节点、找会话根、找主区容器：都在 `WINDOW_KIT` 里（largestVisible /
   * conversationRoot / conversationShown / mainPanel）。这里以前各留一份，
   * 于是「会话还在不在屏幕上」会有两种答案 —— 用户就是这么看见一扇窗藏了、另一扇还盖着的。 */

  /* 聊天区（主区）现在占的矩形：互换时另一扇窗要原样铺在这块地方。
   * 会话被钉成浮窗之后主区会塌成 0，所以只能在钉住**之前**量（见 nativeOpen）。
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
    return clampToViewport(NATIVE.rect)
  }

  function paintNative() {
    var el = NATIVE.el
    var rect = nativePaintRect()
    if (!el || !rect) return
    /* 收着的时候不画「钉住」那一套：面板该在流程里，画了就是又把它搬回半空。 */
    if (NATIVE.collapsed) return
    el.style.setProperty('position', 'fixed', 'important')
    el.style.setProperty('left', rect.x + 'px', 'important')
    el.style.setProperty('top', rect.y + 'px', 'important')
    el.style.setProperty('width', rect.w + 'px', 'important')
    el.style.setProperty('height', Math.max(180, rect.h) + 'px', 'important')
    el.style.setProperty('margin', '0', 'important')
    /* 1151：会话面板铺在浮层里；外壳本身在 1152，胶囊更靠上 —— 面板在壳里，壳的按钮才点得到。 */
    el.style.setProperty('z-index', String(WINDOW_KIT.Z.nativePanel), 'important')
    el.style.setProperty('border-radius', '10px', 'important')
    el.style.setProperty('overflow', 'hidden', 'important')
    el.style.setProperty('box-shadow', 'none', 'important')
    /* 这里画的是「落定后」的矩形；拖动/缩放的临时矩形由外壳的虚框负责，不许留在面板上。 */
    el.style.setProperty('transform', 'none', 'important')
    /* 不设 background：面板自带主题底色，盖掉它就会出现黑底黑字 */
    el.style.removeProperty('background')
    NATIVE.painted = el.getAttribute('style') || ''
  }

  var CHAT_WINDOW_ATTR = 'data-capyclaw-chat-window'
  /* 钉之前那份 style 的原文。光靠删几个属性放不干净：面板自己身上本来就有 width / height
   * （dsh 的布局写在那上面），删掉它等于把聊天窗口拍扁成一条 —— 用户看到的就是「看不到聊天窗口」。 */
  var CHAT_WINDOW_SAVED_ATTR = 'data-capyclaw-chat-window-saved'
  var CHAT_WINDOW_STYLE_ID = 'capyclaw-chat-window-style'
  var COMPOSER_LEFT_VAR = '--capyclaw-chat-composer-left'
  var COMPOSER_RIGHT_VAR = '--capyclaw-chat-composer-right'
  var COMPOSER_BOTTOM_VAR = '--capyclaw-chat-composer-bottom'


  /*
   * 输入框：钉在主区底部。**一条规则、一处写几何。**
   *
   * 面板被钉成小窗时输入框会跟着进小窗，所以给钉住的面板打上 `data-capyclaw-chat-window`，
   * 这条规则把面板里那份座位改成固定定位、贴在主区底部；位置与宽度只读三个 CSS 变量，
   * 写它们的地方只有 `applyComposerGeometry()`，比例来源只有 `composerHomeOf()`。
   *
   * 三层写过同一件事（全局规则 / 内联 !important / 指针两笔）是上一轮的教训，用户的原话：
   * 「最重要的是 出现了多重实现」—— 层层叠加时谁也说不清哪一层在赢，出问题也没法查。
   */
  function chatWindowCss() {
    return [
      '[' + CHAT_WINDOW_ATTR + '] [data-composer-seat]{',
      'position:fixed !important;',
      'left:var(' + COMPOSER_LEFT_VAR + ',0px) !important;',
      'right:var(' + COMPOSER_RIGHT_VAR + ',0px) !important;',
      'bottom:var(' + COMPOSER_BOTTOM_VAR + ',0px) !important;',
      'margin:0 !important;',
      'width:auto !important;',
      '}',
    ].join('')
  }

  function ensureChatWindowStyle() {
    if (typeof document === 'undefined' || !document.head) return
    var text = chatWindowCss()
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

  /* 主区现在占的矩形。 */
  function mainRectOf() {
    var main = WINDOW_KIT.mainPanel()
    return main && typeof main.getBoundingClientRect === 'function' ? main.getBoundingClientRect() : null
  }

  /*
   * 输入框该多大、贴在哪：按**面板钉住之前占的那块地方**，换算成相对主区的比例。
   *
   * 不能量此刻的面板 —— 它已经被钉成 560×420 的小窗了，量出来的就是小窗的宽度，输入框会跟着
   * 缩到小窗底下（用户看到的「副窗口一展开，底部输入框就变窄」正是这个）。也不能只量主区：
   * 面板比主区窄一截（内边距、右侧属性板、滚动条）。
   *
   * 所以：钉住的那一刻，用 `NATIVE.home`（它变成小窗之前的位置）对主区取比例，记进
   * `NATIVE.composerHome`；之后主区再变（侧栏、属性板、窗口缩放），按**此刻**的主区把比例
   * 还原成像素。这样输入框永远等于「它本来在流程里该占的那块」，开不开副窗都一样。
   */
  function composerHomeOf(home, main) {
    if (!home || !main || !(main.width > 0) || !(home.w > 0)) return null
    return { left: (home.x - main.left) / main.width, width: home.w / main.width }
  }

  function applyComposerGeometry() {
    if (typeof window === 'undefined') return
    var main = mainRectOf()
    var ratio = NATIVE.composerHome || composerHomeOf(NATIVE.home, main)
    var box = null
    if (ratio && main && main.width > 0) {
      box = { left: main.left + ratio.left * main.width, top: main.top, width: ratio.width * main.width, height: main.height }
    } else if (NATIVE.home) {
      box = { left: NATIVE.home.x, top: NATIVE.home.y, width: NATIVE.home.w, height: NATIVE.home.h }
    }
    if (!box) box = main
    if (!box || !(box.width > 0)) return
    var root = typeof document !== 'undefined' && document.documentElement ? document.documentElement.style : null
    if (!root || typeof root.setProperty !== 'function') return
    var vw = window.innerWidth || 0
    var vh = window.innerHeight || 0
    root.setProperty(COMPOSER_LEFT_VAR, Math.round(box.left) + 'px')
    root.setProperty(COMPOSER_RIGHT_VAR, Math.round(Math.max(0, vw - (box.left + box.width))) + 'px')
    root.setProperty(COMPOSER_BOTTOM_VAR, Math.round(Math.max(0, vh - (box.top + box.height))) + 'px')
  }

  /* 主区自己会变（侧栏滑开、属性板、窗口重排），这些不一定触发 window.resize。 */
  function watchComposer() {
    if (NATIVE.watchingComposer) return
    NATIVE.watchingComposer = true
    NATIVE.onComposerResize = function () { applyComposerGeometry() }
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('resize', NATIVE.onComposerResize)
    }
    var main = typeof WINDOW_KIT.mainPanel === 'function' ? WINDOW_KIT.mainPanel() : null
    if (main && typeof window !== 'undefined' && typeof window.ResizeObserver === 'function') {
      NATIVE.composerObserver = new window.ResizeObserver(function () { applyComposerGeometry() })
      try { NATIVE.composerObserver.observe(main) } catch (error) { /* 忽略 */ }
    }
  }

  function teardownComposer() {
    if (NATIVE.composerObserver) {
      try { NATIVE.composerObserver.disconnect() } catch (error) { /* 忽略 */ }
      NATIVE.composerObserver = null
    }
    if (NATIVE.onComposerResize && typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('resize', NATIVE.onComposerResize)
    }
    NATIVE.onComposerResize = null
    NATIVE.watchingComposer = false
  }

  /* 钉住之后主区还会动几帧（窗口动画），跟上它。 */
  function settleComposerGeometry(frames) {
    var left = typeof frames === 'number' ? frames : 20
    applyComposerGeometry()
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
    var step = function () {
      applyComposerGeometry()
      left -= 1
      if (left > 0) window.requestAnimationFrame(step)
    }
    window.requestAnimationFrame(step)
  }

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
      'border-radius', 'overflow', 'box-shadow', 'transform']
    var seatKeys = ['position', 'left', 'right', 'bottom', 'margin-top', 'max-width', 'width', 'pointer-events']
    for (var i = 0; i < pins.length; i += 1) {
      var el = pins[i]
      if (el === NATIVE.el) continue
      try { el.removeAttribute(CHAT_WINDOW_ATTR) } catch (error) { /* 忽略 */ }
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
    NATIVE.surface = nativeSurfaceColor(el)
    try { el.setAttribute(CHAT_WINDOW_ATTR, '') } catch (error) { /* 老环境不支持：没有标记只是输入框跟着进小窗 */ }
    if (rect) NATIVE.rect = clampToViewport({ x: rect.x, y: rect.y, w: rect.w, h: rect.h })
    /* 输入框的几何来源只记一次：它变成小窗之前占的那块地方，相对主区的比例。 */
    if (!NATIVE.composerHome) {
      var ratioHome = composerHomeOf(NATIVE.home || mainAreaOf(el), mainRectOf())
      if (ratioHome) NATIVE.composerHome = ratioHome
    }
    paintNative()
    watchComposer()
    settleComposerGeometry()
    return true
  }

  /* 摘标记 + 还原样式是同一件事，只在这里做一次（收起 / 关闭 / 换节点都走它）。 */
  function releasePin() {
    teardownComposer()
    var el = NATIVE.el
    NATIVE.composerHome = null
    if (el) {
      try { el.removeAttribute(CHAT_WINDOW_ATTR) } catch (error) { /* 忽略 */ }
      try { el.removeAttribute(CHAT_WINDOW_SAVED_ATTR) } catch (error) { /* 忽略 */ }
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

  function nativeUnpin() {
    releasePin()
    return true
  }

  /*
   * 把已经开着的那扇窗挪到新矩形（互换用）。
   *
   * 一种坏掉的情况要在这里补上，否则「点互换只有工作台动、聊天小窗不出现」：
   * 节点被 React 换掉过（`NATIVE.el` 已不在文档里）—— 钉在一个脱离文档的节点上，谁也看不见。
   */
  function nativeMoveTo(rect) {
    if (!rect) return false
    /* 换过来时照抄的那个矩形来自另一个包，同样可能越界（dsh 窗口比对方记的小）。 */
    var target = clampToViewport(rect)
    var attached = !!NATIVE.el && (!document.contains || document.contains(NATIVE.el))
    if (!attached) return nativePin(target)
    if (sameRect(NATIVE.rect, target)) return true
    NATIVE.rect = { x: target.x, y: target.y, w: target.w, h: target.h }
    paintNative()
    nativeNotify()
    return true
  }

  function nativeOpen(rectOverride) {
    if (NATIVE.open) return true
    var el = WINDOW_KIT.conversationRoot()
    if (!el) return false
    /* 互换位置时由调用方指定落点（副窗现在那块地方），否则用记着的/默认的。
     * 两条路都过 clampToViewport：上次存的位置可能是大窗口时留下的，直接照搬会有一半在屏外。 */
    NATIVE.rect = clampToViewport((rectOverride && Number.isFinite(rectOverride.x) && Number.isFinite(rectOverride.w))
      ? { x: rectOverride.x, y: rectOverride.y, w: rectOverride.w, h: rectOverride.h }
      : (NATIVE.rect || readRect() || defaultRect()))
    /* 「开在这儿」也是一次移动：互换态下它就是这一对窗的落点，照样写进账本。 */
    rememberSwapSlot(NATIVE.rect)
    /* 会话原来占的那块地方：它一旦 position:fixed 就被摘出文档流，主区可能塌成 0，
     * 所以钉住之前先量一次（`homeRect()` 把它报出去，换回来时回得到原位）。 */
    NATIVE.home = mainAreaOf(el) || NATIVE.home
    NATIVE.open = true
    NATIVE.chrome = false
    NATIVE.alive = true
    /* 从浮标里放回来（或任何一次重新打开）：不再是「收着」的状态。 */
    NATIVE.stowed = false
    if (!nativePin()) { NATIVE.open = false; return false }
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
        /* 收着的时候**一次都不许钉回来**：收起的意思是「面板在流程里」，这时候再钉一下，
         * 屏幕上就会同时出现把手和被钉住的面板（用户：「我需要点击两只点点按钮才会收起来
         * 为什么两个触发按钮会被叠加起来呢」）。只记下节点，等展开时再钉。 */
        if (NATIVE.collapsed) {
          NATIVE.el = root
          NATIVE.saved = root.getAttribute('style') || ''
          return
        }
        if (root !== NATIVE.el) {
          NATIVE.el = root
          NATIVE.saved = root.getAttribute('style') || ''
          try { root.setAttribute(CHAT_WINDOW_SAVED_ATTR, NATIVE.saved) } catch (error) { /* 忽略 */ }
          NATIVE.surface = nativeSurfaceColor(root)
          NATIVE.rect = NATIVE.rect || defaultRect()
          ensureChatWindowStyle()
          try { root.setAttribute(CHAT_WINDOW_ATTR, '') } catch (error) { /* 忽略 */ }
          paintNative()
          settleComposerGeometry()
          nativeNotify()
          return
        }
        if (NATIVE.el.getAttribute('style') !== NATIVE.painted) paintNative()
      })
      NATIVE.observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] })
    }
    if (!NATIVE.watchingSize) {
      NATIVE.watchingSize = true
      NATIVE.onResize = function () { settleNativeRect() }
      window.addEventListener('resize', NATIVE.onResize)
    }
    /* 上次关掉的时候是收着的 → 这次开出来也先收着。
     * 用户原话：「这个状态下 不管我是否展开副窗口，我切换两次之后 都会变回展开状态」——
     * 收起 / 展开是用户的选择，翻主区、翻回来不该把它冲掉。 */
    if (NATIVE.rememberCollapsed) {
      NATIVE.rememberCollapsed = false
      nativeCollapse()
    }
    nativeNotify()
    return true
  }

  function nativeClose() {
    if (!NATIVE.open) return
    /*
     * 关掉小窗 = 只关这一扇，别的一下都不碰。
     *
     * 用户的原话：「比如我现在正在展示 ppt，子窗口是那个对话窗口，我需要关掉这个子窗口、
     * 完全呈现 ppt，难道不行吗？」—— 所以互换态下聊天区那页既不放回原位、也不关掉，
     * `layer` 还是 `main`，PPT 继续满屏。
     *
     * 以前这里走的是「结束互换」：`place(工作台, 原矩形)` 把它搬回小窗，用户看到小窗里
     * 立刻换成了工作台那页 —— 读起来像又互换了一次，而不是关掉了点的那扇窗。
     *
     * `SWAP_SUB` 故意留着：那一页还嵌在聊天区，它是「它是从哪来的」这条记忆 ——
     * 再从小窗打开会话、点浮标互换（`swap()`），还能把它放回原来的位置。
     */
    NATIVE.open = false
    NATIVE.chrome = false
    NATIVE.alive = true
    /* 关之前是不是收着的：下一次开出来要原样还给他（见 nativeOpen 末尾）。 */
    NATIVE.rememberCollapsed = !!NATIVE.collapsed
    NATIVE.collapsed = false
    if (NATIVE.hideTimer && typeof window.clearTimeout === 'function') {
      window.clearTimeout(NATIVE.hideTimer)
      NATIVE.hideTimer = 0
    }
    releasePin()
    NATIVE.surface = ''
    /*
     * 互换态下关掉的会话，是「收进右下角浮标」而不是凭空消失：
     * 聊天区那页还在满屏，会话在浮标面板里留一个入口，点一下就回到浮窗
     * （用户 m04110：「然后那个聊天窗口收到右下角那个 浮动图标里面不行?」）。
     */
    NATIVE.stowed = !!(SWAP_SUB && SWAP_SUB.id)
    if (NATIVE.observer) { NATIVE.observer.disconnect(); NATIVE.watching = false }
    if (NATIVE.watchingSize) {
      window.removeEventListener('resize', NATIVE.onResize)
      NATIVE.watchingSize = false
      NATIVE.onResize = null
    }

    nativeNotify()
  }

  /*
   * 收起 / 展开：会话浮窗也认这一下。
   *
   * 用户的原话（对工作台那扇窗说的）：「这个图标有两个作用 拖动的时候能够拖动窗口，但是单击的话
   * 就会让这个副窗口 收起来，就只显示这个点点图标，再点一下这个点点图标这个窗口又会出现」。
   * 对会话这扇的要求是「属性也差不多」—— 所以两扇窗走**同一枚** `WINDOW_KIT.StowedPill`，
   * 手势也同一条：原地单击 = 展开 / 收起，拖出去 = 这扇窗换个地方（几何记进 `NATIVE.rect`）。
   *
   * 收起时面板要**放开**（`nativeUnpin`）：它现在是 `position:fixed` 钉在浮窗矩形上的，
   * 不放开的话「收起」只是把外壳藏了、会话还在原地占着那块屏幕，等于没收起。
   * 放开之后会话回到聊天区的正常布局里（PPT 满屏时它被盖住，看不见 —— 正好）。
   */
  function nativeCollapse() {
    if (!NATIVE.open || NATIVE.collapsed) return false
    NATIVE.collapsed = true
    nativeUnpin()
    nativeNotify()
    return true
  }

  function nativeExpand() {
    if (!NATIVE.open || !NATIVE.collapsed) return false
    NATIVE.collapsed = false
    if (!nativePin(NATIVE.rect)) {
      NATIVE.collapsed = true
      nativeNotify()
      return false
    }
    nativeNotify()
    return true
  }

  /*
   * dsh 窗口变了就重画一次：dsh 窗口一缩，还停在原处的窗就有半块在屏幕外。
   *
   * 只重画，不改 `NATIVE.rect` —— 那个是用户最后摆的位置，窗口拉回去时它得原样还回来。
   */
  function settleNativeRect() {
    if (!NATIVE.open) return
    if (!NATIVE.rect) return
    paintNative()
    nativeNotify()
  }

  function nativeToggle() {
    if (NATIVE.open) nativeClose()
    else nativeOpen()
  }

  /*
   * 聊天区 ↔ 浮窗互换位置（用户要的那个按钮，就这一个功能）：
   *   聊天区 = 里面那份会话面板；浮窗 = 工作台（ppt-suite 之类）那扇窗。
   *   互换 = 两扇窗**交换矩形**：会话钉到浮窗现在的位置，浮窗挪进聊天区；
   *   再按一次，两边各自回到原来的矩形。
   *
   * 关键：工作台那扇窗**不重开**。它就是同一扇窗、同一个 iframe 挪个地方
   * （portal-hud 的 `place()`）。以前走的是「关掉这扇窗，再把这一页铺到主区」：
   * 主区会多出一条「主窗 / 刷新 / ⇄ 互换」工具条，iframe 还要重新加载 ——
   * 那看起来是「换了一页」，不是「这扇窗挪过去了」。那块画布连同它的状态整个删掉了
   * （用户原话：「不是说这个中间态窗口已经删除了吗 怎么又出现了」）。
   */
  /* 换过去的那扇窗：只记 id，矩形一个字节都不记。
   * 「它原来在哪儿」就是账本里那条记录本身（`from` 还额外记着铺满之前的位置），
   * 再抄一份快照出来就又长出第二个真源 —— 会话被拖过之后两边就会各说各话。 */
  var SWAP_SUB = null

  function sameRect(a, b) {
    return !!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
  }

  function rectOf(rect) {
    return rect ? { x: rect.x, y: rect.y, w: rect.w, h: rect.h } : null
  }

  /* 互换：两扇窗交换矩形，按两次回到原样。
   *
   * 只动两个对象：会话面板（`NATIVE`）与账本里那扇表面窗（`store` / `placePanel`）。
   * 两半都在本文件里，所以这里直接调函数 —— 以前隔着 `window.__CAPYCLAW_PORTAL_HUD__`
   * 和 `window.__CAPYCLAW_SURFACE_UI__` 两个全局互相喊话，谁先装载、谁失忆都要各写一遍兜底。
   */
  function swapCarriers() {
    var sub = currentSurfaceWindow()

    if (NATIVE.open && SWAP_SUB) {
      /* 换回来：工作台窗落到「会话此刻」那块矩形上，再把会话放回聊天区。
       * 会话在互换态被拖过的话，那块矩形已经由 `rememberSwapSlot` 写进账本了，
       * 所以这里读账本 —— 那扇窗自己的记录就是唯一真源。 */
      var back = SWAP_SUB.id ? store.get().panels[SWAP_SUB.id] : null
      if (back) {
        /* 回到普通窗口层：它不再嵌在聊天区，也就重新是一扇浮窗。 */
        placePanel(String(SWAP_SUB.id), rectOf(back), { layer: 'normal' })
      }
      SWAP_SUB = null
      nativeClose()
      return true
    }

    /*
     * 失忆的互换：那一页还嵌在聊天区（`layer: 'main'`），可 `SWAP_SUB` 没了 ——
     * 页面重载、热更、或账本被别处直接改过都会这样。这时**必须当成「换回来」**：
     * 当成「换过去」就会把同一个矩形、同一个 layer 再钉一遍，屏幕上一动不动，
     * 而调用方（右下角那颗浮标）收到一个 true —— 用户的原话是「为什么在这个形态下
     * 我这个按钮直接失效了」。
     *
     * 认身份不用内存，用账本里那扇窗的 `layer`。
     */
    if (sub && sub.layer === 'main') {
      /* 会话还钉在屏上：它在哪儿，那扇窗就该回哪儿（账本里这会儿没有这条真源，
       * 因为 `SWAP_SUB` 已经丢了）。会话也没了，才退回「铺满之前 / 记着的矩形」。 */
      var backRect = (NATIVE.open ? clampToViewport(NATIVE.rect) : null) || rectOf(sub.rect) || rectOf(sub.from)
      if (backRect) placePanel(String(sub.id), backRect, { layer: 'normal' })
      SWAP_SUB = null
      nativeClose()
      return true
    }

    /* 换过去：会话钉到浮窗那块矩形上，工作台那一页**嵌进聊天区**。
     * 注意：会话已经在浮窗里（浮标面板的「浮窗」）但**不是**这次互换造成的，也要走这里 ——
     * 互换的定义是「两扇窗换位置」，谁先浮起来都算。 */
    var target = sub && rectOf(sub.rect)
    if (!target || !sub.id) return false
    if (!nativeOpen(target)) return false
    /* 已经开着的一扇窗（可能在别处、也可能节点被换过）也要摆到这块矩形上。 */
    if (!nativeMoveTo(target)) return false
    /* 只做标记：`layer: 'main'` 让窗口层把这一页**挂进主区容器**（真嵌入）。
     * 具体挂在哪、多大，由主区自己决定 —— 布局、裁剪、层叠都归它，所以这里不用量矩形，
     * 也不需要在窗口缩放时跟着重铺。矩形只作为「换回来时回哪儿」记着。 */
    placePanel(String(sub.id), target, { layer: 'main' })
    SWAP_SUB = { id: String(sub.id) }
    return true
  }

  /*
   * 互换期间会话被拖动 / 缩放：当场写进账本里那扇窗。
   *
   * 窗口位置只有一个真源（账本），会话这一半不另存快照 —— 不管谁被拖，
   * 换回来时另一扇读到的都是这同一条记录。
   */
  function rememberSwapSlot(rect) {
    if (!SWAP_SUB || !SWAP_SUB.id || !rect) return
    var state = store.get()
    if (!state.panels[SWAP_SUB.id]) return
    store.set(patchPanel(state, SWAP_SUB.id, { x: rect.x, y: rect.y, w: rect.w, h: rect.h }))
  }

  function setRect(next) {
    /* 提交前再夹一次：拖动路径已经夹过，这里兜住「别处直接调 setRect」的入口。 */
    var fitted = clampToViewport(next) || next
    NATIVE.rect = fitted
    rememberSwapSlot(fitted)
    try { window.localStorage.setItem(NATIVE_KEY, JSON.stringify(fitted)) } catch (error) { /* 忽略 */ }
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
    /* 会话视图被卸掉了（点了侧栏的「插件」「自动化任务」）：浮窗里已经没内容可显示，
     * 硬留着就是一块空壳压在插件页上。跟着会话一起消失，回到会话时再出来。 */
    if (NATIVE.alive === false) return null
    /* 画的是「夹进视口」那份；记着的那份不动 —— 窗口拉回原尺寸时它才回得到原位。 */
    var rect = nativePaintRect()

    /* 收起来了：窗壳、iframe、内容都不画，只剩那枚 `⠿` 把手（落在窗口原来的左上角）。 */
    if (NATIVE.collapsed) {
      var Pill = WINDOW_KIT.StowedPill
      if (!Pill) return null
      var at = WINDOW_KIT.fitRect(NATIVE.rect, viewportArea()) || NATIVE.rect
      return e(Pill, {
        id: 'native-chat',
        box: Object.assign({}, NATIVE.rect, at),
        z: WINDOW_KIT.Z.nativeFrame,
        onFocus: function () { NATIVE.chrome = true; nativeNotify() },
        onExpand: nativeExpand,
        onCommit: setRect
      })
    }

    /* 窗口本身就是 dsh 那份会话面板；拖动/缩放/互换/关闭全部由统一外壳提供，
     * 胶囊上的按钮也来自同一份 WINDOW_KIT.actions —— 和窗口层那扇窗一个字都不差。
     * 胶囊本身就常驻（见 WindowFrame），这里不用再传「钉住」。 */
    var Frame = WindowFrame
    return e(Frame, {
      variant: 'native',
      rect: rect,
      title: '会话',
      background: NATIVE.surface,
      surfaceColor: NATIVE.surface,
      z: WINDOW_KIT.Z.nativeFrame,
      /* 只有右下角一枚手柄；算式还是 kit 那份（八向里的 se）。 */
      resizeRect: function (start, dx, dy) {
        return WINDOW_KIT.resizeRect(start, 'se', dx, dy, viewportArea())
      },
      /* 拖动期间谁都不动：外壳只画一个虚框，松手才把面板挪过去（会话 DOM 一次不重排）。 */
      onCommit: setRect,
      /* 原地单击那枚 ⠿ = 收起成把手；拖 = 挪窗。和工作台那扇窗同一条手势。 */
      onChromeClick: nativeCollapse,
      /* 不传 onSwap / onClose：胶囊上现在只有那枚 ⠿（用户：「互换和关闭的X 按钮都删了
       * 只保留点点按钮 并且 这个点点按钮的作用两边都是一样的」）。互换仍可从这里走 ——
       * `__CAPYCLAW_NATIVE_CHAT__.swap()` / 右下角浮标；关闭同理只在 API 上。 */
    })
  }

  /* 窗口外壳（描边 / 胶囊 / 拖动 / 缩放 / 关闭）就是上面那份 `WindowFrame`：
   * 工作台那扇窗和会话这扇窗画的是同一个组件，不再有两套外壳。 */

  function NativePortal() {
    var host = React.useState(0)
    host[1]
    if (!ReactDOM || typeof ReactDOM.createPortal !== 'function') return e(NativeLayer, null)
    return ReactDOM.createPortal(e(NativeLayer, null), document.body)
  }

  /* 会话浮窗对外的入口：内容与键名跟以前 `__CAPYCLAW_NATIVE_CHAT__` 一字不差，
   * 只是现在定义在本文件里 —— 浮标本来就在同一份代码里，不用再隔着 window 找。 */
  var nativeChat = {
    open: nativeOpen,
    close: nativeClose,
    toggle: nativeToggle,
    isOpen: function () { return NATIVE.open },
    /* 收起 / 展开（那枚 ⠿ 的单击动作）：其它入口（快捷键、控制台）也走这里。 */
    collapse: nativeCollapse,
    expand: nativeExpand,
    collapsed: function () { return NATIVE.collapsed === true },
    swap: swapCarriers,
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
        collapsed: NATIVE.collapsed === true,
        pinned: !!(NATIVE.el && (!document.contains || document.contains(NATIVE.el))),
        home: NATIVE.home,
        box: paneBox ? { x: Math.round(paneBox.left), y: Math.round(paneBox.top), w: Math.round(paneBox.width), h: Math.round(paneBox.height) } : null,
        seatBox: seatBox ? { x: Math.round(seatBox.left), y: Math.round(seatBox.top), w: Math.round(seatBox.width), h: Math.round(seatBox.height) } : null,
        seatPosition: seat && seat.style ? seat.style.position : null,
        rule: rule ? rule.textContent : null
      }
    },
    /* 报出去的是「屏幕上现在这个矩形」（夹过视口的），对面包照它摆另一扇窗才不会又摆到屏外。 */
    rect: function () {
      var now = nativePaintRect()
      return now ? { x: now.x, y: now.y, w: now.w, h: now.h } : null
    },
    /* 会话被钉走之前占的那块地方（换回来时用它回原位）。 */
    homeRect: function () { return NATIVE.home || null },
    /* 浮窗现在是不是真的画在屏幕上：会话视图被卸掉（点「插件」）时它是 false，
     * 换回会话时又会自己好起来。别的入口拿它判断「该不该把它一起藏掉」。 */
    visible: function () { return NATIVE.open && NATIVE.alive !== false && !!NATIVE.rect },
    /* 会话被收进右下角浮标里了没有：互换态下关掉小窗就是这种状态 ——
     * 聊天区那页继续满屏，会话只剩浮标面板里的一个入口。 */
    stowed: function () { return NATIVE.stowed === true && !NATIVE.open },
    /* 从浮标里放回浮窗：回到上次摆的那个矩形（夹过视口），并通知所有看客。 */
    restore: function () {
      if (NATIVE.open) return true
      var opened = nativeOpen()
      NATIVE.stowed = false
      nativeNotify()
      return opened
    }
  }


  module.exports = {
    name: 'portal-hud',
    inject: ['slots'],
    apply: function (ctx) {
      /* 已经删掉的那个「主区画布」留下的账本键：读都没人读了，直接清掉，别再让它冒出来。 */
      try { window.localStorage.removeItem('capyclaw.surface.main.v2') } catch (error) { /* 忽略 */ }
      /* 上一次装载可能留下了「钉子」（模块状态会重置、DOM 不会）：先收拾掉。 */
      try { healStalePin() } catch (error) { /* 收拾不了也不能拖垮 boot */ }
      /* 浮标（order 90）+ 窗口层（order 91）+ 会话浮窗（order 93）都挂整帧浮层，
       * 窗口层与会话浮窗自己 portal 到 body。 */
      function HudWithContext() { return e(Hud, { ctx: ctx }) }
      /* 挂载样板只有一份：`WINDOW_KIT.mountOverlay`（等声明方把 shell.overlay 的
       * children 表注册出来再登记，失败只缺席这块浮层、不把整页 web boot 带崩）。 */
      WINDOW_KIT.mountOverlay(ctx, SLOT, [
        { spec: { name: SLOT, id: 'capyclaw-portal-hud', order: 90 }, render: HudWithContext },
        { spec: { name: SLOT, id: 'capyclaw-portal-windows', order: 91 }, render: PortalWindows },
        { spec: { name: SLOT, id: 'capyclaw-portal-native', order: 93 }, render: NativePortal },
      ])
      /* 给同一页里的其它插件（快捷键、控制台、探针）的入口。窗口外壳与几何、会话浮窗、
       * 表面目录都在本文件里，这里只是把它们挂出去 —— 没有第二个实现可以拿来对照。 */
      window.__CAPYCLAW_WINDOW_FRAME__ = WindowFrame
      window.__CAPYCLAW_WINDOW_KIT__ = WINDOW_KIT
      window.__CAPYCLAW_NATIVE_CHAT__ = nativeChat
      window.__CAPYCLAW_SURFACE_UI__ = {
        /* 目录就是浮标轮询回来的那一份（`GET /__portal_hud__/state` 的 surfaces），
         * 不再单独 fetch 另一个前缀下的同名清单。 */
        catalog: function () { return Promise.resolve(knownSurfaces.slice()) },
        swap: swapCarriers,
      }
      window.__CAPYCLAW_PORTAL_HUD__ = {
        open: function (surfaceLike) { return openSurfaceWindow(surfaceLike) },
        close: function (id) { if (id) removePanel(id) },
        /* 把开着的窗挪到别处（互换用）：同一扇窗换矩形，不重开、不重载。 */
        place: function (id, rect, flags) { return id ? placePanel(String(id), rect, flags) : null },
        list: function () { return store.get().order.slice() },
        current: function () { return currentSurfaceWindow() },
        /* 两种形态之间翻一次：窗口 ⇄ 主区。没有第三态。 */
        swap: function (one) {
          var target = one || currentSurfaceWindow()
          return target ? toggleSurfaceMain(String(target.id)) : null
        },
      }
    },
    __internals: {
      W: W,
      /* 窗口外壳与几何：工作台窗与会话窗共用这一份，测试直接断言「是同一个」。 */
      WINDOW_KIT: WINDOW_KIT,
      WindowFrame: WindowFrame,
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
      /* 窗口键 ↔ 表面 id（`ppt-workbench` ↔ `workbench:ppt`）：互换两个方向都靠它。 */
      surfaceSheetId: surfaceSheetId,
      surfaceWindowKey: surfaceWindowKey,
      surfaceWindowUrl: surfaceWindowUrl,
      /* 测试里灌一份 /state 的表面行，等价于轮询回来过一次。 */
      rememberSurfaces: function (rows) { knownSurfaces = Array.isArray(rows) ? rows : [] },
      /* 「会话还在屏幕上吗」：嵌进主区的那一页靠它决定显示还是藏起来。 */
      conversationShown: conversationShown,
      retargetSurfaces: retargetSurfaces,
      stateView: stateView,
      /* 面板的分组规则是纯函数（工作台一组 + 每个会话的产物一组），单测直接断言。 */
      panelGroups: panelGroups,
      /* 「默认就是浮窗」挑的那一页：只认工作台，没有就 null（不自己弹产物窗）。 */
      defaultSurfaceRow: defaultSurfaceRow,
      /* 「装载后这一下要不要自己摆窗」的判定：{ done, pick }。 */
      autoOpenPlan: autoOpenPlan,
      /* 收起 / 展开：只改 `stowed` 一个字段。收着的时候浮层只画那枚 `⠿`（StowedPill）。 */
      setStowed: setStowed,
      StowedPill: StowedPill,
      viewport: viewport,
      fitRect: fitRect,
      /* 渲染用的矩形：把记着的矩形夹进当前视口（不改状态，单测直接断言）。 */
      paintedRect: paintedRect,
      finiteRect: finiteRect,
      initialRect: initialRect,
      moveRect: moveRect,
      resizeRect: resizeRect,
      readStored: readStored,
      store: store,
      /* 开窗的状态迁移（几何继承 + 表面合窗 + order 提顶），单测直接调它。 */
      openPanel: openPanelWith,
      /* 互换用：把开着的窗挪到另一个矩形（不重开、不重载）。 */
      placePanel: placePanel,
      /* 两种形态之间翻一次（窗口 ⇄ 主区），以及「最上面那扇表面窗」的描述。 */
      toggleSurfaceMain: toggleSurfaceMain,
      currentSurfaceWindow: currentSurfaceWindow,
      openSurfaceWindow: openSurfaceWindow,
      /* 窗口层本体（不含 portal 外壳）：SSR 里 portal 不渲染，测试直接渲染这一层。 */
      WindowsLayer: WindowsLayer,
      PortalLayer: PortalLayer,
      portalsToBody: !!(ReactDOM && typeof ReactDOM.createPortal === 'function'),
      /* ── 会话浮窗：钉住真实会话面板 ── */
      NATIVE: NATIVE,
      nativeChat: nativeChat,
      nativeOpen: nativeOpen,
      nativeClose: nativeClose,
      nativeCollapse: nativeCollapse,
      nativeExpand: nativeExpand,
      nativePin: nativePin,
      nativeMoveTo: nativeMoveTo,
      nativeToggle: nativeToggle,
      healStalePin: healStalePin,
      swapCarriers: swapCarriers,
      /* 拖完 / 缩完提交矩形的那一步（NativeLayer 的 `onCommit`）：互换态下它写账本。 */
      setRect: setRect,
      NativeLayer: NativeLayer,
      NativePortal: NativePortal,
    },
  }

  return module.exports
}})
