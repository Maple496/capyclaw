# 表面生命周期标准（Surface Lifecycle Standard）

> 可见性驱动的表面渲染生命周期 · 无头优先 · 注册类型统一遵循
>
> 状态：**已落地 v1.0**（规范 + 实现记录 + 符合度闸）。三阶段全部实现并通过 `check:visibility` 闸（ppt/canvas/browser/wall/rsp 五类型对齐，含负例验证）。上游依据：`docs/ARCHITECTURE.md §八 双轨契约`、`docs/BRIDGE-STANDARD.md`、`docs/guides/plugin-ux-standard.md`。
> 适用范围：**每一个被注册的工作台 / 表面类型**（ppt、canvas、browser、rsp、wall、capyclaw……及未来新增者；
> 已归档的 scrapling 曾是外部渲染类样板）。
> 术语：**表面 surface** = 主区里一块给人看的可视化承载（通常是一个 iframe 编辑器 / 仪表盘）。**宿主 host** = portal-hud 主区舞台 + window-kit。**渲染面 render plane** = 表面里真正烧 CPU/GPU 的绘制与帧生产。

---

## 0. 要解决的问题

主区是**给人看的可视化**。但当前体系里，一旦表面被藏起来（会话切走、被别的面板盖住），宿主只是把它 `display:none`，**iframe 内部的一切照常全速运行**：渲染循环、图片看门狗、状态轮询、SSE 帧、截屏订阅都不停。没有人看，却在满负荷烧资源。

同时，AI 的操控**不应依赖这块给人看的界面**——它应当走更高效的无头模式 + 截图/确定性数字观察。这一半**已经大体建成**（见 §8）：影子编辑器、抗节流的 Worker 心跳、PPT 服务端权威写 + 离线渲染、browser 订阅者门控引擎。缺的是**另一半**：把「有没有人看」变成一个统一信号，驱动渲染面「隐藏即节流 / 卸载、回来即重建」，并让**每个注册类型遵循同一套逻辑**。

本标准补齐这一半，并把它固化成注册契约 + 验收闸。

**一句话规范**：
> 权威与桥接面永远在线、与可见性无关；**只有渲染面**响应可见性——前台全速、隐藏节流、久藏卸载、回来无缝重建；宿主是可见性的唯一真源，经统一信号通道下发；每个注册类型声明同一套生命周期钩子，由同一宿主驱动、同一闸验收。

---

## 1. 核心原则（规范性）

- **P1 无头优先（Headless-first）**：AI 的观察与写入路径**必须**独立于人类表面的挂载 / 可见状态。服务端 store/journal 是唯一真源；无头观察（确定性 inspect + 离线渲染 + 影子编辑器）**必须**始终可用。人类 UI 只是投影。任何 AI 工具**不得**仅因「表面被隐藏」而失败。
- **P2 三平面解耦（Three-plane decoupling）**：把表面拆成三个生命周期独立的平面——**权威/数据面**、**桥接/仲裁面**、**渲染/呈现面**。**只有渲染面**响应可见性（§2）。
- **P3 显示即连接，隐藏即节流（Display=connect, hide=throttle）**：扩展 UX 原则 1「显示即连接」。隐藏**绝不**释放租约、**绝不**打断 AI 写入；它只节流渲染面。租约心跳在任何可见性状态下都保持满速（靠 Worker，抗 tab 节流）。
- **P4 回来即重建（Return=rehydrate）**：表面回到可见时，**必须**无需任何用户操作即恢复到服务端当前状态。节流过的→恢复渲染；卸载过的→重建 iframe 并重新认领 + 拉取状态。
- **P5 统一注册、统一驱动（Uniform registration, uniform drive）**：可见性真源与状态机只有一份（宿主）；每个注册类型经同一注册面声明同一套钩子，由同一信号通道驱动。**禁止**各类型自建可见性判断 / 自建节流逻辑。
- **P6 对称装填 / 拆卸（Symmetric teardown）**：复用 `@capyclaw/window-kit` 页面账本（`WINDOW_KIT.effect`）。节流的挂起 / 恢复必须对称、登记在账本上，跨状态切换不得泄漏定时器 / 监听 / 帧订阅。

