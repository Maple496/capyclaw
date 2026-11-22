# @capyclaw/caption-map-macos · macOS 版布局搬家：侧栏 chrome 带映射 + 固定侧栏 + 聊天窗停侧栏

[@capyclaw/caption-map](../capyclaw-caption-map/README.md) 的 **macOS 对应版**。
Windows 版把底栏/面板列表/工作区映射进**注入的 Windows 标题栏行**；macOS 没有那条
注入标题栏（原生红绿灯 + 原生 app menu），本包改把同一批控件映射进**侧栏顶部的
chrome 带**（红绿灯 / 侧栏开关行下方、logoRow 让出的带），形态与 Windows 版同构：

1. **区域映射（纯 CSS）**：底部入口行 + 面板列表收进「其他」下拉，工作区树收进
   「工作区」下拉，两枚触发按钮 + 预留栏位（会话标签锚）排在侧栏 chrome 带的一条 strip 里；
2. **侧栏宽度锁定（设定，默认关）**：opt-in 时侧栏锁到外壳拖拽上限 420px、藏掉拖拽手柄；
   默认尊重宿主默认宽（280）与原生拖拽；
3. **聊天窗停靠（真·DOM 搬迁）**：会话面板搬进侧栏列底部；区域映射激活时占满整列。

## 平台门控与互斥让位

- 门控 `active()` = `html[data-platform="darwin"]`。这枚属性由宿主 preload
  （`lib/preload-app.cjs` `markDocumentPlatform()`，`document.documentElement.dataset.platform = process.platform`）
  在页面脚本之前钉死，比 userAgent 可靠。**纯 web 浏览器**（无 preload）没有这枚属性 →
  整体 no-op；**Windows**（`data-platform="win32"`）同样 no-op。
- 与 Windows 版**互斥**：`@capyclaw/caption-map` 在 `apply` 顶部读 `IS_DARWIN`，
  darwin 上四条 effect（captionExtra provide / 区域映射 / 固定侧栏 / 聊天窗）全部早退、
  不设 `window.__CAPYCLAW_CHAT_DOCK_OWNER__`；本包仅在 darwin 上接管全部并设 owner。
  每平台恰一个 owner / 一个 `captionExtra` provide / 一个固定侧栏 effect，不双写。
  **macOS 上要用这套布局，装本包**（caption-map 在 mac 自动让位，不装本包则 mac 保持原生）。
- 折叠态（`[data-sidebar-collapsed="true"]`）/ 抽屉态（`[data-sidebar-drawer]`）让位还原：
  摘 strip、收下拉、逐字还原宿主内联样式；再展开重新映射。

## 几何依据（宿主源码，非目视估位）

macOS 标题栏几何取自宿主 `@deepseek-ai/dsh-client-ui-layout` / `ui-sidebar` 源码：

- `html[data-platform='darwin']` 顶带常量 `--dsh-frame-top-clearance: 48px`
  （`AppFrame.module.css`）；原生红绿灯在 (16,18)，延伸到 x≈68。
- 侧栏 `.topStrip` 高 52px（顶 margin -6px），侧栏开关 toggle 28px 居中靠右缘（y≈20），
  自身标 `data-window-drag`；`.logoRow` 高 60px（margin-top -12px，实际 y≈34..94），
  macOS 上 brand 是**拖拽面**不是新会话按钮（`SidebarRoot.module.css`）。
- 折叠态 `.leadingSeat` absolute top:11px left:88px（红绿灯 + 两枚 28px 控件），
  `--dsh-frame-leading-clearance: 160px`。

