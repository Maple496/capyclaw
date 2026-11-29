# @capyclaw/caption-map · 布局搬家：底栏上标题栏 + 固定侧栏 + 聊天窗停侧栏

这个包只做一件事：**把界面元素挪到更该在的位置 / 把布局钉成想要的样子**，
各形态共用一套门控与拆卸。

1. **区域映射（纯 CSS）**：底部入口行、侧栏面板列表与工作区列表映射到 Windows 标题栏行（工作区文件夹按钮独占第二行）；
2. **侧栏宽度固定（设定）**：侧栏锁到外壳拖拽上限 420px、藏掉拖拽手柄；
3. **聊天窗停靠（真·DOM 搬迁）**：会话面板搬进侧栏列底部、底栏行之上；标题栏形态下占满整列。

把**底部入口行**（左「··· 更多」/设置 launcher + 右手机、电脑远程等
`sidebar.footer.action` 注册项）整体映射到 **Windows 标题栏行**，与「应用 / 编辑」
菜单并排；并把侧栏顶部的**面板列表**（插件 / 离线 ddr0 / 自动化任务 / 更多）
收成标题栏上的一个**「其他」分组**按钮，点开才是这几项；侧栏顶部的**工作区列表**
按分组拆成标题栏**第二行**的**文件夹按钮**（浏览器收藏夹式；第二行独立占位，把
下方画面整体挤下去），每枚点开是只显该组会话的独立下拉浮窗。区域级映射：占用方代码
零改动，未来注册进底部席位或面板列表的项自动跟随。

## 跨平台（macOS 适配，单一真源）

本包是单一真源：Windows 与 macOS 共用同一套区域映射 / 挂载锚 / 固定侧栏 / 聊天窗停靠
代码，只在两系统真正不兼容的少数处分流，靠 `html[data-platform]`（preload 先于页面
脚本钉死，工厂作用域算一次 `IS_DARWIN`）判定：

- **标题栏壳（仅 darwin 的 effect）**：macOS 宿主没有原生 `windows-titlebar`。壳给
  `<html>` 设 `data-windows-titlebar` + `--dsh-windows-titlebar-height:40px`，注入一枚
  零宽假 `[data-windows-menu]`（带 `data-capyclaw-macos-fake-menu` 标记，不参与排布），
  并注入 `SHELL_CSS` 藏 topStrip / 侧栏开关、logoRow 收零、frame 顶部刷标题栏底色。
  此后区域映射 `active()` 与聊天停靠 `FILL_SEL` 两平台共用同一套门控——不为 darwin
  另写一套选择器。拆卸还原属性 / 变量 / 假菜单 / owner。
- **几何常量**：`CAPTION_RIGHT_RESERVE` win 150px（原生 min/max/close 预留）/ darwin 96px
  （无系统按钮，留作窗口拖拽把手——标签铺满后标题栏只剩这截空白能按到拖拽带）；
  `MORE_LEFT` win 12px / darwin 80px（避开左上角红绿灯）。
- **预留栏位**：两平台同一套拉伸盒几何——占用态 `right` 钉预留区左缘 + `max-width` 限宽 +
  mount `flex:1 1 0` 均分槽宽，标签条因此铺满到预留区为止（不再 darwin 自撑到 46vw 半截
  停住）；槽不设 `-webkit-app-region:no-drag`，空白尾继承宿主拖拽带，标签/按钮自带
  no-drag 仍可点。
- **让位**：darwin drawer / 折叠态整块让位给宿主原生前导座（侧栏是浮层或 0 宽轨）；win
  折叠态仍由本包在标题栏摆 brand+others+seats。聊天停靠 darwin 折叠态把面板搬回原父并
  撤槽（否则整块看不见）、首装无会话时兜底搬欢迎页整块；win 不做这两搬（行为不变）。
- **聊天窗底座**：优先外部 `@capyclaw/window-kit`；macOS 缺失时回退包内内联最小面（同判据）。

旧的独立 `@capyclaw/caption-map-macos` 已并入本包并废弃（保留空壳避免老配置报错）；
darwin 上由本包直接接管，无需再单独启用 macos 包。