> 与既有标准的关系：本标准**不改动**租约状态机、epoch fencing、双轨契约、UX「无连接概念」约束；它在其上**新增**「可见性 → 渲染面」这一层，并把已有的订阅者门控（browser `watching`、rsp viewers）统一到可见性信号之下。

---

## 2. 三个平面（规范性）

| 平面 | 内容 | 可见性行为 | 真源模块（现状） |
|---|---|---|---|
| **权威 / 数据面** | 服务端文档 store + journal + 作品目录 | **永远在线**（只要会话 hasContent）；与可见性无关；空闲驱逐只回收内存、不丢真相 | `document-workbench/src/session`、PPT `store/sessions.mjs`（`IDLE_TTL_MS=5min` 仅内存） |
| **桥接 / 仲裁面** | 租约 + 心跳 + apply/ack + 状态同步（claimLoop / pump / pushState） | **心跳任何状态满速**（Worker 4s）；claim/apply/ack 在隐藏时**保持可用**（AI 写入依赖它）；claim 重试节奏可放宽 | `session/lease.mjs`、`plugin-kit/editor/heartbeat-worker.js`、`document-workbench/src/client` claimLoop |
| **渲染 / 呈现面** | draw / rAF / 帧生产 / screencast / capture / 图片看门狗 / pollStatus / SSE 帧 | **唯一响应可见性**：前台全速 → 后台降速 → 隐藏挂起 → 卸载停止 | 各编辑器内核、`browser/src/ui/app.js`、rsp capture |

**关键区分**：对编辑器权威型（canvas），「挂起渲染」**不等于**「挂起 apply/ack」。AI 的 ops 仍要被页面应用并回执（这是桥接面），只是不再把结果画成像素（渲染面）。把这两者混为一谈会让 AI 写入在隐藏时失败——**明确禁止**。

**为什么必须宿主下发信号**：宿主把 iframe `display:none` **不会**改变 iframe 内部的 `document.hidden`（iframe 的可见性只跟随顶层 tab）。因此 iframe 自己的 `visibilitychange` 在「被宿主藏起来」时**根本不触发**。现状所有 `visibilitychange` 钩子都是 tab 级「回来即唤醒」，没有任何「被藏即节流」路径。**表面可见性只能由宿主显式告知**（§4）。

---

## 3. 可见性状态机（规范性）

宿主是表面可见性的**唯一真源**。每个表面处于且仅处于下列一个状态：

| 状态 | 定义 | 渲染面 | 桥接面 | 权威面 |
|---|---|---|---|---|
| `foreground` 前台 | 是当前会话主内容且可见 | 全速 | 满速 | 在线 |
| `background` 后台可见 | 可见但非焦点 / 被遮挡（优化档，SHOULD） | 降速 | 满速 | 在线 |
| `hidden` 隐藏 | 不再绘制：`display:none` / 会话切走 / tab 隐藏 | **挂起**（MUST） | 心跳满速，apply/ack 保持 | 在线 |
| `detached` 卸载 | 隐藏超过卸载预算，iframe 被卸载释放（SHOULD，资源优化） | 停止 | 人类租约失效 → **影子编辑器接管** | 在线 |

