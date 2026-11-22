/*
 * @capyclaw/caption-map-macos / client.chat.js —— 聊天窗停靠（纯前端搬迁，macOS 版）。
 *
 * 与 Windows 版（@capyclaw/caption-map/client.chat.js）同实现、同稳定性机制，仅三处不同：
 *   1. 包名 / 分块 id / 样式 id / 槽与面板标记换成 mac 专属（两包互斥让位，各自独立账本）；
 *   2. 占满门控 FILL_SEL 换 darwin 变体：html[data-platform="darwin"] 且本包 strip 在场
 *      （区域映射激活、侧栏搬空）即占满；纯 web / Windows / 折叠 / drawer 缺席；
 *   3. 告警前缀 [caption-map-macos]。
 *
 * 只做一件事：把会话面板（`[data-conversation-content]` 的父节点 —— 「标题 + 页签 +
 * 正文 + 输入框」那一整块）搬进侧栏列底部的一个槽里；没开会话时兜底搬欢迎页整块
 * （输入框座位爬到 _mainPanel 直接子级），首装无会话态侧栏也有聊天窗。宽度跟着侧栏
 * 列走，高度占一截，正文照旧由 dsh 自己渲染、自己滚动，输入框照旧在面板底部。
 *
 * 「盯住 React 换节点」的稳定性机制原样继承（chat-dock 交过学费，回归见 test/）：
 *   1. 容错补丁打 swallowed 标记（React 摘已搬走孩子不抛错 + 记卸载凭证）；
 *   2. 僵尸只摘不复活（旧面板绝不搬回原父，否则复活主区 → largestVisible 重钉死循环）；
 *   3. 两拍断环 prevPanel（过渡态先不换回，记忆只由真重钉/断环分支消费）；
 *   4. 同层守卫（侧栏列整体卸掉先搬回原父保会话节点）；
 *   5. healStale（装填收拾上一版钉子）；
 *   6. 监听面 childList + style/class + documentElement drawer/collapse 属性；
 *   7. 开局重试 40×250ms；
 *   8. 同步搬迁 + queueMicrotask 一批一次（防抖只留补试）；
 *   9. 座位 sticky bottom:0 一字不改（否则输入框打进消息流）。
 *
 * 装载协议：包内分块。`__ModuleLoader__.load({ id, chunk: 'client.chat.js', factory })`，
 * 由同包 client/client.js 在 apply 里 `require.async('./client.chat.js')` 取 install()。
 * 分块注册必须带 id（包名），否则注册到 "undefined/client.chat.js"。
 * 页面改动全部走 @capyclaw/window-kit 账本（WINDOW_KIT.effect），停用即还原。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/caption-map-macos',
  chunk: 'client.chat.js',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    /* 底座依赖：几何探针 + 页面账本都在 @capyclaw/window-kit。它没启用时本分块缺席，
     * 留一条明确告警，不牵连本包自己的区域映射。 */
    var WINDOW_KIT = null
    try { WINDOW_KIT = require('@capyclaw/window-kit') } catch (error) {
      console.warn('[caption-map-macos] 聊天窗停靠缺少 @capyclaw/window-kit，这一半缺席：请在插件列表里启用它。', error && error.message)
    }

    var SLOT_ATTR = 'data-capyclaw-macos-chat-slot'
    var PANEL_ATTR = 'data-capyclaw-macos-chat-panel'
    var STYLE_ID = 'capyclaw-macos-chat-slot-style'
    /** 槽高：跟着侧栏列高走，两头夹住；短窗口不至于把会话列表挤没。
     *  strip 在场（区域映射激活）时侧栏已被搬空，另有「占满」覆盖规则把槽放成 flex:1。 */
    var SLOT_HEIGHT = 'clamp(220px, 42%, 520px)'
    /* 占满门控（darwin 变体）：html[data-platform="darwin"] 且本包 strip 在场
     * （区域映射激活，侧栏 logoRow 收零、工作区树/底部入口/面板列表 fixed 搬走）、
     * 非 drawer、非折叠——此时侧栏列里只剩空占位；纯 web / Windows / 折叠 / drawer 下
     * 原生内容还在流里，这套覆盖必须缺席。
     * 关键层级：新壳在列与根之间包了一层 display:contents 的插槽 host
     * （div[data-slot="sidebar"]），真正装槽、带 logoRow/newSessionRow/scrollRegion
     * 子级、有内边距的是 host 里那层 occupant（SidebarRoot 的 .root，即
     * window-kit.sidebarPanel().el，槽插在它的 footArea 之前）。门控主体必须是
     * 「host 的后代里、直接装着槽的那层」——`[data-slot="sidebar"] :has(> 槽)`，
     * 不能写 host 自己（槽是孙级，那样永不命中）；padding/子级收零都落在 occupant 上。 */
    var FILL_SEL = 'html[data-platform="darwin"]:has([data-capyclaw-macos-strip]):not([data-sidebar-drawer]):not(:has([data-sidebar-collapsed="true"])) [data-slot="sidebar"] :has(> [' + SLOT_ATTR + '])'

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
      /* 空槽（会话关掉、欢迎页也没得搬时）不留一条空带：直接隐藏。 */
      '[' + SLOT_ATTR + ']:empty{display:none !important;}',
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
      /* 拖窗口用的标题条在这扇内嵌面板里没有意义（也没有窗口可拖）。 */
      '[' + PANEL_ATTR + '] > header,',
      '[' + PANEL_ATTR + '] header[data-window-drag]{display:none !important;}',
      /* 座位（[data-composer-seat]）的定位**一个字都不改**：现版 dsh 的座位是
       * scrollBody 里的 `position:sticky; bottom:0; margin-top:auto`——滚动时钉在
       * 滚动容器底边，正是主区「输入框不随消息滚」的原生机制。搬进侧栏后照旧成立。 */
      /* 输入框底下那排统计条（轮数 / tok/s / 上下文 %）在窄侧栏里是噪音，藏掉；
       * 主区那份不受影响（规则只挂在停靠标记上）。 */
      '[' + PANEL_ATTR + '] [data-composer-dock]{display:none !important;}',
      /* 宿主给输入框卡片留的居中边距 / 最大宽度在窄侧栏里就是两条空带，铺满。 */
      '[' + PANEL_ATTR + '] [data-composer-card]{',
      'max-width:none !important;',
      'margin-left:0 !important;',
      'margin-right:0 !important;',
      '}',
      /* 占满侧栏：侧栏搬空后聊天窗吃掉整列高度。槽改 flex:1，空占位（新会话行 /
       * 滚动区）收零；root 保留 padding-top:6px（抵消 topStrip margin -6，使 topStrip
       * 几何与非 FILL 一致 0..52），inline/bottom 归零做全出血。logoRow 不再收零——
       * 沿用区域映射的流内占位（22px），槽顶 = 52+22 = 74，让开 strip 带 44..72；
       * fixed 搬走的控件不受父级 height:0 影响。 */
      FILL_SEL + '{padding:6px 0 0 !important;}',
      FILL_SEL + ' > [' + SLOT_ATTR + ']{flex:1 1 auto !important;height:auto !important;}',
      FILL_SEL + ' > [class*="newSessionRow"]{flex:0 0 auto !important;height:0 !important;min-height:0 !important;margin:0 !important;}',
      FILL_SEL + ' > [class*="scrollRegion"]{flex:0 0 auto !important;height:0 !important;min-height:0 !important;margin:0 !important;overflow:hidden !important;}',
    ].join('')

    /** 替换父节点的三个「摘孩子」方法：孩子被搬走后 React 再来摘，不抛错，
     * 并给被吞掉的孩子打 `__capyclawChatSwallowed` 标记。 */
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

    /* 选面板时优先「输入框还活着」的那份：僵尸面板（Lexical 失绑）看得见却不再被
     * 驱动，largestVisible 只量面积会一直钉着它。用 contenteditable 上是否挂着
     * __lexicalEditor 当活/死凭证，找已绑定且可见的最大者替代。 */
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
     *  整块；爬不到（主区探针漂移）就返回 null，宁可不搬不乱搬。 */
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
      /* 两拍断环：上一拍刚换下的节点。这一拍它又被选中（僵尸/过渡态）先不换回。 */
      var prevPanel = null
      var timer = 0
      var bootTimer = 0
      var bootTries = 0

      function sidebarBox() {
        try { return WINDOW_KIT.sidebarPanel() } catch (error) { return null }
      }

      /** 在侧栏列里保证有一个槽（插在底栏之前；底栏不在时追加到列尾）。复用旧槽。 */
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
        if (old && old !== el) {
          if (panel && panel.parentElement === old) el.appendChild(panel)
          if (!old.children.length && old.parentElement) {
            try { old.parentElement.removeChild(old) } catch (error) { /* 忽略 */ }
          }
        }
        return true
      }

      /** 槽顶补差兜底：没有 logoRow 的宿主 build 上 FILL 槽顶落回 52 撞 strip
       *  44..72；量 strip 真实底边 +2 补 margin-top 差值（幂等：补过再量差 0 不写，
       *  不造 observer 循环）。strip 缺席（区域映射让位）时清掉补差不留缝。 */
      function alignSlot() {
        if (!slot || !slot.children.length) return
        var strip = document.querySelector('[data-capyclaw-macos-strip]')
        if (!strip) { if (slot.style.marginTop) slot.style.marginTop = ''; return }
        var sb = strip.getBoundingClientRect().bottom
        var r = slot.getBoundingClientRect()
        if (!isFinite(sb) || !isFinite(r.top) || r.height <= 0) return
        var delta = sb + 2 - r.top
        if (delta > 0.5) slot.style.marginTop = delta + 'px'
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

      /** 僵尸（React 已卸载、removeChild 被容错补丁吞掉）：只从槽里摘掉，绝不搬回原父。 */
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

      /* 复绑输入框：把常驻 editor 的 root 重新指回当前钉住面板里那块可见的
       * contenteditable。只对活面板做；root 已就位则不动作（避免 observer 循环）。 */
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
        /* drawer 形态：侧栏是一层临时浮层，这时候别往里搬（收起后列就没了）。 */
        if (root && typeof root.hasAttribute === 'function' && root.hasAttribute('data-sidebar-drawer')) return

        /* 同层守卫：列被整体卸掉（面板连槽脱离文档）→ 先搬回原父保住会话节点。 */
        if (panel && typeof document.contains === 'function' && !document.contains(panel)) returnHome(panel)

        var chat = preferLivePanel(WINDOW_KIT.conversationRoot())
        if (!chat) chat = welcomeRoot()
        if (!chat) return

        if (chat === panel) {
          /* 自身确认拍：不清 prevPanel（自己搬节点也触发 observer，清了断环就失效）。 */
          ensureSlot(sidebarBox())
          alignSlot()
          healComposer()
          return
        }
        /* 两拍断环：这一拍挑中的是上一拍刚换下的 → 先不换回。 */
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
        if (parent === slot) { panel = chat; alignSlot(); healComposer(); return }
        if (ensureSlot(box) !== true) return
        try { chat.__capyclawChatHome = { parent: parent, next: chat.nextSibling } } catch (error) { /* 忽略 */ }
        patchParent(parent)
        try { chat.setAttribute(PANEL_ATTR, '') } catch (error) { /* 老环境：只是少了布局规则 */ }
        slot.appendChild(chat)
        panel = chat
        alignSlot()
        healComposer()
        if (bootTimer) { clearTimeout(bootTimer); bootTimer = 0 }
      }

      function schedule() {
        if (timer) return
        timer = setTimeout(function () { timer = 0; place() }, 120)
      }

      /* 搬迁同步发生在 observer 回调里（微任务、先于绘制）；防抖只留补试。
       * 一批只搬一次：queueMicrotask 界定批，第一次同步 place，其余同批跳过。 */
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
      if (mo) mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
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
      var book = WINDOW_KIT.effect(ctx, 'caption-map-macos: 聊天窗停靠', mount)
      return function () {
        if (book && typeof book.dispose === 'function') book.dispose()
      }
    }

    module.exports = { install: install, SLOT_ATTR: SLOT_ATTR, PANEL_ATTR: PANEL_ATTR, STYLE_ID: STYLE_ID }
    return module.exports
  },
})
