/**
 * @capyclaw/chat-slot · 浏览器半（DSH 客户端插件入口）
 *
 * 只做一件事：让会话面板（「标题 + 页签 + 正文 + 输入框 + 输入框底下那排统计」
 * 那一整块）出现在**侧栏列的位置**上。
 *
 * ═══ 设计原则（2026-11-30 重写）═══
 * 原生优先：面板的 DOM **一个节点都不搬**，React 在哪儿渲染它、它就在哪儿，
 * 我们只给它加一个属性，用 `position:fixed` + CSS 变量把它「投影」到侧栏列上。
 * 于是：原生输入框（Lexical）不用复绑、统计条原样保留、页签原样保留、
 * 会话切换不用断环、React 卸载节点也不用容错补丁——因为从来没有节点被搬走过。
 *
 * 为什么以前会「聊天窗很容易丢」：旧实现把 `[data-conversation-content]` 的父节点
 * 物理搬进侧栏槽里，于是要一路追着 React 跑（两拍断环 / 僵尸只摘不复活 /
 * 容错 removeChild / 同层守卫 / 座位 sticky / 复绑 Lexical / 开局 40 次重试 …）。
 * 而且定位全靠 CSS modules 哈希类名（`[class*="_footArea"]` 之类），宿主一改
 * 类名就整块失效，失效时只在控制台留一行 warn，界面上什么都没发生——
 * 这正是 2026-11-30 用户报的「左侧聊天窗口消失了」。
 *
 * ═══ 为什么 position:fixed 在这里是安全的（实测数据，2026-11-30）═══
 * 从面板往上 11 层祖先链实测：transform 全为 none、contain 全为 none、
 * will-change 全为 auto。没有任何祖先给 fixed 后代建立包含块，所以 fixed
 * 不会被 `overflow:clip/hidden` 裁掉（ov=clip 的两层也不例外）。一旦宿主将来
 * 给某层加上 transform/contain，这一套就会失效——所以 mount() 里带了自检：
 * 面板外接矩形若明显偏离期望值，就撤掉停靠并把原因写进可见提示（不再静默）。
 *
 * 装载协议与 DSH 其它客户端插件一致：window.__ModuleLoader__.load({ id, factory })。
 * 分块曾导致静默失效（见 README 的事故记录），本包只有这一个文件。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/chat-slot',
  factory: function (require) {
    var PACKAGE_ID = '@capyclaw/chat-slot'

    var module = { exports: {} }
    var exports = module.exports

    /* 底座依赖：几何探针 + 页面账本在 @capyclaw/window-kit。win32 / 纯 web 外部模块在场且
     * 有效时直接用它（单一真源）。macOS 的 boot graph 不含 window-kit（dsh.client.external
     * 只负责排序、不会把模块加进去），且 require 缺失模块时可能返回 undefined / 不完整对象
     * 而非抛错——只靠 catch 兜底会漏。故先无条件构建内联最小面（与 window-kit 同判据：
     * largestVisible / mainPanel / sidebarPanel / conversationRoot / effect），仅当外部模块
     * 三个关键面齐全才覆盖。这正是 0.1.x mac「侧栏空白、聊天窗没搬」的根因修复。 */
    var KIT_FALLBACK = (function () {
      function largestVisible(selector, minWidth, minHeight, map) {
        var list = []
        try { list = document.querySelectorAll ? Array.prototype.slice.call(document.querySelectorAll(selector)) : [] } catch (error) { list = [] }
        if (!list.length) {
          var one = null
          try { one = document.querySelector(selector) } catch (error) { one = null }
          if (one) list = [one]
        }
        var best = null
        for (var i = 0; i < list.length; i += 1) {
          var node = null
          try { node = map ? map(list[i]) : list[i] } catch (error) { node = null }
          if (!node) continue
          var box = null
          try { box = node.getBoundingClientRect() } catch (error) { box = null }
          if (!box || !isFinite(box.width) || !isFinite(box.height) || box.width < minWidth || box.height < minHeight) continue
          var area = box.width * box.height
          if (!best || area > best.area) best = { node: node, box: box, area: area }
        }
        return best
      }
      function mainPanel() {
        var hit = largestVisible('[class*="_mainPanel"]', 160, 120)
        return hit ? hit.node : null
      }
      /* ── 会话面板锚点（与 window-kit 的 conversationAnchor 同序、同阈值）───────
       * 0.3 起「页签」在 header 子树、「正文」在 body 子树，面板根 = 两者最近的共同
       * 祖先；正文的父节点可能只是 display:contents 包装（量出 0×0），旧判据「正文
       * 的父节点」就是死在这一层。候选：① 共同祖先 ② 正文父节点
       * ③ 正文往上第一个可见且 ≥120×80 的祖先。AppFrame 的主区外壳（_mainPanel /
       * data-global-panel）是宿主布局，永远不是候选——给它加 position:fixed 会把
       * 舞台几何一起带进聊天列（切会话瞬态闪进聊天列的根因）。都不到阈值 → node:null + 每级实测尺寸。
       *
       * macOS 的 boot graph 不加载 window-kit，所以这份内联移植必须存在；顺序与阈值由
       * test/chat-slot.test.mjs 的 parity 用例和底座逐级对齐——改一边就会红。 */
      var ANCHOR_CONTENT = '[data-conversation-content]'
      var ANCHOR_TABS = '[data-conversation-tabs]'
      var ANCHOR_SHELL = '[data-conversation-tabs],[data-conversation-session]'
      var ANCHOR_MIN_W = 120
      var ANCHOR_MIN_H = 80
      var ANCHOR_TABS_DEPTH = 8
      var ANCHOR_WALK_DEPTH = 40

      function anchorNodes(selector) {
        try { return document.querySelectorAll ? Array.prototype.slice.call(document.querySelectorAll(selector)) : [] } catch (error) { return [] }
      }
      function anchorMeasure(node) {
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
        } catch (error) { /* 量到尺寸就够 */ }
        var hidden = display === 'none' || visibility === 'hidden' || visibility === 'collapse'
        return { width: box.width, height: box.height, display: display, visible: !hidden && box.width > 0 && box.height > 0 }
      }
      /* AppFrame 的主区外壳：宿主布局，不是会话面板；锚点行走必须在此止步。 */
      function anchorIsAppShell(node) {
        if (!node) return false
        try {
          if (typeof node.hasAttribute === 'function' && node.hasAttribute('data-global-panel')) return true
          var cls = ''
          if (typeof node.getAttribute === 'function') cls = node.getAttribute('class') || ''
          if (!cls && typeof node.className === 'string') cls = node.className
          if (cls.indexOf('_mainPanel') >= 0) return true
        } catch (error) { /* 属性读不出来就不算外壳 */ }
        return false
      }
      function anchorIsRoot(node) {
        try {
          if (document.body && node === document.body) return true
          if (document.documentElement && node === document.documentElement) return true
        } catch (error) { /* 忽略 */ }
        return anchorIsAppShell(node)
      }
      function anchorHasTabs(node) {
        if (!node || typeof node.querySelectorAll !== 'function') return false
        var tabs = []
        try { tabs = Array.prototype.slice.call(node.querySelectorAll(ANCHOR_TABS)) } catch (error) { tabs = [] }
        for (var i = 0; i < tabs.length; i += 1) {
          var size = anchorMeasure(tabs[i])
          if (size && size.visible) return true
        }
        return false
      }
      function anchorLca(content) {
        var node = content && content.parentElement ? content.parentElement : null
        var depth = 0
        while (node && depth < ANCHOR_TABS_DEPTH && !anchorIsRoot(node)) {
          if (anchorHasTabs(node)) return node
          node = node.parentElement
          depth += 1
        }
        return null
      }
      function anchorPick(level, nodes, tried, seen) {
        var best = null
        for (var i = 0; i < nodes.length; i += 1) {
          var node = nodes[i]
          if (!node || seen.indexOf(node) >= 0) continue
          var size = anchorMeasure(node)
          seen.push(node)
          var ok = !!(size && size.visible && size.width >= ANCHOR_MIN_W && size.height >= ANCHOR_MIN_H)
          tried.push({
            level: level,
            width: size ? Math.round(size.width) : 0,
            height: size ? Math.round(size.height) : 0,
            display: size ? size.display : '',
            ok: ok,
          })
          if (!ok) continue
          var area = size.width * size.height
          if (!best || area > best.area) best = { node: node, level: level, size: size, area: area }
        }
        return best
      }
      function anchorSummary(tried) {
        var biggest = null
        for (var i = 0; i < tried.length; i += 1) {
          if (!biggest || tried[i].width * tried[i].height > biggest.width * biggest.height) biggest = tried[i]
        }
        if (!biggest) return '候选 无尺寸 / 0 个'
        var text = biggest.width + '×' + biggest.height
        if (biggest.display === 'contents') text += '(contents)'
        return '候选 ' + text + ' / ' + tried.length + ' 个'
      }
      function conversationAnchor() {
        var tried = []
        var seen = []
        var contents = anchorNodes(ANCHOR_CONTENT)
        var best = null
        var i

        for (i = 0; i < contents.length; i += 1) {
          var lca = anchorLca(contents[i])
          if (!lca) continue
          var hit = anchorPick('tabs+content', [lca], tried, seen)
          if (hit && (!best || hit.area > best.area)) best = hit
        }
        if (!best && contents.length) {
          var parents = []
          for (i = 0; i < contents.length; i += 1) {
            if (contents[i].parentElement) parents.push(contents[i].parentElement)
          }
          best = anchorPick('parent', parents, tried, seen)
        }
        if (!best && contents.length) {
          var ancestors = []
          for (i = 0; i < contents.length; i += 1) {
            var up = contents[i].parentElement
            var depth = 0
            while (up && depth < ANCHOR_WALK_DEPTH && !anchorIsRoot(up)) {
              var size = anchorMeasure(up)
              if (size && size.visible) {
                ancestors.push(up)
                if (size.width >= ANCHOR_MIN_W && size.height >= ANCHOR_MIN_H) break
              }
              up = up.parentElement
              depth += 1
            }
          }
          best = anchorPick('ancestor', ancestors, tried, seen)
        }
        var shell = null
        if (!contents.length) {
          var markers = anchorNodes(ANCHOR_SHELL)
          if (markers.length) {
            shell = markers[0].parentElement || markers[0]
            var shellUp = markers[0].parentElement
            var shellDepth = 0
            while (shellUp && shellDepth < ANCHOR_TABS_DEPTH && !anchorIsRoot(shellUp)) {
              var shellSize = anchorMeasure(shellUp)
              if (shellSize && shellSize.visible &&
                shellSize.width >= ANCHOR_MIN_W && shellSize.height >= ANCHOR_MIN_H) {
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
          summary: anchorSummary(tried),
        }
      }
      /* 一级：底行（[class*="_footArea"]）的父级——最精确，底锚就是底行的顶。 */
      function sidebarFromFoot() {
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
          if (fr.width <= 0 && fr.height <= 0) return null
          var pos = ''
          try { pos = getComputedStyle(foot).position } catch (e) { pos = '' }
          var inFlow = pos !== 'fixed' && pos !== 'absolute'
          var anchorTop = inFlow ? fr.top : r.bottom
          var anchorH = inFlow ? fr.height : 0
          if (!isFinite(anchorTop) || anchorTop < r.top - 1 || anchorTop > r.bottom + 1) anchorTop = r.bottom
          return {
            source: 'foot',
            el: col, foot: foot, rect: r,
            footRect: { top: anchorTop, bottom: anchorTop + anchorH, height: anchorH,
              width: fr.width > 0 ? fr.width : r.width, left: r.left, right: r.right },
            footRelocated: !inFlow,
          }
        } catch (error) { return null }
      }
      /* 二级：从会话行（[data-row-key^="session:"]，跨插件契约）往上找列。
       * 底行锚点是**哈希类名**，版本一换就可能对不上；会话行是稳定契约，
       * 找不到底行时靠它保住停靠，底锚退化为整列底部。 */
      function sidebarFromSessions() {
        var row = null
        try { row = document.querySelector('[data-row-key^="session:"]') } catch (error) { row = null }
        if (!row || typeof row.getBoundingClientRect !== 'function') return null
        var node = row
        for (var depth = 0; depth < 8 && node; depth += 1) {
          var box = null
          try { box = node.getBoundingClientRect() } catch (error) { box = null }
          if (box && isFinite(box.width) && isFinite(box.height) &&
            box.width >= 120 && box.width <= 760 && box.height >= 320) {
            return {
              source: 'sessions',
              el: node, foot: null, rect: box,
              footRect: { top: box.bottom, bottom: box.bottom, height: 0,
                width: box.width, left: box.left, right: box.right },
              footRelocated: true,
            }
          }
          node = node.parentElement
        }
        return null
      }
      /* 三级：别名类名兜底（没有会话行、底行也对不上时的最后一条）。 */
      function sidebarByName() {
        var list = []
        try {
          list = document.querySelectorAll
            ? Array.prototype.slice.call(document.querySelectorAll('[class*="_sideBar"],[class*="_sidebar"],[class*="_sidebarColumn"]'))
            : []
        } catch (error) { list = [] }
        for (var i = 0; i < list.length; i += 1) {
          var box = null
          try { box = list[i].getBoundingClientRect() } catch (error) { box = null }
          if (!box || !isFinite(box.width) || !isFinite(box.height)) continue
          if (box.width < 120 || box.width > 760 || box.height < 320) continue
          if (box.left > 24) continue
          return {
            source: 'name',
            el: list[i], foot: null, rect: box,
            footRect: { top: box.bottom, bottom: box.bottom, height: 0,
              width: box.width, left: box.left, right: box.right },
            footRelocated: true,
          }
        }
        return null
      }
      /* 侧栏列。与 window-kit 同判据：折叠轨 / 底行全藏时算不在（先按精确锚点，
       * 对不上再退到会话行、类名别名——同一个几何结果，来源记在 source 里便于排查）。 */
      function sidebarPanel() {
        return sidebarFromFoot() || sidebarFromSessions() || sidebarByName()
      }
      function conversationRoot() {
        var anchor = conversationAnchor()
        return anchor && anchor.node ? anchor.node : null
      }
      /* 页面账本最小面：只提供 style（卸载摘自己那条）与 mount 收尾。 */
      function pageEffect(ctx, label, mount) {
        var dispose = function () {}
        function run() {
          var styles = []
          var sealed = false
          var extra = null
          var page = {
            alive: function () { return !sealed },
            style: function (id, css) {
              var el = document.getElementById(id)
              if (!el || el.parentElement !== document.head) {
                el = document.createElement('style')
                el.id = id
                document.head.appendChild(el)
              }
              if (el.textContent !== css) el.textContent = css
              styles.push(el)
              return el
            },
          }
          try { extra = mount(page) } catch (error) {
            console.warn('[chat-slot] 聊天窗停靠装填失败：', error && error.message)
          }
          return function () {
            if (sealed) return
            sealed = true
            try { if (typeof extra === 'function') extra() } catch (error) { /* 忽略 */ }
            for (var i = 0; i < styles.length; i += 1) {
              try { if (styles[i].parentElement) styles[i].parentElement.removeChild(styles[i]) } catch (error) { /* 忽略 */ }
            }
            styles.length = 0
          }
        }
        if (ctx && typeof ctx.effect === 'function') {
          try { ctx.effect(run, label) } catch (error) { run() }
        } else {
          var teardown = run()
          dispose = function () { teardown() }
        }
        return { dispose: function () { dispose() } }
      }
      return {
        largestVisible: largestVisible,
        mainPanel: mainPanel,
        sidebarPanel: sidebarPanel,
        conversationAnchor: conversationAnchor,
        conversationRoot: conversationRoot,
        effect: pageEffect,
      }
    })()

    /* 先用兜底面；外部模块（单一真源）三个关键面齐全才换掉它。
     * 之后所有代码只认 KIT，不再关心它是内置的还是外部来的。 */
    var KIT = KIT_FALLBACK
    try {
      var ext = require('@capyclaw/window-kit')
      if (ext && typeof ext.effect === 'function' && typeof ext.conversationRoot === 'function'
        && typeof ext.sidebarPanel === 'function') KIT = ext
    } catch (error) { /* 外部缺席 / 抛错 → 保留内联最小面 */ }

    /* 会话锚点判据只有一份（window-kit 的 conversationAnchor）。老版本底座没有这个面时，
     * 用 conversationRoot 包一层适配器；这里不另写第二套判据。 */
    function readConversationAnchor() {
      var empty = { node: null, level: null, shell: null, tried: [], summary: '候选 无尺寸 / 0 个' }
      try {
        if (KIT && typeof KIT.conversationAnchor === 'function') {
          var anchor = KIT.conversationAnchor()
          if (anchor && typeof anchor === 'object') return anchor
          return empty
        }
        var node = KIT && typeof KIT.conversationRoot === 'function' ? KIT.conversationRoot() : null
        if (!node) return empty
        return { node: node, level: 'root', shell: null, tried: [], summary: '' }
      } catch (error) { return empty }
    }

    var PANEL_ATTR = 'data-capyclaw-chat-panel'
    /* 文档级停靠标记（html 上）：表示聊天列当前已经接管左侧。停靠期间跨会话保留，
     * 让 CSS 能在 React 挂出新会话根的那一帧就把它直接按左列几何画出来（首帧定位）。 */
    var DOCK_ATTR = 'data-capyclaw-chat-docked'
    var HOST_ATTR = 'data-capyclaw-chat-host'
    /* 全局面板占用主区时的左列占位卡（不是错误提示，是「这里本该有聊天窗」的说明） */
    var PLACEHOLDER_ATTR = 'data-capyclaw-chat-placeholder'
    var STYLE_ID = 'capyclaw-chat-slot-style'
    var NOTICE_ATTR = 'data-capyclaw-chat-slot-notice'
    /* 几何全部走 :root 上的 CSS 变量：面板自己只带一个属性。
     * 这样即使宿主重渲染改写面板的行内 style，位置也不会丢。 */
    var V_LEFT = '--capyclaw-chat-left'
    var V_TOP = '--capyclaw-chat-top'
    var V_WIDTH = '--capyclaw-chat-width'
    var V_HEIGHT = '--capyclaw-chat-height'
    var V_SPACE = '--capyclaw-chat-space'

    /* 图层：聊天窗是「内容层」，不是「浮层」——必须和主区同层（2026-11-30 用户要求）。
     * 宿主 dsh-client-ui-layout 的 AppFrame 层叠刻度（读宿主源码 + 实测）：
     *   列内内容 0–10（正文交互 6 / 回到底部 8 / 输入框底座 9 / 工作区行 10）
     *   列边框拖拽条 11、标题栏吸附控件 15
     *   shell.overlay 槽位 20 ← 插件的弹窗 / 浮标全都渲染在这一层（CapyClaw 环境管理就是）
     *   sidebar drawer 70 / 71
     * 所以 10 才是「同一层」：高于侧栏列表，低于拖拽条与 shell 浮层。
     * 教训：这里曾写 30，比 shell.overlay 还高。overlayLayer 自带层叠上下文，弹窗自己写多大
     * 的 z-index 都被封顶成 20（环境管理的 .cenv-root 写 1200 也一样），于是弹窗被聊天窗
     * 裁掉一半（2026-11-30 用户报的那张图）。别为了盖住别的东西把它抬回 20 以上：
     * 要盖主区，走宿主的 shell.overlay，不要靠聊天窗的 z-index。 */
    var PANEL_LAYER = 10

    /* ═══ 契约表：本插件对宿主 DOM 的**全部**依赖，只在这张表里出现 ═══
     * 排查三步：
     *   ① 控制台跑 `__capyclawChatSlot.diagnose()` → 看 anchors 里哪项 false；
     *   ② 那一行的 why 就是它为什么必须存在、缺了会怎样（degrade）；
     *   ③ 最近的失败原因看 reason（命名原因码，和左下红条同源）。
     * 宿主改类名/属性时：这里单点失效、单点改。CAUSE：CSS modules 哈希类名是宿主的
     * 内部实现，升级 DSH 后必须重新核对本表（check:parity 会盯住运行态）。 */
    var HOST_CONTRACT = {
      /* 定位（必需）：缺了就没有可停靠的对象 / 没有侧栏列 */
      conversationBody: {
        selector: '[data-conversation-content]',
        what: '会话正文根',
        why: '取它的父节点当「会话面板（标题+页签+正文+输入框+统计）」',
        degrade: '红条「找不到会话面板」，主区保持原生布局',
      },
      /* 停靠首帧 CSS 直接命中的会话面板根（DSH 的 ConversationMainPanel 根是
       * div.root[data-phase]，CSS Modules 本地名 root → 类名后缀 `_root`）。
       * 只用于「停靠首帧 CSS 直接命中会话面板根」：切会话时新根在 JS 补标记之前，
       * 靠文档级停靠标记 + 这条选择器第一帧就落到左列，不再按原生布局闪回主区中间。
       * JS 的几何锚点仍是 conversationAnchor，不依赖这条选择器。 */
      conversationRoot: {
        selector: '[class*="_mainPanel"] [data-phase][class*="_root"]',
        what: '会话面板根（ConversationMainPanel 的 div.root[data-phase]）',
        why: '停靠态下 CSS 直接命中新挂上的会话根，在 JS 补 PANEL_ATTR 之前就投影到左列（消除切会话首帧闪回）',
        degrade: '上游改哈希类名只是退化为等 JS 标记的一帧过渡，不破坏功能（JS 锚点仍是 conversationAnchor）',
      },
      /* 上一条选择器的组成部分（CSS Modules 本地名 root 的类名记号）单独列出，
       * 供「CSS 里的哈希类名必须全部来自契约表」的机器约束逐项核对。 */
      conversationRootClass: {
        selector: '[class*="_root"]',
        what: '会话面板根类名记号（CSS Modules 本地名 root）',
        why: 'conversationRoot 选择器的组成段，单独列出以便契约表核对覆盖',
        degrade: '无影响',
      },
      /* 全局面板（插件页 / 市场等）：占用主区 keyed 槽位，会话面板会被整棵卸载。
       * 判据优先读宿主的布局服务（layout.panelInfo.activePanelId），这条 DOM 兜底。 */
      globalPanel: {
        selector: '[data-global-panel]',
        what: '全局面板标志（主区面板 div 上的 data-global-panel）',
        why: '主区被全局面板占用时会话面板整棵被卸载；认出来就改放「返回对话」占位卡，不报错',
        degrade: '认不出来 → 仍按「找不到会话面板」报红条（旧行为），左列空白',
      },
      sidebarFoot: {
        selector: '[class*="_footArea"]',
        what: '侧栏列底行',
        why: '取它的父节点当侧栏列，列矩形就是停靠目标',
        degrade: '不报错、撤掉停靠（侧栏折叠/首装时的正常态）',
      },
      /* 侧栏列的兜底锚点（一级对不上才用）：哈希类名会随宿主版本变，会话行是契约。
       * 这两项只影响「列怎么认出来」，认出来后几何与一级完全一致。 */
      sidebarRow: {
        selector: '[data-row-key^="session:"]',
        what: '会话行（跨插件契约，session-tabs 也用它）',
        why: '底行类名对不上时，从会话行往上找侧栏列，底锚退化为整列底部',
        degrade: '找不到 → 再退到类名别名；都没有就保持原生布局（不报错）',
      },
      sidebarAlias: {
        selector: '[class*="_sideBar"],[class*="_sidebar"],[class*="_sidebarColumn"]',
        what: '侧栏列类名别名',
        why: '最后一条兜底：贴左边、宽 120–760 的整列',
        degrade: '找不到 → 保持原生布局（不报错）',
      },
      /* 自检（可选）：只用来判断「面板有没有跑偏」，不参与布局 */
      mainPanel: {
        selector: '[class*="_mainPanel"]',
        what: '主区面板',
        why: '几何参照 + 自检对照',
        degrade: '无影响',
      },
      /* 形态门控（可选）：全在场才「占满整列」，否则 220–520px 贴列底 */
      titlebar: { attr: 'data-windows-titlebar', what: 'Windows 标题栏形态', why: '占满门控之一', degrade: '按贴底形态停靠' },
      menu: { selector: '[data-windows-menu]', what: '菜单栏', why: '占满门控之一', degrade: '按贴底形态停靠' },
      drawer: { attr: 'data-sidebar-drawer', what: '侧栏抽屉形态', why: '抽屉是临时浮层，跟着它跑会错位', degrade: '不进停靠、还原原生' },
      collapsed: { selector: '[data-sidebar-collapsed="true"]', what: '侧栏折叠', why: '折叠时侧栏列不存在', degrade: '还原原生' },
      /* 窄栏适配（可选）：缺了只是回到原生排列，不影响停靠本身 */
      titleRow: { selector: '[class*="titleRow"]', what: '会话标题行', why: '窄栏里允许换行，避免右侧芯片溢出压主区', degrade: '芯片可能溢出到主区上' },
      titleCluster: { selector: '[class*="titleCluster"]', what: '标题簇', why: '可收缩（min-width:0）', degrade: '标题截断不生效' },
      headerUtilities: { selector: '[class*="headerUtilities"]', what: '上下文芯片那排', why: '可收缩 + 可换行，去掉 20px 左外边距', degrade: '芯片整排向右溢出' },
      conversationTabs: { selector: '[data-conversation-tabs]', what: '对话/轨迹页签', why: '窄栏压缩间距', degrade: '页签偏大但可用' },
      composerCard: { selector: '[data-composer-card]', what: '输入框卡片', why: '去掉主区的居中边距，窄栏里铺满', degrade: '输入框两侧留空带' },
    }

    /* 失败原因码：控制台/自检/红条共用一套词，别再散落中文自由文本 */
    var REASON = {
      NO_KIT: 'no-kit',
      NO_PANEL: 'no-panel',
      NO_COLUMN: 'no-column',
      HIJACKED: 'hijacked',
      MANUAL: 'manual',
    }
    var REASON_TEXT = {
      'no-kit': '缺少 window-kit 底座（effect 不可用）',
      'no-panel': '找不到会话面板',
      'no-column': '侧栏列不在（折叠 / 抽屉 / 尚未渲染）',
      'hijacked': '定位被祖先的 transform/contain 劫持',
      'manual': '停靠未生效',
    }

    /* 一次性探针：diagnose() 与首帧自检共用，避免两处写两套判据 */
    function probeHost() {
      var out = {}
      try {
        for (var key in HOST_CONTRACT) {
          if (!Object.prototype.hasOwnProperty.call(HOST_CONTRACT, key)) continue
          var rule = HOST_CONTRACT[key]
          if (rule.attr) out[key] = document.documentElement.hasAttribute(rule.attr)
          else out[key] = !!document.querySelector(rule.selector)
        }
      } catch (error) { /* 探针失败就当全缺，由调用方降级 */ }
      return out
    }

    /* 只写「放到哪儿、怎么排」，不碰颜色、不碰主题：面板自己带着当前主题的底色，
     * 写死色值会在浅色主题下变成黑底黑字（chat-dock 踩过）。
     * 下面的宿主选择器一律从 HOST_CONTRACT 取，改宿主只需要改那张表。 */
    function hostSel(key) {
      var rule = HOST_CONTRACT[key]
      if (!rule || !rule.selector) throw new Error('契约表缺 ' + key)
      return rule.selector
    }

    /* 形态门控的两种判据也走契约表，别在业务代码里重写字符串 */
    function hostAttrOn(key) {
      var rule = HOST_CONTRACT[key]
      try { return !!(rule && rule.attr && document.documentElement.hasAttribute(rule.attr)) } catch (error) { return false }
    }
    function hostSelOn(key) {
      var rule = HOST_CONTRACT[key]
      try { return !!(rule && rule.selector && document.querySelector(rule.selector)) } catch (error) { return false }
    }

    /* 面板规则选择器：停靠态同时命中「已被 JS 标记的面板」和「停靠期间新挂上、还没被 JS 标记的
     * 会话根」（html 上的停靠标记由 place() 写入、resetDock() 摘除，几何变量跨会话保留）。
     * 为什么必须用 CSS：React 提交 DOM 到浏览器绘制之间，JS 的 MutationObserver 回调 / 锚点解析
     * 不保证已经完成；切会话时旧标记被移除、新会话根在补上 PANEL_ATTR 之前会先按原生布局
     * （主区中间）画出 1~几帧，这就是用户看到的闪回。停靠态标记和变量在会话切换期间保持，
     * 新根第一帧即按上次几何落到左列。启动期（还没有停靠变量/标记）允许一次过渡。
     * suffix 必须分别拼到两个完整选择器上（逗号分隔时不能只挂到最后一段）。 */
    function panelRules(suffix) {
      return '[' + PANEL_ATTR + ']' + suffix + ',html[' + DOCK_ATTR + '] ' + hostSel('conversationRoot') + suffix
    }

    /* 面板本体声明：`[data-capyclaw-chat-panel]{...}` 与停靠态会话根 `html[data-capyclaw-chat-docked] ...{...}`
     * 共用同一组声明（保留 `[data-capyclaw-chat-panel]{` 这条规则形态，兼容现有断言）。 */
    var PANEL_FIXED_PROPS = [
      'position:fixed !important;',
      'left:var(' + V_LEFT + ',0px) !important;',
      'top:var(' + V_TOP + ',0px) !important;',
      'right:auto !important;',
      'bottom:auto !important;',
      'width:var(' + V_WIDTH + ',0px) !important;',
      'height:var(' + V_HEIGHT + ',0px) !important;',
      'min-width:0 !important;',
      'min-height:0 !important;',
      'max-width:none !important;',
      'max-height:none !important;',
      'margin:0 !important;',
      'z-index:' + PANEL_LAYER + ' !important;',
      'display:flex !important;',
      'flex-direction:column !important;',
      'overflow:hidden !important;',
      'border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18)) !important;',
      'border-right:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18)) !important;',
    ].join('')

    var CSS = [
      /* 停靠态：面板脱离文档流，按 :root 的变量投影到侧栏列上。
       * 关键——除了这四边 + 尺寸，其余布局属性一律沿用原生（flex 列、内部滚动、粘底座位）。 */
      '[' + PANEL_ATTR + ']{' + PANEL_FIXED_PROPS + '}',
      'html[' + DOCK_ATTR + '] ' + hostSel('conversationRoot') + '{' + PANEL_FIXED_PROPS + '}',
      /* 侧栏列为面板让出底部空间（非占满形态）：只加内边距，不动它的子节点。 */
      '[' + HOST_ATTR + ']{',
      'padding-bottom:var(' + V_SPACE + ',0px) !important;',
      '}',
      /* 顶部区域保留（2026-11-27 用户要求）：这条 header 同时是**会话标题行 +
       * 对话/轨迹/上下文页签**，不能连坐藏掉。改成窄栏版：内边距收紧、页签压缩，
       * 并退出窗口拖拽区（macOS 上 data-window-drag 会变成 -webkit-app-region:drag）。
       * 页签塞不下时不插手：换行 / 收进「… 更多」全交给宿主的 visibleViewLimit。 */
      panelRules(' > header') + '{',
      'display:grid !important;',
      'flex:0 0 auto !important;',
      'min-height:0 !important;',
      'padding:6px 10px 0 !important;',
      '-webkit-app-region:no-drag !important;',
      '}',
      panelRules(' > header ' + hostSel('titleRow')) + '{',
      'min-height:26px !important;',
      'padding-inline-start:0 !important;',
      /* 窄栏里挤不下就换行。原生 header 是 grid 两列 + 右列 flex:none，
       * 408px 宽时那排上下文芯片（附件 / 工作区 / 分组）整排向右溢出、
       * 直接压在右主区上（2026-11-30 用户报「顶栏和别的窗口重叠」）。
       * 这里只让它在停靠态可换行，主区形态一个字不动。 */
      'flex-wrap:wrap !important;',
      'row-gap:4px !important;',
      '}',
      panelRules(' > header ' + hostSel('titleCluster')) + '{',
      'flex:1 1 auto !important;',
      'min-width:0 !important;',
      '}',
      panelRules(' > header ' + hostSel('headerUtilities')) + '{',
      'flex:0 1 auto !important;',
      'flex-wrap:wrap !important;',
      'margin-left:0 !important;',
      'min-width:0 !important;',
      'row-gap:4px !important;',
      '}',
      panelRules(' > header ' + hostSel('headerUtilities') + ' > *') + '{',
      'max-width:100% !important;',
      '}',
      panelRules(' > header ' + hostSel('conversationTabs')) + '{',
      'margin-top:2px !important;',
      'margin-bottom:6px !important;',
      'padding-left:0 !important;',
      'gap:8px 16px !important;',
      '}',
      panelRules(' ' + hostSel('conversationTabs')) + '{',
      'gap:16px !important;',
      'min-height:0 !important;',
      '}',
      panelRules(' ' + hostSel('conversationTabs') + ' > [role="tab"]') + '{',
      'flex:0 0 auto !important;',
      'min-height:26px !important;',
      'margin:0 !important;',
      'padding:5px 6px !important;',
      'white-space:nowrap !important;',
      '}',
      /* 座位（[data-composer-seat]）的定位**一个字都不改**：现版 dsh 的座位是
       * scrollBody 里的 `position:sticky; bottom:0; margin-top:auto`
       * （ConversationRoot.module.css）——滚动时钉在滚动容器底边，这正是主区里
       * 「输入框不随消息滚」的原生机制。DOM 原地不动，这套结构天然成立。
       * 教训：chat-dock 那套「座位回文档流 position:relative」是给旧版 fixed 底座写的，
       * 照抄到现版会把 sticky 打掉，座位掉进消息流跟着滚（用户报过）。 */
      /* 输入框底下那排统计（轮数 / tok/s / 上下文 / 缓存命中率）**必须原样保留**
       * （2026-11-30 用户要求）。旧实现把它 display:none 藏掉了，这里明确不藏。 */
      /* 宿主给输入框卡片留的居中边距 / 最大宽度在窄侧栏里就是两条空带，铺满即可。 */
      panelRules(' ' + hostSel('composerCard')) + '{',
      'max-width:none !important;',
      'margin-left:0 !important;',
      'margin-right:0 !important;',
      '}',
      /* 占位卡：主区被全局面板（插件页等）占用、会话面板被宿主整棵卸载时，
       * 左列不是「空白」而是「这里本该有聊天窗」。不是错误态，所以不用红条配色，
       * 用一圈虚线 + 一行说明 + 一个回对话的按钮。 */
      '[' + PLACEHOLDER_ATTR + ']{',
      'position:fixed;',
      'box-sizing:border-box;',
      'display:flex;',
      'flex-direction:column;',
      'align-items:center;',
      'justify-content:center;',
      'gap:10px;',
      'padding:16px;',
      'z-index:' + PANEL_LAYER + ';',
      'color:inherit;',
      'font:inherit;',
      'text-align:center;',
      'background:transparent;',
      'border:1px dashed var(--dsw-alias-border-l1,rgba(127,127,127,.30));',
      'border-radius:10px;',
      '}',
      '[' + PLACEHOLDER_ATTR + '] > .title{font-size:13px;font-weight:600;}',
      '[' + PLACEHOLDER_ATTR + '] > .detail{font-size:12px;line-height:1.5;opacity:.65;max-width:280px;}',
      '[' + PLACEHOLDER_ATTR + '] > .action{',
      'padding:6px 14px;border-radius:8px;cursor:pointer;font:inherit;font-size:12px;',
      'color:inherit;background:rgba(127,127,127,.16);',
      'border:1px solid rgba(127,127,127,.42);',
      '}',
      '[' + PLACEHOLDER_ATTR + '] > .action:hover{background:rgba(127,127,127,.26);}',
    ].join('')

    /* ── 可见失败提示：装不上时不再只往控制台丢一行 warn ──
     * 两种调用方式：
     *   reportFailure(REASON.NO_PANEL)                → 用原因码查文案
     *   reportFailure(REASON.HIJACKED, '跑偏 12px/0px') → 文案 + 细节
     *   reportFailure('自由文本')                      → 兼容旧调用（测试/宿主兜底） */
    var noticeEl = null
    var lastReason = null

    function clearFailure() {
      try {
        if (!noticeEl) noticeEl = document.querySelector('[' + NOTICE_ATTR + ']')
        if (noticeEl && noticeEl.parentElement) noticeEl.parentElement.removeChild(noticeEl)
      } catch (error) { /* 忽略 */ }
      noticeEl = null
      try {
        lastReason = null
        if (typeof window !== 'undefined' && window.__capyclawChatSlot) window.__capyclawChatSlot.reason = null
      } catch (error) { /* 忽略 */ }
    }

    function failureText(code, detail) {
      var base = REASON_TEXT[code]
      if (!base) return String(code || '')        /* 自由文本原样透出 */
      return detail ? base + '：' + detail : base
    }

    function reportFailure(code, detail) {
      if (typeof document === 'undefined') return
      var text = failureText(code, detail)
      lastReason = { code: String(code || ''), detail: detail ? String(detail) : '', text: text }
      try {
        if (typeof window !== 'undefined' && window.__capyclawChatSlot) window.__capyclawChatSlot.reason = lastReason
      } catch (error) { /* 忽略 */ }
      try {
        if (!noticeEl || noticeEl.isConnected === false) {
          noticeEl = document.createElement('div')
          noticeEl.setAttribute(NOTICE_ATTR, '')
          noticeEl.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483000;'
            + 'max-width:320px;padding:8px 10px;border-radius:8px;background:rgba(178,42,42,.94);'
            + 'color:#fff;font:12px/1.5 system-ui,-apple-system,sans-serif;'
            + 'box-shadow:0 4px 16px rgba(0,0,0,.32);pointer-events:none;'
          document.body.appendChild(noticeEl)
        }
        noticeEl.textContent = '聊天窗停靠未生效：' + text
      } catch (error) { /* 提示画不出来也不影响主流程 */ }
    }

    /* ── 全局面板占用主区时的占位卡 ────────────────────────────────────────
     * 背景（2026-11-30 用户问「为什么预览插件时左边聊天窗就消失了」）：
     * 主区是 root 作用域的 keyed 槽位（dsh-client-ui-layout 的 AppFrame），同一时刻只渲染
     * 一条注册：`conversation` 或某个全局面板（插件页 `plugins` 就是其中之一）。插件页打开时
     * 会话面板整棵从 DOM 卸载，本插件的投影对象没了——于是左列空白，且 12 拍后弹红条。
     * 那不是故障，是宿主的结构行为；所以这里不报错，改成一张「返回对话」占位卡。
     *
     * 判据：优先读宿主布局服务的 `panelInfo.activePanelId`（真源，selectPanel 改的就是它），
     * 读不到再退回主区面板上的 `data-global-panel` 属性（AppFrame 直接渲染出来的）。 */
    var layoutService = null
    var panelInfoService = null

    /* ctx 是 Cordis Proxy：没在 inject 里声明的服务直接点属性会抛
     * `cannot get property "x" without inject`。按路径取：
     * `ctx.reflect.get(path, false)` 优先（不受 inject 门禁、缺服务给 undefined），
     * 单段名再退 ctx.get()。第二跳（`layout.panelInfo`）**必须**走完整路径，
     * 否则 traceable 代理按 `layout.panelInfo` 检查 inject 直接抛。 */
    function readServicePath(ctx, path) {
      var full = String(path || '')
      if (!full) return null
      var parts = full.split('.')
      if (parts.length > 1) {
        /* reflect.get 不展开点路径：逐段取值（与 portal-hud 的服务解析同一语义）。 */
        var cur = null
        try {
          if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') cur = ctx.reflect.get(parts[0], false)
        } catch (error) { cur = null }
        if (!cur) {
          try { if (ctx && typeof ctx.get === 'function') cur = ctx.get(parts[0]) } catch (error) { cur = null }
        }
        for (var i = 1; i < parts.length; i += 1) {
          if (!cur) return null
          try { cur = cur[parts[i]] } catch (error) { return null }
        }
        return cur || null
      }
      try {
        var reflect = ctx && ctx.reflect
        if (reflect && typeof reflect.get === 'function') {
          var hit = reflect.get(full, false)
          if (hit) return hit
        }
      } catch (error) { /* 老宿主：落到 ctx.get */ }
      try {
        if (ctx && typeof ctx.get === 'function') return ctx.get(full) || null
      } catch (error) { return null }
      return null
    }

    function globalPanelActive() {
      try {
        if (panelInfoService && typeof panelInfoService.getSnapshot === 'function') {
          var info = panelInfoService.getSnapshot()
          var id = info ? info.activePanelId : null
          if (id !== null && id !== undefined) return true
        }
      } catch (error) { /* 读不到就退回 DOM 判据 */ }
      return hostSelOn('globalPanel')
    }

    /** 让主区回到会话：官方接口是 selectPanel(null)（null = 不选任何面板 = 会话）。 */
    function returnToConversation() {
      try {
        if (layoutService && typeof layoutService.selectPanel === 'function') {
          layoutService.selectPanel(null)
          return true
        }
      } catch (error) { /* 落到 DOM 兜底 */ }
      /* 兜底：点侧栏第一个会话行，等价于用户点会话（openSession 也会 selectPanel(null)）。 */
      try {
        var row = document.querySelector('[data-row-key^="session:"]')
        if (row && typeof row.click === 'function') { row.click(); return true }
      } catch (error) { /* 落到失败说明 */ }
      return false
    }

    var placeholderEl = null
    var placeholderHost = null

    function hidePlaceholder() {
      if (placeholderEl) {
        try { if (placeholderEl.parentElement) placeholderEl.parentElement.removeChild(placeholderEl) } catch (error) { /* 忽略 */ }
        placeholderEl = null
      }
      if (placeholderHost) {
        try { placeholderHost.removeAttribute(HOST_ATTR) } catch (error) { /* 忽略 */ }
        placeholderHost = null
        try { document.documentElement.style.removeProperty(V_SPACE) } catch (error) { /* 忽略 */ }
      }
    }

    function buildPlaceholder() {
      if (typeof document === 'undefined') return null
      var card = document.createElement('div')
      card.setAttribute(PLACEHOLDER_ATTR, '')
      card.setAttribute('role', 'status')

      var title = document.createElement('div')
      title.className = 'title'
      title.textContent = '插件页已打开'

      var detail = document.createElement('div')
      detail.className = 'detail'
      detail.textContent = '主区被全局面板占用，聊天窗暂时没有内容可显示；看完插件点下面回到对话。'

      var action = document.createElement('button')
      action.className = 'action'
      action.type = 'button'
      action.textContent = '返回对话'
      function press(event) {
        try { if (event && typeof event.preventDefault === 'function') event.preventDefault() } catch (error) { /* 忽略 */ }
        if (returnToConversation()) return
        detail.textContent = '返回失败：请点侧栏里的会话，或顶部的会话页签。'
      }
      try {
        if (typeof action.addEventListener === 'function') action.addEventListener('click', press)
        else action.onclick = press
      } catch (error) { action.onclick = press }

      card.appendChild(title)
      card.appendChild(detail)
      card.appendChild(action)
      return card
    }

    /* ── 自检入口：排查时只需要看这一个对象 ──
     * 控制台：`__capyclawChatSlot.diagnose()`
     *   mode      'fill' 占满整列 / 'dock' 贴列底 220–520px / null 当前未停靠
     *   anchors   契约表逐项在场与否（false 的那项去看 HOST_CONTRACT[key].degrade）
     *   reason    最近一次失败原因码 + 细节（null 表示没失败）
     *   active    面板是否已标记 / 侧栏列是否被让出底部空间
     *   geometry  当前写进 :root 的五个变量（停靠的最终结果）
     * 这不是调试彩蛋，是「出问题时不用猜」的唯一入口。 */
    var lastState = {
      mode: null, active: false, geometry: {}, columnSource: null,
      sawChat: null, sawColumn: null, anchorLevel: null, anchorSummary: null,
    }

    function diagnose() {
      var panel = null
      try { panel = document.querySelector('[' + PANEL_ATTR + ']') } catch (error) { panel = null }
      var geometry = {}
      try {
        var root = document.documentElement
        geometry = {
          left: root.style.getPropertyValue(V_LEFT) || null,
          top: root.style.getPropertyValue(V_TOP) || null,
          width: root.style.getPropertyValue(V_WIDTH) || null,
          height: root.style.getPropertyValue(V_HEIGHT) || null,
          space: root.style.getPropertyValue(V_SPACE) || null,
        }
      } catch (error) { /* 忽略 */ }
      return {
        package: PACKAGE_ID,
        version: '(client)',
        mode: lastState.mode,
        active: !!(panel && lastState.active),
        panel: panel ? { marked: true, connected: panel.isConnected !== false } : { marked: false },
        /* 全局面板占用主区时：occupied=true、placeholder=true、红条不报——这时左列是占位卡，
         * 不是故障。两者都为 false 且 active=false 才是「面板丢了，还没认出来为什么」。 */
        occupied: globalPanelActive(),
        placeholder: !!placeholderEl,
        /* 侧栏列是靠哪一级锚点认出来的：foot / sessions / name / null（没认出来）。
         * 平台差异（例如 macOS 上底行类名对不上）在这里一眼可见。 */
        columnSource: lastState.columnSource,
        /* 最近一拍看到的中间量：会话面板在不在、侧栏列认没认出来。
         * 「左侧什么都没有也不报错」时，看这两个布尔就知道卡在哪一步。 */
        sawChat: lastState.sawChat,
        sawColumn: lastState.sawColumn,
        /* 这一拍锚点停在哪一级（tabs+content / parent / ancestor / panel / main / shell），
         * 以及每级实测尺寸的摘要——「找不到会话面板」时先看这两项。 */
        anchorLevel: lastState.anchorLevel,
        anchorSummary: lastState.anchorSummary,
        anchors: probeHost(),
        contract: HOST_CONTRACT,
        reason: lastReason,
        geometry: geometry,
      }
    }

    /** 侧栏列被整体卸掉 / 折叠 / drawer 形态时，把面板还给原生布局。 */
    function resetDock(marked) {
      /* 文档级停靠标记无条件摘掉（即使这次没有 marked）：否则它会残留在 html 上，
       * 下一棵会话根会在 JS 标记之前就被 CSS 按旧几何投影到左列。 */
      try { document.documentElement.removeAttribute(DOCK_ATTR) } catch (error) { /* 忽略 */ }
      if (!marked) return
      lastState.mode = null
      lastState.active = false
      lastState.geometry = {}
      try { marked.node.removeAttribute(PANEL_ATTR) } catch (error) { /* 忽略 */ }
      try { marked.host.removeAttribute(HOST_ATTR) } catch (error) { /* 忽略 */ }
      try {
        var root = document.documentElement
        root.style.removeProperty(V_LEFT)
        root.style.removeProperty(V_TOP)
        root.style.removeProperty(V_WIDTH)
        root.style.removeProperty(V_HEIGHT)
        root.style.removeProperty(V_SPACE)
      } catch (error) { /* 忽略 */ }
    }

    function mount(page) {
      page.style(STYLE_ID, CSS)

      var alive = true
      var marked = null          // { node, host, key }
      var timer = 0
      var misses = 0
      var observer = null
    var resizeObserver = null
    var observedBoxEl = null
      /* 跑偏自检的连击计数：一次量偏不算数（开局布局没定），连续两次才认定劫持。 */
      var driftStrikes = 0

      function setVar(name, value) {
        try { document.documentElement.style.setProperty(name, value) } catch (error) { /* 忽略 */ }
      }

      function isFillMode() {
        /* 占满门控：Windows 标题栏 + 菜单栏在场（侧栏内容已被区域映射搬走，列是空的），
         * 非 drawer、非折叠。此时聊天窗吃掉整列高度（用户要求「占满全部空间」）。
         * 判据全部来自 HOST_CONTRACT（titlebar / menu / drawer / collapsed）。 */
        try {
          if (!hostAttrOn('titlebar')) return false
          if (!hostSelOn('menu')) return false
          if (hostAttrOn('drawer')) return false
          if (hostSelOn('collapsed')) return false
          return true
        } catch (error) { return false }
      }

      /* 占位卡：几何沿用「如果聊天窗在这儿会长什么样」——标题栏形态占满整列，
       * 其余形态 220–520px 贴列底，并让列留出同样的空位（与停靠态一致，不跳）。 */
      function showPlaceholder() {
        var box = null
        try { box = KIT.sidebarPanel() } catch (error) { box = null }
        if (!box || !box.el || !box.rect) { hidePlaceholder(); return }
        var rect = box.rect
        if (!isFinite(rect.width) || !isFinite(rect.height) || rect.width < 120 || rect.height < 160) {
          hidePlaceholder()
          return
        }
        if (!placeholderEl || placeholderEl.isConnected === false) {
          placeholderEl = buildPlaceholder()
          if (!placeholderEl) return
          try { document.body.appendChild(placeholderEl) } catch (error) { placeholderEl = null; return }
        }
        var fill = isFillMode()
        var height = fill ? rect.height : Math.min(Math.max(220, rect.height * 0.42), 520)
        var top = fill ? rect.top : rect.top + rect.height - height
        try {
          var boxStyle = placeholderEl.style
          boxStyle.left = Math.round(rect.left) + 'px'
          boxStyle.top = Math.round(top) + 'px'
          boxStyle.width = Math.round(rect.width) + 'px'
          boxStyle.height = Math.round(height) + 'px'
        } catch (error) { /* 忽略 */ }
        if (placeholderHost && placeholderHost !== box.el) {
          try { placeholderHost.removeAttribute(HOST_ATTR) } catch (error) { /* 忽略 */ }
        }
        placeholderHost = box.el
        try {
          if (fill) {
            if (box.el.hasAttribute(HOST_ATTR)) box.el.removeAttribute(HOST_ATTR)
            setVar(V_SPACE, '0px')
          } else {
            if (!box.el.hasAttribute(HOST_ATTR)) box.el.setAttribute(HOST_ATTR, '')
            setVar(V_SPACE, Math.round(height) + 'px')
          }
        } catch (error) { /* 忽略 */ }
      }

      function place() {
        if (!alive || !KIT) return
        if (typeof document === 'undefined' || !document.documentElement) return

        /* drawer 形态：侧栏是临时浮层，别跟着它跑。 */
        try { if (hostAttrOn('drawer')) { resetDock(marked); marked = null; hidePlaceholder(); return } } catch (error) { /* 忽略 */ }

        var anchor = readConversationAnchor()
        var chat = anchor.node
        lastState.sawChat = !!chat
        lastState.anchorLevel = anchor.level || (anchor.shell ? 'shell' : null)
        lastState.anchorSummary = anchor.summary || null
        if (!chat) {
          /* 全局面板（插件页 / 市场等）占用主区：宿主把会话面板整棵卸载了——keyed 槽位
           * 同一时刻只渲染一条注册（AppFrame 的 entryKey 单选）。这不是故障：
           * 不计数、不报错，左列改放「返回对话」占位卡。 */
          if (globalPanelActive()) {
            misses = 0
            clearFailure()
            if (marked) { resetDock(marked); marked = null }
            showPlaceholder()
            return
          }
          hidePlaceholder()
          /* 会话还在（hero / 首屏渲染中）：没有正文、但页签或会话记号还在，说明这块面板
           * 只是还没量出可停靠的尺寸。继续等下一拍，不按「12 拍报死」处理。 */
          if (anchor.shell) {
            misses = 0
            return
          }
          /* 面板还没渲染出来：不清标记（React 换树有短暂空档），记账等下一拍。 */
          misses += 1
          /* 报死时把实测尺寸带上（例如「候选 0×0 / 4 个」、「候选 无尺寸 / 0 个」）：
           * 用户看得懂，截图就能看出所有候选都没过可见性判据，不用再猜。 */
          if (misses === 12) reportFailure(REASON.NO_PANEL, anchor.summary)
          return
        }

        hidePlaceholder()

        var box = null
        try { box = KIT.sidebarPanel() } catch (error) { box = null }
        lastState.columnSource = box ? (box.source || null) : null
        lastState.sawColumn = !!box
        if (!box || !box.el || !box.rect) {
          /* 侧栏列没出来（折叠 / 首装 / web 窄屏）：保持原生，不误报。 */
          if (marked) { resetDock(marked); marked = null }
          return
        }

        var rect = box.rect
        if (!isFinite(rect.width) || !isFinite(rect.height) || rect.width < 120 || rect.height < 160) {
          if (marked) { resetDock(marked); marked = null }
          return
        }

        /* 侧栏列是**活盒子**：顶栏/芯片出现、拖宽、折叠都会改它的矩形，而节点增减
         * 未必发生。ResizeObserver 盯住这一列，尺寸一变就重排（空态压住芯片行就是
         * 这里漏了：开局量到的还是没排好的旧盒子）。 */
        try {
          if (resizeObserver) {
            /* React 会替换侧栏列节点：观察新节点前先解除旧节点，避免观察者长期持有已卸载子树。 */
            if (observedBoxEl && observedBoxEl !== box.el) {
              try { resizeObserver.unobserve(observedBoxEl) } catch (error) { /* 忽略 */ }
            }
            observedBoxEl = box.el
            resizeObserver.observe(box.el)
          }
        } catch (error) { /* 忽略 */ }

        var fill = isFillMode()
        var height = fill ? rect.height : Math.min(Math.max(220, rect.height * 0.42), 520)
        var top = fill ? rect.top : rect.top + rect.height - height
        var key = [Math.round(rect.left), Math.round(top), Math.round(rect.width), Math.round(height), fill ? 'f' : 'd'].join('|')

        if (marked && marked.node !== chat) {
          /* React 换了面板节点：旧节点上的标记摘掉（它可能已被卸载）。 */
          try { marked.node.removeAttribute(PANEL_ATTR) } catch (error) { /* 忽略 */ }
          marked = null
        }

        if (!marked) {
          marked = { node: chat, host: box.el, key: '' }
        } else if (marked.host !== box.el) {
          try { marked.host.removeAttribute(HOST_ATTR) } catch (error) { /* 忽略 */ }
          marked.host = box.el
          marked.key = ''
        }

        if (marked.key !== key) {
          setVar(V_LEFT, Math.round(rect.left) + 'px')
          setVar(V_TOP, Math.round(top) + 'px')
          setVar(V_WIDTH, Math.round(rect.width) + 'px')
          setVar(V_HEIGHT, Math.round(height) + 'px')
          setVar(V_SPACE, fill ? '0px' : Math.round(height) + 'px')
          marked.key = key
        }

        try {
          if (!chat.hasAttribute(PANEL_ATTR)) chat.setAttribute(PANEL_ATTR, '')
          if (fill) { if (box.el.hasAttribute(HOST_ATTR)) box.el.removeAttribute(HOST_ATTR) }
          else if (!box.el.hasAttribute(HOST_ATTR)) box.el.setAttribute(HOST_ATTR, '')
          /* 文档级停靠标记：与几何变量一起跨会话保留，切会话时新根第一帧就被 CSS 命中。 */
          if (!document.documentElement.hasAttribute(DOCK_ATTR)) document.documentElement.setAttribute(DOCK_ATTR, '')
        } catch (error) { /* 忽略 */ }

        misses = 0
        clearFailure()

        /* 自检快照：diagnose() 读的就是这一份，别再另算一遍几何 */
        lastState.mode = fill ? 'fill' : 'dock'
        lastState.active = true
        lastState.geometry = {
          left: Math.round(rect.left) + 'px',
          top: Math.round(top) + 'px',
          width: Math.round(rect.width) + 'px',
          height: Math.round(height) + 'px',
          space: fill ? '0px' : Math.round(height) + 'px',
        }

        /* 自检：祖先链上若长出 transform/contain，fixed 会被关进那个包含块里，
         * 面板就会跑偏。跑偏不静默——撤停靠 + 说清原因，让用户看得见。
         * 只在真实浏览器里跑（要真实布局）；单测的假 DOM 没有重排，矩形不会变。 */
        try {
          if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
            var got = chat.getBoundingClientRect()
            var dx = Math.abs(got.left - rect.left)
            var dy = Math.abs(got.top - top)
            if (dx > 2 || dy > 2) {
              /* 开局那一两拍量到的是旧矩形，一次就判死会把好好的停靠撤掉（撤了也没了
               * border-top 分界）。连击两次才认，中间重排一次。 */
              driftStrikes += 1
              if (driftStrikes >= 2) {
                driftStrikes = 0
                resetDock(marked)
                marked = null
                reportFailure(REASON.HIJACKED, '跑偏 ' + Math.round(dx) + 'px/' + Math.round(dy) + 'px')
              } else {
                schedule()
              }
            } else {
              driftStrikes = 0
            }
          }
        } catch (error) { /* 忽略 */ }
      }

      function schedule() {
        if (!alive || timer) return
        timer = setTimeout(function () { timer = 0; place() }, 80)
      }

      /* React 换节点必须**当场**补标记：observer 回调是微任务，跑在绘制之前，
       * 新面板这一帧就已经在侧栏位置上了，主区来不及把它画出来（否则切会话闪一下）。
       * 只监听 childList：我们写的属性不在观察范围内，不会自激。 */
      try {
        observer = new MutationObserver(function () {
          if (!alive) return
          /* 面板还在、标记还在、尺寸没变 → 一次读操作就够，不重复写样式。 */
          if (marked && marked.node.isConnected !== false && marked.node.hasAttribute(PANEL_ATTR)) {
            var again = null
            try { again = KIT.conversationRoot() } catch (error) { again = null }
            if (again === marked.node) return
          }
          place()
        })
        observer.observe(document.body, { childList: true, subtree: true })
      } catch (error) { observer = null }

      /* 列盒子尺寸的变化只有 ResizeObserver 看得见（MutationObserver 只管节点增减）。
       * 观察目标在 place() 里挂，这里只管建表和拆除。 */
      try {
        if (typeof ResizeObserver === 'function') {
          resizeObserver = new ResizeObserver(function () { schedule() })
        }
      } catch (error) { resizeObserver = null }

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', schedule)
      }

      /* 首帧：面板可能还没渲染出来，先同步试一次，再用 observer/兜底定时器补。
       * 开局这段必须**无条件下重排**，不能「贴上标记就不再量」：加载瞬间侧栏的
       * 顶栏/芯片还没排好，那一刻量到的是旧列矩形，只量一次就会把这个错位置一直
       * 留到用户切会话（2026-11-30 用户报「刚加载压住文件夹那排，切一下会话又正常」）。 */
      place()
      var boot = setInterval(function () {
        if (!alive) return
        place()
      }, 250)
      var bootStop = setTimeout(function () { try { clearInterval(boot) } catch (error) { /* 忽略 */ } }, 6000)

      return function () {
        if (!alive) return
        alive = false
        try { clearTimeout(timer) } catch (error) { /* 忽略 */ }
        try { clearInterval(boot) } catch (error) { /* 忽略 */ }
        try { clearTimeout(bootStop) } catch (error) { /* 忽略 */ }
        try { if (observer) observer.disconnect() } catch (error) { /* 忽略 */ }
        try { if (resizeObserver) resizeObserver.disconnect() } catch (error) { /* 忽略 */ }
        observedBoxEl = null
        try { if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('resize', schedule) } catch (error) { /* 忽略 */ }
        resetDock(marked)
        marked = null
        hidePlaceholder()
        clearFailure()
      }
    }

    function install(ctx) {
      if (!KIT || typeof KIT.effect !== 'function') {
        reportFailure(REASON.NO_KIT)
        return function () { /* 没装上也没有可拆的 */ }
      }
      /* 布局服务：占位卡靠它判断主区是否被全局面板占用（panelInfo.activePanelId），
       * 「返回对话」靠它调 selectPanel(null)。拿不到就走 DOM 兜底，不影响停靠。 */
      layoutService = readServicePath(ctx, 'layout')
      panelInfoService = readServicePath(ctx, 'layout.panelInfo')
      var page = KIT.effect(ctx, 'chat-slot: chat dock', function (p) {
        p.style(STYLE_ID, CSS)
        return mount(p)
      })
      return function () {
        try { page.dispose() } catch (error) { /* 忽略 */ }
        hidePlaceholder()
        layoutService = null
        panelInfoService = null
        clearFailure()
      }
    }

    module.exports = {
      install: install,
      reportFailure: reportFailure,
      clearFailure: clearFailure,
      diagnose: diagnose,
      PANEL_ATTR: PANEL_ATTR,
      DOCK_ATTR: DOCK_ATTR,
      HOST_ATTR: HOST_ATTR,
      PLACEHOLDER_ATTR: PLACEHOLDER_ATTR,
      PANEL_LAYER: PANEL_LAYER,
      STYLE_ID: STYLE_ID,
      REASON: REASON,
      CONTRACT: HOST_CONTRACT,
      CSS: CSS,
    }
    var DOCK = module.exports

    return {
      name: 'chat-slot',
      apply: function (ctx) {
        /* 让位标记：caption-map 见到它就跳过自带的停靠实现（同 id 只挂一个 owner）。 */
        try { window.__CAPYCLAW_CHAT_DOCK_OWNER__ = PACKAGE_ID } catch (error) { /* 忽略 */ }
        /* 自检入口：出问题时用户在控制台跑 __capyclawChatSlot.diagnose()，不用猜。 */
        try {
          window.__capyclawChatSlot = {
            diagnose: diagnose,
            reason: lastReason,
            CONTRACT: HOST_CONTRACT,
            REASON: REASON,
          }
        } catch (error) { /* 忽略 */ }
        var dispose = null
        try { dispose = install(ctx) } catch (error) {
          reportFailure((error && error.message) || String(error))
        }
        return function () {
          try { if (typeof dispose === 'function') dispose() } catch (error) { /* 忽略 */ }
          try { if (window.__CAPYCLAW_CHAT_DOCK_OWNER__ === PACKAGE_ID) delete window.__CAPYCLAW_CHAT_DOCK_OWNER__ } catch (error) { /* 忽略 */ }
        }
      },
      install: DOCK.install,
      reportFailure: DOCK.reportFailure,
      clearFailure: DOCK.clearFailure,
      diagnose: DOCK.diagnose,
      PANEL_ATTR: DOCK.PANEL_ATTR,
      DOCK_ATTR: DOCK.DOCK_ATTR,
      HOST_ATTR: DOCK.HOST_ATTR,
      PLACEHOLDER_ATTR: DOCK.PLACEHOLDER_ATTR,
      PANEL_LAYER: DOCK.PANEL_LAYER,
      STYLE_ID: DOCK.STYLE_ID,
      REASON: DOCK.REASON,
      CONTRACT: DOCK.CONTRACT,
      CSS: DOCK.CSS,
    }
  },
})