**迁移与义务**：
- `foreground ↔ hidden` 是**核心 MUST**：进入 `hidden` 必须挂起渲染面（§5）；回到 `foreground` 必须 rehydrate（P4）。
- `background`、`detached` 是资源优化档（SHOULD）：实现者可先只做 foreground/hidden 两态，再逐步补齐。
- **卸载预算 `detachAfterMs`**（新增配置，建议默认 `120000`，经 tuning 单一真源可调）：`hidden` 持续超过它才进入 `detached`。编辑器权威型可用更长预算以避免影子频繁接管。
- **detached 的租约交接（已由现有机制支撑，本标准固化触发）**：人类 iframe 卸载 → 其租约心跳停止 → 租约转 stale/unclaimed → **影子编辑器在 ≤`shadowReconcileMs`(5s) 内自动补位**（`shadow.mjs reconcile`，触发条件 hasContent + 无真实 live owner）。AI 路径不断。
- **回来的抢占（已由现有机制支撑）**：人类 iframe 重建后重新 claim，`realReclaimsShadow`（`session/lease.mjs:54`）把「真实窗口对 live 影子的礼貌 claim」视为 force，影子让位。**无需新协议**。
- **rehydrate 契约（MUST）**：回到可见时，表面必须对齐服务端 `stateSeq`/`appliedSeq`；若曾 detached，重建 iframe → 重新认领 → 拉取当前状态 → 恢复渲染。全程无用户操作、无「重连」按钮（遵循 UX 原则 0/2）。

> 状态机只描述**渲染面**该做什么；权威面与桥接面的在线性不受状态影响（P2/P3）。

---

## 4. 统一可见性信号通道（规范性 · 新增原语）

**已实现。** 协议常量真源：`layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs`（`VISIBILITY_MESSAGE`/`VISIBILITY_ACK_MESSAGE`/`VISIBILITY_STATES`/`VISIBILITY_DEFAULTS`，foundation ABI 测试钉死）。落地前宿主→iframe 的唯一 postMessage 是换会话 `capyclaw:workbench:session`，没有任何可见性消息。

- **消息协议**（沿用既有命名族）：
  - 宿主 → iframe：`{ type:'capyclaw:workbench:visibility', state:'foreground'|'background'|'hidden'|'detached', sid }`，`targetOrigin` 同源。
  - iframe → 宿主：`{ type:'capyclaw:workbench:visibility-ack', state, sid }`。
  - 与换会话消息正交；`detached` 由宿主直接卸载 iframe 实现，无需 iframe 回执。
- **宿主侧驱动**：`window-kit` 新增可见性探针 + 发射器（单一真源），聚合三路输入——(a) 表面是否当前主内容（现 `mainShowingOtherPage()`，`client.js:893`）、(b) 顶层 tab 是否可见（宿主 `document.hidden`）、(c) 窗口是否焦点。`portal-hud` 的 `EmbeddedPanel`（现 200ms 轮询 `display`，`client.js:920-936`）升级为**状态驱动**：算出状态 → 下发信号 → 按状态决定 display / 卸载。
- **iframe 侧订阅**：编辑器客户端（`document-workbench/src/client`）新增 `message` 监听，收到 visibility → 迁移渲染面状态。**canvas 编辑器当前没有任何 message 监听**（`canvas/src/editor/main.js` 仅 88 行，无 visibilitychange/message/announceSession），必须补齐——这也顺带修复「换会话 post 必然 600ms 超时→硬重载」的现状缺陷。
- **兜底**：iframe 在 `visibilityAckTimeoutMs`（建议 1500ms）内未回执，宿主可强制硬重载 / 提前 detach，避免「信号发了但页面没响应」的半挂起态。
- **同源 / sandbox**：自有工作台同源不加 sandbox（`sandboxFor`，`client.js:279-286`），postMessage 与 localStorage 均可用；app 类带 sandbox 时仍允许 `allow-scripts allow-same-origin`，信号通道不受影响。
- **禁止**：iframe 用自身 `document.hidden` 推断**表面**可见性（它只反映顶层 tab）；各类型自建 postMessage 可见性协议。

---

## 5. 分级资源预算（规范性）

每个定时器 / 循环按平面归类，按状态取节奏。**桥接面心跳永不节流**；渲染面隐藏即挂起。默认值 grounded 于现有常量，隐藏档为**本标准新增**。

