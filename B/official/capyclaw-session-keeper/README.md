# @capyclaw/session-keeper

DSH Web shell 的**会话保活 + 心跳判活 + 顶栏标签纳入规则闸**——纯管理、零 UI。单一职责：对内确保受管会话保活与心跳判活，对外只暴露一个接口；顶栏标签的「谁能加入」由本插件的规则闸统一裁决。

## 规则先行（2026-11-23 重构，最高优先级）

**加入规则——顶栏标签只能经四种来源加入，其余一切自动添加一律禁止：**
| 来源 | 含义 | 触发 |
|---|---|---|
| `user-open` | 人为点开 | 侧栏/标签点击/快捷键打开，主视图在用户手势中切到该会话 |
| `user-create` | 人为创建 | 标签栏「+」新建会话 |
| `agent` | AI 经特定接口派发 | `capyclaw_open_session` / `conductor_spawn_subsession`，宿主记录后经固定端点送达 |
| `host` | 宿主探测到的新会话 | 远程 LiveShare viewer fork、定时任务等不走 `createSession` 的路径；宿主侧 `session-watch` 差分宿主会话列表发现后经固定端点送达 |

- **唯一纳入闸 = `manage(id, source)`**：`source` 必须属于白名单 `{user-open, user-create, agent, host}`；缺失/非法 ⇒ 拒绝并 `console.warn`，返回 `false`。任何想悄悄加标签的旧路径在此被挡下。
- **心跳本身不自动纳入任何会话**：beat 只判活。④ `host` 是宿主侧对「新建会话」的显式探测通道（首拍只 seed 不纳入、子代理 `origin==='subagent'` 永不占标签），不是心跳自动纳入；启动恢复（restoration）无用户手势 ⇒ 也不纳入。这是「莫名其妙开标签」的根治。
- **人为点开的识别**：主视图（`retainedBy.mainView>0`）切到一个尚不是标签的新会话，且此刻存在用户手势（`navigator.userActivation.isActive`，标准浏览器 API，feature-detect）⇒ 以 `user-open` 纳入。只认「变更 + 手势」，故启动恢复（无手势）不纳入、running 后台会话（不改主视图）永远走不到这里。

**关闭/留存规则：**
- 标签**只能人为关闭**（`unmanage`）；心跳/重启/升级绝不自动收掉或丢弃标签。
- **运行中的会话一旦是标签就常驻顶栏**（不自动消失），跨刷新/重启保留。
- 关闭「运行中」标签的**确认提示**在消费方 `@capyclaw/session-tabs`（`requestClose`/`confirmClose`：运行中先弹确认并 `sessions.using(...).cancel()`，确认后才关）。
- 正因「关闭只由用户、关后不再冒回」，心跳**绝不能自动纳入**——否则关掉的 running 标签下一拍又复活。加入规则与关闭规则互为因果，共同钉死「标签集合只由用户意图与 AI 特定接口决定」。

**会话独立性规则（2026-11-23 补充，两道闸）：**
- **新会话不得继承旧会话的状态**（模式锁/草稿等）。根因（DB 实锤）：宿主「新建会话」（`startSession`，Ctrl+N/侧栏新建/鲸鱼按钮都走它）会把同工作区第一个**未归档的空白会话**（没有任何轮次）当作可复用占位符捡回来——昨天锁过模式的空白，今天被当「新会话」交出，旧模式锁原样跟着（实证：session-7d6bf2a7 昨日创建零消息，今日被复用并认领 canvas）。
- **闸① 新建必真新建**：包装宿主 `uiWorkspace.startSession`（cordis 逃生口取裸实例落 own property，卸载还原）。宿主 `startSession` 返回 void，故以「调用前目录 ids 快照 + 落定主视图会话」判复用：主视图落定到一个**调用前就存在**的会话 ⇒ 判定复用 ⇒ `sessions.create({cwd:复用会话.cwd})` 铸一个真·新会话并打开（地址不变、身份全新）。带 `prompt` 的 draft 流不纠正（保宿主语义）；铸新失败/服务缺席 ⇒ fail-open 回落宿主结果，按钮永不卡死。标签栏「+」主路径本就不传 sessionId ⇒ 宿主必新建，不受影响。
- **闸② 关空白即归档**：`unmanage` 时若会话仍 `blank` 且非 running ⇒ `uiWorkspace.archiveSession(id)`。宿主复用闸明确要求「未归档」，归档后它被拒绝复用。空白无历史，归档不丢任何东西（侧栏本就只显示当前空白，归档不可见、可筛选恢复）。
- **有历史的会话绝不归档**（留存规则）；归档只发生在用户显式关闭，dispose/重启/prune 一律不归档。

