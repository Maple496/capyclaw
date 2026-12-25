# @capyclaw/portal-hud —— 主区舞台（浏览器半）

> **2026-12-03 一包四职拆分**：本包现在只含**浏览器半**（`client/client.js` + 一个声明
> `client-panel` 的入口壳）。宿主半（登记表/台账读取、`GET /__portal_hud__/state`、
> `POST /__portal_hud__/claim`）已迁到
> **`@capyclaw/portal-hud-host`**，由本包 `cordis.patch.yml` 插入同一份模块图；两半之间只有 HTTP，
> 没有事件契约。下文凡涉及「宿主半」的行为说明，实现位置在宿主包，读作对两半整体的描述。

把工作台 / 会话产物**铺满主区那扇窗**，会话跟着钉成输入框上方的副窗（副窗停靠现在归
`@capyclaw/chat-slot`）。**没有浮标、没有清单**——这是 0.4.0 的变化：右下角那颗球整套删了。

> **现状（2026-11-30）**：最初的副窗 `@capyclaw/chat-dock` 已退役；停靠能力先并入
> `@capyclaw/caption-map`，2026-11-30 又拆成独立的 `@capyclaw/chat-slot`（CSS 投影，
> 不消费舞台协议，挂载时立 `__CAPYCLAW_CHAT_DOCK_OWNER__` 让位标记）。
> 下文凡提到「chat-dock」的地方，读作「当时承担副窗的那个包」——事件契约
> （`capyclaw:stage`）与几何底座（`window-kit`）都没有变；`capyclaw:dock` 已随 chat-dock 退役，于 2026-12-03 从本包删除监听。
>
> **2026-12-16 切会话闪屏修复**：舞台宿主改挂应用内容框架（切会话不搬家、iframe 不重载）；让位判据收敛为 `globalPanelActive()` 单一真源（删除几何猜测）；session-tabs 看门狗最多续命 2 轮、临时探针已删。

- **自动摆窗（按会话锁定模式）**：每次重新加载，宿主 `/state` 的 `mode` 非空就显示同 slug 的已注册
  工作台（即使 `hasContent:false`、路由晚到也会在后续轮询补上）；`mode` 为空才显示带 `idleDefault`
  的空态选择器（现为应用商店）；都没有就露出 dsh 自己的主题背景板。摆哪扇**只由** `defaultSurfaceRow(view, sid)`
  决定（ppt/canvas/ssh 等工作台类型无关），不硬编码某个具体类型；
- **手动入口 = 点链接**：聊天里发布的产物链接（`/s/<会话id>/f|app/<名字>`、`/s/<会话id>/`）或
  工作台地址（`/capyclaw/<名字>/…`），点一下就开进主区舞台。这是一个**通用链接拦截**，按路径形状认，
  不为某个特例单开接口；修饰键 / 中键 / `download` / 跨源一律放行（要新标签就让你新标签）；
- 开出来的那一页是 `iframe`，**地址永远是同源相对路径**，端口不出现；
- **只有一种形态**：那一页铺满主区。表面窗没有浮窗态、没有「收起成 ⠿」、没有切换；窗口几何是持久状态，
  切会话、刷新都不会忘。

> **会话产物不再由服务端枚举**：0.3.x 宿主半的 `/state` 还回一份 `sessions`（读 `gateway.json`
> 把每个会话的产物列成清单给浮标）。浮标删掉后这份数据没了消费者，整套移除——产物页本来就是聊天里的
> 同源 markdown 链接，链接拦截直接认地址即可，不需要服务端再列一份。`/state` 现在只回 `surfaces`。

**只读数据口**：宿主半的 `GET /__portal_hud__/state` 不写文件、不开系统窗口、不记计数。
唯一的写入口是空态选择器的认领口 `POST /__portal_hud__/claim`：把会话模式认领成用户点选的那扇
（写 work-store 的会话模式锁），只在用户点卡片时发生。曾经还有一条自诊口
`POST /__portal_hud__/diag`（内存留最近 40 条），属临时诊断，定位完成后连客户端的上报助手一起整套删了。

> **0.4.0 删浮标（纯主区舞台）**：右下角浮标 + 页面清单整套删除（`badgeText` / `endpointLabel` /
> `surfaceCount` / `panelGroups` / `hudHost` / 球与清单渲染）。舞台大脑从 `Hud` 改名 `StageDriver`，
> **无界面**（渲染返回 `null`），只保留轮询 / 默认主窗 / 换会话 / 发舞台。产物页与工作台的手动入口
> 改成通用链接拦截（`onStageLinkClick`）。副窗收起后的召回按钮（历史）由 `@capyclaw/chat-dock` 自己画，
> 当前停靠件 chat-slot 不画召回按钮；本包已不再监听 `capyclaw:dock`（2026-12-03 删除死契约，装载不再挂 hello 重发）。宿主半 `/state` 删 `sessions` /
> `updatedAt`，只回 `{ ok, sid, surfaces }`。
>
> **0.3.0 拆包（单一真源 · 低耦合 · 高内聚）**：会话副窗从本包拆出去，成了独立的
> **`@capyclaw/chat-dock`**；几何算式与 dsh DOM 探针抽成唯一底座 **`@capyclaw/window-kit`**。
> 本包从此**只管主区舞台**：不再 `require` 副窗、不再读 / 写副窗状态。
> 两个功能包彼此不依赖，只靠两条 `window` 事件协调（见下「拆包后的协调」）。
> 副窗怎么钉、怎么停泊、输入框怎么固定、顶条 / 统计条 / `.tools` 怎么藏 —— 那些文档与实现
> 都在 `@capyclaw/chat-dock` 的 README 与 `client/client.js` 里，本包不再复述。