| 循环 / 定时器（现状出处） | 平面 | foreground | background | hidden | detached |
|---|---|---|---|---|---|
| 租约心跳 Worker 4000ms（`heartbeat-worker.js:49`） | 桥接 | 4s | 4s | **4s（不变）** | 停（影子接管） |
| claimLoop active 1500ms / standby 800–3000ms（`client/index.mjs:250-311`） | 桥接 | 1500ms | 放宽 | standby 退避 | 停 |
| pump 长轮询 `/watch?timeout=3`（`client/index.mjs:358`） | 桥接 | 保持 | 保持 | 保持（廉价、服务端推） | 停 |
| pushState 防抖 800ms（`client/index.mjs:479`） | 桥接 | 保持 | 保持 | 保持 | 停 |
| PPT 图片看门狗 1500ms（`ppt/src/editor/index.html:166-172`） | 渲染 | 1500ms | 降速 | **挂起** | 停 |
| canvas 脏页 rAF 批量渲染（`canvas-full-app.js @331692`） | 渲染 | 事件驱动 | 事件驱动 | **挂起 pending flush** | 停 |
| browser pollStatus 2000ms + SSE 看门狗 2000ms（`browser/src/ui/app.js:440-446`） | 渲染 | 2s | 降速 | **挂起** | 停 |
| browser SSE `/api/live` 帧 + 兜底截屏 1200ms（`app.js:116/133-146`） | 渲染 | 订阅 | 降帧 | **取消订阅** | 停 |
| rsp capture（viewer 门控，`graceMs=4000`） | 渲染 | 订阅 | 降帧 | **取消订阅→4s 停** | 停 |

**统一订阅者门控**：隐藏时把帧订阅降到 0，**复用已有机制**——browser `watching=frameSubs.size` 归零 → screencast 自停（`engine.mjs:1851-1859`）+ 引擎进入空闲回收候选（`session-engines.mjs reap`）；rsp 末位订阅者退出 → 4s 宽限停采集。**可见性信号是这些机制的统一触发器**，不再各搞一套。

**配置单一真源**：所有节奏 / 预算经 `tuning.mjs` 暴露（新增 `visibility:{detachAfterMs, visibilityAckTimeoutMs, backgroundThrottleMs, …}`），与现有 `shadowReconcileMs`/`heartbeatMs` 同源管理。

---

## 6. 注册契约（规范性 · 新增）

每个被注册的工作台类型，经**同一注册面**声明生命周期符合度，宿主统一驱动：

- **能力声明**：在既有 `declareBridge`（`foundation/abi/bridge.mjs`）旁新增 `provides: { <ns>.surfaceLifecycle: '1.0.0' }`，表示该类型实现了本标准钩子。
- **必须实现的钩子**（渲染面）：`onVisibility(state)`、`suspendRender()`、`resumeRender()`、`rehydrate()`。桥接面 / 权威面钩子由共享模块提供，类型**不重复实现**（UX 原则 5）。
- **无头观察声明（MUST）**：任何「编辑器在线才能做」的观察，**必须**声明离线 / 影子兜底（§7）。当前 **canvas 截图无离线兜底**是明确缺口。
- **注册面枚举**：`wall`（`idleDefault:true` 空态选择器）+ `meta/capyclaw-registry.json` 列出注册类型；`portal-hud` 舞台按会话内容摆当前类型；`mode_lock` 绑定会话域。**生命周期标准挂在同一注册面上**，新类型注册即自动纳入统一驱动。
- **符合度闸（新增）**：扩展 `gate:ui` 或新增 `check:visibility`，校验：声明了 surfaceLifecycle 能力、实现了四钩子、editor-gated 观察有兜底、渲染面定时器都登记在账本且响应 visibility。不过闸不得标「符合」。

---

## 7. 无头观察保证（规范性）

AI 的眼睛**优先确定性数字，而非像素**（ARCHITECTURE §八）。三层兜底，任何表面状态下都可用：