## 为什么不是插槽镜像

顶栏那一行**没有可注入的 web 插槽**：

- 侧栏开关：`ui-sidebar` 在 `html[data-windows-titlebar]` 下固定到标题栏左上；
- 「应用 / 编辑」：preload 直接注入 document 的 fixed menubar
  （`lib/preload-app.cjs` `installWindowsMenu()`，host 带 `data-windows-menu`
  属性，`left: var(--dsh-windows-menu-start)`），点击经 IPC
  `dsh-desktop:windows-menu` 弹原生菜单；
- catalog 里 `shell.leading` 只在 drawer / darwin 折叠态挂载，平时不在标题栏行。

底部入口行则是 `ui-sidebar` 的 foot：`settings.launcher` 与
`sidebar.footer.action`（list/root 席位）的公共容器行
（`SidebarRoot.tsx` foot：`sidebar.settings` + `sidebar.footer.action`）。

所以映射做在**区域几何层**：运行时按 `data-slot` 找到两个席位 host，取最近公共
祖先行，只改 CSS（`position:fixed` 进标题栏行、左偏移量 menubar 右缘），**不移动
DOM 节点**——React 仍拥有这些节点；席位内未来新增注册项渲染在同一容器里，自动
一起上顶栏。原位置因节点脱流自然收起，原父容器 padding/边框一并收掉。

## 聊天窗停靠（真·DOM 搬迁）

会话面板（标题 + 消息 + 输入框）整块搬进**侧栏列底部、底栏行之上**，成为一个
与侧栏同宽的席位居中块。这一半**与标题栏映射互不依赖**：标题栏那半只在
`html[data-windows-titlebar]` 且 menubar 在场时生效，聊天窗这半在任何平台、
只要侧栏列还能放得下就生效。

为什么不沿用纯 CSS：会话面板带输入框与 React 的单一所有权，`position:fixed`
浮层会被侧栏「…更多」菜单压住（当年 z-index 1151 仍输，实为容器 stacking-context
隔离，靠 escapeContainment 搬 body 解决；搬 body 后浮层须 <1100 才不压宿主右键菜单
1100/子菜单 1101，现触发 1080/背板 1088/下拉 1090），所以必须真的把节点
搬进侧栏列，并给原父节点打容错补丁（`removeChild`/`insertBefore`/`replaceChild`
孩子已被搬走时不抛错），否则切会话时 React 摘节点会炸。

- 槽：`div[data-capyclaw-chat-slot]`（`insertBefore(slot, foot)`），高度
  `clamp(220px, 42%, 520px)`；面板 `data-capyclaw-chat-panel` 铺满槽；
- **占满侧栏**：标题栏形态下区域映射已把侧栏内容搬走/收掉，列里只剩空占位
  （logoRow 的 40px 空条、新会话行 margin、原生 `flex:1` 的滚动区）。门控
  `html[data-windows-titlebar]:has([data-windows-menu]):not([data-sidebar-drawer]):not(:has([data-sidebar-collapsed="true"])) [data-slot="sidebar"] :has(> [data-capyclaw-chat-slot])`
  ——注意是**后代** `:has`：槽插在 occupant（侧栏根 `.root`，footArea 的父级）里，
  occupant 才是 `display:contents` 插槽 host `div[data-slot="sidebar"]` 的子级，
  门控必须命中 occupant 而不是 host（写成 `host:has(> 槽)` 永不命中、整套占满
  规则全死——曾因此出过「占满没生效」的 bug，测试只比字符串没拦住，现有结构回归）。
  把 occupant 内边距归零做全出血、槽改 `flex:1 1 auto; height:auto` 吃掉整列高度、
  三个空占位收零——fixed 搬走的控件不受父级 `height:0` 裁切。门控纯 CSS：
  纯 web / 折叠 / drawer 下原生内容还在流里，这套覆盖必须缺席，基础 clamp 槽高照旧；