据此 strip 落 **top:44px**（toggle 行之下）、left = 侧栏左缘 + 12、
width = 侧栏宽 - 24、height 28、`-webkit-app-region:no-drag`、z1080。**logoRow 改作 strip
的流内占位**（`height:22px` + 子级 `display:none`，纯 CSS 键控 strip 在场）：strip 是 fixed
浮层不占文档流，若把 logoRow 收零，下方内容会上移撞进 strip 带 44..72（非 FILL 撞
newSessionRow、FILL 撞聊天槽顶——0.1.0 的叠压根因）。占位高 = `STRIP_TOP+STRIP_H+2 -
TOPSTRIP_H(52)` = 22，内容顶恒 74 > strip 底 72，两态都让开；摘 strip 即自动还原。
鲸鱼随 logoRow 子级隐藏（mac 上它不可点，新会话改由「其他」下拉的注入行提供）。
没有 logoRow 的宿主 build 上该占位落空 → 编排器实测内容顶补 `margin-top` 差值兜底
（见「验证边界」0.1.2），两路同几何：内容顶 ≥74。

> **为什么不做全宽顶行**：把 frame 整体下推一行会让原生红绿灯（y18）与侧栏 toggle 错位，
> 且撞会话标题行。故映射簇收敛进侧栏 chrome 带，标签条得侧栏宽 + 溢出横向收缩（优雅降级）。

## 「其他」下拉

strip 左起第一枚触发（`#capyclaw-macos-others-trigger`）。点开统一浮窗（背板 z1088、
内容 z1090，宽 240），自上而下：

1. **新会话**（注入行，程序点原生 `button[class*="newSession"]`）；
2. **折叠侧栏**（注入行，程序点 `[data-sidebar-toggle]`）；
3. **底部入口行**（`settings.launcher` + `sidebar.footer.action` 各席位 host，横排、
   overflow 放行弹出菜单）——只改 CSS `position:fixed`，**不移动 DOM**，React 仍拥有节点；
4. **面板列表**（`nav[class*="panelList"]`，整块 fixed 进浮窗，折叠态标签用
   `::after{content:attr(aria-label)}` 补）。

macOS 无注入 menubar（用原生 app menu），故浮窗不含「应用/编辑」行。宿主节点 active 时
恒 fixed 摆位但 CSS 隐藏（`html[data-capyclaw-macos-others-open]` 才显），开合纯 CSS 显隐
避免重排。点空白 / Esc 收起；点面板行切换后收起；「更多」菜单锚点保持开。

## 「工作区」下拉

strip 第二枚触发（`#capyclaw-macos-ws-trigger`，文件夹图标 + 「工作区」）。点开把整棵
工作区树根（`div:has(> [data-sidebar-workspace-header])`，`WorkspaceBrowser`：搜索/视图/
添加 + 组头 + 会话树）fixed 成浮窗（宽 320、z1090），**原生组头/会话/搜索原样**——
不像 Windows 版按组拆文件夹按钮 + 过滤，mac 侧栏带窄，单枚触发 + 整树浮窗更省位、零布局碰撞。
独立标记 `data-capyclaw-macos-ws-map`（不共用通用映射标记，避免横排规则毁掉纵向布局）。
点会话行/搜索结果行打开会话并收起；组头折叠/行内操作条/搜索/添加保持开；与「其他」互斥。

## 预留栏位（挂载锚 `ctx.captionExtra`）

strip 尾部一枚自有占位场（`#capyclaw-macos-extra-slot`，flex:1 吃掉触发按钮后的剩余宽，
`min-width:0; overflow:hidden`）。契约与 Windows 版**完全一致**（四成员、多租约）：
`acquire(owner?)` / `release(owner?)` / `getMount(owner?)` / `subscribe(fn)`；
default mount `#capyclaw-macos-extra-slot-mount`，命名租约 `…-mount-<owner>`。
消费者（如 [@capyclaw/session-tabs](../capyclaw-session-tabs/README.md)）只经 `getMount()`
拿节点挂自己的 React 根，不读本包 DOM 估位置。session-tabs 经服务取节点（不硬查 id），
故 mac 专属 id 不与 Windows 版冲突。让位/卸载时 `getMount()` 转 null、unprovide 服务。

## 侧栏宽度锁定（设定，默认关）

