/*
 * @capyclaw/window-kit —— 窗口几何与 dsh DOM 探针的**唯一底座**。
 *
 * 这是一个纯客户端模块包（无宿主路由、无模型面）：factory 只返回一份 WINDOW_KIT
 * 对象，本身不产生任何副作用（不发全局、不碰 DOM）。两个功能包
 * （@capyclaw/portal-hud 主区页面、@capyclaw/chat-slot 会话副窗）各自在
 * package.json 里声明 `dsh.client.external: ["@capyclaw/window-kit"]`，factory 里
 * `require('@capyclaw/window-kit')` 拿到的就是这同一份（模块系统记忆化，单一真源）。
 * 两功能包彼此不 require —— 它们之间只走 window CustomEvent 契约。
 *
 * 为什么单独成包：0.2.0 之前这套算式在两个包里各写一份，靠 window 全局握手对齐，
 * 「谁先装载 / 探不到对方全局就罢工」+ 多重实现漂移（用户原话「说明存在多重实现」）。
 * 现在算式只有这里一份，装载序由模块系统的 composition 保证（provider 先于 consumer），
 * 不再有运行时探测分支。
 *
 * 本文件是单文件自包含 module node（不拆相对 chunk）：它是叶子，不 require 任何消费者。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/window-kit',
  factory: function (require) {
    var module = { exports: {} }

    /* ── 会话面板锚点（0.3 起「页签」与「正文」分居两棵子树）──────────────────
     * 目标节点 =「标题 + 页签 + 正文 + 输入框 + 统计」那一整块面板根
     * （0.3 里就是 ConversationMainPanel 的 `div.root[data-phase]`）。
     *
     * 0.3 的 DOM 事实（@deepseek-ai/dsh-client-ui-conversation）：
     *   div.root[data-phase]
     *     ├─ header[data-window-drag] → … → div.viewTabs[data-conversation-tabs]
     *     └─ div.body[data-conversation-content][data-conversation-session]
     * 两者**最近的共同祖先**才是面板根；`[data-conversation-content]` 的父节点可能只是
     * 一层 `display:contents` 包装（量出来恒 0×0）——旧判据「content 的父节点」正是死在这里。
     *
     * 候选顺序（先命中先赢；同级取面积最大；每级都判 display/visibility + 非零面积）：
     *   ① 页签与正文的最近共同祖先      ② 正文的父节点
     *   ③ 正文往上第一个可见且 ≥120×80 的祖先
     *   ④ 含会话记号的 [data-global-panel]  ⑤ 含会话记号的 [class*="_mainPanel"]
     * 都不到阈值时 node 返回 null，但每一级的实测尺寸都留在 tried 里，红条文案直接用。
     */
    var CONVERSATION_CONTENT = '[data-conversation-content]'
    var CONVERSATION_TABS = '[data-conversation-tabs]'
    var CONVERSATION_MARKERS = '[data-conversation-content],[data-conversation-tabs],[data-conversation-session]'
    var CONVERSATION_SHELL_MARKERS = '[data-conversation-tabs],[data-conversation-session]'
    var CONVERSATION_MIN_WIDTH = 120
    var CONVERSATION_MIN_HEIGHT = 80
    /* 页签若在这么远的上方才算「不属于这块面板」（例如被搬去标题栏），
     * 此时不以它定共同祖先，改走「正文最近的可见大面板」，免得把整个应用外壳当面板。 */
    var CONVERSATION_TABS_MAX_DEPTH = 8
    var CONVERSATION_WALK_MAX_DEPTH = 40

    function kitQueryAll(selector) {
      try {
        if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') {
          return Array.prototype.slice.call(document.querySelectorAll(selector))
        }
      } catch (error) { /* 选择器不被接受时当作没有 */ }
      return []
    }

    /*
     * 量一个节点：宽度/高度 + 是否真的**看得见**。
     * 非有限数（脱挂 / 半残）、display:none、visibility:hidden、零面积一律不算看得见；
     * display:contents 的包装层也会量出 0×0，因此继续往上爬到真正的面板根。
     */
    function kitMeasure(node) {
      if (!node || typeof node.getBoundingClientRect !== 'function') return null
      var box = null
      try { box = node.getBoundingClientRect() } catch (error) { return null }
      if (!box || typeof box.width !== 'number' || typeof box.height !== 'number') return null
      if (!isFinite(box.width) || !isFinite(box.height)) return null
      var display = ''
      var visibility = ''
      try {
        if (typeof getComputedStyle === 'function') {
          var style = getComputedStyle(node)
          if (style) { display = style.display || ''; visibility = style.visibility || '' }
        }
      } catch (error) { /* 量尺寸成功、样式算不出来：按尺寸判 */ }
      var styleHidden = display === 'none' || visibility === 'hidden' || visibility === 'collapse'
      return {
        width: box.width,
        height: box.height,
        display: display,
        visibility: visibility,
        visible: !styleHidden && box.width > 0 && box.height > 0
      }
    }

    function kitIsPageRoot(node) {
      if (!node) return true
      try {
        if (typeof document !== 'undefined' && document) {
          if (document.body && node === document.body) return true
          if (document.documentElement && node === document.documentElement) return true
        }
      } catch (error) { /* 忽略 */ }
      return false
    }

    /* 节点子树里有没有**看得见**的页签（页签被 display:none 藏起来不算面板证据）。 */
    function kitHasVisibleTabs(node) {
      if (!node || typeof node.querySelectorAll !== 'function') return false
      var tabs = []
      try { tabs = Array.prototype.slice.call(node.querySelectorAll(CONVERSATION_TABS)) } catch (error) { tabs = [] }
      for (var index = 0; index < tabs.length; index += 1) {
        var size = kitMeasure(tabs[index])
        if (size && size.visible) return true
      }
      return false
    }

    /* ① 正文与页签的最近共同祖先（从正文往上找，第一个子树里有可见页签的祖先）。 */
    function kitConversationLca(content) {
      var node = content && content.parentElement ? content.parentElement : null
      var depth = 0
      while (node && depth < CONVERSATION_TABS_MAX_DEPTH && !kitIsPageRoot(node)) {
        if (kitHasVisibleTabs(node)) return node
        node = node.parentElement
        depth += 1
      }
      return null
    }

    /* ④/⑤ 的候选：容器本身要含会话记号，否则全局插件页也会被当成会话面板。 */
    function kitContainersWithConversation(selector) {
      var list = kitQueryAll(selector)
      var out = []
      for (var index = 0; index < list.length; index += 1) {
        var node = list[index]
        var has = false
        try { has = typeof node.querySelector === 'function' && !!node.querySelector(CONVERSATION_MARKERS) } catch (error) { has = false }
        if (has) out.push(node)
      }
      return out
    }

    /*
     * 在一个候选级别里挑「面积最大且过阈值」的那个；每个节点只记账一次（跨级也去重）。
     * `tried` 是给用户看的诊断：哪一级、量到多大、为什么不算。
     */
    function kitPickAnchor(level, nodes, tried, seen) {
      var best = null
      for (var index = 0; index < nodes.length; index += 1) {
        var node = nodes[index]
        if (!node || seen.indexOf(node) >= 0) continue
        var size = kitMeasure(node)
        seen.push(node)
        var ok = !!(size && size.visible && size.width >= CONVERSATION_MIN_WIDTH && size.height >= CONVERSATION_MIN_HEIGHT)
        tried.push({
          level: level,
          width: size ? Math.round(size.width) : 0,
          height: size ? Math.round(size.height) : 0,
          display: size ? size.display : '',
          ok: ok
        })
        if (!ok) continue
        var area = size.width * size.height
        if (!best || area > best.area) best = { node: node, level: level, size: size, area: area }
      }
      return best
    }

    function kitAnchorSizeText(entry) {
      if (!entry) return '无尺寸'
      var text = entry.width + '×' + entry.height
      /* display:contents 的包装层永远量出 0×0，把原因写出来，截图一眼就知道卡在哪。 */
      if (entry.display === 'contents') text += '(contents)'
      return text
    }

    function kitAnchorSummary(tried) {
      var biggest = null
      for (var index = 0; index < tried.length; index += 1) {
        var entry = tried[index]
        if (!biggest || entry.width * entry.height > biggest.width * biggest.height) biggest = entry
      }
      return '候选 ' + kitAnchorSizeText(biggest) + ' / ' + tried.length + ' 个'
    }

    var WINDOW_KIT = {
      GUTTER: 12,
      MIN_WIDTH: 360,
      MIN_HEIGHT: 260,
      DEFAULT_WIDTH: 560,
      DEFAULT_HEIGHT: 420,
      /* 新窗层叠落位时每一层错开的距离。 */
      CASCADE: 24,
      /* 浮层底座的层号（浮层按钮 = zBase + 400，派生见下方 Z.overlayButton）。 */
      zBase: 1200,
      /* 万一宿主没发布顶栏高度，也不能把 dsh 自己的标题栏盖死。 */
      FALLBACK_CLEARANCE_WINDOWS: 32,
      FALLBACK_CLEARANCE_DARWIN: 48,
      /*
       * 一个契约：数值大小就是层次，改这里等于改全局的「谁盖谁」。
       * 会话副窗那两层（面板 + 壳）；浮层按钮（chat-dock 召回按钮）在 Z.overlayButton，
       * 由 zBase 派生（见下）。主区页面不画在浮层里，而是真的挂进主区容器
       * （见 portal-hud 的 EmbeddedPanel），所以没有它的层号。
       */
      Z: { nativePanel: 1151, nativeFrame: 1152 },

      /*
       * 浮窗不许跑到 dsh 窗口外面：整块矩形收进视口，尺寸大过视口就先缩，再夹位置。
       *
       * **全工程只有这一份。** 主区页面（portal-hud 的 fitRect）与会话副窗
       * （chat-dock 的 clampToViewport）调的都是它，差别只有 `area.top`：
       * 会话副窗贴视口顶，主区那扇要让出 dsh 顶栏。其余规则一个字都不差。
       */
      fitRect: function (rect, area, options) {
        var opts = options || {}
        /* 防御性取数：任何非有限数（NaN / Infinity / undefined / 字符串）都退回安全默认，
         * 绝不让一个坏字段把整块矩形染成 NaN（半残几何曾从账本 / 测量渗进来）。
         * 合法数值原样透传 —— 既有精确输出一个像素都不变。 */
        var num = function (v, fallback) { return typeof v === 'number' && isFinite(v) ? v : fallback }
        rect = rect || {}
        area = area || {}
        var gutter = num(opts.gutter, WINDOW_KIT.GUTTER)
        var top = num(area.top, gutter)
        var areaWidth = num(area.width, WINDOW_KIT.DEFAULT_WIDTH + gutter * 2)
        var areaHeight = num(area.height, WINDOW_KIT.DEFAULT_HEIGHT + top + gutter)
        var areaW = Math.max(1, areaWidth - gutter * 2)
        var areaH = Math.max(1, areaHeight - top - gutter)
        var minW = Math.max(1, Math.min(num(opts.minWidth, WINDOW_KIT.MIN_WIDTH), areaW))
        var minH = Math.max(1, Math.min(num(opts.minHeight, WINDOW_KIT.MIN_HEIGHT), areaH))
        var w = Math.round(Math.min(Math.max(num(rect.w, WINDOW_KIT.DEFAULT_WIDTH), minW), areaW))
        var h = Math.round(Math.min(Math.max(num(rect.h, WINDOW_KIT.DEFAULT_HEIGHT), minH), areaH))
        return {
          x: Math.round(Math.min(Math.max(num(rect.x, gutter), gutter), Math.max(gutter, areaWidth - gutter - w))),
          y: Math.round(Math.min(Math.max(num(rect.y, top), top), Math.max(top, areaHeight - gutter - h))),
          w: w,
          h: h
        }
      },

      /*
       * 窗口画在哪儿：只有这一条规则 —— 账本里的矩形就是画面上的矩形。
       * `live` 参数保留签名（恒传 null）：单形态定稿后没有任何会拖的窗，几何不再有第二份。
       */
      frameLayout: function (box, live) {
        var base = live || box
        return { x: base.x, y: base.y, w: base.w, h: base.h }
      },

      /*
       * 从一堆同标记的节点里挑「看得见、占地方最大的那个」。
       * 同一枚标记在页面上可能不止一份（切会话后旧面板没立刻卸载、预渲染那份也在 DOM 里），
       * 判据只有这一份，两个功能包不会算出两种答案。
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
          var node = null
          try { node = map ? map(list[index]) : list[index] } catch (error) { node = null }
          if (!node) continue
          var box = null
          try { box = node.getBoundingClientRect() } catch (error) { box = null }
          /* 非有限尺寸（脱挂 / 半残节点量出 NaN、Infinity）一律不算「看得见」，
           * 否则 NaN 面积会骗过大小比较、Infinity 会永远压过真面板。 */
          if (!box || !isFinite(box.width) || !isFinite(box.height) || box.width < minWidth || box.height < minHeight) continue
          var area = box.width * box.height
          if (!best || area > best.area) best = { node: node, box: box, area: area }
        }
        return best
      },

      /* 主区容器（可能有多份，取看得见的那份）：把一页真正嵌进聊天区要靠它。 */
      mainPanel: function () {
        var hit = WINDOW_KIT.largestVisible('[class*="_mainPanel"]', 160, 120)
        return hit ? hit.node : null
      },

      /*
       * 左侧栏列（工作区 / 会话列表 + 底部「...更多」行那一整条）。
       * 会话副窗的停泊几何以它为真源：输入框钉底行正上方、副窗钉输入框正上方，同享侧栏宽。
       * 锚点是底行 `_footArea`（哈希无关，与 _mainPanel 同一约定），列 = 它的父节点。
       * 折叠成窄轨（宽 < 120）或底行被藏（高 0）时算「不在」：调用方把副窗藏起、
       * 还原列表预留空间，展开后再显现。返回 { el, foot, rect, footRect }。
       */
      sidebarPanel: function () {
        var foot = null
        try { foot = document.querySelector('[class*="_footArea"]') } catch (error) { foot = null }
        if (!foot || typeof foot.getBoundingClientRect !== 'function') return null
        var col = foot.parentElement
        if (!col || typeof col.getBoundingClientRect !== 'function') return null
        try {
          var r = col.getBoundingClientRect()
          var fr = foot.getBoundingClientRect()
          if (!r || !fr || !isFinite(r.width) || !isFinite(r.height) ||
            !isFinite(fr.width) || !isFinite(fr.height) ||
            r.width < 120 || r.height < 160) return null
          /* 底行真正被藏（display:none / 脱挂 → 宽高全 0）才算「侧栏不在」。
           * 注意区分「空但还在」（高 0 宽 > 0：席位被区域映射搬走、或本就没有底部注册）——
           * 那种情况侧栏仍在，副窗应贴列底显示，不能误判 lost。 */
          if (fr.width <= 0 && fr.height <= 0) return null
          /* 底行可能被「区域映射」类插件（caption-map）整行 fixed 搬去顶栏，或退化成
           * 逐席位搬走后塌成高 0。这两种情况下底行不再代表「列的底边」，若仍拿它的
           * getBoundingClientRect 当底锚，副窗/输入框/列表预留会全部算错（顶到 0、
           * 高度夹到下限、底部留空、列表不让位）。所以底锚改以「列的底边」为真源：
           * 底行还在流里就用它顶边，被搬走（fixed/absolute）或量不到就用列底。 */
          var pos = ''
          try { pos = getComputedStyle(foot).position } catch (e) { pos = '' }
          var inFlow = pos !== 'fixed' && pos !== 'absolute'
          var anchorTop = inFlow ? fr.top : r.bottom
          var anchorH = inFlow ? fr.height : 0
          if (!isFinite(anchorTop) || anchorTop < r.top - 1 || anchorTop > r.bottom + 1) anchorTop = r.bottom
          var footRect = {
            top: anchorTop, bottom: anchorTop + anchorH, height: anchorH,
            width: fr.width > 0 ? fr.width : r.width, left: r.left, right: r.right
          }
          return { el: col, foot: foot, rect: r, footRect: footRect, footRelocated: !inFlow }
        } catch (error) { return null }
      },

      /* 侧栏纵向滚动视口（导航 + 会话列表一起滚的那层）：副窗占住底部时给它加
       * padding-bottom 预留空间，列表末项才滚得到副窗上方。优先稳定 data 记号。 */
      sidebarScroller: function (col) {
        if (!col || typeof col.querySelector !== 'function') return null
        try {
          return col.querySelector('[data-sidebar-scrollport]') || col.querySelector('[class*="_scrollArea"]') || null
        } catch (error) { return null }
      },

      /*
       * 会话面板锚点：返回 { node, level, box, shell, tried, summary }，绝不抛错。
       * `node` 为 null = 这一拍没有能停靠的面板；`tried`/`summary` 说明卡在哪一级（红条用）。
       * `shell` 只在**没有正文**但还留着页签/会话记号时给出（hero / 首屏渲染中）：
       * 调用方据此「继续等」而不是 12 拍报死。
       */
      conversationAnchor: function () {
        var tried = []
        var seen = []
        var contents = kitQueryAll(CONVERSATION_CONTENT)
        var best = null
        var index

        /* ① 页签与正文的最近共同祖先：多份正文时取面积最大的一份。 */
        for (index = 0; index < contents.length; index += 1) {
          var lca = kitConversationLca(contents[index])
          if (!lca) continue
          var lcaHit = kitPickAnchor('tabs+content', [lca], tried, seen)
          if (lcaHit && (!best || lcaHit.area > best.area)) best = lcaHit
        }

        /* ② 正文的父节点（0.2 的形态；0.3 里可能是 display:contents 包装，会落到 ③）。 */
        if (!best && contents.length) {
          var parents = []
          for (index = 0; index < contents.length; index += 1) {
            if (contents[index].parentElement) parents.push(contents[index].parentElement)
          }
          best = kitPickAnchor('parent', parents, tried, seen)
        }

        /* ③ 正文往上第一个「可见且 ≥120×80」的祖先。 */
        if (!best && contents.length) {
          var ancestors = []
          for (index = 0; index < contents.length; index += 1) {
            var up = contents[index].parentElement
            var depth = 0
            while (up && depth < CONVERSATION_WALK_MAX_DEPTH && !kitIsPageRoot(up)) {
              var size = kitMeasure(up)
              if (size && size.visible) {
                ancestors.push(up)
                if (size.width >= CONVERSATION_MIN_WIDTH && size.height >= CONVERSATION_MIN_HEIGHT) break
              }
              up = up.parentElement
              depth += 1
            }
          }
          best = kitPickAnchor('ancestor', ancestors, tried, seen)
        }

        /* ④ 全局面板容器 / ⑤ 主区外壳（都只在确实含会话记号时才认，否则插件页或
         *    hero 的整块主区会被错当会话面板）。这两级只在**有正文**时兜底：
         *    正文在、但它的祖先都量不出来（粘在 display:contents 链上）才轮到外壳。 */
        if (!best && contents.length) {
          best = kitPickAnchor('panel', kitContainersWithConversation('[data-global-panel]'), tried, seen)
          if (!best) best = kitPickAnchor('main', kitContainersWithConversation('[class*="_mainPanel"]'), tried, seen)
        }

        /* 没有正文时：有页签/会话记号 = 会话还在（hero 或首屏）。shell 取「页签附近
         * 第一个真的占地方的面板壳」，没有就退到记号节点的父节点；上层只等不报死。 */
        var shell = null
        if (!contents.length) {
          var markers = kitQueryAll(CONVERSATION_SHELL_MARKERS)
          if (markers.length) {
            shell = markers[0].parentElement || markers[0]
            var shellUp = markers[0].parentElement
            var shellDepth = 0
            while (shellUp && shellDepth < CONVERSATION_TABS_MAX_DEPTH && !kitIsPageRoot(shellUp)) {
              var shellSize = kitMeasure(shellUp)
              if (shellSize && shellSize.visible &&
                shellSize.width >= CONVERSATION_MIN_WIDTH && shellSize.height >= CONVERSATION_MIN_HEIGHT) {
                shell = shellUp
                break
              }
              shellUp = shellUp.parentElement
              shellDepth += 1
            }
          }
        }

        return {
          node: best ? best.node : null,
          level: best ? best.level : null,
          box: best ? { width: Math.round(best.size.width), height: Math.round(best.size.height) } : null,
          shell: shell,
          tried: tried,
          summary: kitAnchorSummary(tried)
        }
      },

      /*
       * 会话面板的根节点（「标题 + 页签 + 正文」那一整块）。
       * 主区判断「会话还在不在屏幕上」、副窗把这块钉成停泊窗，判据必须同一个。
       */
      conversationRoot: function () {
        var anchor = WINDOW_KIT.conversationAnchor()
        return anchor && anchor.node ? anchor.node : null
      },

      /* 会话还在屏幕上吗（点侧栏的「插件」「自动化任务」时 dsh 会把整个会话视图卸掉）。
         先看「有没有可见的正文」，再看锚点能不能解析出来：0.3 里正文在、但 tabs 已被
         宿主换成别的页时，锚点可能解析不出；那不等于会话不在屏幕上。 */
      conversationShown: function () {
        try {
          if (WINDOW_KIT.largestVisible('[data-conversation-content]', 120, 80)) return true
        } catch (error) { /* 老宿主没有这个方法：退回锚点判据 */ }
        return !!WINDOW_KIT.conversationRoot()
      },

      /*
       * 浮层注册的样板：等声明方把 `shell.overlay` 的 children 表注册出来再登记。
       * 直接 register 会抛 `slot "shell.overlay" is not declared`（客户端条目比 ui-layout
       * 先激活），而客户端条目 apply 抛错 = 整页 web boot 失败。两个功能包共用这一段。
       */
      mountOverlay: function (ctx, slot, entries) {
        var list = entries || []
        /* 服务只能 ctx.get：0.3 的 ctx 是 Cordis Proxy，ctx.slots 会抛
           `cannot get property "slots" without inject`，而且 0.3 根本没有 slots 服务。
           拿不到就返回 null，由调用方决定降级（不代表失败，只是这套插槽机制缺席）。 */
    var slots = null
    try {
      var reflect = ctx && ctx.reflect
      if (reflect && typeof reflect.get === 'function') slots = reflect.get('slots', false) || null
    } catch (error) { slots = null }
    if (!slots) {
      try { slots = ctx && typeof ctx.get === 'function' ? ctx.get('slots') : null } catch (error) { slots = null }
    }
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return null
        /* 同一页里只能有一份：宿主把插件 apply 两次（重复登记、热更没清干净）时，
         * 两份浮层会各画一层。见过的 id 记在 ctx 上，两个模块实例共用同一个 ctx 也认得彼此。 */
        var seen = null
        try {
          if (ctx) seen = ctx.__capyclawMountedIds || (ctx.__capyclawMountedIds = Object.create(null))
        } catch (error) { seen = null }
        var disposers = []
        var mine = []
        function undoEntries() {
          for (var index = 0; index < disposers.length; index += 1) {
            var fn = disposers[index]
            disposers[index] = null
            if (typeof fn === 'function') { try { fn() } catch (error) { /* 忽略 */ } }
          }
          /* 记账一并清掉：同一个 ctx 再装一次要能重新登记。 */
          if (seen) for (var k = 0; k < mine.length; k += 1) delete seen[mine[k]]
          mine.length = 0
        }
        var undoInject = null
        try {
          undoInject = slots.inject(slot, function () {
            for (var index = 0; index < list.length; index += 1) {
              var one = list[index]
              var key = one.spec && one.spec.id
              if (seen && key) {
                if (seen[key]) continue
                seen[key] = true
                mine.push(key)
              }
              disposers.push(slots.register(one.spec, one.render))
            }
            return undoEntries
          })
        } catch (error) {
          /* 插槽不可用只应让这块浮层缺席，不该把整个应用带崩。 */
          console.warn('[' + (ctx && ctx.name ? ctx.name : 'surface') + '] 浮层插槽不可用：', error && error.message)
        }
        /* 卸载入口：插槽的注册（React 树）和本函数登记过的条目一起撤。幂等。 */
        return function () {
          try { if (typeof undoInject === 'function') undoInject() } catch (error) { /* 忽略 */ }
          undoEntries()
        }
      },

      /* 两个矩形是否完全相等（几何通知的去重判据，两功能包共用）。 */
      sameRect: function (a, b) {
        return !!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
      },

      /* 面板里可能存着半残几何：四个数不全是有限数，就当它没有。 */
      finiteRect: function (panel) {
        if (!panel) return null
        var keys = ['x', 'y', 'w', 'h']
        for (var i = 0; i < keys.length; i++) {
          if (typeof panel[keys[i]] !== 'number' || !isFinite(panel[keys[i]])) return null
        }
        return { x: panel.x, y: panel.y, w: panel.w, h: panel.h }
      }
    }

    /* ── 页面账本：页面改动的统一卸载契约 ────────────────────────────────
     * 为什么要有它：同样是「把东西挪个位置」，caption-map 取消插件当场复原，chat-dock
     * 取消后界面纹丝不动、只能刷新 —— 差别不在宿主（两边都是 live applied，`plugin_manager`
     * 对两边都回 `application: "applied"`），在插件有没有一条对称的拆卸路径。手写拆卸一定
     * 会漏（chat-dock 漏过 <style>、侧栏列 position、三个 window 全局），而「登记」是装填
     * 动作的副产物：写了 page.adopt 就不可能忘记搬回。
     *
     * 契约（README「页面改动契约」）：
     *   1. 凡是改页面的动作都走账本：own / adopt / put / attr / style / on / global / timer / wrap；
     *   2. apply 用 WINDOW_KIT.effect(ctx, label, mount) 包起来，卸载时账本**倒序**回滚；
     *   3. 记录顺序 = 因果顺序（先建容器、再往里搬），回滚自然先搬出、再删容器；
     *   4. undo 幂等、单步失败不挡其余；seal 之后异步回调再记账静默落空。
     */

    /* 宿主窗口：装载器可能把本模块裹在一个壳作用域里，那里的 `window` 不是页面宿主
     * （DSH 的模块壳、测试里 `new Function('window', src)` 都是这样）。真宿主优先从
     * globalThis 取，退化到自带 document 的那个 `window`。 */
    function hostWindow() {
      try {
        if (typeof globalThis !== 'undefined' && globalThis.window) return globalThis.window
      } catch (error) { /* 忽略 */ }
      try {
        if (typeof window !== 'undefined' && window && window.document) return window
      } catch (error) { /* 忽略 */ }
      return null
    }

    /* 宿主文档：优先宿主窗口的 document，退化到全局 document。 */
    function hostDocument() {
      var win = hostWindow()
      if (win && win.document) return win.document
      try {
        if (typeof document !== 'undefined' && document) return document
      } catch (error) { /* 忽略 */ }
      return null
    }

    /* 把节点搬回账本记下的原位；原位没了（宿主重建过）就留在原地，别硬塞。 */
    function restoreNode(node, home) {
      if (!node || !home || !home.parent) return
      try {
        if (home.next && typeof home.parent.contains === 'function' && home.parent.contains(home.next)) {
          home.parent.insertBefore(node, home.next)
        } else {
          home.parent.appendChild(node)
        }
      } catch (error) { /* 原位不可用：比抛错好 */ }
    }

    function pageLedger() {
      var steps = []
      var alive = true

      function record(undo) {
        if (alive) steps.push(undo)
      }

      var book = {
        /* 账还开着吗：异步回调（定时器/观察器）先问一句再动页面。 */
        alive: function () { return alive },
        size: function () { return steps.length },
        /* 结账：之后登记的步骤直接丢弃（卸载已经发生，晚到的回调不该再改页面）。 */
        seal: function () { alive = false },
        /* 倒序回滚。幂等：第二次调用拿不到步骤，什么都不做。 */
        undo: function () {
          alive = false
          while (steps.length) {
            var undo = steps.pop()
            try { undo() } catch (error) { /* 单步失败不挡其余回滚 */ }
          }
        },

        /* 自造节点：卸载时摘掉（连同子树）。 */
        own: function (node) {
          if (!node) return node
          record(function () {
            try { if (node.parentElement) node.parentElement.removeChild(node) } catch (error) { /* 已被别人摘走 */ }
          })
          return node
        },

        /* 搬宿主已有的节点：第一次搬时记原位，卸载搬回。和 chat-dock 的
         * `__capyclawDockHome` 是同一个 expando，两边互相认得。 */
        adopt: function (node, parent) {
          if (!node || !parent) return null
          if (!node.__capyclawHome) {
            node.__capyclawHome = { parent: node.parentElement, next: node.nextSibling }
            record(function () {
              var home = node.__capyclawHome
              node.__capyclawHome = null
              restoreNode(node, home)
            })
          }
          if (node.parentElement !== parent) {
            try { parent.appendChild(node) } catch (error) { return null }
          }
          return node
        },

        /* 改别人的内联样式：第一次碰这个元素时存一份 cssText，卸载整块还原
         * （比逐条 removeProperty 稳：宿主自己写过的属性也一并回到原样）。 */
        put: function (el, prop, value, priority) {
          if (!el || !el.style || typeof el.style.setProperty !== 'function') return el
          if (el.__capyclawCss === undefined) {
            el.__capyclawCss = el.style.cssText || ''
            record(function () {
              try { el.style.cssText = el.__capyclawCss } catch (error) { /* 忽略 */ }
              try { delete el.__capyclawCss } catch (error) { /* 忽略 */ }
            })
          }
          try { el.style.setProperty(prop, value, priority || 'important') } catch (error) { /* 忽略 */ }
          return el
        },

        /* 改别人的属性：第一次改某个名字时记「有没有 / 原值」。 */
        attr: function (el, name, value) {
          if (!el || typeof el.setAttribute !== 'function') return el
          if (!el.__capyclawAttrs) el.__capyclawAttrs = Object.create(null)
          if (!(name in el.__capyclawAttrs)) {
            el.__capyclawAttrs[name] = {
              had: typeof el.hasAttribute === 'function' ? el.hasAttribute(name) : true,
              old: typeof el.getAttribute === 'function' ? el.getAttribute(name) : null,
            }
            record(function () {
              var was = el.__capyclawAttrs && el.__capyclawAttrs[name]
              try {
                if (!was || !was.had) el.removeAttribute(name)
                else el.setAttribute(name, was.old)
              } catch (error) { /* 忽略 */ }
              try { delete el.__capyclawAttrs[name] } catch (error) { /* 忽略 */ }
            })
          }
          try { el.setAttribute(name, value) } catch (error) { /* 忽略 */ }
          return el
        },

        /* 注入样式表：卸载摘掉自己那一条（同名但已被新实例换过的，不摘，免得害了它）。 */
        style: function (id, css) {
          var doc = hostDocument()
          if (!doc || !doc.head || typeof doc.createElement !== 'function') return null
          var el = null
          try { el = typeof doc.getElementById === 'function' ? doc.getElementById(id) : null } catch (error) { el = null }
          if (el && el.parentElement === doc.head) {
            if (el.textContent !== css) { try { el.textContent = css } catch (error) { /* 忽略 */ } }
          } else {
            el = doc.createElement('style')
            try { el.id = id } catch (error) { /* 忽略 */ }
            el.textContent = css || ''
            try { doc.head.appendChild(el) } catch (error) { return null }
          }
          var mine = el
          record(function () {
            try { if (mine.parentElement === doc.head) doc.head.removeChild(mine) } catch (error) { /* 忽略 */ }
          })
          return el
        },

        /* 监听：卸载摘掉。 */
        on: function (target, type, fn, options) {
          if (!target || typeof target.addEventListener !== 'function') return target
          try { target.addEventListener(type, fn, options) } catch (error) { return target }
          record(function () { try { target.removeEventListener(type, fn, options) } catch (error) { /* 忽略 */ } })
          return target
        },

        /* window 上的全局名：卸载还原/删除，且只回滚自己那份（别人后来覆盖过就不动）。 */
        global: function (key, value) {
          var host = hostWindow()
          if (!host || !key) return value
          var had = key in host
          var old = host[key]
          try { host[key] = value } catch (error) { return value }
          record(function () {
            try {
              if (host[key] !== value) return
              if (had) host[key] = old
              else delete host[key]
            } catch (error) { /* 忽略 */ }
          })
          return value
        },

        /* 定时器：卸载取消；回调晚到（账已结）就静默。 */
        timer: function (fn, ms) {
          var host = hostWindow()
          if (!host || typeof host.setTimeout !== 'function') return 0
          var id = host.setTimeout(function () {
            id = 0
            if (alive) { try { fn() } catch (error) { /* 忽略 */ } }
          }, ms)
          record(function () { if (id) { try { host.clearTimeout(id) } catch (error) { /* 忽略 */ } id = 0 } })
          return id
        },

        /* 包别人的方法（React 单所有权的容错补丁）：卸载还原，且原来没有就删掉。 */
        wrap: function (target, key, make) {
          if (!target || !key) return null
          var had = Object.prototype.hasOwnProperty.call(target, key)
          var old = target[key]
          try { target[key] = make(old) } catch (error) { return null }
          record(function () {
            try {
              if (had) target[key] = old
              else delete target[key]
            } catch (error) { /* 忽略 */ }
          })
          return old
        },
      }
      book.dispose = book.undo
      return book
    }

    /*
     * 页面改动的标准入口：装填包进 cordis effect，卸载 = 自定义拆卸 + 账本倒序回滚。
     *
     * `mount(page)` 里做全部装填；返回值（函数）会在账本回滚**之前**执行 —— 需要按语义
     * 收尾（把面板搬回原父、放开侧栏预留）就放这里，剩下的零碎（style/全局/监听/定时器）
     * 交给账本。没有 ctx.effect 的环境（单测桩）退化成「装填后返回账本」，测试可以手动 undo。
     */
    function pageEffect(ctx, label, mount) {
      var book = pageLedger()
      var rollback = book.undo
      var extra = null
      function run() {
        try { extra = mount(book) } catch (error) {
          /* 装填失败只该让这块界面缺席，不该把整个 web boot 带崩。 */
          extra = null
          console.warn('[' + (ctx && ctx.name ? ctx.name : 'page') + '] 装填失败：', error && error.message)
        }
        return function () {
          var mine = extra
          extra = null
          try { if (typeof mine === 'function') mine() } catch (error) { /* 自定义拆卸失败仍然回滚账本 */ }
          rollback()
        }
      }
      if (!ctx || typeof ctx.effect !== 'function') {
        /* 桩环境（单测）没有 cordis effect：装填当场跑，句柄的 undo = 自定义收尾 + 回滚。 */
        var teardown = run()
        book.undo = book.dispose = function () {
          try { teardown() } catch (error) { /* 忽略 */ }
        }
        return book
      }
      try { ctx.effect(run, label) } catch (error) {
        console.warn('[' + (ctx.name || 'page') + '] effect 注册失败：', error && error.message)
        run()
      }
      return book
    }

    WINDOW_KIT.page = pageLedger
    WINDOW_KIT.effect = pageEffect

    /*
     * 浮层按钮（chat-dock 收起后的召回按钮）的层号：唯一真源在这里由 zBase 派生，
     * 消费者只读 Z.overlayButton，不再各自硬编码 `zBase + 400`。改 zBase 时它自动跟随。
     */
    WINDOW_KIT.Z.overlayButton = WINDOW_KIT.zBase + 400

    /*
     * 它同时是 boot graph 里的一条条目：模块系统给每个条目建 cordis fiber 并激活，
     * fiber 拿 factory 的返回值当插件。纯几何对象没有 apply 会停在「未激活」，
     * 所以补 name/inject/空操作 apply 让它作为合法插件激活。require 拿到的仍是这份
     * 几何对象（多出的三个键不影响任何消费方，几何算式一个字节都没动）。
     */
    WINDOW_KIT.name = '@capyclaw/window-kit'
    WINDOW_KIT.inject = []
    WINDOW_KIT.apply = function () {}

    /* ── 可见性驱动器：表面生命周期标准的宿主侧真源 ────────────────────────
     * 依据 docs/SURFACE-LIFECYCLE-STANDARD.md §3/§4/§5：宿主是表面可见性的唯一真源，
     * 聚合三路探针 —— (a) 表面是否当前主内容 shown、(b) 顶层 tab 是否隐藏 tabHidden、
     * (c) 窗口是否焦点 focused —— 算出四态经统一信号通道下发。iframe 内 document.hidden
     * 只反映顶层 tab，探不到「被宿主藏起来」，所以表面可见性必须宿主显式告知。
     *
     * 协议常量与 layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs 逐字段一致：
     * 本文件是 CJS 自包含叶子，无法 import 那份 ESM，只能内联同名常量，
     * 由 test/visibility.test.mjs 的 parity 用例钉死漂移。改协议先改 abi 再同步这里。
     *
     * 边界：驱动器只管「算状态 + 发信号 + 预算计时」；display/卸载 iframe 的动作、
     * postMessage 的具体投递由 portal-hud 拿 send/onDetach 回调去做。权威/桥接面
     * （租约心跳、apply/ack）不受这里任何状态影响 —— 只有渲染面响应可见性。
     */
    WINDOW_KIT.visibility = {
      /* 宿主 → iframe：{ type, state, sid }，targetOrigin 同源。 */
      MESSAGE: 'capyclaw:workbench:visibility',
      /* iframe → 宿主 的回执；detached 由宿主直接卸载，无需回执。 */
      ACK_MESSAGE: 'capyclaw:workbench:visibility-ack',
      STATES: ['foreground', 'background', 'hidden', 'detached'],
      DEFAULTS: { detachAfterMs: 120000, visibilityAckTimeoutMs: 1500, hiddenGraceMs: 250 },

      /* 纯函数：三路探针 → 目标态。!shown||tabHidden→hidden；可见非焦点→background；否则 foreground。 */
      computeState: function (input) {
        var p = input || {}
        if (!p.shown || p.tabHidden) return 'hidden'
        if (!p.focused) return 'background'
        return 'foreground'
      },

      /*
       * 状态机驱动器。opts = { probe, send, onDetach, onAckTimeout, now, timers, defaults, pollMs }：
       *   probe()          宿主探针，返回 { shown, tabHidden, focused }
       *   send(state)      状态变化时调用（含 start 的初始状态）；投递 postMessage 是宿主的事
       *   onDetach()       hidden 持续 detachAfterMs 后卸载回调，一次
       *   onAckTimeout(s)  send(s) 后 visibilityAckTimeoutMs 内没 notifyAck(s)，一次
       *   now / timers     可注入的时钟与定时器面（确定性测试用）；默认 Date.now 与全局四件套
       *   defaults         覆盖 DEFAULTS 的个别预算；pollMs 轮询节奏，默认 200
       *
       * 行为契约：
       *   - 可见→hidden 去抖 hiddenGraceMs（宽限内回可见即取消）；回可见态立即；
       *   - hidden 起算 detachAfterMs（now 计时，随 tick 检查）→ detached + onDetach 一次；
       *   - 每次 send（除 detached）挂一个 ack 等待，新 send 取代旧的等待；
       *   - start/stop 幂等；stop 清掉 interval/去抖/ack 全部定时器，无泄漏。
       */
      createDriver: function (opts) {
        var o = opts || {}
        var base = WINDOW_KIT.visibility.DEFAULTS
        var d = o.defaults || {}
        var defaults = {
          detachAfterMs: typeof d.detachAfterMs === 'number' ? d.detachAfterMs : base.detachAfterMs,
          visibilityAckTimeoutMs: typeof d.visibilityAckTimeoutMs === 'number' ? d.visibilityAckTimeoutMs : base.visibilityAckTimeoutMs,
          hiddenGraceMs: typeof d.hiddenGraceMs === 'number' ? d.hiddenGraceMs : base.hiddenGraceMs
        }
        var probe = typeof o.probe === 'function' ? o.probe : function () { return { shown: true, tabHidden: false, focused: true } }
        var send = typeof o.send === 'function' ? o.send : function () {}
        var onDetach = typeof o.onDetach === 'function' ? o.onDetach : function () {}
        var onAckTimeout = typeof o.onAckTimeout === 'function' ? o.onAckTimeout : function () {}
        var now = typeof o.now === 'function' ? o.now : Date.now
        var timers = o.timers || { setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval }
        var pollMs = typeof o.pollMs === 'number' ? o.pollMs : 200

        var running = false
        var current = null
        /* hidden 起算时刻（now 计时）；离开 hidden 即清。detached 预算随 tick 检查，
         * 不另挂定时器 —— 少一个要对称清理的定时器，账目更干净。 */
        var hiddenSince = null
        var pollId = null
        var graceId = null
        var ackId = null
        var ackState = null

        function clearGrace() {
          if (graceId !== null) { timers.clearTimeout(graceId); graceId = null }
        }
        function clearAck() {
          if (ackId !== null) { timers.clearTimeout(ackId); ackId = null }
          ackState = null
        }

        /* 提交一个新状态：发信号、按状态挂/清预算。同态重复提交是空操作。 */
        function commit(state) {
          if (state === current) return
          clearGrace()
          current = state
          hiddenSince = state === 'hidden' ? now() : null
          send(state)
          /* 新信号取代旧的回执等待；detached 由宿主直接卸载，无需回执。 */
          clearAck()
          if (state === 'detached') {
            onDetach()
            return
          }
          ackState = state
          ackId = timers.setTimeout(function () {
            ackId = null
            var s = ackState
            ackState = null
            if (s !== null) onAckTimeout(s)
          }, defaults.visibilityAckTimeoutMs)
        }

        /* 一次探针 + 状态迁移。start 后的 interval 与手动 tick 都走这里。 */
        function tick() {
          if (!running) return
          var target = WINDOW_KIT.visibility.computeState(probe())
          if (target === 'hidden') {
            if (current === 'hidden') {
              /* 久藏卸载：hidden 持续 detachAfterMs 才进 detached（标准 §3 预算）。 */
              if (hiddenSince !== null && now() - hiddenSince >= defaults.detachAfterMs) commit('detached')
              return
            }
            /* 已 detached 就停在 detached，等回可见再重建，不重复卸载。 */
            if (current === 'detached') return
            /* 初始即 hidden：没有「可见→hidden」的抖动可言，直接提交。 */
            if (current === null) { commit('hidden'); return }
            /* 可见→hidden 去抖：宽限内回可见即取消；已在宽限中不重置截止。 */
            if (graceId === null) {
              graceId = timers.setTimeout(function () {
                graceId = null
                commit('hidden')
              }, defaults.hiddenGraceMs)
            }
            return
          }
          /* 目标是可见态：取消去抖，回 foreground/background 立即（回来即重建，P4）。 */
          clearGrace()
          if (target !== current) commit(target)
        }

        function start() {
          if (running) return
          running = true
          current = null
          hiddenSince = null
          /* 初始状态当场发一次（契约：send 含 start 时的初始状态）。 */
          tick()
          pollId = timers.setInterval(tick, pollMs)
        }

        function stop() {
          if (!running) return
          running = false
          if (pollId !== null) { timers.clearInterval(pollId); pollId = null }
          clearGrace()
          clearAck()
          hiddenSince = null
        }

        /* iframe 回执：取消对应状态的回执等待（别的状态的等待不动）。 */
        function notifyAck(state) {
          if (ackId !== null && ackState === state) clearAck()
        }

        var driver = { notifyAck: notifyAck, tick: tick, start: start, stop: stop }
        Object.defineProperty(driver, 'state', { enumerable: true, get: function () { return current } })
        return driver
      }
    }

    module.exports = WINDOW_KIT
    return module.exports
  }
})