- 摆放只用 CSS：`[data-composer-dock]` 统计条藏掉、输入框卡去掉 `max-width`/外边距。
  **顶部 header 保留**（2026-11-27 用户要求，此前整条被藏掉）：它同时承载会话标题行与
  对话/轨迹/上下文页签，页签是有用的导航；改为窄栏版——`padding:6px 10px 0`、
  `min-height:0`、页签 `min-height:26px;margin:0;padding:5px 6px`，并 `-webkit-app-region:no-drag`
  退出窗口拖拽区（macOS 上 `data-window-drag` 会变成拖拽手柄）。
  **页签塞不下时不插手**（2026-11-27 用户规则：按原生逻辑来）：不写 `flex-wrap:nowrap`、
  不做横向滚动，换行 / 收进「… 更多」都由宿主原生逻辑决定（`visibleViewLimit =
  floor((行宽-48)/120)`），与主区窄窗时一致。锚点只用稳定属性：
  `data-conversation-tabs`、`[role="tab"]`、`[class*="titleRow"]`。**座位（`[data-composer-seat]`）的定位
  一个字不改**：现版 dsh 座位是滚动容器里的 `position:sticky; bottom:0`
  （`ConversationRoot.module.css` active 相），滚动时钉在底边——这正是主区里
  「输入框不随消息滚」的原生机制，搬进侧栏后照旧成立。chat-dock 那套「座位回
  文档流 relative」是给旧版 fixed 底座写的，照抄会打掉 sticky、输入框跟着滚。
  **不写颜色**——写死底色会在浅色主题下变成黑底黑字；
- 重挂：`MutationObserver(body, {childList, subtree, attributes: style/class})`，
  `documentElement` 的 drawer/折叠属性单独盯一份；开局 40×250ms 重试兜底。
  **搬迁在回调里同步做**（微任务、先于绘制）：防抖后再搬 = 切会话时主区先闪一下
  聊天窗；120ms 防抖只留给「这一拍没钉成」的补试。同批多次回调用 `queueMicrotask`
  合并成一次 place。稳定性机制照单继承 chat-dock 的学费（回归用例见测试）：
  - 容错补丁给被吞掉的孩子打 `__capyclawChatSwallowed` 标记；
  - **僵尸只摘不复活**：被 React 卸载的旧面板绝不搬回原父——搬回去就复活在主区、
    比槽里的新面板大，`conversationRoot`（largestVisible）下一拍又选它，
    新旧轮流重钉死循环（「点其他会话卡死」）；
  - 两拍断环 `prevPanel`：刚换下的节点这一拍又被选中先不换回；记忆只由真正的重钉
    覆盖或断环消费，自身确认拍不清（自己搬节点也触发 observer）；
  - 同层守卫：侧栏列被整体卸掉时先把面板搬回原父保住会话节点；
  - `healStale`：装填时收拾上一版（热更没跑拆卸）留下的钉子，复用已有槽；
- 让位：`documentElement` 带 `data-sidebar-drawer`（侧栏是浮层抽屉）时不插手；
- 拆分：实现放在包内分块 `client/client.chat.js`，由 `client.js` 在 `apply` 里
  `require.async('./client.chat.js')` 按需加载（模块系统支持
  `chunk: 'client.chat.js'` 的包内分块，服务端 `/plugins/<id>/<file>` 现取）；
- 拆卸：整段挂在 `WINDOW_KIT.effect(ctx, 'caption-map: 聊天窗停靠', mount)` 上，
  停用插件即搬回原位、删槽、撤监听、摘 `<style>`。优先外部 `@capyclaw/window-kit`；
  缺失时（macOS boot graph 不含它）回退包内内联最小面（同判据），不再整半缺席；
  标题栏映射不依赖 window-kit，照常。

老的 `@capyclaw/chat-dock` 做的是同一件事，但带了一套自己的窗口/停靠/动画机制。
它现在见到 `window.__CAPYCLAW_CHAT_DOCK_OWNER__` 就让位（`apply` 直接返回 null），
**已经不需要启用**；留着只是为了不让老配置报错。

## 「更多」/「其他」分组（两态）

