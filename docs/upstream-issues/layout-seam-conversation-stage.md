# [Feature] 主区旁侧共存的插件 pane：给「会话常驻 + 工作台舞台」布局一个宿主-owned seam

- 建议提交到：`deepseek-ai/deepseek-harness`（GitHub Issue / 设计讨论）
- 组件：`@deepseek-ai/dsh-client-ui-layout`（AppFrame、`ILayout`）、`@deepseek-ai/dsh-client-ui-slots`
- 类型：Feature request（布局契约缺 seam，不是某个插件的 bug）
- 发现日期：2026-12-16（本机 Windows，DSH 0.3.0-rc.2 安装版 asar，desktop profile）

## 摘要

CapyClaw 需要「当前会话常驻左列（聊天/输入框）+ 右侧整幅工作台舞台（iframe 应用，按会话切换内容）」这一布局。DSH 0.3 的 AppFrame 只有 `sidebar | main | rightbar` 三栏，`main` 是**单选 keyed 槽位**（同一时刻只有 `conversation` 或一个全局面板），没有插件可以在保留 conversation 可见的同时、由宿主托管一个主区旁侧区域。

于是 CapyClaw 的三个客户端插件只能靠运行时 DOM 模拟布局：探 CSS Modules 哈希类名来量位置、往 DSH 的 React 容器里 `appendChild` 自建宿主、用多个定时器重摆、把会话面板 `position:fixed` 投影到侧栏列。这些操作落在 DSH 的 React 生命周期之外，任何一次 keyed 重建/过渡/全局面板切换都可能与之竞态，用户反复看到「切会话后主区黑屏、点一下才出内容」「切会话时主区闪一下」「内容偶尔跑到左列」。修补只能缩小竞态窗口，无法消除。

请求 DSH 在布局契约里补一个最小 seam（下文的 `main.aside` 槽 / 公开几何 API / 布局模板，任选并定义），让这类布局由宿主求解与托管。

## 产品诉求

用户要的布局保持不变：

- 左列（约 400px）常驻当前会话的聊天面板：标题、页签、消息、输入框、统计条；
- 右侧余下整幅是「工作台舞台」：一个同源 iframe 跑工作台（PPT / 画布 / 浏览器 / 邮件 / 应用商店等），窗口只有一扇，**切到哪个会话，这扇窗就换哪个会话的数据**——键、几何不变，iframe 不整页重载；
- 主区被 DSH 全局面板（插件市场、自动化任务等）占用时，舞台随 conversation 一起让位，返回后原样恢复；
- 窗口缩放、侧栏/右栏开合时舞台区域跟随，不黑屏、不抖、不闪。

## DSH 现状（0.3.0-rc.2，安装版 asar 源码）

- `AppFrame.tsx:59-64`：`MainPanel` 渲染 `<div class="_mainPanel" data-global-panel>`，`renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })` —— `main` 是 keyed 单选槽。切会话会重建 `main` 里的 conversation 子树；选全局面板会卸载 conversation。
- `AppFrame.tsx:295-353`：三栏 grid（`sidebar | center(main) | rightbar`）外加 `shell.bottom` / `shell.overlay` / `shell.leading`。`renderSlot('sidebar', {collapsed,width,drawer,animating})` 与 `renderSlot('rightbar', {width,viewportWidth,canShow})` 会向占用者传几何；`renderSlot('shell.overlay', {})` 只传空对象——**没有公开的几何度量**。
- `layout-service.ts:28-54`：`ILayout` 只暴露 `panelInfo`、`selectPanel(id|null)`、`beginNavigation()`、`toggleSidebar()`、`openRightbar(track, fullscreen)`、`closeRightbar()`。没有「主区旁侧区域」、没有布局模板、没有 setSidebar/几何读写。
- slots 模型：子槽由声明它的父组件渲染（root 声明 `sidebar`/`main`/`rightbar`/`shell.*`）；插件注册进既有槽位，没有公开 API 让插件把某个公共槽 entry（比如 `conversation`）渲染进自己声明的区域。
- 类名是 CSS Modules 哈希（如 `mP3x-q_*`），不是契约；`data-sidebar-*` / `data-global-panel` / `data-shell-overlay` 是零星稳定的 data 属性。

## 为什么现有契约满足不了

在现有插件契约内，CapyClaw 没有任何合法挂载点可以「保留 conversation 可见 + 自己占一块宿主托管的主区旁侧区域」：