与 Windows 版同实现：`<html>` 挂 `data-capyclaw-macos-fixed-sidebar`，一条 CSS 以
`!important` 把 frame（`div:has(> [data-shell-bottom])`）首轨锁 420px，其余两轨用镜像变量
`--capyclaw-cmm-center` / `--capyclaw-cmm-right` 承接（observer 从外壳内联 gtc 同步，
等值守卫无死循环）；侧栏根 `width:100%`、拖拽手柄 `display:none`；新壳 `display:contents`
插槽 host 兼容。设定键 `fixedSidebarWidth`（**默认 false**），`cordis.patch.yml` config 改，
刷新页面生效。折叠/drawer/folded-landscape 让位。

**为什么默认关**：宿主 mac 侧栏默认 280、拖拽上限 420（`columns.ts` `SIDEBAR_DEFAULT` /
`SIDEBAR_MAX`）。0.1.0 默认锁上限 → 侧栏恒最宽（真机反馈「太宽」），且与宿主网格/拖拽
手柄对抗。strip 自身按侧栏实时 rect 摆位（resize + ResizeObserver + MutationObserver），
不依赖固定宽；故默认尊重宿主宽与原生拖拽，需要宽标签条空间时再 opt-in 锁 420。

## 聊天窗停靠（真·DOM 搬迁）

与 Windows 版同实现同稳定性机制（包内分块 `client/client.chat.js`，
`require.async` 按需加载，`WINDOW_KIT.effect` 账本拆卸）：容错补丁 swallowed 标记、
僵尸只摘不复活、两拍断环 prevPanel、同层守卫、healStale/healComposer、preferLivePanel
（`__lexicalEditor` 活凭证）、开局 40×250ms 重试、同步搬迁 + queueMicrotask 一批一次、
**座位 sticky bottom:0 一字不改**（保原生「输入框不随消息滚」）。mac 专属标记
`data-capyclaw-macos-chat-slot` / `…-chat-panel`（两包互斥各自独立账本）。

**占满门控（darwin 变体）**：
`html[data-platform="darwin"]:has([data-capyclaw-macos-strip]):not([data-sidebar-drawer]):not(:has([data-sidebar-collapsed="true"])) [data-slot="sidebar"] :has(> [data-capyclaw-macos-chat-slot])`
——strip 在场 = 区域映射激活、侧栏内容已搬空，槽改 `flex:1` 占满整列，收
newSessionRow/scrollRegion；occupant 保留 `padding-top:6px`（抵消 topStrip margin -6，
topStrip 几何两态一致 0..52），logoRow 沿用区域映射的 22px 流内占位 → 槽顶 74，
让开 strip 带 44..72（0.1.0 的 `padding:0` + logoRow 收零会让槽顶 ≈46 被 strip 盖住）。
**无 logoRow 的宿主 build** 上占位 CSS 落空 → 槽顶落回 52：`alignSlot()` 每拍量 strip
真实底边 +2 与槽顶之差补 `margin-top`（幂等、strip 让位时清补差），FILL 两态同几何。
**欢迎页兜底**：没开会话时 `conversationRoot()` 落空，改搬欢迎页整块（输入框座位爬到
`_mainPanel` 直接子级）；会话关掉且欢迎页也缺席时空槽 `:empty` 隐藏不留空带。
注意是**后代** `:has`：槽插在 occupant（侧栏根）里，
门控须命中 occupant 而非 `display:contents` 的 host（写 `host:has(>槽)` 永不命中）。
缺 `@capyclaw/window-kit` 时这半整半缺席（只告警），区域映射照常。

## 行为与护栏

- 仅 darwin 桌面生效；纯 web / Windows no-op。禁用即逐字还原内联样式、摘 strip/下拉/样式表。
- 侧栏 occupant 宽 ≤ 0 或不在场 → 整轮让位（避免悬空 fixed 空盒）。
- 重算触发：window resize、侧栏 occupant 尺寸变化（ResizeObserver）、body 子树/class/
  data-slot/data-platform/折叠/抽屉属性变化（MutationObserver，120ms 合流；不观察 style
  避免自身内联写入死循环）。