## 唯一对外接口：`ctx.sessionKeeper`
一个 cordis 服务，仅五个成员：
- `manage(id, source)`：规则闸 + 纳入——校验来源白名单后加入标签序、建立保活 retain、立即心跳。非法/缺失来源拒绝。
- `unmanage(id)`：人为关闭——移出标签序、释放 retain、退事件流订阅、立即心跳；若会话仍空白（blank 且非 running）顺手归档（会话独立性，防宿主复用继承旧状态）。唯一移除路径（另含跨刷新 prune 已消失 id）。
- `move(id, toIndex)`（v0.8）：重排标签序——拖拽排序的**序真源**。clamp 到 `[0, len-1]`；未受管/原位返回 `false`；只 splice+落盘+publish，不碰 retain/心跳。
- `subscribe(fn)`：订阅状态发布（内容签名去重）；返回退订函数。
- `getState()`：读快照 `{phase, ids, activeId, sessions, beatAt}`（**不再有 `auto`**）。
  - `ids`：受管会话顺序（UI 标签序即此；全部落盘）。
  - `activeId`：当前主会话（首个 `retainedBy.mainView>0`）。
  - `sessions[id]`：`{title, running, updatedAt, status, awaiting, lastBeat}`；`status ∈ alive | stalled | missing`；`awaiting=true` 表示挂着待用户应答的交互。

## 对内职责（保活 / 心跳判活 / 关闭只由用户）
1. **保活**：对每个受管会话长期 `ctx.sessions.retain(id,{source:'sessionKeeper'})`——切走/关视图不释放，直到 `unmanage` 或卸载。
2. **心跳判活**：`setInterval` 5s 轮询 `ctx.sessions.list.getSnapshot()`（另订阅列表/状态变化即时补拍）。周期心跳只在页面可见时跑（`document.hidden` 暂停，回可见补一拍）。每拍：首个 ready 拍 prune 已消失 id 并补 retain；更新 `activeId`；**手势门控的人为点开纳入**（见上）；判活 `missing`/`stalled`(running 且 max(updatedAt, 实时事件流 liveAt) 超 120s 无进展)/`alive`；`awaiting` 读 `uiSession.sessionStatus`；签名去重后广播。**心跳只判活与手势纳入，绝不自动纳入 running/主视图会话。**
3. **关闭只由用户**：无自动收掉；唯一移除是 `unmanage` 与跨刷新 prune 已消失 id。

**规则③ AI 派发通道（宿主→客户端）**：capyclaw 宿主在 AI 派发创建会话后把 `sessionId` 记入队列（`session-port.createSession`），经固定端点 `GET /capyclaw/session-tabs/agent-pending`（独立于 mountPath，`host.mjs` 注册，返回 `{ids}` 取走即清空）送达；本插件随周期心跳轮询该端点，对每个 id 调 `manage(id,'agent')`。防重入 + 失败 30s 冷却退避（未安装 capyclaw 时 404 不空转刷屏）。这是 AI 加标签的唯一合法通道。

**规则④ 宿主新会话探测通道（宿主→客户端，2026-11-23 漏洞修复）**：远程 LiveShare viewer fork、定时任务等路径创建的会话不经 `createSession`，进不了 agent 队列——它们曾在宿主后台真实运行却不出现在顶栏/会话记录（用户报告的会话管理漏洞）。修复：capyclaw 宿主侧 `session-watch`（`workbench/lib/session-watch.mjs`）每 5s 差分 `sessionQuery.listSessions()`（宿主权威语料，含未激活的持久会话），把**启动后新出现的非子代理会话**记入 host 队列（`session-port.noteHostTabs`），经固定端点 `GET /capyclaw/session-tabs/host-pending`（同构契约）送达；本插件轮询后对每个 id 调 `manage(id,'host')`。首拍只 seed 当前全部 id 不纳入（启动已存在的会话遵循「无手势不纳入」）；子代理（`header.origin==='subagent'`）只记不纳（嵌套展示）；用户关掉的标签只要会话还在列表里就不会被重新入队（尊重「关闭只由用户」）。`enroll` 会 retain ⇒ materialize 进宿主客户端目录，**会话记录可见性一并解决**。防重入 + 失败 30s 冷却，与 agent 轮询相互独立。

常量：`BEAT_MS=5000`、`STALL_MS=120000`、`AGENT_POLL_BACKOFF_MS=30000`、`HOST_POLL_BACKOFF_MS=30000`。持久化键 `localStorage['capyclaw.sessionKeeper.v1']`（键名遗留），结构 `{v:4, ids}`、SCHEMA=4：**v3 原样迁移保留**（重启/升级不丢标签），仅 v1/v2 异形或坏数据丢弃；还原去重。写盘去重（内容相同跳过 `setItem`）。