侧栏顶部的面板列表（`SidebarRoot.tsx` 的 `nav.panelList`：`sidebar.panellist`
各注册项 + 有 entry action 时追加的「更多」）同样**不移动 DOM**；入口形态按
侧栏状态分两态（编排器 `pass()` 的 `moreMode = !drawer() && !collapsed()`）：

- **展开态 → 「更多」收拢浮窗**：插件在标题栏左侧注入「更多」按钮
  （`#capyclaw-more-trigger`），点开在 `<html>` 置 `data-capyclaw-more-open`
  显示浮窗（`data-capyclaw-more-panel`，背板尺寸贴合内容）。浮窗按序收拢：
  ① 新会话、② 折叠侧栏（两枚注入行）③ 应用/编辑菜单栏 host ④ 底部入口行
  （Maple 账户 + 手机/电脑，横排、overflow 弹出菜单放行）⑤ 面板列表；
  鲸鱼与侧栏开关本体在标题栏藏起，入口改由浮窗注入行提供。
  **背板高度 = 各行实测内容高**，⑤ 面板列表按 `scrollHeight`（内容高）计、不用
  `offsetHeight`：`nav` 高度受祖先约束（`.scrollArea` 是 `flex:1;min-height:0`，侧栏
  变矮或面板搬走后行数变化时会被压得比行矮），用 `offsetHeight` 会让背板比内容短、
  最后一行（「更多」入口）被 `nav` 自己的 `overflow:hidden/max-height` 裁掉半截，
  露出下层内容（用户报障：插件搬迁后「更多」位置遮挡）。`nav` 在浮窗里改成
  `flex:none/height:auto` 自撑内容、超过 `min(60vh,420px)` 自己滚动。
  面板行标签用
  `::after{content:attr(aria-label)}` 补、隐藏原生 `panelTitle`；点面板行 →
  React 的 `selectPanel` 照常切换后收起，「更多」菜单锚点 / 账户 / 设备保持开；
  点空白 / Esc 收起。此态 brand/seats/others 幂等让位。
- **折叠（rail）态 → 老「其他」下拉**：「其他」按钮（`#capyclaw-others-trigger`，
  `position:fixed` 接在底部入口行右侧、标题栏垂直居中）；整块 `nav` 被
  `position:fixed` 到标题栏下方（宽 224px，菜单面 + 阴影），默认隐藏，点按钮时
  在 `<html>` 置 `data-capyclaw-others-open` 显示；点行切换面板后收起，点「更多」
  交给它自己的菜单。此态 more 让位、brand/seats 照旧映射。
- drawer 模式（`[data-sidebar-drawer]`）下整轮不搬，面板列表留在抽屉里；
  两态互斥、切换与卸载都经各自 `yield()` 逐字还原。

## 预留栏位（「其他」后的占位场 + 挂载锚）

标题栏第一行、「其他」按钮**右侧**再接一枚自有占位场（`#capyclaw-extra-slot`，
`data-capyclaw-extra-slot` 标记）：未占用时为虚线边框盒 + 「预留栏位」文案
（`role="status"`）；被占用时让位给消费者内容（`role="group"`、`data-occupied`
去虚线/去限宽，占位文案隐藏）。

**挂载锚服务 `ctx.captionExtra`**（本插件 provide，唯一契约四成员，**多租约**）：
- `acquire(owner?)`：声明占用，返回 `true`。`owner` 为租约键（省略 = `'default'`，
  与单消费者时代完全兼容）；同键幂等不重复建。每个租约一枚独立内层 mount 子节点，
  按 acquire 先后横排在外盒里。占位场在场则立即建并广播；不在场则等编排器下一轮 pass 补建再广播。
- `release(owner?)`：对称让位——只收掉该租约的 mount（无此租约返回 `false`）；
  **全部租约释放后**才恢复占位文案/虚线/`role="status"`，否则保持 `role="group"`/`data-occupied`。
- `getMount(owner?)`：返回该租约当前可挂的 mount 节点（default 为
  `#capyclaw-extra-slot-mount`，命名租约为 `#capyclaw-extra-slot-mount-<owner>`，
  均带 `data-capyclaw-extra-slot-mount` 标记与 `data-owner`），未占用/让位/门控缺席时为 `null`。