- 层级契约：strip/触发/预留 1080、背板 1088、下拉/浮窗/注入行 1090（< 1100 宿主右键菜单）。
- 浮窗表面用 `escapeContainment`（祖先 container-type 偏置兜底）+ `clampLeft`（视口右缘留 8px）。

## 验证边界

本包在 **Windows 开发机**上编写与机械单测（假 DOM，不依赖浏览器）。0.1.0 **没有在真实
macOS 上目视验证**，真机首装反馈布局叠压/过宽；0.1.1 据宿主 `ui-layout` / `ui-sidebar` /
preload 源码（asar 抽取逐行核对）修正两处根因：strip 改流内占位让位（见「几何依据」）、
固定宽改 opt-in（见「侧栏宽度锁定」），并补不叠 invariant 与默认关机械回归。另加**区域隔离**：
编排器对 others / workspaces / extraSlot 三区域各自 try/catch——宿主版本 DOM 漂移致单区域
接管抛异常时，只让位还原该区域并 `console.warn` 一次，其余区域（含 captionExtra 预留栏位，
session-tabs/keeper 的挂载锚）继续接管，不再一损俱损。0.1.2 据 mac 真机截图修正两处
残留根因：①**占位不依赖 logoRow 存在**——mac 宿主 `ui-sidebar` 的 SidebarRoot 没有
logoRow 节点（或类名漂移），0.1.1 的 22px 占位 CSS 落空、新会话行顶回 52 再撞 strip；
现编排器每拍实测「流里第一个有盒的内容行」（非 FILL 新会话行 / FILL 聊天槽），顶不足
74 就补 `margin-top` 差值（账本可还原、补过再量差 0 不写，observer 重跑不累加）；
②**停靠兜底欢迎页**——没开会话时主区是欢迎页（无 `[data-conversation-content]`），
0.1.1 整块不搬；现从输入框座位（`[data-composer-seat]`）向上爬到主区容器
（`_mainPanel`）直接子级整块搬入槽，爬不到宁可不搬；空槽 `:empty{display:none}` 不留
空带；FILL 槽顶另有 alignSlot 实测 strip 底边 +2 补差（同幂等契约）。门控与拆卸
逻辑有机械回归覆盖。若 mac 上仍有像素级错位（如 strip 与 toggle 行间距、浮窗左缘），
按宿主实际渲染微调 `STRIP_TOP` / `STRIP_PAD` 常量即可，门控与账本逻辑无需改。
CI 已含 `macos-latest` runner 跑机械测试。

## 结构

- `index.js`：宿主半，无状态；`clientPanel.bootGlobals` 把 config 收敛成
  `__DSH_CAPTION_MAP_MACOS__` 注入浏览器半；吞 `E_DUP_PLUGIN` 保证重复启用幂等。
- `options.mjs`：两半共享设定面（`BOOT_GLOBAL` / `DEFAULTS` / `normalizeConfig`）。
- `client/client.js`：浏览器半入口，四条 `ctx.effect`（captionExtra provide / 区域映射 /
  固定侧栏 / 聊天窗加载器），darwin 门控早退。区域映射内部 = 共享底座（门控/样式账本/
  SRC_MARK 记账/容器隔离兜底/开合互斥注册表）+ others/workspaces/extraSlot 模块 + 薄编排器
  + 浮窗外点击/Esc 分发。不依赖 window-kit（被禁用时仍工作）。
- `client/client.chat.js`：包内分块，聊天窗停靠全部实现（darwin FILL 变体）。
- `test/region-map.test.mjs`：机械单测（darwin 门控/strip 几何/工作区与面板列表摆位/
  captionExtra 四成员契约与多租约/下拉开合互斥/纯 web 与 win32 no-op/折叠 drawer 让位/
  卸载还原/logoRow 流内占位纯 CSS/strip 不叠 invariant/FILL 同几何/fixedSidebarWidth
  默认关与 opt-in/区域隔离单失败不连坐/内容顶实测补差幂等与还原/欢迎页兜底与槽顶补差
  源码结构），自带最小假 DOM 与选择器引擎。
- `cordis.patch.yml`：一行插件本体 + `fixedSidebarWidth` 设定。