## 拆包后的协调：两条事件，互不 require

本包（主区）与停下会话副窗的那个包（现在是 `@capyclaw/chat-slot`，2026-11-30 从
`@capyclaw/caption-map` 拆出；更早是 `@capyclaw/chat-dock`）是**两个独立插件**，谁也不 `require` 谁，
只靠 `window` 上的两条 `CustomEvent` 对齐：

| 方向 | 事件 | 载荷 | 含义 |
| --- | --- | --- | --- |
| 主 → 副 | `capyclaw:stage` | `{ topId, rect, count, sid }` | 账本顶层面板一变就发（开窗 / 换页 / `place()` / 收窗 / 轮询末尾）。副窗据此**钉**（有舞台）或**放**（没舞台）。 |


- **本包发舞台**：`emitStage()` 从账本现读最上面那扇主区窗（`topMainPanel()`），把它的 id 与矩形
  发出去；一扇主区窗都没有就发 `{ topId: null, rect: null, count: 0 }`。`ensureMainForm()`
  （对外仍挂在 `__CAPYCLAW_SURFACE_UI__.swap` / `__CAPYCLAW_PORTAL_HUD__.swap`）= 有舞台就重发一次，
  没有返回 `false` —— **单向幂等**，没有「换回浮窗」那个方向。
- **本包不收任何副窗招呼**（`capyclaw:dock` 已于 2026-12-03 删除）。不再落 `dockState`、不再
  `store.touch()`（浮标删了，没有要重渲染的清单）。
- **几何各归其主**：主区页面的落点记在本包账本（`capyclaw.portalHud.v5`）；副窗的停泊位 / 高度偏好
  记在 chat-dock 自己的 `capyclaw.surface.nativeRect.v1`（该包已归档）。**副窗不再把矩形写回本包账本**
  （旧的 `rememberSurfaceSlot` 跨写已删）—— 两份几何互不覆盖，这就是「单一真源」。

几何底座 `WINDOW_KIT` 现在 `require` 自 `@capyclaw/window-kit`（`dsh.client.external` 声明），
chat-slot 也 `require` 同一份；模块系统保证 provider 先装载且记忆化，两个消费者拿到**同一个实例**。

## 两个半块，一个包

0.2.0 之前这是两份客户端插件（浮标 + 窗口层 / 私有 surface-suite），靠全局握手对齐，多重实现漂移。
0.2.0 合并成一个包；0.3.0 又把**副窗**拆给 chat-dock、**几何底座**拆给 window-kit；0.4.0 删掉浮标。
如今本包是一份客户端文件、一次 `apply`，只挂两个 `shell.overlay` 条目：

| 半块 | 干什么 | 注册 id（`shell.overlay`） |
|---|---|---|
| `StageDriver` | **无界面**舞台大脑：1.5s 轮询 `/__portal_hud__/state`、按锁定模式 / `idleDefault` 自动摆窗、换会话收/指窗、发舞台 | `capyclaw-portal-hud`（`order: 90`） |
| `PortalWindows` | 窗口层：账本 / `EmbeddedPanel`（页面一律嵌主区） | `capyclaw-portal-windows`（`order: 91`） |

会话副窗那条注册（`capyclaw-portal-native`，`order: 93`）已随副窗搬去 chat-dock（现归档）；
当前停靠件 `capyclaw-chat-slot` 自己注册。

对外全局照发，但**按归属分**：本包发 `__CAPYCLAW_WINDOW_KIT__`（底座，与 chat-slot 发的是同一引用）、
`__CAPYCLAW_SURFACE_UI__`（`catalog` / `swap`）、`__CAPYCLAW_PORTAL_HUD__`
（`open` / `close` / `place` / `list` / `current` / `swap`）。
`__CAPYCLAW_WINDOW_FRAME__` 与副窗 API 全局原由 chat-dock 发（已归档）；当前
`chat-slot` 只立 `__CAPYCLAW_CHAT_DOCK_OWNER__`。合并与拆分的来龙去脉记在
`docs/reports/2026-11-15-surface-merge.md` 与本节。

## 通用链接拦截：产物页 / 工作台链接 → 主区舞台

浮标清单删掉之后，「把一页开进舞台」的手动入口就是**点链接**。`apply` 在 `document` 上挂一个
**捕获阶段**的 `click`（`onStageLinkClick`），认出指向舞台的同源链接就拦下默认跳转、改在主区开一扇窗。
这是单一通用机制，按**路径形状**认，不为某个特例单开端点：

| 链接形状 | 开成什么 |
|---|---|
| `/s/<会话id>/f/<名字>` | 静态产物窗（`itemKind: 'file'`，套沙箱、不给 `allow-same-origin`） |
| `/s/<会话id>/app/<名字>` | 上游应用窗（`itemKind: 'app'`，沙箱给 `allow-same-origin`） |
| `/s/<会话id>/`（或 `index.html`） | 会话页本身（`itemKind: 'dir'`） |
| 已注册工作台的挂载路径前缀（`knownSurfaces` 里的 `path`） | 工作台窗，按当前会话开（`/capyclaw/<名字>/s/<会话id>/`） |