1. **确定性 inspect / audit**：服务端布局引擎给数字（PPT `core/inspect.js`，阈值 `OVERLAP_WARN=0.15/OVERLAP_ERROR=0.3/MIN_FONT=12/EDGE=24`；canvas `canvas_audit`）。**永远 headless**。
2. **截图**：编辑器在线路径是**可选增强**；离线渲染兜底是**必需**。PPT 已有（`screenshot.mjs:177` auto→`offline-render.mjs renderDeckToPngs`，LibreOffice headless）。canvas 已补**影子等待兜底**（`view.mjs requireShotOwner`：无 live owner 时轮询等影子补位，预算 12s，deadline 无 owner 按 `shadow_display` 三分支诚实报错；写路径不受影响）。
3. **影子编辑器**：无真实窗口 live 时，服务端 headless Chromium 载 `?shadow=1` 自动补位（`shadow.mjs`，ppt/canvas 已接线），保住编辑器权威型的 ops 与截图。playwright 缺席→永久 disable 并降级离线渲染（fail-safe 已存在）。

**规范结论**：AI 工具**不得**仅因表面隐藏而抛 `EDITOR_OFFLINE`；只有「确实无任何无头路径」才允许失败，且错误信息只说下一步（UX 原则 2）。隐藏时租约由 Worker 心跳保住（canvas 写入仍可用）；卸载时由影子保住。

---

## 8. 符合度现状（逐注册类型 · 已落地）

图例：✅ 已实现｜🟡 部分/后续优化项。引用为 `路径:行号`（落地后源码）。原差距分析中的 ❌ 项除明确标注外均已补齐。

### 跨类型共性（统一底座，全部类型共用）
- ✅ **宿主→iframe 可见性信号**：`WINDOW_KIT.visibility`（`layers/l2-libraries/capyclaw-window-kit/client/client.js` visibility 命名空间）——`computeState({shown,tabHidden,focused})` 三路聚合 + `createDriver`（hidden 去抖 `hiddenGraceMs=250`、`detachAfterMs=120000` 卸载预算、ack 超时 `visibilityAckTimeoutMs=1500`、stop 清全部定时器）。常量与 `foundation/abi/visibility.mjs` parity 测试钉死。
- ✅ **宿主状态驱动**：`portal-hud EmbeddedPanel` 由 200ms display 轮询升级为 driver 状态驱动（`layers/l4-shell/capyclaw-portal-hud/client/client.js` effect4），display 仍按 shown，信号经同源 postMessage 下发；iframe onLoad/换会话后补发当前态；ACK 经 `WINDOW_KIT.page().on` 账本路由 `notifyAck`；底座缺失时防御退回原轮询行为。
- ✅ **detach/rehydrate**：久藏超预算→摘除 iframe 元素（账本几何与 host 容器不动）；回可见在 `send()` 入口重建（还原完整原 src，onLoad 补发）；ack 超时同态只兜底一次 + `BAIL_COOLDOWN_MS=5000` 冷却防重载循环。卸载→租约 TTL 过期→影子 ≤5s 补位，AI 路径不断。
- ✅ **编辑器客户端订阅器**：`document-workbench/src/client/visibility.mjs` `createVisibilitySubscriber`（同源+类型校验→normalize→onState+ack；独立窗口用自身 visibilitychange，嵌入忽略自身）；`createEditorClient` 暴露 `onVisibility`/`visibilityState`；**桥接面（claimLoop/pump/heartbeat/pushState）绝不节流**。
- ✅ **统一注册契约 + 闸**：见 §6 与下文「注册与闸」。
- 🟡 服务端 `/status`/healthz 的 visibility 诊断字段：未加（当前无消费方；canvas 已加 `shadow_display` 只读投影供截图兜底诊断）。后续按需补，不上屏（UX 原则 3/4）。