- `subscribe(fn)`：任一租约 mount 出现/消失/重建时广播，返回退订函数。

消费者（如 [@capyclaw/session-tabs](../capyclaw-session-tabs/README.md)，持 default 租约）只经
`getMount()` 拿节点、用 `react-dom/client` 的 `createRoot` 挂自己的 React 根，
**不读本插件 DOM/样式来估位置**——空间由本锚显式分配。第二个消费者传自己的 owner 键即可
共存于同一占位场（互不覆盖、单独释放不影响他人），这就是本栏位的可拓展点。让位（drawer/卸载/纯 web）
时所有 `getMount()` 转 `null`，消费者应 unmount 旧根；恢复后锚按租约重建新节点并广播，消费者重挂。

- 几何：编排器把排布后的 cursor 传给它（展开态 = `more.pass` 返回的「更多」右缘，
  折叠态 = `others.pass` 返回的「其他」右缘）+ GAP；标题栏行垂直居中（28px 高，同触发按钮款）；
  占用后外盒靠 `left`（编排器钉）+ `right:150px`（预留区左缘）拉伸占满标题栏剩余宽度
  （Edge 式标签条填满到末尾，不再内容自撑半截停住）；mount `flex:1 1 0` 均分槽宽、
  `overflow:hidden` 防溢出；未占用 `right:auto` 回虚线占位自撑（max 160px）。
- 护栏：右缘挤占原生 min/max/close 预留区（150px）时整枚隐藏；`-webkit-app-region:no-drag`；
- 门控与「其他」同生死：面板列表本轮不归我们管（drawer / 卸载 / 纯 web）时一起缺席；
  停用插件即移除占位场并 unprovide 服务（纯自有节点，不钉宿主 DOM，无需样式账本）。

## 工作区收藏夹（按分组文件夹按钮 + 各自下拉）

侧栏顶部的工作区列表（`sidebar.workspaces` 席位，占用方 `ui-workspace` 的
`WorkspaceBrowser`：搜索/视图/添加工具条 + 工作区组头 + 会话树）同样**不移动
DOM**：每个工作区分组在标题栏**第二行**注入一枚文件夹按钮（按原生组序从窗左
12px 起排），点开是**只显该组会话**的独立浮窗——像浏览器收藏夹，一个分组一个文件夹：

- 组头用占用方稳定属性 `[data-row-key^="workspace:"]` 定位，组名取
  `[class*="projectText"]`；按钮由插件自己注入（`#capyclaw-ws-trigger-<key>`，
  文件夹图标 + 组名 + chevron），每轮与原生分组对账：增组加按钮、删组收按钮、
  改名换标签；
- **第二行占位**：有按钮时在 `<html>` 置 `data-capyclaw-ws-row`，覆盖外壳 frame
  （`div:has(> [data-shell-bottom])`）的 `padding-top` 为
  `calc(var(--dsh-windows-titlebar-height) + 36px)`——侧栏 / 主区 / 右栏整体下移
  一行高，是真实挤占不是覆盖；frame 背景与标题栏条同色，第二行天然融入 chrome。
  只覆盖 CSS、不碰 `--dsh-windows-titlebar-height` 变量本体（第一行侧栏开关与
  原生菜单定位都派生自它）；摘属性即还原；
- 整块根 `div:has(> [data-sidebar-workspace-header])` `position:fixed` 到第二行
  下方（宽 360px、`max-height:min(70vh,560px)`、菜单面 + 边框 + 阴影），默认隐藏，
  点文件夹时在 `<html>` 置 `data-capyclaw-workspaces-open` 显示，浮窗左缘锚在
  被点按钮下方；
- **按组过滤**靠一张动态样式表（`#capyclaw-ws-filter`）：组头 / 会话行先全藏，
  再按 DOM 序 walk `[data-row-key]` 归组，把目标组的会话行与 overflow 行逐条
  显回；全局搜索结果行照常显。开着时每轮重排都刷新过滤，会话增删 / 搜索切换
  都跟得上；
