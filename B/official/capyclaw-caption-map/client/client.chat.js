/*
 * @capyclaw/caption-map / client.chat.js —— 聊天窗停靠（纯前端搬迁）。
 *
 * 只做一件事：把会话面板（`[data-conversation-content]` 的父节点 —— 「标题 + 页签 +
 * 正文 + 输入框」那一整块）搬进侧栏列底部的一个槽里。宽度跟着侧栏列走，高度占一截，
 * 正文照旧由 dsh 自己渲染、自己滚动，输入框照旧在面板底部。
 *
 * 和老 @capyclaw/chat-dock 的区别：没有浮窗外壳、没有「钉住 / 收起 / 召回按钮」、
 * 没有主区舞台协议（capyclaw:stage）、没有 localStorage 几何账本、没有拖动。
 * 那套是为「能拖、能收、跟着 portal-hud 换页重钉」准备的；现在只要「搬过去、
 * 一直待着」，于是整份实现就只剩：找列 → 建槽 → 搬 → 盯住 React 换节点 → 拆。
 *
 * 但「盯住 React 换节点」正是 chat-dock 交过学费的地方，稳定性机制必须原样继承
 * （回归用例见 test/chat-slot.test.mjs）：
 *   1. 容错补丁打 swallowed 标记：React 来摘已被搬走的孩子时不抛错，并记下
 *      `__capyclawChatSwallowed` —— 这是「React 已经卸载它」的凭证；
 *   2. 僵尸只摘不复活：被卸载的旧面板绝不能搬回原父 —— 搬回去就复活在主区，
 *      比槽里的新面板大，conversationRoot（largestVisible）下一拍又选它 →
 *      新旧轮流重钉的死循环（chat-dock 用户报过的「点其他会话卡死」）；
 *   3. 两拍断环 prevPanel：上一拍刚换下的节点这一拍又被选中（过渡态）先不换回；
 *      记忆只由真正的重钉覆盖或断环分支消费，自身确认拍不清（自己搬节点也触发
 *      observer，清了断环就失效）；
 *   4. 同层守卫：侧栏列被整体卸掉（面板连槽脱离文档）时先搬回原父保住会话节点；
 *   5. healStale：装填时收拾上一版留下的钉子（热更只换脚本没跑拆卸的情形）；
 *   6. 监听面不只 childList：还有 style/class（侧栏折叠展开是 class 变化、不增减
 *      节点），documentElement 的 drawer/collapse 属性在 body 子树外单独盯；
 *   7. 开局重试 40×250ms：apply 时侧栏/会话可能还没渲染出来，observer 是主路径，
 *      这是保险；
 *   8. 同步搬迁 + 一批一次：重钉在 observer 回调里当场做（微任务、先于绘制），防抖
 *      只留给「这一拍没钉成」的补试——防抖后再搬 = 切会话时主区先闪一下聊天窗；
 *      同批多次回调用 queueMicrotask 合并成一次 place，免得断环刚清记忆就被第二次
 *      place 换回去；
 *   9. 座位定位一个字不改：现版座位是滚动容器里的 sticky bottom:0，覆盖成
 *      relative 会把输入框打进消息流、跟着滚动（chat-dock 的旧规则是给旧版
 *      fixed 底座写的，不能照抄）。
 *
 * 装载协议：包内分块。`__ModuleLoader__.load({ id, chunk: 'client.chat.js', factory })`，
 * 由同包的 `client/client.js` 在 apply 里 `require.async('./client.chat.js')` 取 install()。
 * 注意：分块注册也必须带 id（包名）——加载器用 `chunkId(registration.id, chunk)` 当
 * 模块键，缺了 id 就注册到 "undefined/client.chat.js"，importChunk 等不到而报
 * 「loaded without registering」。
 * 页面改动全部走 @capyclaw/window-kit 的账本（`WINDOW_KIT.effect`），停用即还原。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/caption-map',
  chunk: 'client.chat.js',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    /* 底座依赖：几何探针 + 页面账本在 @capyclaw/window-kit。win32 / 纯 web 外部模块在场且
     * 有效时直接用它（单一真源）。macOS 的 boot graph 不含 window-kit（dsh.client.external
     * 只负责排序、不会把模块加进去），且 require 缺失模块时可能返回 undefined / 不完整对象
     * 而非抛错——只靠 catch 兜底会漏。故先无条件构建内联最小面（与 window-kit 同判据：
     * largestVisible / mainPanel / sidebarPanel / conversationRoot / effect），仅当外部模块
     * 三个关键面齐全才覆盖。这正是 0.1.x mac「侧栏空白、聊天窗没搬」的根因修复。 */
    var INLINE_KIT = (function () {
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
        /* 侧栏列（footer 的父级）。与 window-kit 同判据：折叠轨 / 底行全藏时算不在。 */
        function sidebarPanel() {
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
              el: col, foot: foot, rect: r,
              footRect: { top: anchorTop, bottom: anchorTop + anchorH, height: anchorH,
                width: fr.width > 0 ? fr.width : r.width, left: r.left, right: r.right },
              footRelocated: !inFlow,
            }
          } catch (error) { return null }
        }
        function conversationRoot() {
          var hit = largestVisible('[data-conversation-content]', 120, 80, function (body) {
            return body.parentElement || body
          })
          return hit ? hit.node : null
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
              console.warn('[caption-map] 聊天窗停靠装填失败：', error && error.message)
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
          conversationRoot: conversationRoot,
          effect: pageEffect,
        }
      })()
    var WINDOW_KIT = INLINE_KIT
    try {
      var ext = require('@capyclaw/window-kit')
      if (ext && typeof ext.effect === 'function' && typeof ext.conversationRoot === 'function'
        && typeof ext.sidebarPanel === 'function') WINDOW_KIT = ext
    } catch (error) { /* 外部缺席 / 抛错 → 保留内联最小面 */ }

    var SLOT_ATTR = 'data-capyclaw-chat-slot'
    var PANEL_ATTR = 'data-capyclaw-chat-panel'
    var STYLE_ID = 'capyclaw-chat-slot-style'
    /** 槽高：跟着侧栏列高走，两头夹住；短窗口不至于把会话列表挤没。
     *  标题栏形态下侧栏已被区域映射搬空，另有「占满」覆盖规则把槽放成 flex:1。 */
    var SLOT_HEIGHT = 'clamp(220px, 42%, 520px)'
    /* 占满门控：仅 Windows 标题栏 + 菜单栏在场（与区域映射 active() 同前提）、
     * 非 drawer、非折叠——此时侧栏的 logoRow / 新会话行 / 滚动区内容都已被区域映射
     * fixed 搬走或收掉，列里只剩空占位；纯 web / 折叠 / drawer 下原生内容还在流里，
     * 这套覆盖必须缺席。
     * 关键层级：新壳在列与根之间包了一层 display:contents 的插槽 host
     * （div[data-slot="sidebar"]），真正装槽、带 logoRow/newSessionRow/scrollRegion
     * 子级、有内边距的是 host 里那层 occupant（SidebarRoot 的 .root，即
     * window-kit.sidebarPanel().el，槽就插在它的 footArea 之前）。所以门控主体必须是
     * 「host 的后代里、直接装着槽的那层」——`[data-slot="sidebar"] :has(> 槽)`。
     * 不能写成 host 自己 `:has(> 槽)`：槽是 host 的孙级，那样永不命中，占满整套失效
     * （用户报「占满没生效」的根因）；且 padding/子级收零都得落在 occupant 上，
     * 落在 display:contents 的 host 上是无效的。 */
    var FILL_SEL = 'html[data-windows-titlebar]:has([data-windows-menu]):not([data-sidebar-drawer]):not(:has([data-sidebar-collapsed="true"])) [data-slot="sidebar"] :has(> [' + SLOT_ATTR + '])'

    /* 只写「搬过去之后怎么摆」，不碰颜色、不碰主题：面板自己带着当前主题的底色，
     * 写死色值会在浅色主题下变成黑底黑字（chat-dock 踩过）。 */
    var CSS = [
      '[' + SLOT_ATTR + ']{',
      'flex:0 0 auto !important;',
      'height:' + SLOT_HEIGHT + ' !important;',
      'min-height:0 !important;',
      'display:flex !important;',
      'flex-direction:column !important;',
      'overflow:hidden !important;',
      'border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18)) !important;',
      '}',
      /* 面板本体：铺满槽；内部保持「正文 flex:1 + 输入框贴底」的列布局。 */
      '[' + PANEL_ATTR + ']{',
      'flex:1 1 auto !important;',
      'min-height:0 !important;',
      'width:100% !important;',
      'height:100% !important;',
      'display:flex !important;',
      'flex-direction:column !important;',
      'overflow:hidden !important;',
      '}',
      /* 顶部区域保留（2026-11-27 用户要求）：原来整条 header 被藏掉，理由是「拖窗口的
       * 标题条在这扇内嵌面板里没有意义」——但这条 header 同时也是**会话标题行 + 对话/
       * 轨迹/上下文页签**，页签是有用的导航，不能连坐。改成窄栏版：内边距收紧、页签
       * 尺寸压缩，并显式退出窗口拖拽区（macOS 上 data-window-drag 会变成
       * -webkit-app-region:drag，侧栏里不该有个把页签条变成拖窗口手柄的区域）。
       * **页签塞不下时不插手**（用户规则：按原生逻辑来）：不写 flex-wrap:nowrap、
       * 不做横向滚动，换行 / 收进「… 更多」全交给宿主的 visibleViewLimit 逻辑。
       * 选择器只用稳定锚点：`data-conversation-tabs`（页签条标记）、`[role="tab"]`、
       * `[class*="titleRow"]`（css modules 类名是 hash_titleRow 形式）。 */
      '[' + PANEL_ATTR + '] > header{',
      'display:grid !important;',
      'flex:0 0 auto !important;',
      'min-height:0 !important;',
      'padding:6px 10px 0 !important;',
      '-webkit-app-region:no-drag !important;',
      '}',
      '[' + PANEL_ATTR + '] > header [class*="titleRow"]{',
      'min-height:26px !important;',
      'padding-inline-start:0 !important;',
      '}',
      '[' + PANEL_ATTR + '] > header [class*="tabs"]:has([data-conversation-tabs]){',
      'margin-top:2px !important;',
      'margin-bottom:6px !important;',
      'padding-left:0 !important;',
      'gap:8px 16px !important;',
      '}',
      '[' + PANEL_ATTR + '] [data-conversation-tabs]{',
      'gap:16px !important;',
      'min-height:0 !important;',
      '}',
      '[' + PANEL_ATTR + '] [data-conversation-tabs] > [role="tab"]{',
      'flex:0 0 auto !important;',
      'min-height:26px !important;',
      'margin:0 !important;',
      'padding:5px 6px !important;',
      'white-space:nowrap !important;',
      '}',
      /* 座位（[data-composer-seat]）的定位**一个字都不改**：现版 dsh 的座位是
       * scrollBody 里的 `position:sticky; bottom:0; margin-top:auto`
       * （ConversationRoot.module.css 的 active 相规则）——滚动时钉在滚动容器底边，
       * 这正是主区里「输入框不随消息滚」的原生机制。搬进侧栏后同一套结构照旧成立。
       * 教训：chat-dock 那套「座位回文档流 position:relative」是给旧版 fixed 底座写的，
       * 照抄到现版会把 sticky 打掉，座位掉进消息流跟着滚（用户报过）。 */
      /* 输入框底下那排统计条（轮数 / tok/s / 上下文 %）在窄侧栏里是噪音，藏掉；
       * 主区那份不受影响（规则只挂在停靠标记上）。 */
      '[' + PANEL_ATTR + '] [data-composer-dock]{display:none !important;}',
      /* 宿主给输入框卡片留的居中边距 / 最大宽度在窄侧栏里就是两条空带，铺满。 */
      '[' + PANEL_ATTR + '] [data-composer-card]{',
      'max-width:none !important;',
      'margin-left:0 !important;',
      'margin-right:0 !important;',
      '}',
      /* 占满侧栏：侧栏搬空后聊天窗吃掉整列高度（用户要求「占满全部空间」）。
       * 槽改 flex:1，空占位（logoRow 40px 条 / 新会话行 margin / 滚动区 flex:1）
       * 收零，root 内边距归零做全出血；fixed 搬走的控件不受父级 height:0 影响。 */
      FILL_SEL + '{padding:0 !important;}',
      FILL_SEL + ' > [' + SLOT_ATTR + ']{flex:1 1 auto !important;height:auto !important;}',
      FILL_SEL + ' > [class*="logoRow"]{flex:0 0 auto !important;height:0 !important;min-height:0 !important;padding:0 !important;margin:0 !important;}',
      FILL_SEL + ' > [class*="newSessionRow"]{flex:0 0 auto !important;height:0 !important;min-height:0 !important;margin:0 !important;}',
      FILL_SEL + ' > [class*="scrollRegion"]{flex:0 0 auto !important;height:0 !important;min-height:0 !important;margin:0 !important;overflow:hidden !important;}',
    ].join('')

    /** 替换父节点的三个「摘孩子」方法：孩子被搬走后 React 再来摘，不抛错，
     * 并给被吞掉的孩子打 `__capyclawChatSwallowed` 标记 —— 之后换节点时靠它
     * 区分「活节点（搬回原父）」和「僵尸（只摘不复活）」。 */
    function patchParent(node) {
      if (!node || node.__capyclawChatOrig) return
      var orig = {
        removeChild: node.removeChild,
        insertBefore: node.insertBefore,
        replaceChild: node.replaceChild,
      }
      node.__capyclawChatOrig = orig
      node.removeChild = function (child) {
        if (child && child.parentElement === node) return orig.removeChild.call(node, child)
        try { if (child) child.__capyclawChatSwallowed = true } catch (error) { /* 忽略 */ }
        return child
      }
      node.insertBefore = function (child, ref) {
        if (ref && ref.parentElement !== node) return node.appendChild(child)
        return orig.insertBefore.call(node, child, ref)
      }
      node.replaceChild = function (child, old) {
        if (old && old.parentElement !== node) {
          try { old.__capyclawChatSwallowed = true } catch (error) { /* 忽略 */ }
          return node.appendChild(child)
        }
        return orig.replaceChild.call(node, child, old)
      }
    }

    function unpatchParent(node) {
      if (!node || !node.__capyclawChatOrig) return
      var orig = node.__capyclawChatOrig
      node.removeChild = orig.removeChild
      node.insertBefore = orig.insertBefore
      node.replaceChild = orig.replaceChild
      try { delete node.__capyclawChatOrig } catch (error) { node.__capyclawChatOrig = null }
    }

    /** 面板里那块真正打字的 contenteditable（Lexical 的 root 载体）。 */
    function composerInputOf(panel) {
      if (!panel || typeof panel.querySelector !== 'function') return null
      try { return panel.querySelector('[data-composer-input]') } catch (error) { return null }
    }

    /*
     * 选面板时优先「输入框还活着」的那份。
     *
     * 为什么需要它：输入框是 Lexical 编辑器，editor 由会话 shell 常驻持有，
     * ComposerContentEditable 挂载时 `editor.setRootElement(el)`、卸载时置 null。
     * 把面板搬进侧栏后，React 某些重渲染/切会话会卸载旧 composer（其 cleanup 把
     * editor 的 root 置 null 或绑去新节点），而旧面板的 DOM 被容错补丁留在槽里成了
     * 「僵尸」——看得见、却不再被 Lexical 驱动：打字不更新 draft（placeholder 常驻）、
     * paste 不被拦截（图片按浏览器默认原样塞满框）、发送钮因 draft 为空而禁用。
     * largestVisible 只量面积，僵尸往往正是槽里最大的那份，于是 place() 的
     * `chat === panel` 分支一直钉着它不换。这里用「contenteditable 上是否挂着
     * __lexicalEditor」当活/死凭证：chat 失绑时，在同标记候选里找已绑定且可见的
     * 最大者替代，保证钉住的永远是活面板。找不到（开局 composer 还没挂载）才退回 chat。
     */
    function preferLivePanel(chat) {
      if (!chat) return chat
      var input = composerInputOf(chat)
      if (input && input.__lexicalEditor) return chat
      if (typeof document.querySelectorAll !== 'function') return chat
      var bodies = []
      try { bodies = Array.prototype.slice.call(document.querySelectorAll('[data-conversation-content]')) } catch (error) { return chat }
      var best = null
      for (var i = 0; i < bodies.length; i += 1) {
        var p = bodies[i].parentElement || bodies[i]
        if (p === chat || p.__capyclawChatSwallowed) continue
        var inp = composerInputOf(p)
        if (!inp || !inp.__lexicalEditor) continue
        var box = null
        try { box = p.getBoundingClientRect() } catch (error) { box = null }
        if (!box || !isFinite(box.width) || !isFinite(box.height) || box.width < 120 || box.height < 80) continue
        var area = box.width * box.height
        if (!best || area > best.area) best = { node: p, area: area }
      }
      return best ? best.node : chat
    }

    /** 欢迎页兜底根：没开会话时主区是「探索未至之境 + 选择工作区输入框」，没有
     *  [data-conversation-content]，conversationRoot() 落空 → 整块不搬（mac 真机
     *  首装即此态）。从输入框座位向上爬到主区容器（_mainPanel）的直接子级 = 欢迎页
     *  整块；爬不到（主区探针漂移）就返回 null，宁可不搬不乱搬。仅 darwin 调用。 */
    function welcomeRoot() {
      if (!WINDOW_KIT || typeof WINDOW_KIT.largestVisible !== 'function') return null
      var seat = null
      try { seat = WINDOW_KIT.largestVisible('[data-composer-seat]', 120, 60) } catch (error) { seat = null }
      if (!seat || !seat.node) return null
      var main = null
      try { main = WINDOW_KIT.mainPanel() } catch (error) { main = null }
      if (!main) return null
      var node = seat.node
      while (node && node.parentElement && node.parentElement !== document.body) {
        if (node.parentElement === main) return node
        node = node.parentElement
      }
      return null
    }

    /** 把聊天面板搬进侧栏底部的唯一实现；返回卸载函数。 */
    function mount(page) {
      page.style(STYLE_ID, CSS)

      var slot = null
      var panel = null
      /* 两拍断环：上一拍刚换下的节点。这一拍它又被选中（僵尸/过渡态）先不换回，
       * 免得新旧来回重钉不收敛；同节点稳定待满一拍就清掉。 */
      var prevPanel = null
      var timer = 0
      var bootTimer = 0
      var bootTries = 0

      function sidebarBox() {
        try { return WINDOW_KIT.sidebarPanel() } catch (error) { return null }
      }

      /** 在侧栏列里保证有一个槽（插在底栏之前；底栏不在时追加到列尾）。
       * 列里已有槽（上一版留下的）就复用，不叠第二个。 */
      function ensureSlot(box) {
        if (!box || !box.el || box.el.isConnected === false) return false
        var col = box.el
        if (slot && slot.isConnected && slot.parentElement === col) return true
        var found = null
        try { found = col.querySelector('[' + SLOT_ATTR + ']') } catch (error) { found = null }
        var el = found
        if (!el) {
          el = document.createElement('div')
          el.setAttribute(SLOT_ATTR, '')
          if (box.foot && box.foot.parentElement === col) col.insertBefore(el, box.foot)
          else col.appendChild(el)
        }
        var old = slot
        slot = el
        /* 列被重建过：面板还在旧槽里就带过来；旧槽空了就拆掉。 */
        if (old && old !== el) {
          if (panel && panel.parentElement === old) el.appendChild(panel)
          if (!old.children.length && old.parentElement) {
            try { old.parentElement.removeChild(old) } catch (error) { /* 忽略 */ }
          }
        }
        return true
      }

      /** 活节点搬回原父。原位记在节点 expando 上（跨热更存活）；原父也没了就不硬塞。 */
      function returnHome(node) {
        if (!node) return
        var home = node.__capyclawChatHome
        try { node.removeAttribute(PANEL_ATTR) } catch (error) { /* 忽略 */ }
        if (home && home.parent) {
          unpatchParent(home.parent)
          try {
            if (home.next && typeof home.parent.contains === 'function' && home.parent.contains(home.next)) {
              home.parent.insertBefore(node, home.next)
            } else {
              home.parent.appendChild(node)
            }
          } catch (error) { /* 原父也没了：节点交给 React 后续处置 */ }
          try { node.__capyclawChatHome = null } catch (error) { /* 忽略 */ }
        }
        if (node === panel) panel = null
      }

      /** 僵尸（React 已卸载、removeChild 被容错补丁吞掉）：只从槽里摘掉，绝不搬回
       * 原父 —— 搬回去就复活在主区，比槽里的新节点大，conversationRoot 下一拍又选它，
       * 新旧轮流重钉的死循环。原父的容错补丁保留，React 后续清理不会抛错。 */
      function detach(node) {
        if (!node) return
        try { if (node.parentElement) node.parentElement.removeChild(node) } catch (error) { /* 忽略 */ }
        try { node.removeAttribute(PANEL_ATTR) } catch (error) { /* 忽略 */ }
        try { node.__capyclawChatHome = null; node.__capyclawChatSwallowed = false } catch (error) { /* 忽略 */ }
        if (node === panel) panel = null
      }

      /** 收拾上一版留下的钉子（热更只换脚本没跑拆卸）：活节点搬回、僵尸只摘。 */
      function healStale() {
        if (typeof document.querySelectorAll !== 'function') return
        var pins = []
        try { pins = document.querySelectorAll('[' + PANEL_ATTR + ']') } catch (error) { return }
        for (var i = 0; i < pins.length; i += 1) {
          var el = pins[i]
          if (el === panel) continue
          if (el.__capyclawChatSwallowed) detach(el)
          else returnHome(el)
        }
      }

      /*
       * 复绑输入框：把常驻 editor 的 root 重新指回当前钉住面板里那块可见的
       * contenteditable。editor 在见到绑定时 stash 到面板 expando（失绑后
       * __lexicalEditor 被置 null，就只能靠这份记忆找回 editor）。
       * 只对活面板做（僵尸已被 preferLivePanel 换下）；root 已就位则不动作，
       * 因此 setRootElement 引发的 style/attr 回流不会造成 observer 循环。
       */
      function healComposer() {
        if (!panel || panel.__capyclawChatSwallowed) return
        var input = composerInputOf(panel)
        if (!input || input.isConnected === false) return
        if (input.__lexicalEditor) panel.__capyclawComposerEditor = input.__lexicalEditor
        var editor = panel.__capyclawComposerEditor
        if (!editor || typeof editor.setRootElement !== 'function' || typeof editor.getRootElement !== 'function') return
        if (editor.getRootElement() !== input) {
          try { editor.setRootElement(input) } catch (error) { /* 忽略：下一拍再试 */ }
        }
      }

      function place() {
        if (!WINDOW_KIT || typeof document === 'undefined') return
        var root = document.documentElement
        var isDarwin = !!(root && typeof root.getAttribute === 'function' && root.getAttribute('data-platform') === 'darwin')
        /* drawer 形态：侧栏是一层临时浮层，这时候别往里搬（收起后列就没了）。 */
        if (root && typeof root.hasAttribute === 'function' && root.hasAttribute('data-sidebar-drawer')) return

        /* darwin 折叠态：侧栏收成 0 宽轨，槽里留着面板会整块看不见 → 搬回原父并撤槽。
         * win 折叠态侧栏仍有宽度，聊天留在轨里照旧（单一真源，不改 win 行为）。 */
        if (isDarwin && document.querySelector('[data-sidebar-collapsed="true"]')) {
          if (panel) { if (panel.__capyclawChatSwallowed) detach(panel); else returnHome(panel) }
          if (slot && slot.parentElement) { try { slot.parentElement.removeChild(slot) } catch (error) { /* 忽略 */ } }
          slot = null
          prevPanel = null
          return
        }

        /* 同层守卫：列被整体卸掉（面板连槽脱离文档）→ 先搬回原父保住会话节点，
         * 再交给下面的重钉逻辑。 */
        if (panel && typeof document.contains === 'function' && !document.contains(panel)) returnHome(panel)

        var chat = preferLivePanel(WINDOW_KIT.conversationRoot())
        /* darwin 首装无会话：conversationRoot 落空时兜底搬欢迎页整块（win 不做此搬）。 */
        if (!chat && isDarwin) chat = welcomeRoot()
        /* React 换树有短暂空档：这一拍找不到就等下一拍，别动槽里的面板。 */
        if (!chat) return

        if (chat === panel) {
          /* 自身确认拍：**不清 prevPanel**。我们自己搬节点也会触发 observer，这一拍
           * 选中的就是刚钉上的当前面板；若在这里清掉断环记忆，紧接着的过渡态就能把
           * 刚换下的节点换回来（两拍断环失效）。prevPanel 留给真正的重钉去覆盖、
           * 或让下面的断环分支消费。 */
          ensureSlot(sidebarBox())
          healComposer()
          return
        }
        /* 两拍断环：这一拍挑中的是上一拍刚换下的 → 这一拍先不换回。 */
        if (chat === prevPanel) { prevPanel = null; return }

        var old = panel
        prevPanel = old
        if (old) {
          if (old.__capyclawChatSwallowed) detach(old)
          else returnHome(old)
        }

        var box = sidebarBox()
        if (!box || !box.el) return
        var parent = chat.parentElement
        if (!parent) return
        /* 已经在槽里（上一轮自己搬过、引用丢了）就别再套一层。 */
        if (parent === slot) { panel = chat; healComposer(); return }
        if (ensureSlot(box) !== true) return
        try { chat.__capyclawChatHome = { parent: parent, next: chat.nextSibling } } catch (error) { /* 忽略 */ }
        patchParent(parent)
        try { chat.setAttribute(PANEL_ATTR, '') } catch (error) { /* 老环境：只是少了布局规则 */ }
        slot.appendChild(chat)
        panel = chat
        healComposer()
        if (bootTimer) { clearTimeout(bootTimer); bootTimer = 0 }
      }

      function schedule() {
        if (timer) return
        timer = setTimeout(function () { timer = 0; place() }, 120)
      }

      /* 搬迁必须**同步**发生在 observer 回调里：回调是微任务，跑在浏览器绘制之前，
       * 新面板这一帧就已经在槽里，主区来不及把它画出来。防抖 120ms 再搬 = 切会话时
       * 主区先闪一下聊天窗（用户报过）。chat-dock 的重钉也是回调里当场 adopt。
       * 防抖只留作「这一拍没钉成」（侧栏/面板还没就绪）的补试。
       *
       * 一批只搬一次：body 与 documentElement 两个 observer、以及我们自己搬节点引发的
       * 回流，可能在同一批里多次敲到 onMutate。若每次都 place，断环分支刚把 prevPanel
       * 清空、紧随其后的第二次 place 就把刚换下的节点又钉回来（两拍断环失效）。用
       * queueMicrotask 把「批」界定出来：第一次同步 place，其余同批回调跳过，微任务末尾
       * 复位。仍是微任务级、先于绘制，不引入闪烁。 */
      var inBatch = false
      function onMutate() {
        if (inBatch) return
        inBatch = true
        place()
        if (!panel) schedule()
        if (typeof queueMicrotask === 'function') queueMicrotask(function () { inBatch = false })
        else inBatch = false
      }

      var mo = typeof MutationObserver === 'function' ? new MutationObserver(onMutate) : null
      /* style/class 也要盯：侧栏折叠/展开是 class 变化，不增减节点，childList 看不见。 */
      if (mo) mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
      /* documentElement 在 body 子树外：drawer / 折叠属性单独盯一份。 */
      var moRoot = typeof MutationObserver === 'function' ? new MutationObserver(onMutate) : null
      if (moRoot) moRoot.observe(document.documentElement, { attributes: true, attributeFilter: ['data-sidebar-drawer', 'data-sidebar-collapsed', 'class'] })

      healStale()
      place()
      /* 开局重试：apply 时侧栏/会话可能还没渲染出来。钉上即停；observer 是长路。 */
      if (!panel) {
        bootTries = 1
        bootTimer = setTimeout(function bootStep() {
          bootTimer = 0
          place()
          if (!panel && bootTries < 40) { bootTries += 1; bootTimer = setTimeout(bootStep, 250) }
        }, 250)
      }

      return function () {
        if (timer) clearTimeout(timer)
        if (bootTimer) clearTimeout(bootTimer)
        timer = 0
        bootTimer = 0
        if (mo) mo.disconnect()
        if (moRoot) moRoot.disconnect()
        if (panel) {
          /* 僵尸路径的 detach 平时保留原父补丁（React 可能还在清理）；但整体卸载
           * 必须把补丁也还原 —— 「页面改动必须可撤销」，不能留半个补丁在宿主上。 */
          var homeParent = panel.__capyclawChatHome && panel.__capyclawChatHome.parent
          if (panel.__capyclawChatSwallowed) detach(panel)
          else returnHome(panel)
          if (homeParent) unpatchParent(homeParent)
        }
        prevPanel = null
        if (slot && slot.parentElement) {
          try { slot.parentElement.removeChild(slot) } catch (error) { /* 忽略 */ }
        }
        slot = null
      }
    }

    function install(ctx) {
      if (!WINDOW_KIT || typeof WINDOW_KIT.effect !== 'function') return function () {}
      /* 2026-11-28 A/B 开关：聊天窗停靠（mount）会把会话面板整块搬进侧栏槽，并用
       * healComposer 抢绑 Lexical editor 的 root（client.chat.js:480），踩中了 DSH
       * 「可编辑性只有一个写入者」的不变量 —— 表现为 placeholder 不消失、打字不进
       * draft、发送键灰。停靠段落没有配置级开关，这里先整体停用做可复现验证；
       * 刷新页面即生效（纯客户端包，profile 的 node_modules 直连源码）。
       * 恢复原行为：把下面 return 那行去掉，启用 var book = ... 那一行。 */
      /* [2026-11-29 恢复] 撤销 11-28 的 A/B 停用开关：聊天窗停靠重新启用。 */
      var book = WINDOW_KIT.effect(ctx, 'caption-map: 聊天窗停靠', mount)
      return function () {
        if (book && typeof book.dispose === 'function') book.dispose()
      }
    }

    module.exports = { install: install, SLOT_ATTR: SLOT_ATTR, PANEL_ATTR: PANEL_ATTR, STYLE_ID: STYLE_ID }
    return module.exports
  },
})