放行规则（一律不拦）：`defaultPrevented` / 非左键 / `ctrl|meta|shift|alt` 修饰键 / `download` 属性 /
非 `<a href>` / 跨源。纯函数 `parseStagePath(pathname)` 与 `matchStageSurface(pathname)` 可单独测。
卸载时 `removeEventListener` 摘掉。

## 数据从哪来

| 来源 | 用途 | 说明 |
|---|---|---|
| **当前注册**（profile） | 工作台成员资格 | `$DSH_HOME/profiles/<DSH_PROFILE>/package.json` 的 `dsh.profile.bundles` 才是「此刻启用了哪些套件」；逐个套件读 `dsh-suite.json`，带 `config.mountPath` 的行就是一扇工作台，挂载路径收敛成同源相对路径（`/capyclaw/ppt` → `/capyclaw/ppt/`）。**类型无关**：ppt/canvas/excel 都走同一条路。一个都没注册 → `surfaces` 为空，主区露宿主背景板 |
| `$DSH_HOME/portal-ledger.json` | 装饰 + 兜底 | 历史使用记录，补工作台标题 / 最近使用时间（排序线索）。**注册表读得到时不决定成员资格**（卸载掉的套件仍留在台账里，若按它呈现就会把没注册的工作台也画出来）；仅当注册表读不到（桌面进程未必带 `DSH_PROFILE`）才用台账补候选，是否真挂载仍由探活裁决 |

> `gateway.json` 不再读：会话产物改由链接拦截认地址（见上），宿主半不再枚举产物清单。

工作台候选会逐条探活（`GET <origin><path>`，`200–399` 或 `401/403` 算活——后者是命名路由
命中后被鉴权闸拦下，前缀仍挂在本进程；1.2s 超时），结果缓存 15s
（舞台大脑 1.5s 轮询，不能每次都真打过去）。所以**注册了但此刻没在服务的也不会出现**。
探得通的还会读一次 `<path>__host__` 自描述，取桥基址的子路径（`bridgePath`，如
`/api/desktop/works/ppt-bridge`），用来定位会话级内容探活；没有桥的工作台为空串。

带 `?sid=<会话id>` 时还会对每扇工作台探 `<path>s/<会话id><bridgePath>/status`（会话级，走工作台自己的会话
dispatch），把 `has_deck` / `has_content` 译成行里的 `hasContent`（缓存 3s，比探活短，deck 中途建出要快认）；
没带 sid 或探不到就默认 `true`。客户端**不再**用 `hasContent` 决定摆不摆默认主窗（锁定模式就显示该工作台，
空态由工作台自己画）。响应里回 echo `sid`：客户端只认「为当前请求会话探过的」那份，no-sid 响应只更新目录，
不写入可供默认决策的 `knownView`；换会话后旧响应按 echo sid 丢弃。

## 挂载：一个插槽 + 一个 portal

窗口方案照搬 `dsh-univer-office` 的浮窗，所以行为和它一致：窗口活在 dsh 页面里，**生命周期跟着
dsh 走**（dsh 最小化、换标签、刷新都自然一起走），不占任务栏、不抢焦点。

| 位置 | 插槽 | 组件 id | 干什么 |
|---|---|---|---|
| 整帧浮层 | `shell.overlay` | `capyclaw-portal-hud` | 无界面舞台大脑（`order: 90`） |
| 整帧浮层 | `shell.overlay` | `capyclaw-portal-windows` | 窗口层（`order: 91`），再用 `createPortal` 送到 `document.body` |

**为什么窗口层要 portal 到 `document.body`**：窗口几何全按视口算（指针坐标、
`innerWidth/innerHeight`、顶栏 clearance），所以窗口层的 containing block 必须是视口。
插槽容器只要带 `transform` / `contain` / `will-change` / `filter`，`position: fixed` 的
containing block 就变成那一条容器——窗口会按「容器顶部 + y」画出来，而 y 又被夹在
`>= 12 + clearance`，于是**窗口永远贴在屏幕底部、往上拖也拖不动**（0.1.5 的真实 bug）。
`dsh-univer-office` 与 `dshmarket` 也都是 `createPortal` 到 `document.body`。
没有 `react-dom` 时退回原地渲染（至少窗口还在），`__internals.portalsToBody` 能看到当前走的是哪条路。
这层脚手架是结构测试的断言锚点，**保留**。

## 窗口行为（主区这一半，全部内建）