1. **chat-slot**：把 `[data-conversation-content]` 用 `position:fixed !important` + `:root` CSS 变量投影到 DSH 的 sidebar 列；侧栏列靠哈希类名 `_footArea` / `_sideBar` / `[data-row-key^="session:"]` 三级定位（`capyclaw-chat-slot/client/client.js:444` 的 `HOST_CONTRACT` 表、`:969` 的 `place()`）。
2. **portal-hud**：`capyclaw-window-kit/client/client.js:276` `mainPanel()` 是 `largestVisible('[class*="_mainPanel"]', 160, 120)`；`capyclaw-portal-hud/client/client.js:992` `stageRegion()` 量它的 `getBoundingClientRect()`；`:1022` `placeStageNode()` 把自己创建的宿主 div `appendChild` 进 DSH 的 React 容器并 `position:absolute; inset:0`；`:1202` 起 500ms 重挂轮询、`:1124` 200ms tick、`:2189` `ensureImperativeIdle` 还另起一条命令式 iframe 链（`:2263-2266` 700ms ticker）；`:1042` 有 `fallbackStageRegion()`（body fixed）兜底。
3. **caption-map**：`client/client.js:1484-1491` 用 `!important` 把 frame 首轨锁成 420px（`FIXED_WIDTH`）并镜像其余两轨变量；侧栏底部入口/面板列表/工作区列表用 CSS 区域映射到标题栏两行。
4. **切会话协议**：portal-hud 在 `:198-270` 把舞台地址重定向到新会话段（`/s/<sid>/`）；`PortalWindow`（`:687-780`）发 `{type:'capyclaw:workbench:session', sid}` 让子页就地换会话，600ms 没收到 `session-ack` 就重设 iframe `src` 整页重载。各工作台 app 实现不一致（browser 的 `src/ui/app.js` 未处理该消息）→ 必然走兜底重载 → 就是「先显示画面，又闪一下」。

**竞态后果（本机用户反复复现）**：切会话后主区黑屏、点一下（如点聊天里的产物链接）才有内容；切会话时主区闪一下（iframe 整页重载）；主区内容偶发投影到左列/错位。根因是「布局所有权」错位：DSH 的 React 拥有这些节点和生命周期，CapyClaw 的定位/挂载是事后测量与外部写入，永远慢于 commit，类名还会随 DSH 升级变化。

## 请求的 seam（最小集，前两项可独立落地）

### 1.（首选）main 列旁侧 pane 槽：`main.aside`

- 布局根在 `main` 列内声明新槽 `main.aside`，与 keyed 主内容并排渲染（conversation 占剩余宽度，aside 占请求的宽度）。
- `ctx.layout` 增加（沿用 rightbar 的显式报告风格，名字可再议）：
  - `openMainAside({ width?: number | ratio, min?, max?, resizable? })` / `closeMainAside()`；
  - `mainAside: HostObservable<{ shown: boolean; width: number; viewportWidth: number; resizable: boolean }>`。
- DSH 负责求解列宽：conversation 最小宽 + aside 宽 + 可选拖拽手柄；窗口 resize、sidebar 开合、rightbar 开合都走既有 `columns.ts` solve；占用者经 `renderSlot('main.aside', { width, height, viewportWidth, ... })` 或下述几何 API 拿到实际尺寸。
- 选中全局面板（`panelInfo.activePanelId !== null`）时，整列（conversation + aside）由全局面板替换；返回后恢复。
- **生命周期保证（关键）**：conversation 因切会话而重建（keyed entryKey 改变）时，`main.aside` 的注册组件与宿主 DOM 节点不得卸载、重挂或搬家；aside 只在插件卸载或关闭时销毁。若需要，aside 的 key 可与 session 无关。
- 垂直分栏/上下分栏若后续要做，同一套 API 可扩展方向参数，不阻塞首版。

### 2.（可独立落地）公开的布局几何 + 稳定 DOM 契约

即使不新增槽位，也建议把下面两样当公开契约（当前 CapyClaw 的 chat-slot / caption-map 只能靠哈希类名猜位置）：

- `ctx.layout.geometry: HostObservable<{ frame, sidebar, main, rightbar, overlay, bottom, topClearance }>`（或等价的一组 `--dsh-layout-*` CSS 变量 + data 属性），在 resize / 开合 / 过渡结束时更新；或让 `shell.overlay` 的 slot props 带上 frame 几何。
- 承诺稳定的 `data-shell-region="sidebar|main|rightbar|overlay|bottom|leading"` 属性（与现有 `data-global-panel` / `data-shell-overlay` / `data-sidebar-*` 同一约定），CSS Modules 哈希类名不进入契约。
- 可选：`renderEntry(slot, entryKey)` 类 API，让插件在自声明的槽位里渲染已知公共槽 entry（如 conversation），「会话渲染在左侧」就不必靠 fixed 投影。