- 点收起的分组：插件替用户点一下组头展开（展开状态仍归 React 管），会话挂载后
  过滤跟上；搜索态原生树整棵卸载（组头消失）时按钮保持上一轮，不被对账误删；
- **独立标记 `data-capyclaw-workspaces-map`**，不共用通用映射标记——通用规则
  把直接子元素强制横排，会毁掉「工具条 + 列表」的纵向布局；
- 列表席位 `[data-sidebar-list-area]` 改 `flex:1` + 独立 `overflow-y:auto`
  （原生负 margin 是为贴合侧栏滚动条，浮窗里归零）；工具条的搜索 / 视图选项 /
  添加弹出层全是 portal，不被浮窗裁切；
- 点会话行 / 搜索结果行 → 照常打开会话并收起浮窗（收藏夹行为）；组头折叠、
  行内操作条、搜索、添加、overflow 菜单保持开；点浮窗外 / Esc 收起；搜索展开时
  第一次 Esc 豁免，先交给原生逻辑收搜索；
- 文件夹下拉与「更多」/「其他」菜单**互斥**（开一个关另一个）；
- 折叠态（rail）占用方会卸载列表内容、drawer 模式整块让位：不映射、收按钮与
  过滤样式表、摘第二行占位、内联样式逐字还原；再展开重新映射。

## 侧栏宽度固定（设定）

侧栏宽度**锁死为外壳拖拽上限 420px**（`ui-layout` 的 `SIDEBAR_MAX`），并把
侧栏拖拽手柄藏掉——宽度不能再拉。设定键 `fixedSidebarWidth`（默认 `true`），
在 `cordis.patch.yml` 的 config 里改；`false` = 交还外壳自由拖拽。
bootGlobals 随 index 渲染重放，**改 config 后刷新页面生效**。

为什么不直接改宽度状态：`ctx.layout`（ILayout）只暴露 selectPanel /
toggleSidebar 等，没有 setSidebar；而外壳的内联 `grid-template-columns` 与
`--dsh-windows-sidebar-width` 归 React 管，插件改写内联值会在折叠/卸载时
与 React 的还原打架。所以整条 effect **只覆盖、不改写**：

- `<html>` 挂 `data-capyclaw-fixed-sidebar` 开关，一条 CSS 以 `!important`
  把 frame（`div:has(> [data-shell-bottom])`）首轨锁 `420px`、
  `--dsh-windows-sidebar-width` 锁 `420px`；其余两轨用 frame 上的镜像变量
  `--capyclaw-cm-center` / `--capyclaw-cm-right` 承接——外壳从不写这两枚变量，
  observer 从外壳内联 gtc 同步镜像（等值守卫，无死循环），右栏开合照常；
- 同框 `div[class*="sidebarCol"] > *`（侧栏根节点）`width:100%!important`，
  盖掉它内联的偏好宽度；`div[data-side="sidebar"]`（拖拽手柄）`display:none`；
  **新壳兼容**：新版外壳在列与根之间包了一层 `display:contents` 的插槽 host
  （`div[data-slot="sidebar"]`），`> *` 会打在无盒子的 host 上失效（根保持偏好宽、
  列右侧露一条空白竖带），故并存第二条选择器
  `… sidebarCol [data-slot="sidebar"] > *` 直接撑满 occupant；
- 让位：frame 带 `data-sidebar-collapsed`（折叠 rail）/ `data-sidebar-drawer`
  （抽屉浮层）/ folded-landscape 居中侧栏时摘开关、清变量，外壳几何原样；
  再展开由 frame 属性 observer 同步恢复（先于绘制，不闪）；
- 卸载：摘开关、清变量、撤样式表——外壳内联值一个字没动过，立即原样生效。

## 行为与护栏

- 仅 `html[data-windows-titlebar]` 且 menubar 在场时生效；纯 web no-op，底部保持原样。
  macOS 无原生 windows-titlebar，由本包「标题栏壳」effect 先把宿主归一成同形（设属性 +
  40px 高度变量 + 注入零宽假 menubar），同一套门控随之生效（见「跨平台」节）。
  禁用插件即逐字还原内联样式。