| 行为 | 默认值 |
|---|---|
| 形态 | **只有一种**：页面铺满主区（`EmbeddedPanel`）。没有浮窗态、没有切换入口。会话被钉成副窗那半在 chat-dock |
| 尺寸 | 账本几何默认 560 × 420，最小 360 × 260（`WINDOW_KIT`，与 univer 一致）——嵌主区后页面大小由容器决定，这份几何只作记账参考 |
| 落位 | 页面 `inset: 0` 铺满主区 |
| 拖动 / 改尺寸 | **没有**：表面窗嵌在主区里，不画胶囊、不画手柄，不能拖也不能缩 |
| 关闭 | 界面上**没有「关掉」这个动作**：没有胶囊、没有 `✕`，也没有 `Esc`。`api.close(id)` 仍在，但只给外部调用；关掉唯一的主区窗时发 `capyclaw:stage { topId: null }`，副窗（chat-dock）据此释放回主区 |
| 层次 | 窗口层固定 `z-index: 1200`；页面嵌在主区里（宿主 `z-index: 9`、输入框底座抬到 10），不跟谁抢位置 |
| 记忆 | 几何按界面 id 记在 `localStorage`（`capyclaw.portalHud.v5`）；刷新回来还是「铺满主区的那一页」 |
| 视口变化 | 页面跟着主区容器走 |
| 一个界面一扇 | 同一个 `id`（工作台是 `ppt-workbench`，会话产物是 `<会话id>/<bucket>/<名字>`）只有一扇窗口 |
| 工作台是「当前会话的舞台」 | 窗口只有一扇，地址永远带当前会话：`/capyclaw/ppt/s/<会话id>/`；切到哪个会话，这扇窗就是哪个会话的舞台 |
| 换会话就换舞台 | 切会话时把已开窗的**地址**改指新会话（键与几何不变）；同一工作台只发就地 session 协议、iframe 不重载；服务端按会话存的内容各归各 |

### 只有一种形态：页面铺满主区

用户的原话：「这个形态能不能改成只有一种，默认只有 ppt-suite 作为主窗口的那种形态，
不再有原始形态，也不再支持切换，因为只有一种形态，切换也没必要了。」—— 于是右上角浮窗那一态
连同一切切换入口（浮标翻面、`Esc`、`toggleSurfaceMain` / `swapWithChat`）整套删了：

| | 唯一形态 |
|---|---|
| 长什么样 | 那一页铺满主区（`inset: 0`）；会话被钉成副窗那半在 chat-dock |
| 怎么进去 | 自动（按会话锁定模式 / `idleDefault` 摆窗）/ 点链接（链接拦截）/ `open()` / `place()` —— 所有开窗路一律 `layer: 'main'` |
| 怎么出来 | 没有「出来」：外部 `api.close(id)` 关掉那扇窗，发空舞台，副窗释放回主区 |

**默认就是主窗，按会话锁定模式自动摆**。用户的规则：每次重新加载 DSH，会话有锁定模式就显示该模式的
工作台（不受 `hasContent:false` 影响，路由晚到要在后续轮询补上）；只有没有锁定模式时才显示 `idleDefault`
（应用商店）。选哪一扇只由唯一函数 `defaultSurfaceRow(view, sid)` 决定（`mode` 非空 → 同 slug 工作台；
`mode` 空 → `idleDefaultRow`；无则 `null`；`view.sid` 非空时只对同一会话有效）。

正常路径是 `StageDriver` 的 `[data, sid]` effect：`autoOpenPlan` 是**唯一**会自动调用
`openPanelWith/openSurfaceWindow` 打开默认窗的路径（用户点链接 / `api.open` 除外）。换会话立即探与
1.5s 轮询共用一个响应落点 `acceptState(body, requestedSid)`：请求带 sid 时只收 echo sid 相等的响应；
no-sid 响应只更新 `knownSurfaces` 与原始数据，不写 `knownView`、不参与默认决策。路由 / 模式晚到
不会把「做过」记死，下一轮探到就会摆。那一下自动摆窗每次装载只做一次（`autoOpenSpent`），刷新算新的一次。
原生 DOM 兜底 `ensureImperativeIdle` 复用同一个 `defaultSurfaceRow(knownView, sid)`（`knownView` 来自
最近一次合法 `/state` 或 `rememberSurfaces(rows, mode)` 注入的 `sid:''` 通用视图）；它画出的 iframe
也按选中行的 path 拼 `/s/<sid>/`，选中的工作台变了就更新地址、视图陈旧就摘掉旧节点。

摆窗 / 换页 / `place()` / 收窗 / 轮询末尾都走同一个 `emitStage()`：把账本顶层那扇主区窗的
id 与矩形发出去（没有就发空舞台）。副窗（chat-dock）听到舞台自己钉 / 放，本包不碰副窗状态。
**刷新不再降级**：账本读回来一律 `layer: 'main'`（旧账本里的浮窗落点 / `from` / `stowed` 标记读回即抹）。

想换一页：**点聊天里的产物链接或工作台地址**（链接拦截），这唯一一扇窗就换内容。

铺满主区的那一页**不是浮层，是主区容器的子节点**：`EmbeddedPanel` 把宿主挂进 DSH 的主区
容器 `[class*="_mainPanel"]`（`stageRegion()` 经 `WINDOW_KIT.mainPanel()` 取面积最大的可见那份；
不再用 `[class*="_frame"]` 猜——那个子串在 DSH 里命中十几个元素，会话列里的 ChatView 框架也会
被选中，舞台就嵌进了会话列。`placeStageNode()` 是唯一摆放函数，只同步坐标与层叠），宿主是
`position:absolute; inset:0`，再用 `createPortal` 把那一页渲染进去。于是它跟主区内容
同一套布局、裁剪与层叠 ——

- dsh 自己的浮标、弹层天然在它上面（不用抢 `z-index`）；
- 窗口缩放、侧栏开合自动跟着（不用量矩形、不用跟随计时器）；
- 它就是「那一页」，不再是一扇窗：没有胶囊、没有外框、不能拖也不能关 ——
  换页走链接拦截，关窗只有外部 `api.close(id)`。

> 这是踩了两轮才认下的：先给浮层 `z-index: 1149` —— 盖住了 dsh 自己的浮标/弹层；
> 再降到 1 —— 又被主区内容盖住。**只要它还是 `body` 上的一块 fixed，就永远在跟别人抢位置。**