### ppt（服务端权威）
- ✅ 写入服务端执行、编辑器是镜像（`push()` 解耦批）；截图离线兜底（LibreOffice）；inspect/audit/export 全 headless；影子接线。
- ✅ 渲染面节流：`src/editor/session.js` `applyRenderVisibility` 设 `__CAPYCLAW_RENDER_SUSPENDED__` + dispatch `capyclaw:render-visibility`；图片看门狗 tick 开头 suspended→return（`src/editor/index.html`）；foreground 也 announceSession（`main.js`）。
- ✅ detach/rehydrate 由宿主统一提供（iframe 重建→claimLoop 自动重连，服务端权威无数据丢失）。

### canvas（编辑器权威）
- ✅ 订阅器 + `applyRenderVisibility` 同 ppt；singletonKey 改按 sid（`canvas-workbench-singleton@<sid>`）。
- ✅ **message 监听补齐**（`src/editor/main.js` 88→250 行）：换会话 post 就地切换（同 sid 直接 ack/异 sid 串行重建+15s 超时保护+session-ack），修复原「post 必 600ms 超时硬重载」缺陷；focus/visibilitychange/render-visibility foreground→`POST /activate`。
- ✅ **截图影子兜底**（`src/mcp/tools/capabilities/view.mjs` `requireShotOwner`）：无 live owner 时按 `shadowWaitPollMs=500` 轮询等影子补位，预算 `shadowReconcileMs*2+shadowWaitMarginMs=12000ms`（tuning 单一真源）；deadline 无 owner 按 `shadow_display` 三分支诚实报错（playwright 缺席/影子未启用/稍后重试）。**写路径保持毫秒级快速失败**（P2，测试钉死 1.1ms）。`/status` 增 additive 只读 `shadow_display:{available,disabled}`（HTTP 与进程内双投影）。
- ✅ 隐藏时 apply/ack 保留（桥接面不节流），AI 写入不受渲染挂起影响。

### browser（无租约，订阅者门控）
- ✅ UI 内联订阅器（原样拷贝分发无 bundler，常量与 abi 逐字一致 + parity 测试）；`startRenderLoops`/`stopRenderLoops` 统一起停 pollStatus/SSE 看门狗/兜底截屏/`live.close()`。
- ✅ **隐藏→`watching=frameSubs.size` 归零**→screencast 自停 + 引擎进入空闲回收候选（复用既有门控，`session-engines.mjs reap`）；foreground 重启循环+重开 EventSource+立即补 pollStatus。AI 工具对 Playwright 引擎运行，与 UI 可见性无关（P1）。
- 🟡 healthz 暴露 `watching`：未加（后续诊断项）。

### rsp（viewer 门控 · 关键架构事实）
- ✅ UI 内联订阅器（`workbench/ui/index.html`，照 browser 先例 + parity）；hidden/detached 停 1.5s 状态轮询 + 250ms 帧龄循环、abort MJPEG/H.264 代理流 + `decoder.close()`；foreground 重建 + 立即 refresh；pagehide/bfcache 处理。
- ✅ **AI 无头独立性（重要结论，修正原计划）**：被控端采集由**服务端常驻 `screen.ws`**（`workbench/lib/client.mjs:151`）驱动，恒为 ≥1 个 jpeg viewer；UI 的 MJPEG/H.264 只是**代理流**（`workbench.mjs /api/screen.mjpg|h264`）。因此门控落在 **abort UI 代理流**，**刻意不关常驻 screen.ws**——若关它，4s grace 后 agent 停采集，AI 无头观察即被破坏（违反 P1）。集成测试实证：UI abort 后 `waitFrame` 仍拿新帧、`sendEvent` 仍经 ws 注入成功。**控制通道绝不因隐藏关闭**。
- ✅ 注册契约：`layers/l3-suites/rsp/dsh-suite.json` 声明 `rsp.surfaceLifecycle@1.0.0` + 四钩子块（源码形态分发，无构建步骤，UI 改动直接生效）。