- 公共祖先护栏：若祖先行装进了会话列表 / 面板列表 / 输入框 / menubar（说明两席位
  不在同一行），放弃整行映射，退化为**逐席位映射**（手机/电脑仍上顶栏），
  绝不把整条侧栏搬走。
- 祖先 `display:none`（drawer 收起等）时整轮不映射，避免悬空 fixed 空盒。
- 重算触发：window resize、menubar 尺寸变化（ResizeObserver，覆盖语言切换）、
  body 子树/class/data-slot 变化（MutationObserver，120ms 合流；不观察 style，
  避免自身内联写入死循环）。侧栏折叠改变 `--dsh-windows-menu-start` 时 menubar
  左移，class 变化触发重算。
- 标题栏右侧为原生 min/max/close 预留 150px；映射行超出部分 overflow:hidden。

## 扩展

浏览器半入口内部已模块化：**共享底座（kit）+ 每特性一个模块 + 薄编排器**。
加新功能只写自己的模块，编排器与其它特性不用改。

### 加一个底部席位

改 `SEATS` 数组（顺序即顶栏排布顺序）。席位 host 的 `data-slot` 属性由宿主
renderSlot 统一带上，无需占用方配合。

### 加一个顶栏控件（brand / newSession 式钉住）

照 brand / newSession 模块：`makeLedger(MARK)` 领一份自己的样式账本 →
`pass()` 找目标、`ledger.adopt` 钉住 → `yield()` 让位时全还原。
编排器只按序调你的 `pass` / `yield`，你不需要知道其它特性的存在。

### 加一个下拉（「其他」式菜单）

三件套，全部来自共享底座：

1. `makeTriggerButton({id, mark, group, expanded, html, onClick})` 注入触发按钮；
2. `makeOpenState(htmlAttr, onChange)` 管开合——**互斥内置**：任一 dropdown
   打开时自动收起其它（注册表在底座里，不用互相点名）；
3. 把 `{isOpen, onClick, onEsc}` 注册进 `dropdownFeatures`，
   浮窗外点击 / Esc 的策略分发自动覆盖新下拉。

浮窗表面用 `ledger.adopt` + `escapeContainment`（容器隔离兜底）+
`clampLeft`（视口夹取），都是底座现成的。

### 共享底座速查

- 门控：`menubar()` / `active()` / `drawer()` / `collapsed()`；
- `makeLedger(mark)`：`has / adopt / restore / restoreAll / stale(keep, sel) /
  reconcile(targets)`——每特性一份账本，还原只摘自己的标记；`stale` 对已断连
  节点无条件还原（带父级组合符的选择器如 `BRAND_SEL` 在节点脱 DOM 后
  `matches` 永不命中，不兜底会留下带钉子的孤儿）；
- `markSrc(el)` / `releaseSrc(p)`：原父留白收零（`SRC_MARK`）的共享记账；
- `escapeContainment(el, left, top)`：fixed 定位被祖先 `container-type`
  偏置时上溯临时改 `normal`，拆卸还原；
- `clampLeft(left, width)`：视口右缘留 8px；`paintTrigger(btn, left, capH, top?)`：
  触发按钮统一几何；
- `styleTag(css, id?)`：样式表注入唯一入口（region / fixed / ws 过滤共用）。

### 编排器契约

`pass()` 只算一次几何（capH / cursor）再按序调各特性 `pass`；
`yieldAll()` = 各特性 `yield` + 清共享记账。body 的 MutationObserver 必须保持
第一个创建的 observer（测试 `rerun()` 按 `observers[0]` 触发）。

## 结构

- `index.js`：宿主半，无状态；`clientPanel` 的 `bootGlobals` 把 config 收敛成
  `__DSH_CAPTION_MAP__` 注入浏览器半（`options.mjs` 的 `normalizeConfig`），
  不占服务；吞 `E_DUP_PLUGIN` 保证 bundle 重复启用幂等。
- `options.mjs`：两半共享的设定面——`BOOT_GLOBAL`、`DEFAULTS`、`normalizeConfig`。
  新设定键加在这里，宿主/浏览器/测试三方共用同一份收敛逻辑。