**切会话不搬家**：dsh 切会话换的是 keyed 主区内容，主区容器（宿主的父节点）不变 ⇒ iframe
不搬家、不整页重载。500ms 重挂轮询里，`stageRegion()` 瞬时量不到时原地不动；容器真的换了
（主区容器被整块重挂，或宿主脱挂 `isConnected=false`）时 `placeStageNode` 把同一个宿主节点挪过去
（挂错不再等脱挂才纠正）。量不到区域时 React 宿主先不挂，由原生保底
占位活页以 fixed 口径（`fallbackStageRegion()` 挂 `body`）占位。

**只有一扇窗。** 点另一页 = 这扇窗换内容，不是又叠一扇：几何跟着窗口走，形态恒为主区
（`openPanelWith` 会收掉别的窗，但**继承上一扇的几何**，用户摆好的落点不被重置）。

> **副窗收起后的召回不在本包**：副窗被用户主动关掉（chat-dock 的 `close()`）时，由 chat-dock
> 自己在右下角画一枚召回按钮（`data-capyclaw-chat-restore`），点它调副窗的 restore()。
> 本包不再监听 `capyclaw:dock`（2026-12-03 删除死契约），清单顶部那行「对话窗口 · 已关闭」随浮标一起删了。

### 那一页铺到输入框底下时，输入框底下那道黑底要摘掉

嵌进主区的这一页是 `inset: 0` 铺满主区的，所以它一路铺到输入框底下。而 dsh 的输入框底座
`[data-composer-seat]` 自己画了一层渐变（用不透明底色把滚到输入框底下的正文压掉）。
可这一页躺在主区里时正文根本不在屏幕上，这层底就只剩副作用：暗色主题下就是输入框下方一道
纯黑横带，把这一页整块盖掉。用户指着截图说的就是它：「这个模式下 底部的黑色底能不能去掉
有这个对话框就行」。

所以 `EmbeddedPanel` 挂上宿主 div 的同时，往 `<html>` 挂一枚
`data-capyclaw-page-under-composer`，并注入一条样式（`ensureSeatCss` / `setSeatUnderPage`）：

```css
html[data-capyclaw-page-under-composer] [data-composer-seat]{
  background: none !important;
  z-index: 10 !important;      /* 见下一节：页面抬到 9，底座要压在上面 */
}
```

几点是刻意的：

- **跟着这一页走，不是全局开关。** 属性由这一页自己挂、自己摘（`shown` 变化与卸载时都摘），
  所以没有页面嵌主区时（普通聊天）输入框一点不受影响 —— 那里的底色还要用来压正文。
- **只摘背景，不碰输入框卡片。** 卡片本身不透明，在页面上照样是一块完整的对话框。
- **选属性而不用类名。** dsh 的样式表是 CSS Module，类名带哈希，换代就变；`data-composer-seat`
  是它自己 JSX 上的数据属性，稳得多。
- **最坏只失效，不破坏。** dsh 哪天换了这枚属性名，结果只是这条样式不再命中、黑底回来。

### 这一页要压住聊天区的浮标，只让输入框浮在它上面

宿主 div 只是主区里一个 `position: absolute` 的子节点，**没有 z 值**。而 dsh 聊天区自己有一批
带层号的浮标长在会话视图里（「回到底部」圆钮 `z-index: 8`、正文交互层 `6`、输入框底座 `9`）。
z 值 `auto` 的元素永远输给带层号的定位元素，所以这几枚会照旧盖在页面上 —— 用户看到的就是
「页面中间凭空多了一条横条、右下多了一个圆圈」。这一页既然接替了主区的内容，这块地方就该由它
独占：**页面抬到 9（`HOST_Z`），输入框底座抬到 10**。

底座本来就是 9，不抬就会被 9 的页面盖掉（同层号看 DOM 顺序，宿主是后挂的，会赢）——
那样输入框直接消失，比黑底更糟。所以两件事必须一起做，写在同一条属性下。

- **不会有「页面盖住弹层」的问题。** dsh 的菜单、对话框、命令面板基本都 portal 到 `body`，
  层号是千级；这里只动了主区里 6–9 这个缝。
- **.an3WzG_root 不建层叠上下文**，所以底座的 9/10 与宿主在同一个上下文里比，抬层号是真的有效。
- **最坏仍然只失效**：dsh 换了层号，页面退回去被浮标压住，输入框照常在上。不会出现「点不到」。

### 主区被别页占着时，嵌进来的那一页就让位

点侧栏的「插件市场」「离线 ddr0」「自动化任务」，dsh 把主区换成那一页。铺到主区的那一页是
**嵌在主区容器里**的，宿主 div 留在原地不动 —— 于是它压在新页面上，用户看到「点了按钮画面不切换」。

判据不能用 `conversationShown()`：chat-dock 会把会话正文搬进侧栏副窗，那份
`[data-conversation-content]` 脱离了 React 容器、宿主切页也卸不掉，于是「会话还在屏幕上」恒真，
嵌入页永远不让位。全局面板让位只认**一条真源**——全局面板的显式信号 `globalPanelActive()`：
优先读布局服务的 `layout.panelInfo.getSnapshot().activePanelId !== null && !== undefined`
（DSH 0.3 AppFrame 的 MainPanel 此时渲染 `data-global-panel`；chat-slot 的 `globalPanelActive` 用同一判据），
读不到服务再退回 DOM 上的 `[data-global-panel]`。`mainShowingOtherPage()` 只是它的别名（对外
`__internals` 契约保留）。

