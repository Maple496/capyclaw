/**
 * @capyclaw/caption-map · 浏览器半
 *
 * 区域映射：把「底部入口行」「侧栏面板列表」「工作区列表」搬进 Windows 标题栏行。
 *   1. 底部入口行（更多/设置 launcher + 手机/电脑远程等 footer 席位）→ 标题栏，
 *      排「应用/编辑」菜单右侧；
 *   2. 侧栏面板列表（插件 / 离线 ddr0 / 自动化任务 / 更多 …）→ 收进标题栏一枚
 *      「其他」分组按钮，点开是这些面板的一行行选项；
 *   3. 工作区列表（sidebar.workspaces 席位，WorkspaceBrowser）→ 收进「其他」右侧
 *      一枚「工作区」收藏夹按钮，点开是独立浮窗：原生组头/会话行/搜索/添加原样
 *      可用，点会话行打开会话并收起（浏览器书签行为）。
 *
 * 聊天窗停靠已于 2026-11-30 拆到独立包 `@capyclaw/chat-slot`：那是真·DOM 搬迁（输入框、
 * 菜单层叠要求同层），与这里的纯 CSS 映射是两条独立路径、两套门控（映射只在 Windows
 * 标题栏下生效，停靠跨平台常驻）。本包不再依赖 @capyclaw/window-kit。
 *
 * 为什么是几何映射而不是插槽镜像：
 *   - 顶栏那一行不是 web 插槽。侧栏开关由 ui-sidebar 固定到标题栏左上
 *     （html[data-windows-titlebar]），「应用/编辑」菜单栏是 preload 直接注入
 *     document 的 fixed menubar（host 带 data-windows-menu 属性，见安装版
 *     lib/preload-app.cjs installWindowsMenu）。catalog 里没有任何落在标题栏行
 *     的可注入席位（shell.leading 只在 drawer/darwin 折叠态挂载）。
 *   - 底部入口行 = ui-sidebar 的 foot：settings.launcher（更多/账户入口）与
 *     sidebar.footer.action 席位（手机/电脑远程等注册项）的公共容器行。
 *   - 面板列表 = SidebarRoot 的 nav.panelList，行来自 usePanels（各插件用
 *     ctx.slots.register({name:'sidebar.panellist'}) 注册），「更多」是
 *     PanelMoreMenu（sidebar.panellist.actions 席位）。它是侧栏内的普通流内块，
 *     所以整块 position:fixed 到标题栏下方即成下拉，行本身仍是 React 节点。
 *   - 新会话按钮：展开态整格收起（侧栏整条「+ 新会话」不再占位，顶栏也不放
 *     ⊕——鲸鱼兼作新会话入口，用户选定）；折叠态交给外壳自己钉⊕到 left:48px，
 *     不插手。纯 CSS、卸载还原。
 *   - 品牌行（logoRow，deepseek HARNESS）：标题栏模式下整行 height:0 收起
 *     （不能 display:none——Windows 的侧栏开关渲染在 logoRow 里，fixed 子级
 *     需要行留在 DOM）。展开态鲸鱼图标钉顶栏 left:12px、只留图标；侧栏开关
 *     让位到 48px、菜单栏起点 84px，左起两枚 12/48。折叠态交外壳原布局
 *     （开关 12 / 新会话 48，鲸鱼随行收起）；drawer 不插手。门控与 active()
 *     同条件，纯 web 不受影响。
 *
 * 做法（满足「不改占用方代码 + 未来注册自动跟随」）：
 *   1. 运行时按 data-slot / class 前缀找到席位 host、行、面板列表；
 *   2. 只改 CSS（position:fixed 进标题栏行），不移动 DOM 节点——React 仍拥有
 *      这些节点，卸载/重挂载不受影响；席位里未来新增的注册项渲染在同一容器
 *      内，自动一起上顶栏/进「其他」；
 *   3. 原位置因节点脱离文档流而自然收起，另把原父容器的 padding/边框收掉；
 *   4. 左偏移运行时量 menubar 右缘，侧栏折叠（--dsh-windows-menu-start 变化）、
 *      窗口 resize、语言切换（menubar 宽度变化）都会重算；
 *   5. 仅 html[data-windows-titlebar] 且 menubar 在场时生效；纯 web / macOS
 *      自动 no-op。禁用插件即还原全部内联样式并移除自己注入的按钮。
 *
 * 「其他」分组：顶栏没有可注入的插槽，所以触发按钮由本插件注入（document.body
 * 下的 fixed 按钮），点开时把 nav.panelList 的显隐交给 html[data-capyclaw-others-
 * open] 一条 CSS；行仍是原来的 React 按钮，点一下走原来的 selectPanel，
 * active 高亮、更多菜单、未来新注册的面板全部自动生效。
 *
 * 「工作区」收藏夹：同一套注入按钮 + html[data-capyclaw-workspaces-open] 显隐
 * 机制，把 WorkspaceBrowser 根（div:has(> [data-sidebar-workspace-header])）
 * fixed 成独立浮窗。根用独立标记 data-capyclaw-workspaces-map——通用 [MARK]>*
 * 横排规则会毁掉它的纵向布局。折叠/drawer 态列表内容卸载，整块交还原生 rail。
 *
 * 护栏：公共祖先若大到装进了会话列表/面板列表/输入框（说明两席位不在同一行），
 * 放弃整行映射，退化为逐席位映射（手机/电脑仍上顶栏），绝不把整条侧栏搬走。
 * drawer（侧栏当浮层）时面板列表留在抽屉里，不搬。
 *
 * ── 内部结构（方便拓展）─────────────────────────────────────────────
 * 区域映射这条 effect 内部按「共享底座 + 特性模块 + 编排器」组织：
 *   · 共享底座 kit：门控谓词、样式账本 makeLedger、原父级收零 markSrc/releaseSrc、
 *     容器隔离兜底 escapeContainment、左夹取 clampLeft、触发按钮工厂、下拉开合
 *     状态 makeOpenState（自带互斥注册表）、样式表 styleTag。重复实现只此一份。
 *   · 特性模块：brand / newSession / seats / others / workspaces，各自持有自己的
 *     样式账本与注入按钮，暴露 pass(…)（本轮摆好）与 yield()（让位还原）。彼此
 *     不共享映射表，编排器不再需要「跳过哪些选择器」的耦合清单。
 *   · 编排器 pass()：只算一次几何（capH/cursor），按序调各特性；让位时统一 yieldAll。
 *   · 点空白/Esc 收起：按特性注册的策略分发（dropdownFeatures），加新下拉不用改
 *     一个巨大的 onClick。
 * 新增一个「搬进标题栏」的特性：写一个 makeXxxFeature()（自己的账本 + pass/yield），
 * 在编排器里调它的 pass，在 yieldAll 里调它的 yield；若是下拉，再注册开合状态与
 * 点击/Esc 策略即可。新增底部席位：往 SEATS 加一行。
 *
 * 装载协议与 DSH 其它客户端插件一致：window.__ModuleLoader__.load({ id, factory })。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/caption-map',
  factory: function (require) {
    var PACKAGE_ID = '@capyclaw/caption-map'
    var MARK = 'data-capyclaw-caption-map'
    var SRC_MARK = 'data-capyclaw-caption-map-src'
    /** 平台分流：宿主 preload 在页面脚本前钉死 html[data-platform]，工厂作用域即可据此
        常量分流。win32 / 纯 web 走原生标题栏映射；darwin 由本包自带的「标题栏壳」effect
        把宿主归一成 windows-titlebar 形态，四条 effect 两平台共用同一套代码（单一真源）。 */
    var IS_DARWIN = !!(document.documentElement && typeof document.documentElement.getAttribute === 'function'
      && document.documentElement.getAttribute('data-platform') === 'darwin')
    /** 底部区域的席位清单（顺序即顶栏排布顺序）。新增底部席位时往这里加一行。 */
    var SEATS = ['settings.launcher', 'sidebar.footer.action']
    var GAP = 6
    /** 标题栏右侧预留宽度：win32 150 是原生 min/max/close 的按钮区；darwin 没有系统按钮，
        但标签条铺满后标题栏就没有可拖窗口的空白了（红绿灯在左侧，被 MORE_LEFT 让开），
        所以留 96px 作拖拽把手——窗口拖拽带是 frame::before 的 app-region:drag，
        被 no-drag 的槽盒几何相减后，只剩这截空白能让鼠标按到。 */
    var CAPTION_RIGHT_RESERVE = IS_DARWIN ? 96 : 150
    /** foot 竖排堆叠的高度上限；超过说明公共祖先取大了。 */
    var ROW_MAX_HEIGHT = 240
    /** 新会话整条按钮：CSS module 哈希前缀随版本变，后缀稳定；row/content 等不是 button，不会误中。 */
    var NS_BTN = 'button[class*="newSession"]'
    /** 品牌元素（鲸鱼图标载体，button 或 span）：logoRow 的直接子级。 */
    var BRAND_SEL = '[class*="logoRow"] > [class*="brand"]'
    /** 展开态顶栏左起两枚：鲸鱼 12 / 侧栏开关 48（各 28px，菜单栏 84 起）；
        新会话整条按钮展开态整格收起（鲸鱼兼作新会话入口）。
        折叠态不插手：外壳原布局 开关 12 / 新会话 48，鲸鱼随 logoRow 收起。 */
    var BRAND_LEFT = 12
    var TOGGLE_LEFT = 48
    /** 面板列表：nav.panelList（module 哈希前缀，后缀稳定）。 */
    var NAV_SEL = 'nav[class*="panelList"]'
    /** 「其他」分组：注入的触发按钮 id / 展开态属性 / 文案 / 下拉宽度。 */
    var TRIGGER_ID = 'capyclaw-others-trigger'
    var TRIGGER_MARK = 'data-capyclaw-others-trigger'
    var OPEN_ATTR = 'data-capyclaw-others-open'
    var OTHERS_LABEL = '其他'
    var NAV_WIDTH = 224
    var CHEVRON = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">'
      + '<path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.3"'
      + ' stroke-linecap="round" stroke-linejoin="round"/></svg>'
    /** 预留栏位：「其他」右侧一枚占位场（内容待定，现为虚线占位盒）。 */
    var EXTRA_SLOT_ID = 'capyclaw-extra-slot'
    var EXTRA_SLOT_MARK = 'data-capyclaw-extra-slot'
    var EXTRA_SLOT_MOUNT_MARK = 'data-capyclaw-extra-slot-mount'
    var EXTRA_SLOT_LABEL = '预留栏位'
    /** 工作区收藏夹：sidebar.workspaces 区域（WorkspaceBrowser 根）收成顶栏下拉。
        根节点没有稳定属性，用「header 的直接父级」定位；header/listArea 有稳定 data 属性。
        独立标记（不复用 MARK）：通用 '[MARK] > *' 横排规则会毁掉根的纵向布局。
        每个工作区分组一枚文件夹按钮（组头 data-row-key="workspace:…"），点开只显该组会话。 */
    var WS_ROOT_SEL = 'div:has(> [data-sidebar-workspace-header])'
    var WS_MARK = 'data-capyclaw-workspaces-map'
    var WS_TRIGGER_MARK = 'data-capyclaw-workspaces-trigger'
    var WS_BTN_PREFIX = 'capyclaw-ws-trigger-'
    var WS_FILTER_ID = 'capyclaw-ws-filter'
    var WS_OPEN_ATTR = 'data-capyclaw-workspaces-open'
    /** 当前会话所属工作区的文件夹按钮标记（由本插件同步；CSS 据此高亮）。 */
    var WS_ACTIVE_MARK = 'data-capyclaw-ws-active'
    var WS_WIDTH = 360
    /** 第二行：文件夹按钮独占一行；frame 的 padding-top 加一行高，把下方画面整体挤下去 */
    var WS_ROW_H = 36
    var WS_ROW_ATTR = 'data-capyclaw-ws-row'
    var WS_ROW_LEFT = 12
    var FOLDER_ICON = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">'
      + '<path d="M1.5 3.2c0-.4.3-.7.7-.7h2.6l1 1.2h4c.4 0 .7.3.7.7v4.4c0 .4-.3.7-.7.7H2.2c-.4 0-.7-.3-.7-.7V3.2z"'
      + ' fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>'

    /** 「更多」收拢（展开态）：把鲸鱼 / 侧栏开关 / 应用·编辑菜单栏 / 底部入口行
        （Maple 账户 + 手机/电脑）/ 面板列表整簇收进标题栏左起一枚「更多」按钮，
        点开是一枚统一浮窗，自上而下：新会话 / 折叠侧栏 / 应用·编辑 / 账户·设备 /
        面板列表。原生菜单栏 host 与底部入口行整块 fixed 进浮窗（弹出菜单按可见
        位置量锚点，行为不变）；新会话/折叠侧栏是注入行，程序点真按钮。
        折叠/drawer 态交还原布局（more 让位，brand/seats/others 照旧）。
        独立标记（不复用 MARK）：通用 [MARK] 横排/显隐规则会干扰浮窗纵向布局。 */
    var MORE_TRIGGER_ID = 'capyclaw-more-trigger'
    var MORE_OPEN_ATTR = 'data-capyclaw-more-open'
    var MORE_LABEL = '更多'
    var MORE_PANEL_MARK = 'data-capyclaw-more-panel'
    var MORE_ITEM_MARK = 'data-capyclaw-more-item'
    var MORE_ROW_MARK = 'data-capyclaw-more-row'
    var MORE_SEATS_MARK = 'data-capyclaw-more-seats'
    /** 「更多」按钮左缘：win32 12；darwin 80（让开左上角红黄绿交通灯，约 16,18）。 */
    var MORE_LEFT = IS_DARWIN ? 80 : 12
    /** darwin 标题栏壳注入的零宽假菜单栏标记（拆卸时据此只摘自己注入的那枚）。 */
    var FAKE_MENU_ATTR = 'data-capyclaw-macos-fake-menu'
    var MORE_WIDTH = 240
    var MORE_PAD = 6
    var MORE_GAP = 2
    var MORE_ROW_H = 32
    var MORE_SEATS_H = 40
    var PLUS_ICON = '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">'
      + '<path d="M7 2.5v9M2.5 7h9" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>'
    var SIDEBAR_ICON = '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">'
      + '<rect x="1.8" y="2.5" width="10.4" height="9" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.2"/>'
      + '<path d="M5.2 2.5v9" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>'

    var CSS = [
      /* 根文档禁止滚动：外壳是满视口网格，所有滚动都在内部容器（聊天流/设置浮层）。
         桌面端标题栏/工作区行会把文档撑到略高于视口，焦点在输入框时按 PageUp/PageDown
         会沿「最近可滚动祖先」一路滚到根文档，把整幅界面（含顶栏）推出屏幕。
         overflow:clip 让根不再是滚动容器（hidden 仍可被键盘/程序滚动），从根上掐断该路径。
         见用户报障：输入框按 PgUp/PgDn 界面跑出屏幕。 */
      'html,body{overflow:clip!important}',
      /* 会话视图根节点（ConversationRoot，data-phase=active 时外壳设 overflow:hidden）
         仍是「可键盘/程序滚动」的容器：头部/内容某子级略宽于列宽时产生横向溢出，
         输入框聚焦后按 PageUp/PageDown（或光标 scrollIntoView）会把它横向滚走，
         表现为整列文字左侧被裁、界面错位。纵向滚动本就在内部 scrollBody(overflow-y:auto)，
         根节点只需裁切不需滚动，故改 clip 彻底取消其滚动容器身份。
         选择器用语义属性（data-phase + data-composer-input），不依赖构建哈希类名。 */
      'div[data-phase="active"]:has([data-composer-input]){overflow:clip!important}',
      /* 映射容器内部一律横排、撑满标题栏行高 */
      '[' + MARK + '] > *,',
      '[' + MARK + '] [data-slot="sidebar.footer.action"],',
      '[' + MARK + '] [data-slot="sidebar.footer.action"] > * {',
      'display:flex!important;flex-direction:row!important;align-items:center!important;',
      'gap:2px!important;width:auto!important;height:100%!important;',
      'margin:0!important;padding:0!important;min-height:0!important;',
      '}',
      '[' + MARK + '] button,[' + MARK + '] [role="button"]{flex:none!important}',
      /* 标题栏整行是窗口拖拽区（frame::before app-region:drag）。Electron 的
         app-region 是几何相减而非层叠：映射行必须声明 no-drag 把自己的盒子从
         拖拽区里减掉，否则落在里面的按钮点击会被当成拖窗口而失效。 */
      '[' + MARK + '],[' + MARK +'] *{-webkit-app-region:no-drag!important}',
      /* 原父容器：节点脱流后收掉残留留白与分隔线 */
      '[' + SRC_MARK + ']{padding:0!important;gap:0!important;min-height:0!important;border-top-width:0!important;margin:0!important}',
      /* 新会话按钮若只留图标：文字/快捷键徽标隐藏，内容盒收拢。
         注意 Label 选择器必须限定在 Content 的直接子级——[class*="newSessionLabel"]
         会连带匹配 newSessionLabelMask（装图层的容器），把图标一起藏掉。 */
      '[' + MARK + '][class*="newSession"] [class*="newSessionContent"] > [class*="newSessionLabel"],',
      '[' + MARK + '][class*="newSession"] [class*="newSessionShortcut"]{display:none!important}',
      '[' + MARK + '][class*="newSession"] [class*="newSessionContent"]{width:auto!important;gap:0!important}',
      '[' + MARK + '][class*="newSession"]{border-radius:var(--dsw-radius-sm)!important}',
      '@media (hover:hover){[' + MARK + '][class*="newSession"]:hover{background:var(--dsw-alias-interactive-bg-hover)!important}}',
      /* 品牌行（deepseek HARNESS）：标题栏模式下整行收起，侧栏顶部 40px 让位。
         不能 display:none——Windows 的侧栏开关渲染在 logoRow 里（fixed 子级需要
         行留在 DOM）；height:0+overflow:hidden 收掉行，fixed 子级不受裁切。
         门控与 active() 同条件；:has 外壳自己也在用（--dsh-windows-menu-start）。 */
      'html[data-windows-titlebar]:has([data-windows-menu]) [class*="logoRow"]{height:0!important;min-height:0!important;margin:0!important;padding:0!important;overflow:hidden!important}',
      /* 鲸鱼钉顶栏时只留图标：品牌名/版本徽标隐藏 */
      '[' + MARK + '][class*="brand"] [class*="brandName"]{display:none!important}',
      '[' + MARK + '][class*="brand"] [class*="brandIdentity"]{gap:0!important}',
      '[' + MARK + '][class*="brand"]{border-radius:var(--dsw-radius-sm)!important}',
      '@media (hover:hover){[' + MARK + '][class*="brand"]:hover{background:var(--dsw-alias-interactive-bg-hover)!important}}',
      /* 展开态（非 drawer）左起两枚 12/48：开关让位到 48，菜单栏 84 起。
         折叠态不覆盖：外壳原布局 12/48 + menu-start 84。 */
      'html[data-windows-titlebar]:has([data-windows-menu]):not(:has([data-sidebar-collapsed="true"])):not(:has([data-sidebar-drawer])) [data-sidebar-toggle]{left:' + TOGGLE_LEFT + 'px!important}',
      'html[data-windows-titlebar]:has([data-windows-menu]):not(:has([data-sidebar-collapsed="true"])):not(:has([data-sidebar-drawer])){--dsh-windows-menu-start:84px!important}',

      /* ── 「其他」/「工作区」分组：标题栏触发按钮（两枚同款） ───────── */
      /* 层级契约：宿主 dock≤70 / modal 1000 / 右键菜单 1100 / 子菜单 1101。caption 浮层一律 <1100：
         触发/预留/席位 1080、更多背板 1088、下拉/浮窗/注入行 1090，避免压住宿主右键菜单及子菜单。 */
      '[' + TRIGGER_MARK + '],[' + WS_TRIGGER_MARK + ']{position:fixed!important;z-index:1080!important;box-sizing:border-box!important;',
      'display:inline-flex!important;align-items:center!important;gap:4px!important;',
      'height:28px!important;width:auto!important;max-width:160px!important;margin:0!important;padding:0 8px!important;',
      'border:0!important;border-radius:var(--dsw-radius-sm,6px)!important;background:transparent!important;',
      'color:inherit!important;font:inherit!important;font-size:12px!important;line-height:1!important;',
      'white-space:nowrap!important;cursor:pointer!important;-webkit-app-region:no-drag!important}',
      '[' + TRIGGER_MARK + '] span,[' + WS_TRIGGER_MARK + '] span{overflow:hidden!important;text-overflow:ellipsis!important}',
      '[' + TRIGGER_MARK + '] svg,[' + WS_TRIGGER_MARK + '] svg{display:block!important;flex:none!important;opacity:.55!important;transition:transform .12s ease!important}',
      '[' + TRIGGER_MARK + '][aria-expanded="true"] svg:last-child,[' + WS_TRIGGER_MARK + '][aria-expanded="true"] svg:last-child{transform:rotate(180deg)!important;opacity:.9!important}',
      /* 第二行占位：外壳 frame 靠 padding-top 给标题栏让位（AppFrame.module.css），
         加一行高 = 下方侧栏/主区/右栏整体下移；frame 背景与标题栏条同色，第二行
         天然融入 chrome。只覆盖 CSS，不碰 React 的内联轨道值；摘属性即还原。 */
      'html[' + WS_ROW_ATTR + '] div:has(> [data-shell-bottom]){padding-top:calc(var(--dsh-windows-titlebar-height) + ' + WS_ROW_H + 'px)!important}',
      '@media (hover:hover){[' + TRIGGER_MARK + ']:hover,[' + WS_TRIGGER_MARK + ']:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))!important}}',
      '[' + TRIGGER_MARK + '][aria-expanded="true"],[' + WS_TRIGGER_MARK + '][aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-active,rgba(0,0,0,.08))!important}',
      /* 当前会话所属文件夹高亮：与活动会话标签同一套底色 + 描边，切标签时一眼看出在哪个工作区。 */
      '[' + WS_TRIGGER_MARK + '][' + WS_ACTIVE_MARK + ']{background:var(--dsw-alias-interactive-bg-active,rgba(127,127,127,.16))!important;color:var(--dsw-alias-label-primary,inherit)!important;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3,rgba(127,127,127,.25))!important}',
      '[' + WS_TRIGGER_MARK + '][' + WS_ACTIVE_MARK + '] svg{opacity:.9!important}',

      /* ── 预留栏位：「其他」后的占位场（内容待定，虚线盒示意） ─────── */
      '[' + EXTRA_SLOT_MARK + ']{position:fixed!important;z-index:1080!important;box-sizing:border-box!important;',
      'display:inline-flex!important;align-items:center!important;gap:4px!important;',
      'height:28px!important;width:auto!important;right:auto!important;max-width:160px!important;margin:0!important;padding:0 8px!important;',
      'border:1px dashed var(--dsw-alias-border-l2,rgba(0,0,0,.25))!important;border-radius:var(--dsw-radius-sm,6px)!important;',
      'background:transparent!important;color:var(--dsw-alias-label-secondary,inherit)!important;font:inherit!important;font-size:12px!important;line-height:1!important;',
      'white-space:nowrap!important}',
      '[' + EXTRA_SLOT_MARK + '] span{overflow:hidden!important;text-overflow:ellipsis!important;opacity:.75!important}',
      /* 被占用（挂载锚有消费者）：去虚线/限宽；left 由编排器钉在「其他」右侧、right 钉在
         预留区左缘 ⇒ width:auto 的 fixed 盒拉伸占满标题栏剩余宽度（Edge 式标签条填满到
         末尾，不再内容自撑半截停住）；内层 mount 均分槽宽承载消费者 React 根。
         两平台共用同一套几何，只在预留宽度上分平台（darwin 96 拖拽把手 / win 150 系统
         按钮）；槽与 mount 都不再写平台分支：槽不设 no-drag，空白尾继承宿主拖拽带，
         标签/按钮自带 no-drag 仍可点，macOS 也留住可拖窗口的区域。 */
      '[' + EXTRA_SLOT_MARK + '][data-occupied]{border:none!important;max-width:calc(100vw - ' + CAPTION_RIGHT_RESERVE + 'px)!important;padding:0!important;gap:0!important;right:' + CAPTION_RIGHT_RESERVE + 'px!important}',
      '[' + EXTRA_SLOT_MOUNT_MARK + ']{display:flex!important;align-items:center!important;height:28px!important;flex:1 1 0!important;min-width:0!important;max-width:100%!important;overflow:hidden!important}',

      /* ── 「其他」分组：把 sidebar.panellist 收成下拉 ─────────────── */
      'nav[' + MARK + ']{position:fixed!important;z-index:1090!important;box-sizing:border-box!important;',
      'display:flex!important;flex-direction:column!important;gap:2px!important;',
      'margin:0!important;padding:6px!important;width:' + NAV_WIDTH + 'px!important;',
      'max-height:min(70vh,480px)!important;overflow-x:hidden!important;overflow-y:auto!important;',
      'background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,#fff))!important;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))!important;',
      'border-radius:var(--dsw-radius-lg,12px)!important;',
      'box-shadow:var(--dsw-elevation-panel,0 8px 24px rgba(0,0,0,.14))!important;',
      'opacity:0!important;visibility:hidden!important;pointer-events:none!important;transform:translateY(-4px)!important;',
      'transition:opacity .12s ease,transform .12s ease!important;-webkit-app-region:no-drag!important}',
      'html[' + OPEN_ATTR + '] nav[' + MARK + ']{opacity:1!important;visibility:visible!important;pointer-events:auto!important;transform:none!important}',
      'nav[' + MARK + '] > *{flex:none!important}',
      /* 行：入口层负责 hover/active 底色，按钮本身满宽左对齐 */
      'nav[' + MARK + '] [class*="panelEntry"]{border-inline:0!important;border-radius:var(--dsw-radius-sm,6px)!important}',
      'nav[' + MARK + '] button[class*="panelRow"],',
      'nav[' + MARK + '] [class*="moreAnchor"] button{display:flex!important;align-items:center!important;justify-content:flex-start!important;',
      'gap:8px!important;width:100%!important;height:30px!important;min-height:30px!important;margin:0!important;padding:0 8px!important;',
      'border:0!important;background:transparent!important;color:inherit!important;font:inherit!important;font-size:13px!important;',
      'line-height:1!important;text-align:left!important;cursor:pointer!important}',
      '@media (hover:hover){nav[' + MARK + '] button[class*="panelRow"]:hover,',
      'nav[' + MARK + '] [class*="moreAnchor"] button:hover{background:transparent!important}}',
      /* 折叠态不渲染 panelTitle，标签统一由 aria-label 补上；展开态的 panelTitle 让位 */
      'nav[' + MARK + '] [class*="panelTitle"]{display:none!important}',
      'nav[' + MARK + '] button[class*="panelRow"]::after,',
      'nav[' + MARK + '] [class*="moreAnchor"] button::after{content:attr(aria-label);flex:1 1 auto!important;min-width:0!important;',
      'overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important}',
      'nav[' + MARK + '] [class*="panelGlyph"]{width:16px!important;height:16px!important;flex:none!important;',
      'color:var(--dsw-alias-menu-icon,currentColor)!important}',
      /* 下拉里不给行内「取消固定」小图标留位：固定与否仍由「更多」菜单管 */
      'nav[' + MARK + '] [class*="panelUnpin"]{display:none!important}',

      /* ── 工作区收藏夹：把 sidebar.workspaces 区域收成独立浮窗 ─────── */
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
      /* 列表席位：浮窗内独立滚动。原生 overflow-y 受 @container scroll-state 管辖，
         脱离侧栏容器后该查询失效，这里强制 auto 兜底；负 margin 是贴合侧栏滚动条的，收掉。 */
      'div[' + WS_MARK + '] [data-sidebar-list-area]{flex:1 1 auto!important;min-height:0!important;',
      'overflow-x:hidden!important;overflow-y:auto!important;margin:0!important;padding:0 2px!important}',
      /* 工具条（工作区标题/搜索/视图选项/添加）：保持原生 36px 高，收掉负 margin */
      'div[' + WS_MARK + '] [data-sidebar-workspace-header]{flex:none!important;margin:0!important}',

      /* ── 「更多」收拢浮窗（展开态）：一枚按钮收整簇 ─────────────────── */
      /* 浮窗背板：菜单表面，overflow:visible 让账户/设备弹出菜单逃出去 */
      '[' + MORE_PANEL_MARK + ']{position:fixed!important;z-index:1088!important;box-sizing:border-box!important;',
      'background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,#fff))!important;',
      'border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.08))!important;',
      'border-radius:var(--dsw-radius-lg,12px)!important;',
      'box-shadow:var(--dsw-elevation-panel,0 8px 24px rgba(0,0,0,.14))!important;',
      'overflow:visible!important;-webkit-app-region:no-drag!important;',
      'opacity:0!important;visibility:hidden!important;pointer-events:none!important;transform:translateY(-4px)!important;',
      'transition:opacity .12s ease,transform .12s ease!important}',
      'html[' + MORE_OPEN_ATTR + '] [' + MORE_PANEL_MARK + ']{opacity:1!important;visibility:visible!important;pointer-events:auto!important;transform:none!important}',
      /* 收进浮窗的宿主节点（菜单栏/底部入口行/面板列表）与注入行：收起时隐形 */
      '[' + MORE_ITEM_MARK + '],[' + MORE_ROW_MARK + ']{-webkit-app-region:no-drag!important;',
      'opacity:0!important;visibility:hidden!important;pointer-events:none!important}',
      'html[' + MORE_OPEN_ATTR + '] [' + MORE_ITEM_MARK + '],html[' + MORE_OPEN_ATTR + '] [' + MORE_ROW_MARK + ']{opacity:1!important;visibility:visible!important;pointer-events:auto!important}',
      '[' + MORE_ITEM_MARK + '] *{-webkit-app-region:no-drag!important}',
      /* 注入动作行（新会话 / 折叠侧栏）：菜单行样式 */
      '[' + MORE_ROW_MARK + ']{position:fixed!important;z-index:1090!important;box-sizing:border-box!important;',
      'display:flex!important;align-items:center!important;gap:8px!important;',
      'height:' + MORE_ROW_H + 'px!important;margin:0!important;padding:0 8px!important;',
      'border:0!important;border-radius:var(--dsw-radius-sm,6px)!important;background:transparent!important;',
      'color:inherit!important;font:inherit!important;font-size:13px!important;line-height:1!important;',
      'text-align:left!important;cursor:pointer!important;white-space:nowrap!important}',
      '[' + MORE_ROW_MARK + '] svg{flex:none!important;opacity:.7!important}',
      '@media (hover:hover){[' + MORE_ROW_MARK + ']:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))!important}}',
      /* 底部入口行（Maple 账户 + 手机/电脑）在浮窗内横排 */
      '[' + MORE_ITEM_MARK + '][' + MORE_SEATS_MARK + ']{display:flex!important;flex-direction:row!important;align-items:center!important;gap:2px!important}',
      '[' + MORE_ITEM_MARK + '][' + MORE_SEATS_MARK + '] > *{flex:0 1 auto!important;min-width:0!important;display:flex!important;align-items:center!important}',
      /* 面板列表收进浮窗：去掉自身表面（背板统一提供），保留滚动 */
      'nav[' + MORE_ITEM_MARK + ']{position:fixed!important;z-index:1090!important;box-sizing:border-box!important;',
      'display:flex!important;flex-direction:column!important;gap:2px!important;height:auto!important;',
      'background:transparent!important;border:0!important;box-shadow:none!important;',
      'padding:0!important;margin:0!important;max-height:min(60vh,420px)!important;',
      'overflow-x:hidden!important;overflow-y:auto!important;transform:none!important}',
      'nav[' + MORE_ITEM_MARK + '] > *{flex:none!important}',
      /* 面板行样式（复刻 nav[MARK] 那份，标记不同故独立一份） */
      'nav[' + MORE_ITEM_MARK + '] [class*="panelEntry"]{border-inline:0!important;border-radius:var(--dsw-radius-sm,6px)!important}',
      'nav[' + MORE_ITEM_MARK + '] button[class*="panelRow"],',
      'nav[' + MORE_ITEM_MARK + '] [class*="moreAnchor"] button{display:flex!important;align-items:center!important;justify-content:flex-start!important;gap:8px!important;',
      'width:100%!important;height:30px!important;min-height:30px!important;margin:0!important;padding:0 8px!important;',
      'border:0!important;background:transparent!important;color:inherit!important;font:inherit!important;font-size:13px!important;line-height:1!important;',
      'text-align:left!important;cursor:pointer!important}',
      '@media (hover:hover){nav[' + MORE_ITEM_MARK + '] button[class*="panelRow"]:hover,',
      'nav[' + MORE_ITEM_MARK + '] [class*="moreAnchor"] button:hover{background:transparent!important}}',
      'nav[' + MORE_ITEM_MARK + '] [class*="panelTitle"]{display:none!important}',
      'nav[' + MORE_ITEM_MARK + '] button[class*="panelRow"]::after,',
      'nav[' + MORE_ITEM_MARK + '] [class*="moreAnchor"] button::after{content:attr(aria-label);flex:1 1 auto!important;min-width:0!important;',
      'overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important}',
      'nav[' + MORE_ITEM_MARK + '] [class*="panelGlyph"]{width:16px!important;height:16px!important;flex:none!important;',
      'color:var(--dsw-alias-menu-icon,currentColor)!important}',
      'nav[' + MORE_ITEM_MARK + '] [class*="panelUnpin"]{display:none!important}',
    ].join('')

    /* darwin 标题栏壳样式（仅 darwin 注入）：宿主原生没有 windows-titlebar，壳把侧栏顶部
       归一成与 win32 同形——topStrip / 侧栏开关藏起、logoRow 收零、frame 顶部刷一条标题栏底色，
       工作区第二行 / 折叠态各自让位。区域映射的门控因此两平台共用同一套。 */
    var SHELL_CSS = [
      'html[data-platform="darwin"][data-windows-titlebar] [data-slot="sidebar"] [class*="topStrip"]{display:none!important}',
      'html[data-platform="darwin"][data-windows-titlebar] [data-slot="sidebar"] [data-sidebar-toggle]{display:none!important}',
      'html[data-platform="darwin"][data-windows-titlebar] [data-slot="sidebar"] [class*="logoRow"]{height:0!important;min-height:0!important;margin:0!important;padding:0!important;overflow:hidden!important}',
      'html[data-platform="darwin"][data-windows-titlebar] [data-slot="sidebar"] [class*="newSessionRow"]{margin-top:0!important}',
      'html[data-platform="darwin"][data-windows-titlebar] div:has(> [data-shell-bottom]){background-image:linear-gradient(var(--dsw-specific-sidebar-fill),var(--dsw-specific-sidebar-fill))!important;background-repeat:no-repeat!important;background-position:top!important;background-size:100% var(--dsh-windows-titlebar-height)!important}',
      'html[data-platform="darwin"][data-windows-titlebar][data-capyclaw-ws-row] div:has(> [data-shell-bottom]){background-size:100% calc(var(--dsh-windows-titlebar-height) + ' + WS_ROW_H + 'px)!important}',
      'html[data-platform="darwin"][data-windows-titlebar]:has([data-sidebar-collapsed="true"]) div:has(> [data-shell-bottom]){padding-top:0!important;background-image:none!important}',
      'html[data-platform="darwin"][data-windows-titlebar]:has([data-sidebar-collapsed="true"]){--dsh-frame-top-clearance:48px!important;--dsh-frame-chrome-top:0px!important}',
      'html[data-platform="darwin"][data-windows-titlebar][data-capyclaw-ws-row]{--dsh-frame-top-clearance:calc(var(--dsh-windows-titlebar-height) + ' + WS_ROW_H + 'px)!important;--dsh-frame-chrome-top:calc(var(--dsh-windows-titlebar-height) + ' + WS_ROW_H + 'px)!important}',
    ].join('')

    /** 注入一张归属本插件的样式表（卸载时调用方 remove）。id 可选（动态过滤表用）。 */
    function styleTag(css, id) {
      var t = document.createElement('style')
      t.dataset.plugin = PACKAGE_ID
      if (id) t.id = id
      t.textContent = css
      document.head.appendChild(t)
      return t
    }

    return {
      name: 'caption-map',
      apply: function (ctx) {
        /* 平台分流：IS_DARWIN 在工厂作用域算好（preload 先于页面脚本钉死 data-platform）。
         * darwin 由本包自带的「标题栏壳」effect 把宿主归一成 windows-titlebar 形态，
         * 区域映射 / 挂载锚 / 固定侧栏 / 标题栏壳四条 effect 两平台共用同一套代码（单一真源），
         * 不再让位给独立的 caption-map-macos 包。win32 / 纯 web 照旧原生形态。
         * 聊天窗停靠已拆到 @capyclaw/chat-slot（它自己声明 __CAPYCLAW_CHAT_DOCK_OWNER__）。 */

        /* darwin 标题栏壳：把 macOS 宿主归一成 windows-titlebar 形态（设属性 + 40px 高度变量 +
         * 注入零宽假菜单栏），让区域映射 active() 两平台共用同一套门控。
         * 仅 darwin 生效；win32 / 纯 web 早退。拆卸还原属性 / 变量 / 假菜单。 */
        ctx.effect(function () {
          if (!IS_DARWIN) return function () {}
          var ROOT = document.documentElement
          var prevHeight = ROOT.style.getPropertyValue('--dsh-windows-titlebar-height')
          ROOT.setAttribute('data-windows-titlebar', '')
          ROOT.style.setProperty('--dsh-windows-titlebar-height', '40px')
          var menu = document.querySelector('[data-windows-menu]')
          if (!menu) {
            menu = document.createElement('div')
            menu.setAttribute('data-windows-menu', '')
            menu.setAttribute(FAKE_MENU_ATTR, '')
            menu.style.cssText = 'position:fixed;top:0;left:' + MORE_LEFT + 'px;width:0;height:40px;visibility:hidden;pointer-events:none;z-index:0'
            document.body.appendChild(menu)
          }
          var tag = styleTag(SHELL_CSS, 'capyclaw-macos-titlebar-shell')
          return function () {
            try { if (menu && menu.hasAttribute(FAKE_MENU_ATTR) && menu.parentElement) menu.parentElement.removeChild(menu) } catch (error) { /* 忽略 */ }
            ROOT.removeAttribute('data-windows-titlebar')
            if (prevHeight) ROOT.style.setProperty('--dsh-windows-titlebar-height', prevHeight)
            else ROOT.style.removeProperty('--dsh-windows-titlebar-height')
            try { tag.remove() } catch (error) { /* 忽略 */ }
          }
        }, 'caption-map: titlebar shell')

        /** 预留栏位 = 显式挂载锚：「其他」右侧一枚场。无消费者时是虚线占位盒；
            消费者经 ctx.captionExtra 服务 acquire 后，内层 mount 节点交给它挂 React 根，
            占位 span 隐藏、外盒去虚线自撑。纯自有节点：pass 注入/排布、yield 移除，
            不需要样式账本（不钉宿主节点）。编排器把「其他」排布后的 cursor 传进来，故永远接在其右侧。
            多租约可拓展：acquire/release/getMount 接受可选 owner 键，每个 owner 一枚独立
            mount 子节点按 acquire 序横排；无参调用等价 owner='default'（向后兼容）。
            服务在 apply 作用域创建（早于 region-map effect），保证消费者 inject 能尽早解析。 */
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
          /** 外盒在场时，为每个租约保证一枚连着的 mount 子节点（让位重建后补建）。 */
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
          function ensure() {
            if (el && el.isConnected) { syncMounts(); return el }
            var node = document.getElementById(EXTRA_SLOT_ID)
            if (!node) {
              node = document.createElement('div')
              node.id = EXTRA_SLOT_ID
              node.setAttribute(EXTRA_SLOT_MARK, '')
              node.setAttribute('role', 'status')
              node.setAttribute('aria-label', EXTRA_SLOT_LABEL)
              node.title = EXTRA_SLOT_LABEL
              node.innerHTML = '<span>' + EXTRA_SLOT_LABEL + '</span>'
              document.body.appendChild(node)
            }
            el = node
            syncMounts()
            visuals()
            return node
          }
          return {
            pass: function (left, capH) {
              var node = ensure()
              var s = node.style
              s.position = 'fixed'
              s.top = ((capH - 28) / 2) + 'px'
              s.left = left + 'px'
              s.zIndex = '1080'
              /* 槽盒不设 no-drag：空白尾继承宿主 titlebar 拖拽带（与 win 同一套行为，
                 标签/按钮自带的 no-drag 让它们仍可点）。darwin 右侧留 CAPTION_RIGHT_RESERVE
                 作窗口拖拽把手，铺满标签不会把标题栏变成整条不可拖。 */
              /* 不挤占右侧预留区（win 原生 min/max/close / darwin 拖拽把手）：放不下整枚隐藏。
                 占用态靠 left+right 拉伸、宽恒等于剩余空间，只看 left 是否已越过预留区
                 左缘（若再累加 rect 宽，亚像素舍入会把拉伸盒误判成挤占而整枚隐藏）；
                 未占用占位盒自撑，仍按内容宽判断。 */
              var w = node.getBoundingClientRect().width
              var over = leases.length
                ? left >= window.innerWidth - CAPTION_RIGHT_RESERVE
                : left + w > window.innerWidth - CAPTION_RIGHT_RESERVE
              s.display = over ? 'none' : ''
              if (dirty) notify()
              return left + w + GAP
            },
            yield: function () { if (el) { el.remove(); el = null } dirty = true; notify() },
            /* 唯一对外契约：挂载锚（多租约）。消费者只拿自己的 mount 节点，不读 caption-map 任何其它 DOM。 */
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

        /* 挂载锚服务：cordis provide，卸载对称 unprovide（消费者随之失效）。
           0.3 客户端 ctx 的 provide 位置会变（ctx.provide / ctx.reflect.provide /
           ctx.set），这里逐一尝试而不是只认一种；全都不可用时**显式降级**：
           左下角红条 + console.warn —— 服务缺席若静默 null，消费者会永远
           pending（标签条整条不出现且无任何提示），那正是 2026-12-13 的事故形状。 */
        ctx.effect(function () {
          var svc = extraSlot.service
          var un = null
          var registered = false
          /* 0.3 客户端 ctx 的服务注册位置不只一种形状：provide（Cordis 正典）/ set（部分
             客户端 ctx 门面）/ reflect 上的同两个方法。逐个 try 且**每个对象两种方法都试**，
             任一抛错都不终止后续尝试；注册成功的判据是「拿到注销函数」或「回读得到同一个
             对象」，避免「调用没抛错但服务其实没建」被当成成功。 */
          function resolvesOn(o) {
            try {
              if (typeof o.get === 'function') return o.get('captionExtra') === svc
              return o.captionExtra === svc
            } catch (err) { return false }
          }
          /* 0.3 的 ctx 是受限门面：读未声明属性（含 `ctx.reflect`）会抛，不会给 undefined。
             候选表与每个属性读取都必须单独 try，否则第一下就把整个 apply 掀翻。 */
          var tries = []
          try { if (ctx) tries.push(ctx) } catch (err) { /* ctx 本身都读不了 */ }
          try { if (ctx && ctx.reflect) tries.push(ctx.reflect) } catch (err) { /* 0.3 没有 reflect */ }
          for (var i = 0; i < tries.length && !registered; i++) {
            var o = tries[i]
            if (!o) continue
            var fns = ['provide', 'set']
            for (var j = 0; j < fns.length && !registered; j++) {
              var fn = null
              try { fn = o[fns[j]] } catch (err) { fn = null }
              if (typeof fn !== 'function') continue
              var u = null
              try { u = fn.call(o, 'captionExtra', svc) } catch (err) { u = null }
              if (typeof u === 'function') { un = u; registered = true }
              else if (resolvesOn(o)) { registered = true }
            }
          }
          if (!registered) {
            console.warn('[caption-map] 宿主 ctx 未暴露 provide/set：captionExtra 锚服务无法注册，'
              + '会话标签等消费者将无法挂载。')
            var warn = document.createElement('div')
            warn.setAttribute('data-caption-map-notice', 'provide-missing')
            warn.textContent = '会话标签未挂载：caption-map 无法提供 captionExtra 锚服务（宿主 ctx 无 provide/set）'
            warn.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:1600;max-width:46vw;'
              + 'padding:6px 10px;border-radius:6px;background:#3a1114;color:#ffb4b4;'
              + 'border:1px solid #8a2a2f;font:12px/1.5 system-ui,sans-serif;pointer-events:none'
            document.body.appendChild(warn)
            return function () { if (warn.parentNode) warn.parentNode.removeChild(warn) }
          }
          return function () { if (typeof un === 'function') un() }
        }, 'caption-map: extra slot mount service')

        ctx.effect(function () {
          var tag = styleTag(CSS)

          /* ── 共享底座 kit ─────────────────────────────────────────── */

          function menubar() { return document.querySelector('[data-windows-menu]') }
          function active() { return document.documentElement.hasAttribute('data-windows-titlebar') && !!menubar() }
          function drawer() { return !!document.querySelector('[data-sidebar-drawer]') }
          function collapsed() { return !!document.querySelector('[data-sidebar-collapsed="true"]') }
          /** 0.3 客户端服务按路径取（同 session-tabs）：缺服务/受限门面都不抛，给 null。 */
          function softService(name) {
            try {
              var reflect = ctx.reflect
              if (reflect && typeof reflect.get === 'function') {
                var hit = reflect.get(name, false)
                if (hit) return hit
              }
            } catch (err) { /* 老宿主没有 reflect：落到 ctx.get */ }
            try {
              if (typeof ctx.get === 'function') return ctx.get(name) || null
            } catch (err) { return null }
            return null
          }
          function hasClassToken(el, token) {
            var cls = el && typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : ''
            return (' ' + cls + ' ').indexOf(' ' + token + ' ') >= 0
          }
          /** CSS module 类名带哈希前缀/后缀（如 wnFoaW_selected）：按片段认。 */
          function hasClassFragment(el, fragment) {
            var cls = el && typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : ''
            var parts = cls.split(/\s+/)
            for (var i = 0; i < parts.length; i++) {
              if (parts[i] && parts[i].indexOf(fragment) >= 0) return true
            }
            return false
          }

          /** 每特性一份样式账本：adopt 记下原内联样式并打标记，restore 逐字还原。
              各特性互不共享映射表——编排器无需「跳过哪些选择器」的耦合清单。 */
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
              /* 还原匹配 sel 的旧节点（侧栏重挂载后的残留），keep 除外。
                 已断连的节点无条件还原：带父级组合符的选择器（如 BRAND_SEL）
                 在节点脱 DOM 后 matches 永不命中，不兜底会留下带钉子的孤儿。 */
              stale: function (keep, sel) {
                saved.forEach(function (_s, el) {
                  if (el === keep) return
                  if (!el.isConnected || (el.matches && el.matches(sel))) ledger.restore(el)
                })
              },
              /* 还原不再是 targets 或已断连的节点（席位/整行用） */
              reconcile: function (targets) {
                saved.forEach(function (_s, el) {
                  if (targets.indexOf(el) === -1 || !el.isConnected) ledger.restore(el)
                })
              },
            }
            return ledger
          }

          /** 原父容器收零（节点脱流后的留白/分隔线）。共享记账，卸载统一还原。 */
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

          /** 被容器隔离的祖先（container-type 让 fixed 相对它定位）→ 原值。 */
          var uncontained = new Map()
          /** 容器隔离兜底：量出来 fixed 没落在期望位置，就把建立包含块的那层还原成
              normal 再重排一次。paintNav / paintWs 共用这一份。 */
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

          /** 左夹取：下拉/浮窗不越过窗口右缘（留 8px）。 */
          function clampLeft(left, width) {
            if (left + width > window.innerWidth - 8) return Math.max(8, window.innerWidth - 8 - width)
            return left
          }

          /** 触发按钮定位（「其他」与文件夹按钮同款）。top 缺省 = 标题栏行垂直居中。 */
          function paintTrigger(btn, left, capH, top) {
            var s = btn.style
            s.position = 'fixed'
            s.top = (top != null ? top : (capH - 28) / 2) + 'px'
            s.left = left + 'px'
            s.zIndex = '1080'
          }
          /** 注入一枚我们拥有的触发按钮（卸载时移除）。 */
          function makeTriggerButton(opts) {
            var btn = document.createElement('button')
            btn.type = 'button'
            if (opts.id) btn.id = opts.id
            btn.setAttribute(opts.mark, '')
            if (opts.group != null) btn.setAttribute('data-ws-group', opts.group)
            btn.setAttribute('aria-haspopup', 'menu')
            if (opts.expanded != null) btn.setAttribute('aria-expanded', opts.expanded)
            btn.innerHTML = opts.html
            btn.addEventListener('click', opts.onClick)
            document.body.appendChild(btn)
            return btn
          }

          /** 下拉开合状态 + 互斥注册表：开一个自动收其它。onChange 承接各特性的
              aria 同步 / 过滤清理等副作用。新增下拉只需再 makeOpenState 一枚。 */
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

          /* 点空白/Esc 收起的策略分发：每个下拉特性注册自己的 onClick/onEsc。 */
          var dropdownFeatures = []

          var timer = 0
          var lastMode = ''

          /* ── 特性模块 ─────────────────────────────────────────────── */

          /** 鲸鱼图标：展开态钉顶栏 left:12 只留图标；折叠/drawer 交外壳。 */
          var brand = (function () {
            var ledger = makeLedger(MARK)
            function target() {
              var el = document.querySelector(BRAND_SEL)
              if (!el || !el.isConnected || !active()) return null
              if (drawer() || collapsed()) return null
              var st = getComputedStyle(el)
              if (!ledger.has(el) && (st.display === 'none' || st.visibility === 'hidden')) return null
              return el
            }
            function paint(el) {
              ledger.adopt(el)
              var s = el.style
              s.display = 'flex'
              s.position = 'fixed'
              s.left = BRAND_LEFT + 'px'
              s.top = 'calc((var(--dsh-windows-titlebar-height, 40px) - 28px) / 2)'
              s.width = '28px'
              s.height = '28px'
              s.margin = '0'
              s.padding = '0'
              s.border = 'none'
              s.background = 'transparent'
              s.alignItems = 'center'
              s.justifyContent = 'center'
              s.flex = 'none'
              s.zIndex = '30'
              s.webkitAppRegion = 'no-drag'
            }
            return {
              pass: function () {
                var el = target()
                ledger.stale(el, BRAND_SEL)
                if (el) paint(el)
              },
              yield: function () { ledger.restoreAll() },
            }
          })()

          /** 新会话按钮：展开态整格收起（鲸鱼兼作入口）；折叠/drawer 交外壳。 */
          var newSession = (function () {
            var ledger = makeLedger(MARK)
            var parent = null
            function target() {
              var btn = document.querySelector(NS_BTN)
              if (!btn || !btn.isConnected || !active()) return null
              /* drawer 模式 shell.leading 自带 ⊕；折叠态外壳自己钉——都不插手 */
              if (drawer() || collapsed()) return null
              var st = getComputedStyle(btn)
              /* 被外壳隐藏（visibility 等）不钉；我们自己藏的（账本里）要继续管 */
              if (!ledger.has(btn) && (st.display === 'none' || st.visibility === 'hidden')) return null
              return btn
            }
            function paint(btn) {
              ledger.adopt(btn)
              btn.style.display = 'none'
              parent = markSrc(btn)
            }
            function release() { releaseSrc(parent); parent = null }
            return {
              pass: function () {
                var btn = target()
                ledger.stale(btn, NS_BTN)
                if (btn) { paint(btn); return }
                /* 不插手时把原父容器的留白压缩还回去（折叠态 rail 间距归外壳管） */
                release()
              },
              yield: function () { ledger.restoreAll(); release() },
            }
          })()

          /** 底部入口行 / 逐席位：fixed 进标题栏第一行，返回排布后的 cursor。 */
          var seats = (function () {
            var ledger = makeLedger(MARK)
            function paint(el, left, capH, maxW) {
              ledger.adopt(el)
              var s = el.style
              s.position = 'fixed'
              s.top = '0px'
              s.left = left + 'px'
              s.height = capH + 'px'
              s.width = 'auto'
              s.maxWidth = maxW + 'px'
              s.margin = '0'
              s.padding = '0 2px'
              s.display = 'flex'
              s.flexDirection = 'row'
              s.alignItems = 'center'
              s.justifyContent = 'flex-start'
              s.gap = '2px'
              s.zIndex = '1080'
              s.background = 'transparent'
              s.border = '0'
              s.boxShadow = 'none'
              s.transform = 'none'
              /* 不裁切：席位里的下拉/弹出菜单要能溢出映射行显示（overflow:hidden
                 会把菜单裁掉，表现为「按钮点了没反应」）。 */
              s.overflow = 'visible'
              s.flex = 'none'
              s.webkitAppRegion = 'no-drag'
              markSrc(el)
            }
            return {
              owns: function (el) { return ledger.has(el) },
              pass: function (targets, cursor, capH) {
                ledger.reconcile(targets)
                for (var i = 0; i < targets.length; i++) {
                  var maxW = Math.max(80, window.innerWidth - cursor - CAPTION_RIGHT_RESERVE)
                  paint(targets[i], cursor, capH, maxW)
                  cursor += targets[i].getBoundingClientRect().width + GAP
                }
                return cursor
              },
              yield: function () { ledger.restoreAll() },
            }
          })()

          /** 「其他」分组：一枚触发按钮 + nav.panelList 下拉。 */
          var others = (function () {
            var ledger = makeLedger(MARK)
            var trigger = null
            var open = makeOpenState(OPEN_ATTR, function (isOpen) {
              if (trigger) trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false')
            })
            function ensureTrigger() {
              if (trigger && trigger.isConnected) return trigger
              var btn = document.getElementById(TRIGGER_ID)
              if (!btn) {
                btn = makeTriggerButton({
                  id: TRIGGER_ID, mark: TRIGGER_MARK,
                  html: '<span>' + OTHERS_LABEL + '</span>' + CHEVRON,
                  onClick: function (event) {
                    /* 顶栏是拖拽区：别让事件继续冒到窗口拖动逻辑上 */
                    event.preventDefault()
                    event.stopPropagation()
                    open.set(!open.isOpen())
                  },
                })
              }
              trigger = btn
              if (btn.getAttribute('aria-expanded') === null) btn.setAttribute('aria-expanded', open.isOpen() ? 'true' : 'false')
              return btn
            }
            function paintNav(el, left, capH) {
              ledger.adopt(el)
              var clamped = clampLeft(left, NAV_WIDTH)
              var s = el.style
              s.position = 'fixed'
              s.top = (capH + 4) + 'px'
              s.left = clamped + 'px'
              s.width = NAV_WIDTH + 'px'
              s.zIndex = '1090'
              s.webkitAppRegion = 'no-drag'
              escapeContainment(el, clamped, capH + 4)
            }
            return {
              isOpen: open.isOpen,
              pass: function (navEl, left, capH) {
                if (!navEl) {
                  if (trigger) { open.set(false); trigger.remove(); trigger = null }
                  open.clear()
                  return left
                }
                /* 侧栏重挂载后旧 nav 会留在账本里：还原它，别留一枚隐藏的 fixed 空盒 */
                ledger.stale(navEl, NAV_SEL)
                var btn = ensureTrigger()
                paintTrigger(btn, left, capH)
                paintNav(navEl, left, capH)
                return left + btn.getBoundingClientRect().width + GAP
              },
              yield: function () {
                if (trigger) { trigger.remove(); trigger = null }
                open.clear()
                ledger.restoreAll()
              },
              onClick: function (target) {
                if (!open.isOpen()) return
                if (target.closest('#' + TRIGGER_ID)) return /* 触发按钮自己 toggle */
                /* 「更多」自己弹菜单：让菜单按可见位置量锚点，别提前把列表藏起来 */
                if (target.closest('nav[' + MARK + '] [aria-haspopup="menu"]')) return
                open.set(false)
              },
              onEsc: function () { if (open.isOpen()) open.set(false) },
            }
          })()

          /** 工作区收藏夹：每个分组一枚文件夹按钮 + 各自下拉浮窗。 */
          var workspaces = (function () {
            var ledger = makeLedger(WS_MARK)
            var buttons = new Map() /* 分组 key → 注入的文件夹按钮 */
            var openGroup = null /* 当前展开下拉的分组 key */
            var filterTag = null /* 动态过滤样式：浮窗里只显目标分组的会话 */
            var parent = null
            var open = makeOpenState(WS_OPEN_ATTR, function (isOpen) {
              if (!isOpen) {
                openGroup = null
                if (filterTag) filterTag.textContent = ''
              }
              buttons.forEach(function (btn, key) {
                btn.setAttribute('aria-expanded', isOpen && key === openGroup ? 'true' : 'false')
              })
            })
            /** 原生组头列表（DOM 序）：key / 标签 / 组头节点。 */
            function groups(root) {
              var out = []
              var heads = root.querySelectorAll('[data-row-key^="workspace:"]')
              for (var i = 0; i < heads.length; i++) {
                var h = heads[i]
                var key = h.getAttribute('data-row-key').slice('workspace:'.length)
                var text = h.querySelector('[class*="projectText"]')
                out.push({ key: key, label: text ? text.textContent : key, header: h })
              }
              return out
            }
            /** 过滤样式：组头全藏（按钮已带组名），会话行只留目标分组的；
                搜索结果行是全局搜索，照常显示。规则后写覆盖先写（同特异性）。 */
            function applyFilter(root, key) {
              if (!filterTag) filterTag = styleTag('', WS_FILTER_ID)
              var show = []
              var cur = null
              var rows = root.querySelectorAll('[data-row-key]')
              for (var i = 0; i < rows.length; i++) {
                var rk = rows[i].getAttribute('data-row-key')
                if (rk.indexOf('workspace:') === 0) { cur = rk.slice('workspace:'.length); continue }
                if (cur !== key) continue
                if (rk.indexOf('session:') === 0 || rk === 'overflow:' + key) show.push(rk)
              }
              var css = 'div[' + WS_MARK + '] [data-row-key^="workspace:"]{display:none!important}'
                + 'div[' + WS_MARK + '] [data-row-key^="session:"]{display:none!important}'
                + 'div[' + WS_MARK + '] [data-row-key^="overflow:"]{display:none!important}'
                + 'div[' + WS_MARK + '] [data-row-key="empty"]{display:none!important}'
                + 'div[' + WS_MARK + '] [class*="searchResultRow"]{display:flex!important}'
              for (var j = 0; j < show.length; j++) {
                css += 'div[' + WS_MARK + '] [data-row-key=' + JSON.stringify(show[j]) + ']{display:flex!important}'
              }
              filterTag.textContent = css
            }
            function paintWs(el, left, capH) {
              ledger.adopt(el)
              var clamped = clampLeft(left, WS_WIDTH)
              var s = el.style
              s.position = 'fixed'
              s.top = (capH + WS_ROW_H + 4) + 'px'
              s.left = clamped + 'px'
              s.width = WS_WIDTH + 'px'
              s.zIndex = '1090'
              s.webkitAppRegion = 'no-drag'
              escapeContainment(el, clamped, capH + WS_ROW_H + 4)
            }
            /** 活动会话 id：优先切换在途的乐观目标（session-tabs 的 cst-switching），
                其次当前 cst-active 标签；标签条缺席时 null，交给原生 folderActive 回退。 */
            function activeSessionId() {
              if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null
              var els = document.querySelectorAll('[data-session-id]')
              var fallback = null
              for (var i = 0; i < els.length; i++) {
                var el = els[i]
                if (!el || typeof el.getAttribute !== 'function') continue
                var id = el.getAttribute('data-session-id')
                if (!id) continue
                if (hasClassToken(el, 'cst-switching')) return id
                if (fallback === null && hasClassToken(el, 'cst-active')) fallback = id
              }
              return fallback
            }
            /** 会话 → 所属工作区分组 key（= workspaces.list 的 workspaceId；未分组 ''）。
                snapshot 不可用时返回 null，调用方回退原生标记。 */
            function snapshotWorkspaceKey(sessionId) {
              try {
                var wss = softService('workspaces')
                var wl = wss && wss.list
                var snap = wl && typeof wl.getSnapshot === 'function' ? wl.getSnapshot() : null
                if (!snap || snap.phase !== 'ready' || !Array.isArray(snap.items)) return null
                for (var i = 0; i < snap.items.length; i++) {
                  var item = snap.items[i]
                  var ids = item && item.sessionIds
                  if (Array.isArray(ids) && ids.indexOf(sessionId) >= 0) return item.workspaceId
                }
                return '' /* ready 快照里没有归属工作区 ⇒ 未分组 */
              } catch (err) { return null }
            }
            /** 原生 WorkspaceBrowser 自己算好的当前分组标记（folderActive / 选中会话行）。 */
            function nativeActiveKey(root) {
              if (!root) return null
              var heads = root.querySelectorAll('[data-row-key^="workspace:"]')
              for (var i = 0; i < heads.length; i++) {
                if (heads[i].querySelector('[class*="folderActive"]')) {
                  return heads[i].getAttribute('data-row-key').slice('workspace:'.length)
                }
              }
              var cur = null
              var rows = root.querySelectorAll('[data-row-key]')
              for (var j = 0; j < rows.length; j++) {
                var rk = rows[j].getAttribute('data-row-key') || ''
                if (rk.indexOf('workspace:') === 0) { cur = rk.slice('workspace:'.length); continue }
                if (rk.indexOf('session:') === 0 && hasClassFragment(rows[j], 'selected')) return cur
              }
              return null
            }
            function currentWorkspaceKey(root) {
              var sid = activeSessionId()
              if (sid) {
                var key = snapshotWorkspaceKey(sid)
                if (key !== null) return key
              }
              return nativeActiveKey(root)
            }
            /** 把当前活动会话所属文件夹标出来（只动自己的文件夹按钮属性，不碰宿主 DOM）。 */
            function syncActive(root) {
              var r = root || wsRoot()
              var key = r ? currentWorkspaceKey(r) : null
              buttons.forEach(function (btn, k) {
                if (key !== null && k === key) {
                  if (!btn.hasAttribute(WS_ACTIVE_MARK)) btn.setAttribute(WS_ACTIVE_MARK, '')
                } else if (btn.hasAttribute(WS_ACTIVE_MARK)) {
                  btn.removeAttribute(WS_ACTIVE_MARK)
                }
              })
            }
            /** 文件夹按钮点击：开/关/切换该分组的下拉，浮窗锚在按钮下方。 */
            function click(key) {
              return function (event) {
                event.preventDefault()
                event.stopPropagation()
                if (open.isOpen() && openGroup === key) { open.set(false); return }
                openGroup = key
                open.set(true) /* 互斥注册表顺带收起「其他」 */
                var root = wsRoot()
                if (!root) { open.set(false); return }
                var head = null
                var heads = root.querySelectorAll('[data-row-key^="workspace:"]')
                for (var i = 0; i < heads.length; i++) {
                  if (heads[i].getAttribute('data-row-key') === 'workspace:' + key) { head = heads[i]; break }
                }
                /* 收起的分组原生不挂载会话行：替用户点一下组头展开（状态归 React 管） */
                if (head && head.getAttribute('aria-expanded') === 'false') head.click()
                var btn = buttons.get(key)
                var mr = menubar().getBoundingClientRect()
                paintWs(root, btn ? btn.getBoundingClientRect().left : 0, mr.height || 40)
                applyFilter(root, key)
              }
            }
            function release() { releaseSrc(parent); parent = null }
            function dropButtons() { buttons.forEach(function (btn) { btn.remove() }); buttons.clear() }
            function dropFilter() { if (filterTag) { filterTag.remove(); filterTag = null } }
            return {
              isOpen: open.isOpen,
              syncActive: syncActive,
              pass: function (wsEl, left, capH) {
                if (!wsEl) {
                  open.set(false)
                  document.documentElement.removeAttribute(WS_ROW_ATTR)
                  dropButtons()
                  dropFilter()
                  ledger.restoreAll()
                  /* 原父容器（regionArea）的留白压缩还回去 */
                  release()
                  return
                }
                /* 侧栏重挂载后旧根会留在账本里：还原它，别留一枚隐藏的 fixed 空盒 */
                ledger.stale(wsEl, WS_ROOT_SEL)
                document.documentElement.setAttribute(WS_ROW_ATTR, '')
                var gs = groups(wsEl)
                /* 搜索态原生树整棵卸载（组头没了）：按钮保持上一轮，浮窗里走全局搜索结果 */
                if (!gs.length && wsEl.querySelector('[class*="searchExpanded"]')) {
                  var ob = openGroup ? buttons.get(openGroup) : null
                  paintWs(wsEl, ob ? parseFloat(ob.style.left) || left : left, capH)
                  if (open.isOpen() && openGroup) applyFilter(wsEl, openGroup)
                  parent = markSrc(wsEl)
                  syncActive(wsEl)
                  return
                }
                var seen = new Set()
                var cursor = left
                var anchorLeft = left
                for (var i = 0; i < gs.length; i++) {
                  var g = gs[i]
                  seen.add(g.key)
                  var btn = buttons.get(g.key)
                  if (!btn) {
                    btn = makeTriggerButton({
                      id: WS_BTN_PREFIX + g.key, mark: WS_TRIGGER_MARK, group: g.key, expanded: 'false',
                      html: FOLDER_ICON + '<span></span>' + CHEVRON,
                      onClick: click(g.key),
                    })
                    buttons.set(g.key, btn)
                  }
                  var labelSpan = btn.querySelector('span')
                  if (labelSpan && labelSpan.textContent !== g.label) labelSpan.textContent = g.label
                  paintTrigger(btn, cursor, capH, capH + (WS_ROW_H - 28) / 2)
                  if (openGroup === g.key) anchorLeft = cursor
                  cursor += btn.getBoundingClientRect().width + GAP
                }
                buttons.forEach(function (btn, key) {
                  if (!seen.has(key)) { btn.remove(); buttons.delete(key) }
                })
                if (openGroup && !seen.has(openGroup)) open.set(false)
                paintWs(wsEl, anchorLeft, capH)
                /* 开着时每次重排都刷新过滤：会话增删/搜索切换/自动展开后的挂载都能跟上 */
                if (open.isOpen() && openGroup) applyFilter(wsEl, openGroup)
                parent = markSrc(wsEl)
                syncActive(wsEl)
              },
              yield: function () {
                open.set(false)
                document.documentElement.removeAttribute(WS_ROW_ATTR)
                dropButtons()
                dropFilter()
                ledger.restoreAll()
                release()
              },
              onClick: function (target) {
                if (!open.isOpen()) return
                if (target.closest('[' + WS_TRIGGER_MARK + ']')) return /* 文件夹按钮自己 toggle */
                var box = target.closest('div[' + WS_MARK + ']')
                if (!box) { open.set(false); return }
                /* 浮窗内：点会话行/搜索结果行 = 打开会话，收起（书签行为）；
                   行内操作条（固定/归档/菜单）、组头折叠、搜索、添加、视图选项、
                   overflow 加载更多都保持开。 */
                if (target.closest('[class*="rowActions"]')) return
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

          /** 「更多」收拢（展开态）：标题栏左起一枚按钮，点开统一浮窗，自上而下
              新会话 / 折叠侧栏 / 应用·编辑 / 账户·设备 / 面板列表。菜单栏 host 与
              底部入口行整块 fixed 进浮窗（弹出菜单按可见位置量锚点，行为不变）；
              新会话/折叠侧栏是注入行，程序点真按钮。鲸鱼/侧栏开关本体藏起。 */
          var more = (function () {
            var ledger = makeLedger(MORE_ITEM_MARK)
            var trigger = null
            var panel = null
            var rowNew = null
            var rowSidebar = null
            var parents = []
            var open = makeOpenState(MORE_OPEN_ATTR, function (isOpen) {
              if (trigger) trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false')
            })
            function ensureTrigger() {
              if (trigger && trigger.isConnected) return trigger
              var btn = document.getElementById(MORE_TRIGGER_ID)
              if (!btn) {
                btn = makeTriggerButton({
                  id: MORE_TRIGGER_ID, mark: TRIGGER_MARK,
                  html: '<span>' + MORE_LABEL + '</span>' + CHEVRON,
                  onClick: function (event) {
                    event.preventDefault()
                    event.stopPropagation()
                    open.set(!open.isOpen())
                  },
                })
              }
              trigger = btn
              if (btn.getAttribute('aria-expanded') === null) btn.setAttribute('aria-expanded', open.isOpen() ? 'true' : 'false')
              return btn
            }
            /** 宿主所在的堆叠上下文祖先：背板必须挂进同一上下文，
                否则宿主的 z1150 被侧栏 fixed 上下文困住，背板(z1140)反盖住宿主、抢点击。 */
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
              panel.setAttribute(MORE_PANEL_MARK, '')
              rowNew = document.createElement('button')
              rowNew.type = 'button'
              rowNew.setAttribute(MORE_ROW_MARK, '')
              rowNew.innerHTML = PLUS_ICON + '<span>新会话</span>'
              rowNew.addEventListener('click', function (event) {
                event.preventDefault()
                var ns = document.querySelector(NS_BTN)
                if (ns) ns.click()
                open.set(false)
              })
              rowSidebar = document.createElement('button')
              rowSidebar.type = 'button'
              rowSidebar.setAttribute(MORE_ROW_MARK, '')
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
            /** 宿主节点：记账 + 摆位 + 破容器隔离。 */
            function place(el, left, top, width, height) {
              ledger.adopt(el)
              box(el, left, top, width, height)
              escapeContainment(el, left, top)
            }
            function hideEl(el) {
              if (!el || !el.isConnected) return
              ledger.adopt(el)
              el.style.display = 'none'
            }
            function releaseParents() {
              for (var i = 0; i < parents.length; i++) releaseSrc(parents[i])
              parents = []
            }
            return {
              owns: function (el) { return ledger.has(el) },
              isOpen: open.isOpen,
              pass: function (targets, navEl, capH) {
                var btn = ensureTrigger()
                paintTrigger(btn, MORE_LEFT, capH)
                var pnl = ensurePanel(stackAnchor(navEl || targets[0] || menubar()))
                var panelLeft = clampLeft(MORE_LEFT, MORE_WIDTH)
                var panelTop = capH + 4
                var innerLeft = panelLeft + MORE_PAD
                var innerWidth = MORE_WIDTH - 2 * MORE_PAD
                /* 本轮要收进浮窗/藏起的宿主节点清单：reconcile 还原重挂载残留 */
                var whale = document.querySelector(BRAND_SEL)
                var toggle = document.querySelector('[data-sidebar-toggle]')
                var mb = menubar()
                var keep = []
                if (whale) keep.push(whale)
                if (toggle) keep.push(toggle)
                if (mb) keep.push(mb)
                for (var k = 0; k < targets.length; k++) keep.push(targets[k])
                if (navEl) keep.push(navEl)
                ledger.reconcile(keep)
                /* 鲸鱼 / 侧栏开关本体藏起（入口改由浮窗注入行提供） */
                hideEl(whale)
                hideEl(toggle)
                var y = panelTop + MORE_PAD
                /* ① 新会话 ② 折叠侧栏（注入行） */
                box(rowNew, innerLeft, y, innerWidth, MORE_ROW_H); y += MORE_ROW_H + MORE_GAP
                box(rowSidebar, innerLeft, y, innerWidth, MORE_ROW_H); y += MORE_ROW_H + MORE_GAP
                /* ③ 应用/编辑菜单栏 host：height 保持 capH，编排器量 capH 不漂移 */
                if (mb && !mb.hasAttribute(FAKE_MENU_ATTR)) { place(mb, innerLeft, y, innerWidth, capH); y += capH + MORE_GAP }
                /* ④ 底部入口行（Maple 账户 + 手机/电脑）：横排，overflow 放行弹出菜单 */
                var seatsTop = y
                var sx = innerLeft
                for (var i = 0; i < targets.length; i++) {
                  var el = targets[i]
                  ledger.adopt(el)
                  el.setAttribute(MORE_SEATS_MARK, '')
                  var s = el.style
                  s.position = 'fixed'
                  s.top = seatsTop + 'px'
                  s.left = sx + 'px'
                  s.height = MORE_SEATS_H + 'px'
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
                  escapeContainment(el, sx, seatsTop)
                  sx += el.getBoundingClientRect().width + MORE_GAP
                }
                /* 浮窗宽度跟随底部入口行自适应（上限 320），保证第④行不撑出框外 */
                var seatsInner = sx - MORE_GAP - innerLeft
                if (seatsInner > innerWidth) innerWidth = Math.min(seatsInner, 308)
                if (targets.length === 1) targets[0].style.width = innerWidth + 'px'
                var panelWidth = innerWidth + 2 * MORE_PAD
                y = seatsTop + MORE_SEATS_H + MORE_GAP
                /* ⑤ 面板列表：去自身表面（背板统一提供），保留滚动 */
                if (navEl) {
                  place(navEl, innerLeft, y, innerWidth, null)
                  y += navEl.offsetHeight
                }
                /* 背板尺寸贴合内容 */
                pnl.style.position = 'fixed'
                pnl.style.top = panelTop + 'px'
                pnl.style.left = panelLeft + 'px'
                pnl.style.width = panelWidth + 'px'
                pnl.style.height = (y - panelTop + MORE_PAD) + 'px'
                pnl.style.zIndex = '1088'
                pnl.style.webkitAppRegion = 'no-drag'
                escapeContainment(pnl, panelLeft, panelTop)
                return MORE_LEFT + btn.getBoundingClientRect().width + GAP
              },
              yield: function () {
                if (trigger) { trigger.remove(); trigger = null }
                if (panel) { panel.remove(); panel = null; rowNew = null; rowSidebar = null }
                open.clear()
                ledger.restoreAll()
                var seatsEls = document.querySelectorAll('[' + MORE_SEATS_MARK + ']')
                for (var i = 0; i < seatsEls.length; i++) seatsEls[i].removeAttribute(MORE_SEATS_MARK)
                releaseParents()
              },
              onClick: function (target) {
                if (!open.isOpen()) return
                if (target.closest('#' + MORE_TRIGGER_ID)) return /* 触发按钮自己 toggle */
                if (target.closest('[data-windows-menu]')) return /* 应用/编辑弹原生菜单，保持开 */
                if (target.closest('[' + MORE_ITEM_MARK + ']')) {
                  /* 面板列表：选中行收起；「更多」菜单锚点保持开。账户/设备保持开。 */
                  if (target.closest('nav[' + MORE_ITEM_MARK + ']')) {
                    if (target.closest('[aria-haspopup="menu"]')) return
                    open.set(false)
                  }
                  return
                }
                if (target.closest('[' + MORE_PANEL_MARK + ']')) return /* 注入行自行收起 */
                open.set(false)
              },
              onEsc: function () { if (open.isOpen()) open.set(false) },
            }
          })()

          dropdownFeatures.push(others, workspaces, more)

          /* ── 探针：本轮哪些区域归我们管 ───────────────────────────── */

          function seatHosts() {
            var out = []
            for (var i = 0; i < SEATS.length; i++) {
              var host = document.querySelector('[data-slot="' + SEATS[i] + '"]')
              if (host) out.push(host)
            }
            return out
          }
          /** 面板列表本轮是否归我们管；null = 不搬（drawer / 已卸载）。 */
          function panelNav() {
            var el = document.querySelector(NAV_SEL)
            if (!el || !el.isConnected) return null
            /* drawer 是把侧栏当浮层：面板列表留在抽屉里照常使用 */
            if (drawer()) return null
            return el
          }
          /** 工作区区域本轮是否归我们管；null = 不搬。
              折叠态 WorkspaceBrowser 走 rail（列表内容卸载），drawer 留在抽屉里——都交还原生。 */
          function wsRoot() {
            var el = document.querySelector(WS_ROOT_SEL)
            if (!el || !el.isConnected) return null
            if (drawer() || collapsed()) return null
            return el
          }
          /** 最近公共祖先行 + 护栏；取不到合法行返回 null（调用方退化为逐席位）。 */
          function findRow(hosts) {
            if (hosts.length < 2) return null
            var node = hosts[0].parentElement
            while (node && node !== document.body) {
              var all = true
              for (var i = 0; i < hosts.length; i++) if (!node.contains(hosts[i])) { all = false; break }
              if (all) break
              node = node.parentElement
            }
            if (!node || node === document.body || node === document.documentElement) return null
            if (node.querySelector('textarea,[data-slot="conversation.composer.bar"],[data-slot="sidebar.panellist"],[data-slot="sidebar.workspaces"],[data-slot="sidebar.session.action"],[data-windows-menu]')) return null
            if (node.hasAttribute('data-shell-bottom')) return null
            var rect = node.getBoundingClientRect()
            if (rect.height === 0) return null /* 祖先 display:none：本轮不映射 */
            if (rect.height > ROW_MAX_HEIGHT) return null
            return node
          }

          /* ── 编排器 ───────────────────────────────────────────────── */

          /** 让位/卸载：各特性还原自己的账本与按钮，再清共享的父级收零/容器隔离。 */
          function yieldAll() {
            brand.yield()
            newSession.yield()
            seats.yield()
            others.yield()
            more.yield()
            extraSlot.yield()
            workspaces.yield()
            markedParents.forEach(function (p) { p.removeAttribute(SRC_MARK) })
            markedParents.clear()
            uncontained.forEach(function (value, el) { el.style.containerType = value })
            uncontained.clear()
          }
          function pass() {
            timer = 0
            if (!active()) { yieldAll(); lastMode = ''; return }
            /* darwin 抽屉 / 折叠态让位给宿主原生前导座（侧栏是浮层或 0 宽轨）；
             * win 折叠态仍由本包在标题栏摆 brand+others+seats，不让位。 */
            if (IS_DARWIN && (drawer() || collapsed())) { yieldAll(); lastMode = ''; return }
            var hosts = seatHosts()
            var navEl = panelNav()
            var wsEl = wsRoot()
            if (!hosts.length && !navEl && !wsEl) { yieldAll(); lastMode = ''; return }
            var row = findRow(hosts)
            var targets = row ? [row] : hosts
            var mode = row ? 'row' : 'seats'
            /* 展开态走「更多」收拢；折叠/drawer 交还原布局 */
            var moreMode = !drawer() && !collapsed()
            /* 祖先隐藏（drawer 收起等）时整轮不映射，避免悬空 fixed 空盒 */
            if (targets.length && targets[0].getBoundingClientRect().width === 0 && !seats.owns(targets[0]) && !more.owns(targets[0]) && !navEl && !wsEl) {
              yieldAll(); lastMode = ''; return
            }
            var mr = menubar().getBoundingClientRect()
            var capH = mr.height || 40
            var cursor
            if (moreMode) {
              /* 「更多」接管鲸鱼/底部入口行/面板列表/菜单栏；让位特性幂等还原 */
              brand.yield()
              seats.yield()
              others.yield()
              newSession.pass()
              cursor = more.pass(targets, navEl, capH)
            } else {
              more.yield()
              brand.pass()
              newSession.pass()
              cursor = mr.right + GAP
              cursor = seats.pass(targets, cursor, capH)
              /* 「其他」接在底部入口行右侧（第一行）；预留栏位再接「其他」右侧；
                 文件夹按钮独占第二行，从窗左起排 */
              cursor = others.pass(navEl, cursor, capH)
            }
            if (navEl) extraSlot.pass(cursor, capH)
            else extraSlot.yield()
            workspaces.pass(wsEl, WS_ROW_LEFT, capH)
            if (mode !== lastMode) {
              lastMode = mode
              console.info('[caption-map] 底部入口行已映射到标题栏（' + mode + ' 模式，' + targets.length + ' 个容器）')
            }
          }
          function schedule() {
            if (timer) return
            timer = setTimeout(pass, 120)
          }

          /* 点空白处 / Esc 收起下拉；点行本身让 React 先跑完选择再收。
             冒泡阶段：先让 React 的 selectPanel/菜单跑完，再收起，避免点在悬空节点上。 */
          function onClick(event) {
            var target = event.target
            if (!(target instanceof Element)) {
              for (var i = 0; i < dropdowns.length; i++) dropdowns[i].set(false)
              return
            }
            for (var j = 0; j < dropdownFeatures.length; j++) dropdownFeatures[j].onClick(target)
          }
          function onKeydown(event) {
            if (event.key !== 'Escape') return
            for (var i = 0; i < dropdownFeatures.length; i++) dropdownFeatures[i].onEsc(event.target)
          }
          document.addEventListener('click', onClick)
          document.addEventListener('keydown', onKeydown, true)

          var mo = new MutationObserver(function (records) {
            /* 会话标签选中态变化（cst-active/cst-switching）⇒ 立刻同步文件夹高亮，不等 120ms 重排。 */
            if (records) {
              for (var i = 0; i < records.length; i++) {
                var rec = records[i]
                if (rec && rec.type === 'attributes' && rec.attributeName === 'class' &&
                    rec.target && typeof rec.target.getAttribute === 'function' &&
                    rec.target.getAttribute('data-session-id')) {
                  workspaces.syncActive()
                  break
                }
              }
            }
            schedule()
          })
          /* 不观察 style：自己的内联写入会触发死循环；class 变化覆盖侧栏折叠/路由 */
          mo.observe(document.body, {
            childList: true, subtree: true, characterData: true,
            attributes: true, attributeFilter: ['class', 'data-slot', 'data-windows-titlebar', 'data-sidebar-drawer', 'data-sidebar-collapsed'],
          })
          var ro = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
          var mb = menubar()
          if (ro && mb) ro.observe(mb)
          window.addEventListener('resize', schedule)
          pass()

          return function () {
            if (timer) clearTimeout(timer)
            mo.disconnect()
            if (ro) ro.disconnect()
            window.removeEventListener('resize', schedule)
            document.removeEventListener('click', onClick)
            document.removeEventListener('keydown', onKeydown, true)
            yieldAll()
            tag.remove()
          }
        }, 'caption-map: region map')

        /* 侧栏宽度固定：config.fixedSidebarWidth（默认开）。宽度锁到外壳拖拽
         * 上限（dsh-client-ui-layout columns.ts SIDEBAR_MAX = 420），拖拽手柄藏掉。
         *
         * 做法不跟 React 抢内联样式：frame 的 gridTemplateColumns /
         * --dsh-windows-sidebar-width 由外壳每次渲染重写，直接改写会在折叠/
         * 卸载时留下脏值。这里只用 CSS !important 覆盖首轨与变量，其余两轨
         * （center/rightbar，随右栏开合动态变化）由 observer 从外壳内联值里
         * 镜像成 frame 上的两枚 CSS 变量供 !important 规则引用——外壳从不写
         * 这两枚变量，无死循环、无还原冲突。卸载 = 摘属性/变量/样式表，外壳
         * 内联值立即重新生效。
         *
         * 门控：折叠（rail/全隐）、drawer（浮层）、折叠屏横屏居中侧栏都不插手，
         * 交还原外壳布局。 */
        ctx.effect(function () {
          var opts = window.__DSH_CAPTION_MAP__ || window.__DSH_CAPTION_MAP_MACOS__ || {}
          if (opts.fixedSidebarWidth === false) return function () {}

          var FIXED_ATTR = 'data-capyclaw-fixed-sidebar'
          /** 外壳 columns.ts SIDEBAR_MAX：拖拽能拉到的最宽值。 */
          var FIXED_WIDTH = 420
          var VAR_CENTER = '--capyclaw-cm-center'
          var VAR_RIGHT = '--capyclaw-cm-right'
          var FIXED_CSS = [
            /* 首轨锁死 420；其余两轨引用镜像变量（缺省兜底右栏关闭形态）。 */
            'html[' + FIXED_ATTR + '] div:has(> [data-shell-bottom]){',
            'grid-template-columns:' + FIXED_WIDTH + 'px var(' + VAR_CENTER + ',minmax(0px,1fr)) var(' + VAR_RIGHT + ',minmax(0px,0px))!important;',
            '--dsh-windows-sidebar-width:' + FIXED_WIDTH + 'px!important}',
            /* 侧栏根节点内联 width 是外壳存的偏好值：撑满被锁定的列宽。
               新版外壳在列与根之间包了一层 display:contents 的插槽 host
               （div[data-slot="sidebar"]），`> *` 会打在无盒子的 host 上失效，
               故两条选择器并存：旧壳直接子级、新壳经 host 取 occupant。 */
            'html[' + FIXED_ATTR + '] div:has(> [data-shell-bottom]) > div[class*="sidebarCol"] > *,',
            'html[' + FIXED_ATTR + '] div:has(> [data-shell-bottom]) > div[class*="sidebarCol"] [data-slot="sidebar"] > *{width:100%!important}',
            /* 拖拽手柄：宽度固定后不再提供调整入口。 */
            'html[' + FIXED_ATTR + '] div:has(> [data-shell-bottom]) > div[data-side="sidebar"]{display:none!important}',
          ].join('')

          var tag = styleTag(FIXED_CSS)

          var frame = null
          var moFrame = null
          var folded = typeof window.matchMedia === 'function'
            ? window.matchMedia('(device-posture: folded) and (orientation: landscape)')
            : null

          /** 按顶层空格切 grid 轨道（minmax(...) 内部的空格不切）。 */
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
            /* 等值守卫：自己的写入触发 observer 时一拍收敛，不死循环。 */
            if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value)
          }
          function clearVars(el) {
            el.style.removeProperty(VAR_CENTER)
            el.style.removeProperty(VAR_RIGHT)
          }
          /** 本轮是否归我们管；null = 折叠/drawer/居中侧栏/ frame 不在场。 */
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
            /* 盯外壳自己的写入：gtc 重写（store 变化）与折叠/drawer 属性。 */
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
              /* 让位：摘开关、清变量。frame 的 observer 留着——再展开时它先知道。 */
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

          /* frame 挂载/重建（childList）；observer 回调同步跑完，先于绘制不闪。 */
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
        }, 'caption-map: fixed sidebar')
      },
    }
  },
})