- `client/client.js`：浏览器半入口，四条 `ctx.effect`：标题栏壳（仅 darwin，把宿主归一成
  windows-titlebar 形态）、标题栏映射（纯 CSS、卸载还原）、侧栏宽度固定（CSS 覆盖 + 镜像变量，见上节）、聊天窗停靠的加载器
  （`require.async('./client.chat.js')`，卸载时先置 `dead` 再调子半的 disposer）。
  标题栏映射 effect 内部 = 共享底座（门控 / 样式账本 / SRC_MARK 记账 /
  容器隔离兜底 / 触发按钮工厂 / 开合互斥注册表）+ 六个特性模块
  （brand / newSession / seats / others / more / extraSlot / workspaces，各持账本或自有节点、
  暴露 `pass` / `yield`）+ 薄编排器 + 浮窗外点击/Esc 策略分发（`dropdownFeatures`）。
  加功能见「扩展」节。区域映射**不依赖 window-kit**（window-kit 被禁用时
  它仍须工作），故用入口内自己的轻量账本；聊天窗半才走 `WINDOW_KIT.effect`。
  停用即时复原，符合 `docs/guides/plugin-ux-standard.md`
  「原则 6：页面改动必须可撤销」；新写页面改动的插件请用
  `@capyclaw/window-kit` 的 `WINDOW_KIT.effect` 账本，别再手写 cleanup 清单。
- `client/client.chat.js`：包内分块（`chunk: 'client.chat.js'`），聊天窗停靠的全部实现；
  卸载时搬回原位，自建槽/样式随账本一起撤。
- `test/chat-slot.test.mjs`：搬迁的机械单测 + 稳定性回归（建槽、搬进、换面板、
  插回原位、容错补丁、drawer 不插手、缺底座整半缺席；僵尸只摘不复活、两拍断环、
  同层守卫、监听面、healStale、切会话同步搬迁不闪、座位 CSS 不改写保原生 sticky、
  占满侧栏的槽 flex:1 与空占位收零及 web/折叠/drawer 门控），
  自带最小假 DOM，不依赖浏览器。
- `test/fixed-sidebar.test.mjs`：固定侧栏的机械单测（开关属性/镜像变量/420 覆盖与
  藏手柄 CSS、外壳重写 gtc 同步镜像不改写、折叠/drawer 让位与再展开恢复、
  config 关闭整条不装、frame 重建接管、卸载还原），同款最小假 DOM。
- `test/workspaces-dropdown.test.mjs`：工作区收藏夹的机械单测（第二行占位与按组按钮排布几何
  与独立标记、按组过滤内容、开合/切换/互斥、会话行/搜索行收起与操作条/组头保持开、
  Esc 搜索豁免、收起组自动展开、搜索态树卸载按钮保持、分组改名/删组对账、
  折叠/drawer/纯 web 让位还原、卸载还原），另含鲸鱼/新会话映射的钉住测试
  （展开态几何与 CSS 门控、折叠让位逐字还原再钉、重挂载旧还原新接管）、
  预留栏位挂载锚契约（acquire 交 mount/隐占位/去虚线、release 对称还原、卸载 unprovide）、
  多租约可拓展（第二消费者独立 mount 共存/按序横排/同键幂等/单独 release 不影响他人/全释放回占位）、
  **三插件链路集成**（真源同沙箱装配 caption-map 锚 + session-keeper 服务 + session-tabs 薄 UI：
  标签挂进真实 mount、规则先行（心跳不自动纳入，仅 manage 合法来源加入并落盘 v4）；门控循环 8 次 mount/React 根收支平衡、单 mount、
  样式不泄漏、卸载后无僵尸根；命名租约共存与交接；全卸载清空注册表/释放 retain 后重新装配仍工作），
  假 DOM 带最小选择器引擎（`:has` / 属性前缀 / 类包含 / 后代与子组合）与带 hook deps 比较的 React stub。
- `cordis.patch.yml`：一行插件本体 + `fixedSidebarWidth` 设定。