> 原先还有一套几何猜测（从主区容器直接子节点逐个后代节点量尺寸，跳过我们自己的宿主与会话内容的
> 那个实现）**已删除**：切换期的骨架、切完留在 DOM 里的旧外壳会被几何猜成「别页」，导致主区黑一下、
> 点一下才恢复。几何猜不可靠，只认全局面板这枚显式信号。

- 占着（`globalPanelActive()` 为真）→ 宿主 `display: none`；回到会话（该信号为假）→ 再显示出来。
  用隐藏而不是卸载：回来时 iframe 不重载、deck 不丢。
- 原生兜底占位（没挂上 React 宿主时那条路径，画 `defaultSurfaceRow(knownView, sid)` 选出的默认行）的
  让位条件同样合并到 `globalPanelActive()` 一处，不再在插件页上叠出空态选择器。

用户的原话：「为什么不能和原生的那个聊天窗口的行为一样呢? 该隐藏就隐藏?」

**巡检开销优化（仍按同一降频/跳过策略）**：让位判定原先靠几何量盒子（`getBoundingClientRect` 强制布局，几何口径已删）；现在每拍读的是显式信号（`layout.panelInfo.getSnapshot()` 或 `[data-global-panel]` 查询）。
① 整页隐藏（`document.hidden`，切走应用）直接跳过，
回到可见由 `visibilitychange` 立即补查一次；② 已让位（别页占着主区）时降到每 2 拍查一次
（≈400ms，回来仍够快）；正在展示时保持每拍查（要尽快发现别页抢占）。500ms 重挂看门狗同样在
隐藏时跳过 `isConnected` 检查。实测 60s 强制布局读：可见+已让位 300→150（−50%）、整页隐藏
300→0（−100%）；正在展示且主区为会话/空壳时本就近乎 0 读，不受影响。

### 折叠侧栏 / 抽屉形态：舞台整块让位给原生聊天（2026-12-24）

点侧栏「折叠侧栏」（或进入抽屉形态）时，侧栏列不在，`@capyclaw/chat-slot` 会把聊天窗还原成
DSH 原生布局并撤掉 `html[data-capyclaw-chat-docked]`，聊天占满整个主区。舞台若还显示，
`stageRegion()` 量不到位于左侧的聊天列，就会退回「主区左 45% 起铺」的旧兜底——画面变成
「左聊天、右商店、输入框横跨两半」。

所以 `stageVisibleNow()` = `!globalPanelActive() && !stageYieldsToNativeChat()`，是宿主显示/隐藏
舞台（含原生兜底占位）的唯一判据：

- `stageYieldsToNativeChat()` 只认显式 DOM 契约：`data-sidebar-collapsed="true"` /
  `data-sidebar-drawer`（与 chat-slot 的 `HOST_CONTRACT` 同一组标记）→ 让位；
- chat-slot 在场（`window.__CAPYCLAW_CHAT_DOCK_OWNER__`）且**完成过停靠**（`chatDockSeen`
  首次看到停靠标记时上锁）但 `data-capyclaw-chat-docked` 又不见了（折叠后刚展开的瞬间）→
  也先让位，等它重新停靠再显示，避免展开瞬间闪一下 45% 叠影；从未停靠过的首次装载
  （空白会话 / hero）保持旧行为，空态选择器照常显示；
- 没装 chat-slot 的旧环境没有 owner 标记，行为不变（只认全局面板）。

让位时宿主用 `display: none` 藏起来（iframe 不卸载、不重载），并摘掉
`html[data-capyclaw-page-under-composer]` 把输入框底座底色还给原生聊天；展开并重新停靠后
自动恢复。原生兜底占位（`ensureImperativeIdle`）走同一个 `stageVisibleNow()`。

### 工作台窗口为什么带会话

工作台（`/capyclaw/<名字>/`）是全局一份的页面，但它承载的数据按会话分。
舞台把「舞台」记成：**键是工作台 id（一扇），地址是 `<工作台路径>/s/<会话id>/`**。
所以它是**一扇跟着会话走的窗**，不是「一个会话留一扇窗」——后者每切一次会话就多留一扇属于旧会话的窗。

**切会话即切舞台**（`retargetSurfaces()`）：当前会话从 A 变成 B，开着的 `ppt-workbench` 窗把
`meta.sessionId` 与 `meta.url` 换成 B（`/capyclaw/ppt/s/B/`），键、几何、顺序都不动，舞台切到 B。
改动前开的旧窗（meta 里没有 `kind`/`sessionId`）也一并指过来，路径与某个工作台对上就算它；
会话产物窗走网关路径（`/s/<会话id>/f/…`），对不上，不会被误指。
换会话后，摆着的窗既不是新会话的空态选择器（且新会话无锁定模式）、也不是新会话锁定的那扇工作台
（含已不在注册表里，`shownRow` 为空），就走 `dropSurfaceWindows()`：把表面窗（含按 path 认出的旧窗）
删掉，产物窗（`/s/<sid>/f/…`）不动；否则 `retargetSurfaces()` 把它指向新会话。这保证卸载后 /
模式不符的会话露出的是背景板，而不是一扇残留的旧窗。