### wall / capyclaw / scrapling
- ✅ wall：静态页最小订阅器（`src/ui/app.js`，照 browser 先例，同态重发也回 ack）+ 四钩子声明（零工具=观察天然不依赖 UI，`headlessObservation:true` 语义已在配置注释写明）。
- 🟡 capyclaw（子会话编排）：非 bridge-build 类型，暂不在闸枚举内；接入时按同一契约声明。
  已归档的 scrapling 是「外部 Python 渲染」同类样板（源码在 `archive/official/capyclaw-scrapling/`），
  同类件接入时须如实标注外部渲染兜底能力。

### 注册与闸（阶段 3）
- ✅ **单一插入点**：`tooling/build/bridge-build.mjs` `renderSuiteManifest`——`cfg.surfaceLifecycle` 存在时先跑 `assertSurfaceLifecycle`（构建期即拒坏清单），再向 workbench `provides.capabilities` 追加 `<ns>.surfaceLifecycle@1.0.0` + 同源 `surfaceLifecycle:{hooks,headlessObservation}` 声明块。四桥项目 `build-plugin.mjs` 各自声明（口径注释仿 bridge 声明先例）。
- ✅ **闸**：`tooling/build/check-visibility-conformance.mjs`（挂根 `check:visibility`，在 `check:bridge` 之后）——遍历四桥产物清单 + 源码形态清单（rsp），断言能力版本 + 声明块过 `assertSurfaceLifecycle`；缺清单报「先跑构建」。负例验证：篡改版本/删声明块→exit 1 精确报因，恢复复绿。
- ✅ schema：`layers/l2-libraries/capyclaw-suite-kit/suite.schema.json` 包条目补 `surfaceLifecycle` 定义（hooks 四名 uniqueItems + `headlessObservation:const true`）；suite-kit 27 测试全绿。

---

## 9. 实现记录（三阶段 · 已完成）

> 只构建插件 + 打包产物，不改 dsh 源码；共享改动落 `layers` 单一真源，经漂移闸同步到各套件。

- **阶段 1 · 信号通道 + 渲染面节流** ✅
  - `foundation/abi/visibility.mjs` 协议锚点（常量 + normalize + assertSurfaceLifecycle，143 测试）；`window-kit` visibility 命名空间（44 测试）；`document-workbench` 订阅器 + onVisibility（93 测试）；`portal-hud` driver 接线（120 测试）；ppt/canvas/browser 渲染面节流（191/108/239 测试）。统一重建三份 editor app.js，产物验证含 visibility+ack。
- **阶段 2 · detach/rehydrate + 无头兜底补齐** ✅
  - portal-hud 真卸载/重建/ack 兜底（125 测试，假时钟确定性）；canvas 影子截图兜底（117 测试，写路径快速失败钉死）；rsp UI 代理流门控 + AI 无头独立性集成测试（81 测试）。
- **阶段 3 · 注册契约 + 符合度闸** ✅
  - bridge-build 单一插入点 + 四项目声明 + wall 静态页回执（21 测试）+ `check:visibility` 闸（含负例）+ rsp 源码清单纳入 + schema 补字段。`test:build` 25/25。
- **验收状态**：全仓 `check` 链、`gate:mcp`（27 通过 1 跳过）、`gate:ui`（5 通过 1 跳过）、`check:visibility`（五类型对齐）**全部通过**。落地过程中顺带对账了两处既有漂移（与本功能无关，均为已提交面与滞后记录的对账，diff 留作评审材料）：
  - `gate:mcp` 契约基线：HEAD 已提交面含 domain 字段/browser_upload/文案更新而基线滞后 → 按仓库流程 `npm run contract:baseline` 重生 ppt/canvas/browser/wall 基线（wall 原缺基线）；`scripts/gates/gate-mcp.mjs:57` FLOWS 表 browser toolCount 17→18 同步。
  - `check:ports`：`layers/l3-suites/rsp-agent-win/scripts/split-probe.mjs` 是有意保留的采集架构对比探针（文件头记录 FINDING，Kept as evidence），监听 Windows 命名管道非 TCP → 按端口闸自身流程在 `scripts/checks/check-no-new-ports.mjs` ALLOWED 登记理由。

---

## 10. 验收（测试计划）