### 3.（备选）命名布局模板

允许插件注册 layout preset（区域划分 + 每个区域对应的槽位名 + 哪个区域渲染 conversation）；AppFrame 按模板渲染而不是固定三栏，模板声明自己的槽位名（如 `preset.left` / `preset.stage`），其余布局状态（sidebar/rightbar/全局面板）语义保持不变。

## 验收标准

1. 舞台由 DSH 布局托管在一个稳定区域：插件代码不 `querySelector` DSH 的内部类名、不 `appendChild` 进 DSH 的 React 容器、不用定时器重摆。
2. 切换会话：conversation 的 keyed 子树重建时，舞台 iframe 不卸载、不重载、不搬家；切会话只换应用会话段的数据。
3. 全局面板：舞台随 conversation 一起让位，返回后 iframe 原样恢复（不重载）。
4. 窗口 resize、sidebar 开合、rightbar 开合：舞台区域跟随，无黑屏/抖动/闪烁。
5. 契约稳定：DSH 小版本升级不改 CSS Modules 哈希的前提下，公开 API 与稳定 data 属性不破；有契约测试（不依赖内部类名）。

## 影响 / 兼容

- 纯增量 API：不占用 `conversation` key；未使用 aside 的 profile 布局与现在完全一致（aside 关闭时 main 列退化回单栏）。
- 若上游评估后不采用 `main.aside`，第 2 项（公开几何 + 稳定 data 契约）是最小止血，能把 CapyClaw 的 DOM 探测收敛到一个版本化 adapter；第 3 项是更通用形态。

## 附：CapyClaw 侧待删的补丁清单（拿到 seam 之后）

| 现状（临时模拟） | 位置 |
| --- | --- |
| 主区容器探针 `largestVisible('[class*="_mainPanel"]',160,120)` | `layers/l2-libraries/capyclaw-window-kit/client/client.js:276` |
| 侧栏列探针 `sidebarPanel()`（`_footArea`） | `layers/l2-libraries/capyclaw-window-kit/client/client.js:289` |
| `stageRegion()` / `placeStageNode()`（appendChild 进 `_mainPanel` + absolute/inset:0） | `layers/l4-shell/capyclaw-portal-hud/client/client.js:992`、`:1022` |
| 500ms 重挂轮询 / 200ms tick / 700ms 空态 ticker | `layers/l4-shell/capyclaw-portal-hud/client/client.js:1202`、`:1124`、`:2263-2266` |
| `fallbackStageRegion()`（body fixed 兜底宿主） | `layers/l4-shell/capyclaw-portal-hud/client/client.js:1042` |
| 舞台地址会话段重定向 `retargetSurfaces` / `sessionSwitchPlan` | `layers/l4-shell/capyclaw-portal-hud/client/client.js:252`、`:233` |
| `PortalWindow` 的 `capyclaw:workbench:session` ack / 600ms 兜底重载 | `layers/l4-shell/capyclaw-portal-hud/client/client.js:687-780` |
| `ensureImperativeIdle()` 第二条命令式链 | `layers/l4-shell/capyclaw-portal-hud/client/client.js:2189` |
| 会话面板 fixed 投影 + `HOST_CONTRACT` 选择器表 | `layers/l4-shell/capyclaw-chat-slot/client/client.js:444`、`:969` |
| 侧栏固定 420px 覆盖 + 镜像变量 | `layers/l4-shell/capyclaw-caption-map/client/client.js:1484-1491` |

拿到 `main.aside` 后，舞台宿主改为注册进 `main.aside`（React 槽位组件），删掉上表 1-9 项；chat-slot 的会话投影改为使用公开几何或 `renderEntry`，删掉 `HOST_CONTRACT` 探针与 `place()` 的定时重摆；caption-map 的固定宽度保留为纯 CSS 设定（不再需要镜像变量）。

## 备注

- 行号基于 2026-12-16 的本机工作树；随着框架继续演进可能偏移，定位以函数名与文件路径为准。
- 本仓库（capyclaw 插件工程）不含 DSH 核心源码，故以 issue/设计请求形式提交上游；本机临时改安装版 asar 会被升级覆盖，不作方案。