### 切换提速：同一工作台只换会话 → 就地换，不整页重载

换会话原来有两段延迟：① 舞台改指要等 1.5s 轮询把新会话的 `/state` 带回来；② 改指后 iframe
`src` 一变就整页重载，PPTist 那 4.6MB 的 bundle 每次切换都重新下载、解析、挂载。两段都修了：

- **换会话立即探一次**：`sid` 一变（`useActiveSession` 订阅即时触发）就 `fetch /state?sid=<新>`，
  不等下一轮轮询；回来的 `body.sid` 对得上才认，避免旧数据动窗。常规 1.5s 轮询照旧兜底。
- **就地换会话（postMessage）**：`PortalWindow` 把 iframe 的 `src`（`frameSrc`）与账本地址解耦。
  地址变化时 `sessionSwitchPlan(prev,next,loaded,sandbox)` 判定：同一工作台（基路径相同）、
  两侧都有会话段、已装载、不套沙箱 → 给子页发 `{type:'capyclaw:workbench:session',sid}`，
  子页由内核 `visibility.js` 统一处理（更新会话 id、改写地址会话段、派发事件并回应答），
  就地停旧会话客户端、建新会话客户端、恢复内容，**不重新 mount、不重载 bundle**。
  父页**不设 session-ack 超时硬重载**——看到的内容就是最终内容；协议真源在
   `@capyclaw/foundation` 的 `abi/visibility.mjs`。换了工作台 / 未装载 / 套沙箱 → 直接硬重载。
  `surfaceBaseAndSession(url)` 负责把地址拆成基路径与会话段，是判定的唯一依据。

于是「同一工作台切会话」从「整页重载数秒」降到「一次 postMessage + 恢复内容」，bundle 只装载一次。

数据归谁由工作台自己决定：地址里的会话段已经交给宿主剥好（`u.sessionId` / `req.sessionId`），
要分内容的工作台就按它分（PPT 现在每会话一份 deck，落在 `$DSH_HOME/ppt-sessions/<会话id>/`）。
会话段是基建能力：宿主路由（`@capyclaw/service-host` 的 `dispatch()`）剥掉挂载前缀后再剥一层
可选的 `/s/<会话id>`，页面里的相对资源 / 相对 API 一行都不用改。

会话 id 从宿主读，来源按顺序取第一个有值的；所有开窗入口（自动摆窗 / 链接 / `api.open` /
原生占位）都经同一个 `currentSessionId()` 取值，首开地址从一开始就带最终 `/s/<sid>/`，
不再出现「先开无 sid 地址、随后 retarget 再重载」：

1. `ctx.get('uiSession').adapter.current` —— 聊天视图**当前绑定**的 Session，`key` 就是会话 id。
2. `ctx.get('sidebarRight').mounted` —— 侧栏认为「在屏上」的会话。**不能只用它**：右栏一有活动面板
   它就被置空；只看它，舞台会以为「不知道在哪个会话」，永远停在旧会话那一页。
3. 正文节点 `[data-conversation-content][data-conversation-session]` —— 宿主服务晚到时的同一会话记号。

用 `ctx.get()` 而不是 `ctx.sidebarRight`：Cordis 的 ctx 是 Proxy，没在 `inject` 里声明的服务直接点
属性会抛错；取不到就退回「工作台全局一扇窗口」，不影响舞台本体。

### 顶栏高度怎么算的（窗口为什么永远不盖住 dsh 自己的标题条）

`frameTopClearance()` 三级兜底：CSS 变量（`--dsh-frame-top-clearance` /
`--dsh-windows-titlebar-height` / `--dsh-frame-chrome-top`）→ `data-windows-titlebar`
（darwin 48，其它 32，常量在 `WINDOW_KIT.FALLBACK_CLEARANCE_*`）→ `outerHeight - innerHeight` 启发。
**任何一级都不当 0**——当作 0 就是窗口贴到浏览器顶部、盖住 dsh 自己的按钮。

### iframe 沙箱

`/s/...` 下的静态产物**绝不给 `allow-same-origin`**（同源 + `allow-scripts` 等于能让沙箱失效）；
上游应用（`itemKind: 'app'`）给 `allow-same-origin`；工作台（有 `path`）不套沙箱（自家页面第一行
读 `localStorage`，套了就崩）。`__internals.sandboxFor(one)` 是唯一判断点。

## 几何与 DOM 探针：唯一底座在 window-kit

窗口几何算式与 dsh DOM 探针不再写在本包，而是 `require` 自 **`@capyclaw/window-kit`**：
`fitRect`（唯一夹算式）/ `frameLayout` / `largestVisible` /
`mainPanel` / `conversationRoot` / `conversationShown` / `mountOverlay` / `Z` / `zBase` /
几何常量 / `sameRect` / `finiteRect`。本包的 `viewport()` / `initialRect()` / `fitRect` 本地转发
都建立在它上面；chat-slot 也 `require` 同一份实例。详见 `@capyclaw/window-kit` 的 README。

**记账的矩形不许跑到 dsh 窗口外面。** 开窗 / `place()` 递进来的落点都过 `WINDOW_KIT.fitRect`
（整块矩形收进视口，放不下就先缩）再落账本。单形态里这份矩形只是记账：表面窗嵌在主区里，
实际大小由容器决定（`inset: 0`）。夹取只发生在落账前那一下，账本里记的就是那份夹过的矩形；
`current()` 报的是账本矩形。

