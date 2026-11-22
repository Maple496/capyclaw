/**
 * @capyclaw/caption-map-macos · 浏览器半
 *
 * macOS 桌面专属的区域映射（与 @capyclaw/caption-map 的 Windows 版互斥让位）：
 *   1. 侧栏顶部 chrome 带（原生红绿灯 / 侧栏开关行下方，logoRow 让出的带）注入一条
 *      固定 strip：「其他」「工作区」两枚触发按钮 + 预留栏位（会话标签条挂载锚）。
 *   2. 「其他」下拉浮窗承接：新会话 / 折叠侧栏（注入行，程序点真按钮）+ 底部入口行
 *      （手机/电脑远程等 footer 席位）+ 侧栏面板列表（插件 / 离线 ddr0 / 自动化 …）。
 *   3. 「工作区」下拉浮窗承接原生工作区树（WorkspaceBrowser：组头/会话/搜索原样）。
 *   4. 预留栏位 ctx.captionExtra：消费者（session-tabs 等）acquire 后拿 mount 节点挂
 *      React 根；无消费者时虚线占位。strip 内 flex:1 自撑，溢出横向收缩。
 *
 * 另一件事：侧栏底部的**聊天窗停靠**（client/client.chat.js，包内分块按需加载）——
 * 把会话面板整块搬进侧栏列底部的槽。macOS 下 strip 在场即触发占满（FILL），侧栏
 * logoRow/newSessionRow/scrollRegion 收起、槽 flex:1 铺满，与 Windows 版同形。
 *
 * 门控：仅 html[data-platform="darwin"]（宿主 preload markDocumentPlatform 钉死）生效；
 * 纯 web 浏览器无此属性 → no-op；Windows 由 @capyclaw/caption-map 负责，本包 no-op。
 * 折叠 / drawer 态交还原外壳布局。所有页面改动可撤销，停用立即还原。
 *
 * 几何依据（宿主源码确证）：macOS 顶带常量 --dsh-frame-top-clearance:48px；侧栏
 * topStrip 52px（toggle 居中靠右缘，y≈20）；logoRow 60px（y≈34..94，brand 是拖拽面
 * 非新会话入口）。strip 落 top:44（toggle 行之下、logoRow 带内），logoRow CSS 收零腾位。
 * 不整行下推 frame：那会让原生红绿灯(y18)与 toggle 错位、撞会话标题行。
 *
 * 装载协议与 DSH 其它客户端插件一致：window.__ModuleLoader__.load({ id, factory })。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/caption-map-macos',
  factory: function (require) {
    var PACKAGE_ID = '@capyclaw/caption-map-macos'
    var MARK = 'data-capyclaw-caption-map-macos'
    var SRC_MARK = 'data-capyclaw-caption-map-macos-src'
    /** 底部区域的席位清单（顺序即浮窗排布顺序）。新增底部席位时往这里加一行。 */
    var SEATS = ['settings.launcher', 'sidebar.footer.action']
    var GAP = 6
    var NS_BTN = 'button[class*="newSession"]'
    var LOGO_SEL = '[class*="logoRow"]'
    var NAV_SEL = 'nav[class*="panelList"]'

    /** strip：侧栏顶部 chrome 带内一条固定容器（自有节点）。 */
    var STRIP_ID = 'capyclaw-macos-strip'
    var STRIP_MARK = 'data-capyclaw-macos-strip'
    var STRIP_TOP = 44
    var STRIP_H = 28
    var STRIP_PAD = 12
    /** 宿主 topStrip 高（SidebarRoot.module.css .topStrip{height:52}）。 */
    var TOPSTRIP_H = 52
    /** logoRow 流内占位高：把内容顶推到 STRIP_TOP+STRIP_H+2（=74）。strip 是 fixed
     *  浮层不占流，收零会让下方内容上移撞进 strip 带 44..72；占位后两态内容顶恒 74。 */
    var LOGO_SPACER = STRIP_TOP + STRIP_H + 2 - TOPSTRIP_H
    /** 内容顶真源（=74）。logoRow 占位只是「有 logoRow 的宿主 build」上的快路径：
     *  实测 mac 真机存在没有 logoRow（或类名漂移）的 SidebarRoot，占位规则落空时
     *  新会话行顶回 52 撞 strip。兜底 = pass 里实测首行 rect.top，不足 74 就用
     *  margin-top 补差（账本记账、让位还原），不依赖任何宿主节点存在。 */
    var CONTENT_TOP = STRIP_TOP + STRIP_H + 2
    var PUSH_MARK = 'data-capyclaw-macos-push'
    var NS_ROW_SEL = '[class*="newSessionRow"]'
    /** 聊天停靠槽标记（与 client.chat.js 的 SLOT_ATTR 同串）：FILL 态首行是新会话行
     *  收零后的槽，补差兜底同样要量它（chat.js 自己也量一次，双保险）。 */
    var CHAT_SLOT_ATTR = 'data-capyclaw-macos-chat-slot'

    /** 「其他」触发 + 下拉浮窗。独立标记（不复用 MARK）：浮窗纵向布局不受横排规则干扰。 */
    var OTHERS_TRIGGER_ID = 'capyclaw-macos-others-trigger'
    var OTHERS_TRIGGER_MARK = 'data-capyclaw-macos-others-trigger'
    var OTHERS_OPEN_ATTR = 'data-capyclaw-macos-others-open'
    var OTHERS_LABEL = '其他'
    var OTHERS_PANEL_MARK = 'data-capyclaw-macos-others-panel'
    var OTHERS_ITEM_MARK = 'data-capyclaw-macos-others-item'
    var OTHERS_ROW_MARK = 'data-capyclaw-macos-others-row'
    var OTHERS_SEATS_MARK = 'data-capyclaw-macos-others-seats'
    var OTHERS_NAV_MARK = 'data-capyclaw-macos-others-nav'
    var PANEL_WIDTH = 240
    var PANEL_PAD = 6
    var PANEL_GAP = 2
    var ROW_H = 32
    var SEATS_H = 40

    /** 「工作区」触发 + 独立浮窗（整棵原生工作区树）。 */
    var WS_TRIGGER_ID = 'capyclaw-macos-ws-trigger'
    var WS_TRIGGER_MARK = 'data-capyclaw-macos-ws-trigger'
    var WS_OPEN_ATTR = 'data-capyclaw-macos-ws-open'
    var WS_LABEL = '工作区'
    var WS_MARK = 'data-capyclaw-macos-ws-map'
    var WS_WIDTH = 320
    var WS_ROOT_SEL = 'div:has(> [data-sidebar-workspace-header])'

    /** 预留栏位（挂载锚）。id 与 Windows 版不同：两包互斥让位，各自独立锚。 */
    var EXTRA_SLOT_ID = 'capyclaw-macos-extra-slot'
    var EXTRA_SLOT_MARK = 'data-capyclaw-macos-extra-slot'
    var EXTRA_SLOT_MOUNT_MARK = 'data-capyclaw-macos-extra-slot-mount'
    var EXTRA_SLOT_LABEL = '预留栏位'

    var CHEVRON = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">'
      + '<path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    var FOLDER_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">'
      + '<path d="M1.5 3.2c0-.4.3-.7.7-.7h2.6l1 1.2h4c.4 0 .7.3.7.7v4.4c0 .4-.3.7-.7.7H2.2c-.4 0-.7-.3-.7-.7V3.2z"'
      + ' fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>'
    var PLUS_ICON = '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">'
      + '<path d="M7 2.5v9M2.5 7h9" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>'
    var SIDEBAR_ICON = '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">'
      + '<rect x="1.8" y="2.5" width="10.4" height="9" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.2"/>'
      + '<path d="M5.2 2.5v9" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>'

    var CSS = [
      /* ── strip：侧栏 chrome 带内固定容器（定位由 pass 内联写入） ───────── */
      '[' + STRIP_MARK + ']{position:fixed;display:flex;align-items:center;gap:' + GAP + 'px;box-sizing:border-box}',
      /* 顶带是窗口拖拽区（darwin [data-window-drag]）。app-region 几何相减：strip
         及其子盒必须 no-drag 把自己从拖拽区减掉，否则按钮点击被当成拖窗口。 */
      '[' + STRIP_MARK + '],[' + STRIP_MARK + '] *{-webkit-app-region:no-drag!important}',
      /* 原父容器：节点脱流后收掉残留留白与分隔线 */
      '[' + SRC_MARK + ']{padding:0!important;gap:0!important;min-height:0!important;border-top-width:0!important;margin:0!important}',
      /* logoRow 改作 strip 的流内占位（高 LOGO_SPACER、子级隐藏）：strip 是 fixed
         浮层不占文档流，若收零则下方内容上移撞进 strip 带 44..72（非 FILL 撞
         newSessionRow、FILL 撞聊天槽顶）。占位高 = strip 底 + 2 - topStrip 52 →
         内容顶恒 74，两态都让开 strip。不能 display:none——保留 DOM 供外壳重挂载；
         门控 = darwin 且 strip 在场，摘 strip 即自动还原。macOS 的 toggle 在
         topStrip 不在 logoRow，隐藏子级（brand 拖拽面）安全。 */
      'html[data-platform="darwin"]:has([' + STRIP_MARK + ']) ' + LOGO_SEL + '{height:' + LOGO_SPACER + 'px!important;min-height:0!important;margin:0!important;padding:0!important;overflow:hidden!important}',
      'html[data-platform="darwin"]:has([' + STRIP_MARK + ']) ' + LOGO_SEL + ' > *{display:none!important}',

      /* ── 触发按钮（strip 内 flex 子级，两枚同款） ───────────────────── */
      /* 层级契约：宿主 dock≤70 / modal 1000 / 右键菜单 1100 / 子菜单 1101。浮层一律
         <1100：strip/触发/预留 1080、背板 1088、下拉/浮窗/注入行 1090。 */
      '[' + OTHERS_TRIGGER_MARK + '],[' + WS_TRIGGER_MARK + ']{flex:none!important;box-sizing:border-box!important;',
      'display:inline-flex!important;align-items:center!important;gap:4px!important;',
      'height:' + STRIP_H + 'px!important;width:auto!important;max-width:160px!important;margin:0!important;padding:0 8px!important;',
      'border:0!important;border-radius:var(--dsw-radius-sm,6px)!important;background:transparent!important;',
      'color:inherit!important;font:inherit!important;font-size:12px!important;line-height:1!important;',
      'white-space:nowrap!important;cursor:pointer!important;-webkit-app-region:no-drag!important}',
      '[' + OTHERS_TRIGGER_MARK + '] span,[' + WS_TRIGGER_MARK + '] span{overflow:hidden!important;text-overflow:ellipsis!important}',
      '[' + OTHERS_TRIGGER_MARK + '] svg,[' + WS_TRIGGER_MARK + '] svg{display:block!important;flex:none!important;opacity:.55!important;transition:transform .12s ease!important}',
      '[' + OTHERS_TRIGGER_MARK + '][aria-expanded="true"] svg:last-child,[' + WS_TRIGGER_MARK + '][aria-expanded="true"] svg:last-child{transform:rotate(180deg)!important;opacity:.9!important}',
      '@media (hover:hover){[' + OTHERS_TRIGGER_MARK + ']:hover,[' + WS_TRIGGER_MARK + ']:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))!important}}',
      '[' + OTHERS_TRIGGER_MARK + '][aria-expanded="true"],[' + WS_TRIGGER_MARK + '][aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-active,rgba(0,0,0,.08))!important}',

      /* ── 预留栏位：strip 尾部 flex:1 自撑（无消费者虚线占位） ─────────── */
      '[' + EXTRA_SLOT_MARK + ']{flex:1 1 auto!important;min-width:0!important;box-sizing:border-box!important;',
      'display:flex!important;align-items:center!important;gap:4px!important;height:' + STRIP_H + 'px!important;',
      'margin:0!important;padding:0 8px!important;overflow:hidden!important;',
      'border:1px dashed var(--dsw-alias-border-l2,rgba(0,0,0,.25))!important;border-radius:var(--dsw-radius-sm,6px)!important;',
      'background:transparent!important;color:var(--dsw-alias-label-secondary,inherit)!important;font:inherit!important;font-size:12px!important;line-height:1!important;',
      'white-space:nowrap!important;-webkit-app-region:no-drag!important}',
      '[' + EXTRA_SLOT_MARK + '] > span{overflow:hidden!important;text-overflow:ellipsis!important;opacity:.75!important}',
      /* 被占用：去虚线/限宽；外盒 flex:1 已占满 strip 尾部剩余宽，内层 mount 再 flex:1 1 0
         均分槽宽承载消费者 React 根（与 Windows 版拉伸修复平行：mount 可长可缩，标签
         flex-grow 才有处可长，不再内容自撑半截停住）。mac 差异：strip 宽已由侧栏盒几何
         限定（窗口控件在左、不占 strip），故无需 Windows 的 right 预留区钉位。 */
      '[' + EXTRA_SLOT_MARK + '][data-occupied]{border:none!important;padding:0!important;gap:0!important}',
      '[' + EXTRA_SLOT_MOUNT_MARK + ']{display:flex!important;align-items:center!important;height:' + STRIP_H + 'px!important;',
      'flex:1 1 0!important;min-width:0!important;max-width:100%!important;overflow:hidden!important;-webkit-app-region:no-drag!important}',

      /* ── 「其他」浮窗背板：菜单表面，overflow:visible 让弹出菜单逃出去 ─── */
      '[' + OTHERS_PANEL_MARK + ']{position:fixed!important;z-index:1088!important;box-sizing:border-box!important;',
      'background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,#fff))!important;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))!important;',
      'border-radius:var(--dsw-radius-lg,12px)!important;',
      'box-shadow:var(--dsw-elevation-panel,0 8px 24px rgba(0,0,0,.14))!important;',
      'overflow:visible!important;-webkit-app-region:no-drag!important;',
      'opacity:0!important;visibility:hidden!important;pointer-events:none!important}',
      'html[' + OTHERS_OPEN_ATTR + '] [' + OTHERS_PANEL_MARK + ']{opacity:1!important;visibility:visible!important;pointer-events:auto!important}',
      /* 收进浮窗的宿主节点（底部入口行/面板列表）与注入行：收起时隐形 */
      '[' + OTHERS_ITEM_MARK + '],[' + OTHERS_ROW_MARK + ']{-webkit-app-region:no-drag!important;',
      'opacity:0!important;visibility:hidden!important;pointer-events:none!important}',
      'html[' + OTHERS_OPEN_ATTR + '] [' + OTHERS_ITEM_MARK + '],html[' + OTHERS_OPEN_ATTR + '] [' + OTHERS_ROW_MARK + ']{opacity:1!important;visibility:visible!important;pointer-events:auto!important}',
      '[' + OTHERS_ITEM_MARK + '] *{-webkit-app-region:no-drag!important}',
      /* 注入动作行（新会话 / 折叠侧栏）：菜单行样式 */
      '[' + OTHERS_ROW_MARK + ']{position:fixed!important;z-index:1090!important;box-sizing:border-box!important;',
      'display:flex!important;align-items:center!important;gap:8px!important;',
      'height:' + ROW_H + 'px!important;margin:0!important;padding:0 8px!important;',
      'border:0!important;border-radius:var(--dsw-radius-sm,6px)!important;background:transparent!important;',
      'color:inherit!important;font:inherit!important;font-size:13px!important;line-height:1!important;',
      'text-align:left!important;cursor:pointer!important;white-space:nowrap!important}',
      '[' + OTHERS_ROW_MARK + '] svg{flex:none!important;opacity:.7!important}',
      '@media (hover:hover){[' + OTHERS_ROW_MARK + ']:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))!important}}',
      /* 底部入口行在浮窗内横排 */
      '[' + OTHERS_ITEM_MARK + '][' + OTHERS_SEATS_MARK + ']{display:flex!important;flex-direction:row!important;align-items:center!important;gap:2px!important}',
      '[' + OTHERS_ITEM_MARK + '][' + OTHERS_SEATS_MARK + '] > *{flex:0 1 auto!important;min-width:0!important;display:flex!important;align-items:center!important}',
      /* 面板列表收进浮窗：去掉自身表面（背板统一提供），保留滚动 */
      'nav[' + OTHERS_NAV_MARK + ']{position:fixed!important;z-index:1090!important;box-sizing:border-box!important;',
      'display:flex!important;flex-direction:column!important;gap:2px!important;height:auto!important;',
      'background:transparent!important;border:0!important;box-shadow:none!important;',
      'padding:0!important;margin:0!important;max-height:min(60vh,420px)!important;',
      'overflow-x:hidden!important;overflow-y:auto!important;transform:none!important}',
      'nav[' + OTHERS_NAV_MARK + '] > *{flex:none!important}',
      'nav[' + OTHERS_NAV_MARK + '] [class*="panelEntry"]{border-inline:0!important;border-radius:var(--dsw-radius-sm,6px)!important}',
      'nav[' + OTHERS_NAV_MARK + '] button[class*="panelRow"],',
      'nav[' + OTHERS_NAV_MARK + '] [class*="moreAnchor"] button{display:flex!important;align-items:center!important;justify-content:flex-start!important;gap:8px!important;',
      'width:100%!important;height:30px!important;min-height:30px!important;margin:0!important;padding:0 8px!important;',
      'border:0!important;background:transparent!important;color:inherit!important;font:inherit!important;font-size:13px!important;line-height:1!important;',
      'text-align:left!important;cursor:pointer!important}',
      '@media (hover:hover){nav[' + OTHERS_NAV_MARK + '] button[class*="panelRow"]:hover,',
      'nav[' + OTHERS_NAV_MARK + '] [class*="moreAnchor"] button:hover{background:transparent!important}}',
      'nav[' + OTHERS_NAV_MARK + '] [class*="panelTitle"]{display:none!important}',
      'nav[' + OTHERS_NAV_MARK + '] button[class*="panelRow"]::after,',
      'nav[' + OTHERS_NAV_MARK + '] [class*="moreAnchor"] button::after{content:attr(aria-label);flex:1 1 auto!important;min-width:0!important;',
      'overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important}',
      'nav[' + OTHERS_NAV_MARK + '] [class*="panelGlyph"]{width:16px!important;height:16px!important;flex:none!important;',
      'color:var(--dsw-alias-menu-icon,currentColor)!important}',
      'nav[' + OTHERS_NAV_MARK + '] [class*="panelUnpin"]{display:none!important}',

      /* ── 「工作区」浮窗：整棵原生工作区树 ───────────────────────────── */
      'div[' + WS_MARK + ']{position:fixed!important;z-index:1090!important;box-sizing:border-box!important;',
      'display:flex!important;flex-direction:column!important;height:auto!important;',
      'margin:0!important;padding:6px!important;width:' + WS_WIDTH + 'px!important;',
      'max-height:min(70vh,560px)!important;',
      'background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,#fff))!important;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))!important;',
      'border-radius:var(--dsw-radius-lg,12px)!important;',
      'box-shadow:var(--dsw-elevation-panel,0 8px 24px rgba(0,0,0,.14))!important;',
      'opacity:0!important;visibility:hidden!important;pointer-events:none!important;transform:translateY(-4px)!important;',
      'transition:opacity .12s ease,transform .12s ease!important;-webkit-app-region:no-drag!important}',
      'html[' + WS_OPEN_ATTR + '] div[' + WS_MARK + ']{opacity:1!important;visibility:visible!important;pointer-events:auto!important;transform:none!important}',
      'div[' + WS_MARK + '] *{-webkit-app-region:no-drag!important}',
      /* 列表席位：浮窗内独立滚动（脱离侧栏容器后 @container scroll-state 失效，auto 兜底） */
      'div[' + WS_MARK + '] [data-sidebar-list-area]{flex:1 1 auto!important;min-height:0!important;',
      'overflow-x:hidden!important;overflow-y:auto!important;margin:0!important;padding:0 2px!important}',
      'div[' + WS_MARK + '] [data-sidebar-workspace-header]{flex:none!important;margin:0!important}',
    ].join('')

    /** 注入一张归属本插件的样式表（卸载时调用方 remove）。 */
    function styleTag(css, id) {
      var t = document.createElement('style')
      t.dataset.plugin = PACKAGE_ID
      if (id) t.id = id
      t.textContent = css
      document.head.appendChild(t)
      return t
    }

    return {
      name: 'caption-map-macos',
      apply: function (ctx) {
        /* macOS 门控：宿主 preload markDocumentPlatform 在页面脚本前钉死
         * html[data-platform]。纯 web 浏览器无此属性 → 本包整体 no-op。 */
        var IS_DARWIN = document.documentElement.getAttribute('data-platform') === 'darwin'

        /* 让位标记：聊天窗停靠由本包接管（仅 darwin）。老 @capyclaw/chat-dock 见到
         * 它就退出；Windows 版 caption-map 在 darwin 不设标记，每平台恰一个 owner。 */
        if (IS_DARWIN) {
          try { window.__CAPYCLAW_CHAT_DOCK_OWNER__ = PACKAGE_ID } catch (error) { /* 忽略 */ }
        }

        /** 预留栏位 = 显式挂载锚（多租约）。与 Windows 版同契约，只改定位：mac 版
            外盒是 strip 的 flex:1 子级（不再 fixed 摆位），宽由 strip 剩余空间自撑。
            服务在 apply 作用域创建（早于 region-map effect），保证消费者 inject 尽早解析。 */
        var extraSlot = (function () {
          var el = null
          var leases = [] /* 有序租约 [{key, el}]，acquire 序即横排序 */
          var dirty = false
          var listeners = []
          function norm(owner) { return owner || 'default' }
          function find(key) { for (var i = 0; i < leases.length; i++) if (leases[i].key === key) return leases[i]; return null }
          function notify() { dirty = false; for (var i = 0; i < listeners.length; i++) listeners[i]() }
          function placeholder() { return el ? el.querySelector('span') : null }
          function mountId(key) { return key === 'default' ? EXTRA_SLOT_ID + '-mount' : EXTRA_SLOT_ID + '-mount-' + key }
          function syncMounts() {
            if (!el || !el.isConnected) return
            for (var i = 0; i < leases.length; i++) {
              var L = leases[i]
              if (L.el && L.el.isConnected && L.el.parentNode === el) continue
              var m = document.createElement('div')
              m.id = mountId(L.key)
              m.setAttribute(EXTRA_SLOT_MOUNT_MARK, '')
              m.setAttribute('data-owner', L.key)
              el.appendChild(m)
              L.el = m
              dirty = true
            }
          }
          function visuals() {
            if (!el) return
            var ph = placeholder()
            if (ph) ph.style.display = leases.length ? 'none' : ''
            if (leases.length) { el.setAttribute('data-occupied', ''); el.setAttribute('role', 'group') }
            else { el.removeAttribute('data-occupied'); el.setAttribute('role', 'status') }
          }
          /** 保证外盒在场并挂进 parent（strip）；让位重建后补建 mount。 */
          function ensure(parent) {
            if (el && el.isConnected) {
              if (parent && el.parentNode !== parent) parent.appendChild(el)
              syncMounts(); return el
            }
            var node = document.getElementById(EXTRA_SLOT_ID)
            if (!node) {
              node = document.createElement('div')
              node.id = EXTRA_SLOT_ID
              node.setAttribute(EXTRA_SLOT_MARK, '')
              node.setAttribute('role', 'status')
              node.setAttribute('aria-label', EXTRA_SLOT_LABEL)
              node.title = EXTRA_SLOT_LABEL
              node.innerHTML = '<span>' + EXTRA_SLOT_LABEL + '</span>'
            }
            ;(parent || document.body).appendChild(node)
            el = node
            syncMounts()
            visuals()
            return node
          }
          return {
            /** mac 版：外盒进 strip 作 flex 子级，宽由 CSS flex:1 自撑（不 fixed 摆位）。 */
            pass: function (parent) {
              ensure(parent)
              if (dirty) notify()
            },
            yield: function () { if (el) { el.remove(); el = null } dirty = true; notify() },
            /* 唯一对外契约：挂载锚（多租约）。消费者只拿自己的 mount 节点。 */
            service: {
              acquire: function (owner) {
                var key = norm(owner)
                if (find(key)) return true /* 幂等 */
                leases.push({ key: key, el: null })
                syncMounts()
                visuals()
                dirty = true
                notify()
                return true
              },
              release: function (owner) {
                var key = norm(owner)
                var L = find(key)
                if (!L) return false
                if (L.el) L.el.remove()
                leases.splice(leases.indexOf(L), 1)
                visuals()
                dirty = true
                notify()
                return true
              },
              getMount: function (owner) {
                var L = find(norm(owner))
                return (L && el && el.isConnected && L.el && L.el.isConnected && L.el.parentNode === el) ? L.el : null
              },
              subscribe: function (fn) { listeners.push(fn); return function () { var i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) } }
            }
          }
        })()

        /* 挂载锚服务：cordis provide，卸载对称 unprovide。仅 darwin 提供（避免与
         * Windows 版双 provide 冲突；Windows 版在 darwin 让位不提供）。 */
        ctx.effect(function () {
          if (!IS_DARWIN) return function () {}
          var svc = extraSlot.service
          var un = (typeof ctx.provide === 'function') ? ctx.provide('captionExtra', svc)
            : (ctx.reflect && typeof ctx.reflect.provide === 'function') ? ctx.reflect.provide('captionExtra', svc) : null
          return function () { if (typeof un === 'function') un() }
        }, 'caption-map-macos: extra slot mount service')

        ctx.effect(function () {
          if (!IS_DARWIN) return function () {}
          var tag = styleTag(CSS)

          /* ── 共享底座 kit（与 Windows 版逐字同源） ───────────────────── */

          function active() { return document.documentElement.getAttribute('data-platform') === 'darwin' }
          function drawer() { return !!document.querySelector('[data-sidebar-drawer]') }
          function collapsed() { return !!document.querySelector('[data-sidebar-collapsed="true"]') }

          /** 侧栏 occupant：新壳列与根之间包 display:contents 插槽 host
              （div[data-slot="sidebar"]，自身无盒），真正有盒的是 host 里那层 occupant；
              旧壳兜底 sidebarCol 直接子级。strip 几何据此量。 */
          function sidebarBox() {
            var host = document.querySelector('[data-slot="sidebar"]')
            if (host && host.firstElementChild) return host.firstElementChild
            var col = document.querySelector('div[class*="sidebarCol"]')
            if (col && col.firstElementChild) return col.firstElementChild
            return null
          }

          function makeLedger(mark) {
            var saved = new Map()
            var ledger = {
              has: function (el) { return saved.has(el) },
              adopt: function (el) {
                if (!saved.has(el)) saved.set(el, el.style.cssText)
                el.setAttribute(mark, '')
              },
              restore: function (el) {
                var s = saved.get(el)
                if (s === undefined) return
                el.style.cssText = s
                el.removeAttribute(mark)
                saved.delete(el)
              },
              restoreAll: function () { saved.forEach(function (_s, el) { ledger.restore(el) }) },
              stale: function (keep, sel) {
                saved.forEach(function (_s, el) {
                  if (el === keep) return
                  if (!el.isConnected || (el.matches && el.matches(sel))) ledger.restore(el)
                })
              },
              reconcile: function (targets) {
                saved.forEach(function (_s, el) {
                  if (targets.indexOf(el) === -1 || !el.isConnected) ledger.restore(el)
                })
              },
            }
            return ledger
          }

          var markedParents = new Set()
          function markSrc(el) {
            var p = el.parentElement
            if (!p || p === document.body) return null
            if (!markedParents.has(p)) { p.setAttribute(SRC_MARK, ''); markedParents.add(p) }
            return p
          }
          function releaseSrc(p) {
            if (!p) return
            p.removeAttribute(SRC_MARK)
            markedParents.delete(p)
          }

          var uncontained = new Map()
          function escapeContainment(el, expectLeft, expectTop) {
            var box = el.getBoundingClientRect()
            if (Math.abs(box.left - expectLeft) <= 2 && Math.abs(box.top - expectTop) <= 2) return
            var node = el.parentElement
            while (node && node !== document.body) {
              var ct = getComputedStyle(node).containerType
              if (ct && ct !== 'normal') {
                if (!uncontained.has(node)) uncontained.set(node, node.style.containerType)
                node.style.containerType = 'normal'
                schedule()
                break
              }
              node = node.parentElement
            }
          }

          function clampLeft(left, width) {
            if (left + width > window.innerWidth - 8) return Math.max(8, window.innerWidth - 8 - width)
            return left
          }

          var dropdowns = []
          function makeOpenState(attr, onChange) {
            var state = {
              isOpen: function () { return document.documentElement.hasAttribute(attr) },
              set: function (open) {
                if (open) {
                  for (var i = 0; i < dropdowns.length; i++) if (dropdowns[i] !== state) dropdowns[i].set(false)
                  document.documentElement.setAttribute(attr, '')
                } else {
                  document.documentElement.removeAttribute(attr)
                }
                if (onChange) onChange(open)
              },
              clear: function () { document.documentElement.removeAttribute(attr) },
            }
            dropdowns.push(state)
            return state
          }

          var dropdownFeatures = []
          var timer = 0

          /* ── strip（自有固定容器） ───────────────────────────────────── */
          var strip = null
          function ensureStrip() {
            if (strip && strip.isConnected) return strip
            var node = document.getElementById(STRIP_ID)
            if (!node) {
              node = document.createElement('div')
              node.id = STRIP_ID
              node.setAttribute(STRIP_MARK, '')
              document.body.appendChild(node)
            }
            strip = node
            return node
          }

          /* ── 「其他」浮窗：新会话/折叠侧栏注入行 + 底部入口行 + 面板列表 ── */
          var others = (function () {
            var ledger = makeLedger(OTHERS_ITEM_MARK)
            var trigger = null
            var panel = null
            var rowNew = null
            var rowSidebar = null
            var parents = []
            var open = makeOpenState(OTHERS_OPEN_ATTR, function (isOpen) {
              if (trigger) trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false')
            })
            function ensureTrigger(stripEl) {
              if (trigger && trigger.isConnected && trigger.parentNode === stripEl) return trigger
              var btn = document.getElementById(OTHERS_TRIGGER_ID)
              if (!btn) {
                btn = document.createElement('button')
                btn.type = 'button'
                btn.id = OTHERS_TRIGGER_ID
                btn.setAttribute(OTHERS_TRIGGER_MARK, '')
                btn.setAttribute('aria-haspopup', 'menu')
                btn.innerHTML = '<span>' + OTHERS_LABEL + '</span>' + CHEVRON
                btn.addEventListener('click', function (event) {
                  event.preventDefault()
                  event.stopPropagation()
                  open.set(!open.isOpen())
                })
              }
              btn.setAttribute('aria-expanded', open.isOpen() ? 'true' : 'false')
              stripEl.appendChild(btn)
              trigger = btn
              return btn
            }
            /** 宿主所在的堆叠上下文祖先：背板挂进同一上下文，否则宿主 z1090 被
                侧栏 fixed 上下文困住、背板(z1088)反盖住宿主抢点击。 */
            function stackAnchor(el) {
              var n = el && el.parentElement
              while (n && n !== document.body && n !== document.documentElement) {
                var cs = getComputedStyle(n)
                if (cs.position === 'fixed' || cs.position === 'sticky' ||
                  ((cs.position === 'absolute' || cs.position === 'relative') && cs.zIndex !== 'auto') ||
                  cs.transform !== 'none' || cs.filter !== 'none' || cs.opacity !== '1' ||
                  cs.containerType !== 'normal' || cs.isolation === 'isolate' ||
                  cs.mixBlendMode !== 'normal' || /transform|filter|opacity|container/.test(cs.willChange)) return n
                n = n.parentElement
              }
              return document.body
            }
            function ensurePanel(anchor) {
              if (panel && panel.isConnected) {
                if (anchor && panel.parentElement !== anchor) anchor.appendChild(panel)
                return panel
              }
              panel = document.createElement('div')
              panel.setAttribute(OTHERS_PANEL_MARK, '')
              rowNew = document.createElement('button')
              rowNew.type = 'button'
              rowNew.setAttribute(OTHERS_ROW_MARK, '')
              rowNew.innerHTML = PLUS_ICON + '<span>新会话</span>'
              rowNew.addEventListener('click', function (event) {
                event.preventDefault()
                var ns = document.querySelector(NS_BTN)
                if (ns) ns.click()
                open.set(false)
              })
              rowSidebar = document.createElement('button')
              rowSidebar.type = 'button'
              rowSidebar.setAttribute(OTHERS_ROW_MARK, '')
              rowSidebar.innerHTML = SIDEBAR_ICON + '<span>折叠侧栏</span>'
              rowSidebar.addEventListener('click', function (event) {
                event.preventDefault()
                var tg = document.querySelector('[data-sidebar-toggle]')
                if (tg) tg.click()
                open.set(false)
              })
              panel.appendChild(rowNew)
              panel.appendChild(rowSidebar)
              ;(anchor || document.body).appendChild(panel)
              return panel
            }
            /** 只摆位置（不记账）：注入行 / 背板用。 */
            function box(el, left, top, width, height) {
              var s = el.style
              s.position = 'fixed'
              s.top = top + 'px'
              s.left = left + 'px'
              s.width = width + 'px'
              if (height != null) s.height = height + 'px'
              s.margin = '0'
              s.zIndex = '1090'
              s.webkitAppRegion = 'no-drag'
            }
            function place(el, left, top, width, height) {
              ledger.adopt(el)
              box(el, left, top, width, height)
              escapeContainment(el, left, top)
            }
            function releaseParents() {
              for (var i = 0; i < parents.length; i++) releaseSrc(parents[i])
              parents = []
            }
            return {
              isOpen: open.isOpen,
              pass: function (targets, navEl, stripEl, stripLeft) {
                ensureTrigger(stripEl)
                var pnl = ensurePanel(stackAnchor(navEl || targets[0] || sidebarBox()))
                var panelLeft = clampLeft(stripLeft, PANEL_WIDTH)
                var panelTop = STRIP_TOP + STRIP_H + 4
                var innerLeft = panelLeft + PANEL_PAD
                var innerWidth = PANEL_WIDTH - 2 * PANEL_PAD
                var keep = []
                for (var k = 0; k < targets.length; k++) keep.push(targets[k])
                if (navEl) keep.push(navEl)
                ledger.reconcile(keep)
                var y = panelTop + PANEL_PAD
                /* ① 新会话 ② 折叠侧栏（注入行） */
                box(rowNew, innerLeft, y, innerWidth, ROW_H); y += ROW_H + PANEL_GAP
                box(rowSidebar, innerLeft, y, innerWidth, ROW_H); y += ROW_H + PANEL_GAP
                /* ③ 底部入口行（横排，overflow 放行弹出菜单） */
                if (targets.length) {
                  var sx = innerLeft
                  for (var i = 0; i < targets.length; i++) {
                    var el = targets[i]
                    ledger.adopt(el)
                    el.setAttribute(OTHERS_ITEM_MARK, '')
                    el.setAttribute(OTHERS_SEATS_MARK, '')
                    var s = el.style
                    s.position = 'fixed'
                    s.top = y + 'px'
                    s.left = sx + 'px'
                    s.height = SEATS_H + 'px'
                    s.width = 'auto'
                    s.maxWidth = 'none'
                    s.margin = '0'
                    s.padding = '0 2px'
                    s.zIndex = '1090'
                    s.background = 'transparent'
                    s.border = '0'
                    s.boxShadow = 'none'
                    s.transform = 'none'
                    s.overflow = 'visible'
                    s.flex = 'none'
                    s.webkitAppRegion = 'no-drag'
                    var p = markSrc(el)
                    if (p && parents.indexOf(p) === -1) parents.push(p)
                    escapeContainment(el, sx, y)
                    sx += el.getBoundingClientRect().width + PANEL_GAP
                  }
                  y += SEATS_H + PANEL_GAP
                }
                /* ④ 面板列表（去背板保滚动） */
                if (navEl) {
                  ledger.stale(navEl, NAV_SEL)
                  navEl.setAttribute(OTHERS_NAV_MARK, '')
                  navEl.setAttribute(OTHERS_ITEM_MARK, '')
                  place(navEl, innerLeft, y, innerWidth, null)
                  navEl.style.height = 'auto'
                  var nh = navEl.getBoundingClientRect().height
                  y += (nh || 0) + PANEL_PAD
                  var np = markSrc(navEl)
                  if (np && parents.indexOf(np) === -1) parents.push(np)
                } else {
                  y += PANEL_PAD
                }
                /* 背板尺寸贴内容 */
                var ps = pnl.style
                ps.position = 'fixed'
                ps.top = panelTop + 'px'
                ps.left = panelLeft + 'px'
                ps.width = PANEL_WIDTH + 'px'
                ps.height = (y - panelTop) + 'px'
                ps.margin = '0'
                ps.zIndex = '1088'
                ps.webkitAppRegion = 'no-drag'
              },
              yield: function () {
                open.clear()
                if (trigger) { trigger.remove(); trigger = null }
                if (panel) { panel.remove(); panel = null; rowNew = null; rowSidebar = null }
                /* NAV/SEATS 是 pass 里独立打的标记（账本只管 OTHERS_ITEM_MARK + cssText），
                   yield 时一并摘掉，别在宿主节点上留死标记。按标记查而非持引用：
                   侧栏重挂载后旧节点已断连，新节点若被本轮重新 adopt 会在下次 pass 重打。 */
                var marked = document.querySelectorAll('[' + OTHERS_NAV_MARK + '],[' + OTHERS_SEATS_MARK + ']')
                for (var i = 0; i < marked.length; i++) {
                  marked[i].removeAttribute(OTHERS_NAV_MARK)
                  marked[i].removeAttribute(OTHERS_SEATS_MARK)
                }
                ledger.restoreAll()
                releaseParents()
              },
              onClick: function (target) {
                if (!open.isOpen()) return
                if (target.closest('#' + OTHERS_TRIGGER_ID)) return /* 触发按钮自己 toggle */
                if (target.closest('nav[' + OTHERS_NAV_MARK + '] [aria-haspopup="menu"]')) return /* 菜单锚点保持 */
                if (target.closest('[' + OTHERS_PANEL_MARK + ']')) {
                  /* 浮窗内：点面板选中行收起；注入行自己收 */
                  if (target.closest('nav[' + OTHERS_NAV_MARK + '] [class*="panelRow"]')) open.set(false)
                  return
                }
                open.set(false)
              },
              onEsc: function () { if (open.isOpen()) open.set(false) },
            }
          })()

          /* ── 「工作区」浮窗：整棵原生工作区树 ────────────────────────── */
          var workspaces = (function () {
            var ledger = makeLedger(WS_MARK)
            var trigger = null
            var parent = null
            var open = makeOpenState(WS_OPEN_ATTR, function (isOpen) {
              if (trigger) trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false')
            })
            function ensureTrigger(stripEl) {
              if (trigger && trigger.isConnected && trigger.parentNode === stripEl) return trigger
              var btn = document.getElementById(WS_TRIGGER_ID)
              if (!btn) {
                btn = document.createElement('button')
                btn.type = 'button'
                btn.id = WS_TRIGGER_ID
                btn.setAttribute(WS_TRIGGER_MARK, '')
                btn.setAttribute('aria-haspopup', 'menu')
                btn.innerHTML = FOLDER_ICON + '<span>' + WS_LABEL + '</span>' + CHEVRON
                btn.addEventListener('click', function (event) {
                  event.preventDefault()
                  event.stopPropagation()
                  open.set(!open.isOpen())
                })
              }
              btn.setAttribute('aria-expanded', open.isOpen() ? 'true' : 'false')
              stripEl.appendChild(btn)
              trigger = btn
              return btn
            }
            function paintWs(el, stripLeft) {
              ledger.adopt(el)
              var clamped = clampLeft(stripLeft, WS_WIDTH)
              var top = STRIP_TOP + STRIP_H + 4
              var s = el.style
              s.position = 'fixed'
              s.top = top + 'px'
              s.left = clamped + 'px'
              s.width = WS_WIDTH + 'px'
              s.zIndex = '1090'
              s.webkitAppRegion = 'no-drag'
              escapeContainment(el, clamped, top)
            }
            return {
              isOpen: open.isOpen,
              pass: function (wsEl, stripEl, stripLeft) {
                ensureTrigger(stripEl)
                if (!wsEl) {
                  open.clear()
                  ledger.restoreAll()
                  releaseSrc(parent); parent = null
                  return
                }
                ledger.stale(wsEl, WS_ROOT_SEL)
                paintWs(wsEl, stripLeft)
                parent = markSrc(wsEl)
              },
              yield: function () {
                open.clear()
                if (trigger) { trigger.remove(); trigger = null }
                ledger.restoreAll()
                releaseSrc(parent); parent = null
              },
              onClick: function (target) {
                if (!open.isOpen()) return
                if (target.closest('#' + WS_TRIGGER_ID)) return /* 触发按钮自己 toggle */
                var box = target.closest('div[' + WS_MARK + ']')
                if (!box) { open.set(false); return }
                if (target.closest('[class*="rowActions"]')) return /* 行内操作条保持开 */
                if (target.closest('[data-row-key^="session:"]') || target.closest('[class*="searchResultRow"]')) open.set(false)
              },
              onEsc: function (target) {
                if (!open.isOpen()) return
                /* 搜索展开时 Esc 先交给原生输入框收搜索，第二次才收浮窗 */
                if (target instanceof Element && target.closest('div[' + WS_MARK + '] [class*="searchExpanded"]')) return
                open.set(false)
              },
            }
          })()

          dropdownFeatures.push(others, workspaces)

          /* ── 探针 ───────────────────────────────────────────────────── */
          function seatHosts() {
            var out = []
            for (var i = 0; i < SEATS.length; i++) {
              var el = document.querySelector('[data-slot="' + SEATS[i] + '"]')
              if (el) out.push(el)
            }
            return out
          }
          function panelNav() {
            var n = document.querySelector(NAV_SEL)
            return (n && !drawer()) ? n : null
          }
          function wsRoot() {
            var w = document.querySelector(WS_ROOT_SEL)
            return (w && !drawer() && !collapsed()) ? w : null
          }

          function yieldAll() {
            others.yield()
            workspaces.yield()
            extraSlot.yield()
            pushLedger.restoreAll()
            if (strip) { strip.remove(); strip = null }
            document.documentElement.removeAttribute(OTHERS_OPEN_ATTR)
            document.documentElement.removeAttribute(WS_OPEN_ATTR)
            markedParents.forEach(function (p) { p.removeAttribute(SRC_MARK) })
            markedParents.clear()
            uncontained.forEach(function (orig, node) { node.style.containerType = orig })
            uncontained.clear()
          }

          /* ── 内容顶补差兜底（不依赖 logoRow 存在） ──────────────────────
           * 量「流里第一个有盒的内容行」：非 FILL 是新会话行，FILL 是聊天槽
           * （新会话行被收零 height:0 跳过）。rect.top 不足 CONTENT_TOP 就补
           * margin-top 差值；已够则不动（幂等，observer 重跑不累加）。 */
          var pushLedger = makeLedger(PUSH_MARK)
          function pushRow(row) {
            if (!row || typeof row.getBoundingClientRect !== 'function') return
            pushLedger.reconcile([row])
            var r = row.getBoundingClientRect()
            if (!r || !isFinite(r.top) || !isFinite(r.height) || r.height <= 0) return
            var delta = CONTENT_TOP - r.top
            if (delta <= 0.5) return
            pushLedger.adopt(row)
            row.style.marginTop = delta + 'px'
          }
          function pushContent() {
            pushRow(document.querySelector(NS_ROW_SEL) || document.querySelector(NS_BTN))
            pushRow(document.querySelector('[' + CHAT_SLOT_ATTR + ']'))
          }

          /* ── 编排器 ─────────────────────────────────────────────────── */
          /* 区域隔离：宿主版本 DOM 漂移时单区域接管可能抛异常；若顺序直跑，
           * 一个区域失败会跳过后续全部区域（含 captionExtra 预留栏位，连带
           * session-tabs/keeper 失锚）。每区域独立 try/catch：失败即让位还原
           * 并 warn 一次，其余区域继续接管。 */
          var passWarned = {}
          function regionPass(label, feature, fn) {
            try { fn() } catch (err) {
              if (!passWarned[label]) {
                passWarned[label] = true
                console.warn('[capyclaw-caption-map-macos] ' + label + ' 区域接管失败，已让位（其余区域继续）:', err)
              }
              try { feature.yield() } catch (err2) { /* 让位自身失败不再扩散 */ }
            }
          }
          function pass() {
            if (!active() || drawer() || collapsed()) { yieldAll(); return }
            var box = sidebarBox()
            if (!box || !box.isConnected) { yieldAll(); return }
            var rect = box.getBoundingClientRect()
            if (rect.width <= 0) { yieldAll(); return }
            var stripLeft = rect.left + STRIP_PAD
            var stripWidth = Math.max(0, rect.width - 2 * STRIP_PAD)
            var s = ensureStrip()
            var ss = s.style
            ss.position = 'fixed'
            ss.top = STRIP_TOP + 'px'
            ss.left = stripLeft + 'px'
            ss.width = stripWidth + 'px'
            ss.height = STRIP_H + 'px'
            ss.zIndex = '1080'
            ss.webkitAppRegion = 'no-drag'
            /* 触发按钮 + 浮窗内容（恒摆位，CSS 控显隐）；预留栏位接 strip 尾部 */
            regionPass('others', others, function () { others.pass(seatHosts(), panelNav(), s, stripLeft) })
            regionPass('workspaces', workspaces, function () { workspaces.pass(wsRoot(), s, stripLeft) })
            regionPass('extraSlot', extraSlot, function () { extraSlot.pass(s) })
            regionPass('push', { yield: function () { pushLedger.restoreAll() } }, pushContent)
          }

          function schedule() {
            if (timer) clearTimeout(timer)
            timer = setTimeout(function () { timer = 0; pass() }, 120)
          }

          function onClick(event) {
            var target = event.target
            if (!(target instanceof Element)) return
            for (var i = 0; i < dropdownFeatures.length; i++) dropdownFeatures[i].onClick(target)
          }
          function onKeydown(event) {
            if (event.key !== 'Escape') return
            var target = event.target
            for (var i = 0; i < dropdownFeatures.length; i++) dropdownFeatures[i].onEsc(target)
          }

          /* 侧栏 occupant 宽度变化（拖拽/折叠动画）→ 重排。observer 随 occupant 重挂。 */
          var ro = null
          var roTarget = null
          function watchResize(box) {
            if (typeof ResizeObserver !== 'function') return
            if (box === roTarget) return
            if (ro) { ro.disconnect(); ro = null }
            roTarget = box
            if (!box) return
            ro = new ResizeObserver(schedule)
            ro.observe(box)
          }

          var mo = new MutationObserver(schedule)
          /* 不观察 style：自己的写入会触发死循环（与 Windows 版同戒）。 */
          mo.observe(document.body, {
            childList: true, subtree: true, characterData: true,
            attributes: true, attributeFilter: ['class', 'data-slot', 'data-platform', 'data-sidebar-drawer', 'data-sidebar-collapsed'],
          })
          document.addEventListener('click', onClick, true)
          document.addEventListener('keydown', onKeydown, true)
          window.addEventListener('resize', schedule)

          /* 首排：observer 之外先跑一次，并盯 occupant 宽度。 */
          pass()
          watchResize(sidebarBox())
          var moWatch = new MutationObserver(function () { watchResize(sidebarBox()) })
          moWatch.observe(document.body, { childList: true, subtree: true })

          return function () {
            if (timer) clearTimeout(timer)
            mo.disconnect()
            moWatch.disconnect()
            if (ro) ro.disconnect()
            document.removeEventListener('click', onClick, true)
            document.removeEventListener('keydown', onKeydown, true)
            window.removeEventListener('resize', schedule)
            yieldAll()
            tag.remove()
          }
        }, 'caption-map-macos: region map')

        /* 侧栏宽度固定：config.fixedSidebarWidth（默认关、opt-in）。宿主 mac 侧栏
         * 默认 280 / 拖拽上限 420（columns.ts SIDEBAR_DEFAULT / SIDEBAR_MAX）；默认
         * 锁上限会让侧栏恒最宽（「太宽」）且与宿主网格/拖拽手柄对抗。strip 自身跟
         * 侧栏实时 rect 摆位，不依赖固定宽。opt-in 时与 Windows 版同源（跨平台 grid
         * CSS）：锁首轨 420，其余两轨镜像外壳内联值。仅 darwin 生效。 */
        ctx.effect(function () {
          if (!IS_DARWIN) return function () {}
          var opts = window.__DSH_CAPTION_MAP_MACOS__ || {}
          if (opts.fixedSidebarWidth !== true) return function () {}

          var FIXED_ATTR = 'data-capyclaw-macos-fixed-sidebar'
          var FIXED_WIDTH = 420
          var VAR_CENTER = '--capyclaw-cmm-center'
          var VAR_RIGHT = '--capyclaw-cmm-right'
          var FIXED_CSS = [
            'html[' + FIXED_ATTR + '] div:has(> [data-shell-bottom]){',
            'grid-template-columns:' + FIXED_WIDTH + 'px var(' + VAR_CENTER + ',minmax(0px,1fr)) var(' + VAR_RIGHT + ',minmax(0px,0px))!important;',
            '--dsh-windows-sidebar-width:' + FIXED_WIDTH + 'px!important}',
            'html[' + FIXED_ATTR + '] div:has(> [data-shell-bottom]) > div[class*="sidebarCol"] > *,',
            'html[' + FIXED_ATTR + '] div:has(> [data-shell-bottom]) > div[class*="sidebarCol"] [data-slot="sidebar"] > *{width:100%!important}',
            'html[' + FIXED_ATTR + '] div:has(> [data-shell-bottom]) > div[data-side="sidebar"]{display:none!important}',
          ].join('')

          var tag = styleTag(FIXED_CSS)
          var frame = null
          var moFrame = null
          var folded = typeof window.matchMedia === 'function'
            ? window.matchMedia('(device-posture: folded) and (orientation: landscape)')
            : null

          function splitTracks(value) {
            var out = []
            var depth = 0
            var cur = ''
            for (var i = 0; i < value.length; i++) {
              var ch = value.charAt(i)
              if (ch === '(') depth++
              else if (ch === ')') depth--
              if (ch === ' ' && depth === 0) {
                if (cur) { out.push(cur); cur = '' }
                continue
              }
              cur += ch
            }
            if (cur) out.push(cur)
            return out
          }
          function setVar(el, name, value) {
            if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value)
          }
          function clearVars(el) {
            el.style.removeProperty(VAR_CENTER)
            el.style.removeProperty(VAR_RIGHT)
          }
          function target() {
            var bottom = document.querySelector('[data-shell-bottom]')
            var f = bottom && bottom.parentElement
            if (!f || !f.isConnected) return null
            if (f.hasAttribute('data-sidebar-collapsed')) return null
            if (f.hasAttribute('data-sidebar-drawer')) return null
            if (folded && folded.matches && f.getBoundingClientRect().width >= 768) return null
            return f
          }
          function watch(f) {
            if (moFrame) { moFrame.disconnect(); moFrame = null }
            if (!f) return
            moFrame = new MutationObserver(pass)
            moFrame.observe(f, { attributes: true, attributeFilter: ['style', 'data-sidebar-collapsed', 'data-sidebar-drawer'] })
          }
          function pass() {
            var f = target()
            if (f && f !== frame) {
              if (frame) clearVars(frame)
              frame = f
              watch(f)
            }
            if (!f) {
              document.documentElement.removeAttribute(FIXED_ATTR)
              if (frame) clearVars(frame)
              return
            }
            var tracks = splitTracks(f.style.gridTemplateColumns || '')
            if (tracks.length >= 3) {
              setVar(f, VAR_CENTER, tracks[1])
              setVar(f, VAR_RIGHT, tracks[2])
            }
            document.documentElement.setAttribute(FIXED_ATTR, '')
          }

          var moBody = new MutationObserver(pass)
          moBody.observe(document.body, { childList: true, subtree: true })
          if (folded) {
            if (typeof folded.addEventListener === 'function') folded.addEventListener('change', pass)
            else if (typeof folded.addListener === 'function') folded.addListener(pass)
          }
          window.addEventListener('resize', pass)
          pass()

          return function () {
            moBody.disconnect()
            if (moFrame) moFrame.disconnect()
            if (folded) {
              if (typeof folded.removeEventListener === 'function') folded.removeEventListener('change', pass)
              else if (typeof folded.removeListener === 'function') folded.removeListener(pass)
            }
            window.removeEventListener('resize', pass)
            document.documentElement.removeAttribute(FIXED_ATTR)
            if (frame) clearVars(frame)
            frame = null
            tag.remove()
          }
        }, 'caption-map-macos: fixed sidebar')

        /* 聊天窗停靠：包内分块按需加载。仅 darwin 装载（Windows 由 caption-map 负责）。 */
        ctx.effect(function () {
          if (!IS_DARWIN) return function () {}
          var dead = false
          var dock = null
          if (typeof require === 'function' && typeof require.async === 'function') {
            require.async('./client.chat.js').then(function (part) {
              if (dead || !part || typeof part.install !== 'function') return
              dock = part.install(ctx)
            }, function (error) {
              console.warn('[caption-map-macos] 聊天窗停靠加载失败：', error && error.message)
            })
          }
          return function () {
            dead = true
            if (typeof dock === 'function') {
              try { dock() } catch (error) { /* 单个收尾出错不影响别的 */ }
            }
            dock = null
          }
        }, 'caption-map-macos: chat dock')
      },
    }
  },
})