确定性验收底座照抄 `layers/l2-libraries/capyclaw-window-kit/test/page-ledger.test.mjs`（自带最小 DOM）；e2e 照 `scripts/e2e/client-boot-probe.mjs`。逐条断言：

1. **隐藏节流**：表面进入 hidden → 渲染面定时器 / rAF / 帧订阅全部挂起；**桥接面心跳仍 4s**、apply/ack 仍可用。
2. **AI 无头写入**：hidden 时对 canvas push 一批 ops → 仍被应用并回执（不抛 EDITOR_OFFLINE）；ppt 写照常。
3. **AI 无头观察**：hidden / detached 时 `canvas_screenshot`/`ppt_screenshot` 走离线兜底成功；inspect/audit 恒可用。
4. **回来重建**：hidden→foreground 无需用户操作即对齐 stateSeq、恢复渲染；detached→foreground 重建 iframe + 重新认领 + 拉状态。
5. **影子交接**：detached 后 ≤5s 影子补位持有租约；真实窗口回来 force 抢占影子（realReclaimsShadow）。
6. **无泄漏**：跨状态切换后无遗留定时器 / 监听 / 帧订阅（账本对称）；停用插件页面立即复原（UX 原则 6）。
7. **统一性**：每个注册类型经同一信号通道驱动、同一闸验收；无类型自建可见性协议。

---

## 附：关键常量速查（现状单一真源）

| 常量 | 值 | 出处 |
|---|---|---|
| `OWNER_TTL` | 10s | `document-workbench/src/session/lease.mjs:10` |
| `PENDING_TTL` | 120s | `document-workbench/src/session/index.mjs:26` |
| `heartbeatMs`（主线程降级） | 3000ms | `document-workbench/src/client/index.mjs:20` |
| Worker 心跳 | 4000ms | `plugin-kit/editor/heartbeat-worker.js:49` |
| `EDITOR_LIVE_GRACE` | 15s | `canvas/src/mcp/bridge-client.mjs:76` |
| `shadowReconcileMs` / `shadowMaxConcurrent` | 5000ms / 4 | `ppt/src/server/tuning.mjs:38-40` |
| browser `idleTimeoutMs`/`maxRunning`/`reapIntervalMs` | 30min / 6 / 30s | `browser/src/server/session-engines.mjs:79-81` |
| rsp `graceMs` / `heartbeatMs` | 4000ms / 5000ms | `rsp-agent-win/lib/capture.mjs:71-72` |
| PPT `IDLE_TTL_MS` / `EVICT_INTERVAL_MS` | 5min / 60s | `ppt/src/server/store/sessions.mjs:45-46` |
| `detachAfterMs` / `visibilityAckTimeoutMs` / `hiddenGraceMs` | 120000ms / 1500ms / 250ms | `foundation/abi/visibility.mjs` `VISIBILITY_DEFAULTS`（createDriver 可覆盖） |
| `BAIL_COOLDOWN_MS`（ack 兜底重载冷却） | 5000ms | `portal-hud/client/client.js` effect4 |
| canvas `shadowWaitPollMs` / `shadowWaitMarginMs` | 500ms / 2000ms | `canvas/src/server/tuning.mjs`（截图等影子预算 = shadowReconcileMs*2 + margin = 12s） |

> 维护：本标准随共享模块（window-kit / document-workbench / plugin-kit / foundation abi）演进；改共享模块即让所有注册类型获得同一行为。协议常量改动必须先改 `foundation/abi/visibility.mjs`，各内联点（window-kit/browser/rsp/wall）由 parity 测试拦漂移。
>
> 测试底座：window-kit `test/visibility.test.mjs`（假时钟确定性）、portal-hud `test/visibility.test.mjs`（11 用例含 detach/兜底/降级）、document-workbench client 测试、ppt/canvas/browser/rsp/wall 各自 visibility 测试（含 AI 无头独立性集成测试）、foundation `test/visibility-abi.test.mjs`、闸负例验证。