**跟随窗口大小：主区页面由容器带着走。** 嵌在主区的那一页不掺和 resize，大小由容器决定，
resize 自动跟着走（副窗一到 resize 重新停泊那半在 chat-dock）。

## 宿主契约

```
GET /__portal_hud__/state?sid=<会话id>
→ 200 {
    ok: true,
    sid: "<echo 回来的会话id>",
    surfaces: [{ id, title, path: "/capyclaw/<名字>/", lastAt, bridgePath, hasContent }]
  }
→ 503 { ok: false, error, surfaces: [] }   // 读盘失败，客户端如实报错
```

除 `GET`/`HEAD` 一律 `405`（`allow: GET, HEAD`）。响应里不会出现主机名或端口。
**不再有 `sessions` / `updatedAt`**：会话产物改由链接拦截认地址，宿主半不枚举产物清单。

### 空态选择器（idleDefault 套件，现为应用商店）

框架**不内置**选择器：内置展示墙（`wall/` 静态页与宿主半的 `/__portal_hud__/wall/`）已整套退役，
`/state` 也不再补行。会话没绑定模式（`mode=''`）时，主区摆清单里带 `idleDefault:true` 的那一行
——现由应用商店（`app-store-workbench`，`idleDefault:true`）提供。没装 idleDefault 套件的 profile，
空态就是裸聊天窗。点选卡片仍走 `POST /__portal_hud__/claim { sid, kind }` 显式认领会话模式（explicit）。

客户端只有**一条默认选择规则**：`defaultSurfaceRow(view, sid)`（`mode` 非空 → 同 slug 工作台；`mode`
为空 → `idleDefaultRow`；无则 `null`）。正常数据 effect 的 `autoOpenPlan` 与原生 DOM 兜底
`ensureImperativeIdle` 都只消费它的结果，**不硬编码任何 app 地址**；清单 / 合法视图没回来或选不出就不画。
`rememberSurfaces(rows, mode)` 向后兼容（第二参可选，默认 `''`），同时写出 `knownView`
`{ kind:'list', mode, surfaces, sid:'' }`（空 sid 表示与会话无关的注入视图）；真实 `/state` 响应写入
带 echo sid 的 `knownView`。原生兜底遇到真实视图的 `sid` 与当前会话不符时视为无效，不画并移除旧节点。

宿主半的只读数据口只有 `/state` 这一条；认领口见上。曾经另有自诊口
`POST/GET /__portal_hud__/diag`（内存留最近 40 条客户端上报），属临时诊断 —— 定位完成后
连路由带客户端上报助手整套删了，现在 404。
副窗的现场排障历史上走 chat-dock 的本地控制台口（该包已归档）。

## 开发

```bash
node --test --test-isolation=none test/client.render.test.mjs
node --test --test-isolation=none test/effects.test.mjs
node --test --test-isolation=none test/visibility.test.mjs
```

本包共 **111 项**：几何、沙箱、
单形态（读回即主区 / `place` 递 `normal` 也回不了浮窗 / 刷新不降级）、
默认摆窗直接铺满主区且只挑工作台、内容闸（没产物删表面窗 / 产物窗不动）、换页几何继承、
就地换会话判定（`sessionSwitchPlan` / `surfaceBaseAndSession`：同工作台只换会话段 → post，其余硬重载；
换会话不重挂 iframe、不设超时重载 timer）、首开表面即带 `/s/<sid>/` 且只设置一次 src、
`emitStage` 载荷（有舞台发 id+矩形 / 收窗发空舞台）、`onDock`（只接 hello 重发舞台）、
`ensureMainForm` 幂等、**无界面舞台大脑（渲染返回空）**、**通用链接拦截**（`parseStagePath` 认产物/会话页、
`matchStageSurface` 前缀带边界、命中开进舞台、修饰键/中键/download/跨源/非链接放行）、
**默认主窗单一选择**（锁定模式优先于 `idleDefault` / `hasContent:false` 不拦 / no-sid 响应不参与 /
原生兜底走同一选择函数 / 不内置选择器地址）、
**让位只认显式信号**（全局面板 `globalPanelActive` / 折叠侧栏与抽屉形态的 `stageYieldsToNativeChat`，骨架大盒子不算别页）、**舞台宿主挂在应用框架下**、
`stageRegion` 瞬时为 null 不搬家 / 脱挂才重挂。
可见性订阅（`visibility.js` 协议）与 effects 见对应测试文件。

> 在受限环境里跑不动 `node --test`（每个测试文件一个子进程，`spawn EPERM`）时，用
> `node --test --test-isolation=none test/<file>.test.mjs` 逐文件跑。渲染测试需要 `react` /
> `react-dom`，本包没有 `node_modules` 时用 `NODE_PATH=<装好 react 的目录>/node_modules` 指过去；
> 测试 harness 用一份假的 `@capyclaw/window-kit` factory 供 `require`（与真实底座同源）。

`globalThis.__DSH_PORTAL_HUD__` 是运行期诊断口（`origin()` / `surfaces()` /
`profile()` / `registration()` / `ledger`）；
`__hudInternals.setProbe(fn)` / `setDescribe(fn)` 用来在测试里替掉探活 / `__host__` 自描述；
`ledgerPath(entry)` 把台账条目（含过期的旧端口）收敛成同源挂载路径。