## 边界（不做什么）
不渲染 UI；不读 UI 状态；不取消/停止会话（停止是消费方的用户意图）；`uiWorkspace` 仅用于两处会话独立性动作——包装 `startSession` 纠正空白复用（闸①）与关闭空白会话时归档（闸②），不做导航/呈现。`inject:['sessions','uiSession','uiWorkspace']`（uiSession 缺席 awaiting 恒 false；uiWorkspace 缺席则两道闸降级、照常管理标签）。

## 安装 / 回滚
- 安装：`plugin_manager install_bundle target=link:<本目录绝对路径>`（已 link 进 desktop profile，客户端改动刷新 GUI 即生效）。
- 回滚：`plugin_manager set_plugin target=@capyclaw/session-keeper enabled=false`——卸载释放全部保活、清定时器、撤服务。
- 消费方：`inject:['sessionKeeper']` 后 `ctx.sessionKeeper.getState()/subscribe(...)`；加标签必须 `manage(id, 合法来源)`。

## 验证边界
隔离浏览器无法通过宿主鉴权（root 401），故无运行截图；视觉/运行时确认请在已鉴权 GUI 刷新（Ctrl+R）。逻辑回归 `node test/regression.cjs`（**113 断言全过**）：vm 沙箱 + fake 定时器/`Date.now`/`navigator.userActivation`/`fetch`。覆盖：manage 白名单（缺失/auto/mainView/空 拒绝+告警、四合法来源纳入、幂等、非法 id 拒绝）；**心跳无手势不纳入 mainView+running（核心修复）**；running 新子智能体有手势也不纳入；手势+主视图变更⇒纳入、恢复无手势不纳入、切回已有不重复；保活/判活三态/awaiting/发布去重；liveAt append 回蓝；**SCHEMA4 v3 迁移保留**、v1/v2 丢弃、v4 还原去重、跨刷新 prune、坏 JSON 降级；move/unmanage/dispose 幂等零副作用；**会话独立性闸②（关空白⇒归档、关有历史/running⇒不归档、blank 缺席保守不归档、uiWorkspace 缺席降级、dispose 零归档）**；**会话独立性闸①（startSession 复用旧会话⇒铸新+沿用 cwd+打开新会话、站在带锁空白上新建（主视图未变）稳定窗口后仍铸新、目录已增长不双铸、真新建不重复铸新、带 prompt 不纠正、铸新失败 fail-open、dispose 还原包装、无 uiWorkspace 降级）**；AI 轮询（成功纳入 agent、空 drain 不重复、404 冷却退避+恢复、pending 防重入、无 fetch 不崩）；**宿主探测轮询（host 纳入+retain 连带会话记录可见、host 独立冷却不影响 agent、host 防重入）**。宿主侧探测器/队列回归见 `A/projects/capyclaw/workbench/test/session-watch.test.mjs` 与 `session-port.test.mjs`。链路集成见 `@capyclaw/caption-map` 的 `test/workspaces-dropdown.test.mjs`（真源同沙箱装配，28 用例，含关空白归档断言）。

## 设计来源
- 2026-11-20：单一职责（只管理会话、对外一个接口、对内保活+心跳）；拆独立 UI 插件 / 长期 retain / 周期轮询判活 / 单一 cordis 服务。
- 2026-11-22：标签只能用户主动关闭 ⇒ 移除 auto 归位收掉、mainView 升级 user 落盘。
- 2026-11-23（v0.8）：标签拖拽排序 ⇒ 第五成员 `move`。
- 2026-11-23（规则先行重构）：用户要求「标签只能人为点开/创建/AI 特定接口加入，禁止其余一切自动添加」⇒ `manage(id,source)` 白名单闸、心跳彻底移除 running/mainView 自动纳入、手势门控人为点开、SCHEMA4。补充规则「标签只能人为关闭、重启不关闭、运行中会话常驻顶栏、关运行中标签需确认」⇒ v3→v4 迁移保留（重启不丢标签）、关闭确认在 session-tabs（已有）。覆盖旧「mainView 自动升级 user」决策。
- 2026-11-23（规则④ 宿主探测）：用户报告「远程连接（LiveShare）发起的会话不在顶栏、也不在会话记录」，并明确「所有会话不管前台后台都应遵循同一套管理规则」⇒ 新增第四来源 `host`：宿主侧 session-watch 差分发现启动后新建的非子代理会话（远程 fork/定时任务等），经 host-pending 端点纳入。选择「只改 capyclaw、宿主探测」而非改 DSH 安装内 liveshare（升级会被覆盖）；心跳仍不自动纳入，首拍 seed 不纳入恢复会话，子代理永不占标签。