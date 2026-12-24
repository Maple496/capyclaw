# @capyclaw/session-keeper

DSH Web shell 的**顶栏标签只读投影 + 会话保活 + 心跳判活**——纯管理、零 UI。

## 最简规则（2026-11-25 定稿，最高优先级）

> **规则真源与变更管制**：用户规则全文在工作区根 `AGENTS.md`（DSH 自动载入每个会话）；
> `test/rule-contract.cjs` 是规则契约测试（源码结构绊线，独立于行为测试）。
> 任何改动使契约测试失败时，**禁止改测试迁就实现**——停下向用户请求授权。

用户要求（原话）：「用最简的规则，而不是每次都加新的补丁，导致整个管理越来越乱」。
因此规则写成**两条结构约束**，而不是散落在各处的检查点：

**规则一：标签集合只有一份，只有宿主进程能写。**
- 真源 = `layers/l4-shell/capyclaw-workbench/lib/tab-store.mjs`（宿主侧，持久化在 `work_meta` 的 `session-tabs:v1`）。
- 客户端（本插件、session-tabs、任何窗口）只拿到**只读投影** `GET /capyclaw/session-tabs/state`。
- 客户端**没有**任何集合存储：无 localStorage、无跨窗口合并、无 storage 事件跟随。
  ⇒ 多窗口互相覆盖在结构上不可能发生（第三次复发的根因被消灭，而不是被拦截）。

**规则二：只有三个动作能改集合，来源白名单受控。**
- 动作：`admit(id, source)` / `close(id)` / `move(id, toIndex)`（`POST /capyclaw/session-tabs/{admit,close,move}`）。
- `source ∈ {user-open, user-create, agent, running}`，白名单在真源里校验，非法 ⇒ 400 拒绝。
  前三个客户端可用；`running` 宿主内部专用（HTTP admit 端点拒客户端提交 running）：

| 来源 | 含义 | 触发入口 |
|---|---|---|
| `user-open` | 人为点开 | **侧栏点击会话行（含 Enter/Space）即默认固定**；点击已有标签 |
| `user-create` | 人为创建 | 标签栏「+」新建会话 |
| `agent` | AI 派发专用来源（保留在白名单） | 原为宿主 `session-port.createSession` 成功后 `admit(id,'agent')`；该端口已于 b7c389d 因「无消费者」删除（capyclaw_open_session / conductor_spawn_subsession 2026-11-25 退休）。恢复派发必须由宿主直达 `tabStore.admit(id,'agent')`，不得新增客户端中转 |
| `running` | 运行中会话必进顶栏（宿主-only） | 宿主 `running-tabs.mjs` reconciler 按真实 running `admit(id,'running')`；客户端不可提交 |

- **客户端没有任何纳入口径**：心跳只判活，不纳入；不推断用户手势（侧栏固定靠行 DOM 的显式点击，
  不是 activeId 推断）；不包装宿主 `startSession`。想加标签只有一条路——把显式意图 POST 给宿主。
- 📌「固定当前会话」按钮**已删除**（2026-11-25 用户要求）：侧栏点出来的话题默认固定，无需再点。

**规则三：正在运行的会话一定要出现在顶栏（2026-11-25 用户新增）。**
- 宿主 `layers/l4-shell/capyclaw-workbench/lib/running-tabs.mjs` reconciler 每 5s 把 live、非子代理、
  真实 running（`agents.get(id)?.status === 'running'`，AgentStatus 只有 idle/running）的会话
  `admit(id,'running')`（幂等）；冷会话/子代理排除。**不得用 `getSnapshot()` 判活**（宿主 Session
  没有该方法，2026-11-26 曾因此规则三静默失效）。
- 宿主-only：无客户端轮询通道，HTTP 拒客户端 running。与 2026-11-24 移除的 `host`/session-watch 事故
  不同（那次「凡 live 就纳入」且经客户端队列；本次按真实 running、宿主直写真源、用户明确授权）。
- 停止后不再纳入；标签只人为关（关运行中标签先 cancel 再 close，停止后不会被重新纳入）。
- **规则三扩展（2026-11-25 用户再授权）**：父会话本身空闲但有运行中子代理也按 running 管理。
  reconciler 把运行中子代理沿 `header.parentSession` 上卷到最近非子代理祖先（防环 + `MAX_PARENT_HOPS=32`），
  祖先自身 running 或上卷子代理数>0 ⇒ `admit(祖先,'running')`；子代理本身仍不占顶栏。
  reconciler 另产只读 `activity` 投影 `{id:{running,subagents:[childIds]}}`（仅活跃条目，`getActivity()`），
  经 `host.mjs` state 端点附加下发 `{...tabStore.list(), activity}`。keeper `pullState` 采纳 `data.activity`、
  `beat` 合并 `sessions[id].subagents`；tabs 据此在标题前画数量徽标（`cst-sub`）、关闭弹「停止并关闭」确认并先 cancel 各子代理。
  activity 是只读元数据，**非第二份标签真源**（ids/rev 仍唯一）；纳入仍宿主-only。

**关闭/留存规则（用户制定，不变）：**
- 标签**只能人为关闭**（`close`）；心跳/重启/升级绝不自动收掉标签。
- 真源落宿主 SQLite ⇒ **重启/刷新/多窗口都不丢标签**，且所有窗口看到同一份。
- **运行中的会话一旦是标签就常驻顶栏**；关闭运行中标签的**确认提示**在 `@capyclaw/session-tabs`
  （`requestClose`/`confirmClose`：先弹确认并 `cancel()`，确认后才关）。
- 投影里出现宿主已删掉的会话 ⇒ 显示 `missing`，但**不自动移除**（只有用户能关）。

**会话独立性（保留一道，去掉一道）：**
- **保留**：`unmanage` 时若会话仍 `blank` 且非 running ⇒ `uiWorkspace.archiveSession(id)`。
  宿主「新建会话」会复用同工作区未归档的空白会话（旧模式锁跟着继承），归档后捡不到它。
  有历史的会话绝不归档。
- **去掉**：包装宿主 `uiWorkspace.startSession` 纠正复用的那道闸。它靠「调用前快照 + 落定主视图」
  猜宿主语义，是典型的推断补丁；且宿主 Ctrl+N 路径本就不进顶栏，收益已不成立。
  Ctrl+N 保持宿主原生行为。

## 唯一对外接口：`ctx.sessionKeeper`
一个 cordis 服务，仅五个成员（写入全部转交宿主，客户端不做本地集合修改）：

**暴露方式（2026-12-13，DSH 0.3）**：`inject: []`；服务在 apply 里经 `ctx.provide('sessionKeeper', …)`
（旧宿主 `ctx.reflect.provide`）注册，**同时**写一份显式全局注册表
`window.__capyclaw.services.sessionKeeper`，并把装载阶段记在 `window.__capyclaw.boot.keeper`
（`{loaded, applied, error, lastError, servicesAt, at}`）。0.3 里 Cordis 的 `ctx.get('sessionKeeper')`
取决于提供方 fiber 状态，可能「已 provide 但消费方读不到」；对端（session-tabs）先
`ctx.reflect.get('sessionKeeper', false)`，取不到再读全局表，读时校验 `getState`/`subscribe` 形状。
**读服务成员必须按完整路径**：traceable 代理按 `uiSession.sessionStatus` 这类完整路径检查 inject，
`ctx.get('uiSession').sessionStatus` 会抛 `cannot get property "uiSession.sessionStatus" without inject`
（2026-12-13 keeper applied=false 的实测死因）。所以本包所有第二跳都走
`ctx.reflect.get(path, false)`（第二参 false = 不受 inject 门禁、缺服务返回 undefined），单段名再退
`ctx.get`。为什么不用「让消费方 inject」：0.3 的 `inject` 没有可选语义，任一服务缺席就整插件永久
`pending`（零标签、零报错），所以依赖一律运行时取、缺席降级可见。`boot.keeper.servicesAt` 是
apply 结束时的服务名快照，控制台可直接读回定位「哪一层没注册上」。dispose 时仅当全局表里仍是本实例
才删除，避免二次装载误删。

`window.__capyclaw` 的另外两处读者：`boot.keeper` 只用于降级文案分辨「模块未加载 / 已加载未激活 /
服务不可见」三层。
- `manage(id, source)`：转交 `admit`。非法来源由**宿主**拒绝并回 `ok:false`（客户端 `console.warn`）。
- `unmanage(id)`：转交 `close`；另做上面那一处「关空白即归档」。
- `move(id, toIndex)`：转交 `move`（拖拽排序的序也由宿主持有）。
- `subscribe(fn)`：订阅状态发布（内容签名去重）；返回退订函数。
- `getState()`：`{phase, ids, activeId, sessions, beatAt}`。
  - `ids`：宿主权威投影（`state.ids` **只在 `adopt(ids)` 里赋值一次**，别处不得改）。
  - `activeId`：当前主会话（首个 `retainedBy.mainView>0`），只用于判活，不用于纳入。
  - `sessions[id]`：`{title, running, updatedAt, status, awaiting, completed, completedFailed, lastBeat, subagents}`；`status ∈ loading|alive|stalled|missing`；
    `loading` 表示本地 `sessions.list` 尚未就绪（DSH 启动先 `pending` 再拉全量摘要），此时保留已知标题、未知则留空，由 session-tabs 画占位条；
    **绝不把会话 id/编码当标题**。标题优先级：DSH 客户端实时列表 > 宿主 `/state.titles` 只读投影（启动首屏，见 capyclaw-workbench）> 占位。
    只有列表真正 `ready` 且目录里无此行才判 `missing`；`missing` 保留上次已加载的标题。
    `subagents`＝宿主 activity 投影里该会话的运行中子代理 id 数组（缺省 `[]`），只读、不用于纳入。

## 对内职责
1. **投影**：`pullState()` 周期拉 `state`（防重入；失败 30s 退避，未装 capyclaw 时 404 不刷屏），
   `adopt` 后对差集释放保活、对新集建立保活。
2. **保活**：对投影内每个会话 `ctx.sessions.retain(id,{source:'sessionKeeper'})`；移出投影即释放。
3. **判活**：`BEAT_MS=5000` 轮询 + 列表/状态变更即时补拍；页面隐藏暂停、回可见补一拍。
   `loading`（本地列表尚未就绪，不误报 missing）/`missing`（列表 ready 且目录消失）/`stalled`（running 且 `max(updatedAt, 实时流 liveAt)` 超 `STALL_MS=120000` 无进展）/`alive`；
   `awaiting` / `completed`（`completionUnread`：会话刚结束、用户尚未点开查看）/ `completedFailed`（`completionFailed`，失败未查看）都读 `uiSession.sessionStatus`，与原生会话行的状态点同源。

常量：`BEAT_MS=5000`、`STALL_MS=120000`、`POLL_BACKOFF_MS=30000`；
端点 `STATE_PATH='/capyclaw/session-tabs/state'`、`ACTION_PATH='/capyclaw/session-tabs/'`。
**本插件不持有任何持久化键**（旧 `capyclaw.sessionKeeper.v1` 已停用，宿主真源接管）。

## 边界（不做什么）
不渲染 UI；不持久化标签；不推断用户手势；不包装宿主方法；不取消/停止会话；
`uiWorkspace` 仅用于「关空白即归档」。`inject: []`（2026-12-13 起）——`sessions`/`uiSession`/
`uiWorkspace` 全部运行时 `ctx.get(...)`，缺失不 pending；心跳每 5s 重读，服务晚到自愈。
（uiSession 缺席 awaiting 恒 false；uiWorkspace 缺席则不归档，照常投影）。

## 安装 / 回滚
- 安装：`plugin_manager install_bundle target=link:<本目录绝对路径>`（已 link 进 desktop profile；
  客户端改动刷新 GUI 生效）。
- **宿主半必须单独部署**：profile 加载的是拼装产物
  `artifacts/framework/package/node_modules/@capyclaw/capyclaw-workbench`，
  不是 `layers/l4-shell/capyclaw-workbench` 源码。改宿主侧后必须
  `npm run assemble:framework`（自检 `npm run check:assemble:framework`）**再重启宿主**。
  漏这一步 ⇒ `state` 端点 404 ⇒ 顶栏整个空掉、连「+」也加不进标签（2026-11-25 傍晚事故）。
  自检：`GET http://127.0.0.1:<GUI端口>/capyclaw/session-tabs/state` 应返回 200 `{ids,rev}`。
- 宿主缺席时 `getState().hostReady === false`，session-tabs 显示
  「⚠ 宿主标签服务未就绪，请重启宿主」。**客户端绝不兜底造标签**（那会重新引入第二份真源）。
- 回滚：`plugin_manager set_plugin target=@capyclaw/session-keeper enabled=false`——释放全部保活、清定时器、撤服务。
- 消费方：`inject:['sessionKeeper']` 后 `getState()/subscribe(...)`；加标签必须 `manage(id, 合法来源)`。

## 验证边界
隔离浏览器无法通过宿主鉴权（root 401），故无运行截图；视觉确认请在已鉴权 GUI 刷新（Ctrl+R）。
- `node test/rule-contract.cjs`：**65 断言**（结构约束：真源在宿主且只有 list/admit/close/move；
  白名单恰好四个（user-open/user-create/agent 客户端可用 + running 宿主-only）；客户端不得出现
  localStorage/storage 监听/合并/手势/startSession 包装；`state.ids` 只有一处赋值且在 adopt 内；
  tick/beat 不得纳入；无 host-pending/agent-pending/session-watch；agent 来源保留但不再钉已删除的
  session-port 中间层，host admit 直达真源；tabs 只用两种 user 来源、📌已删、必须有侧栏行委托；
  规则三：host admit 拒客户端 running、running reconciler 按 `agents.get().status` 判定且排除冷/子代理；
  规则三扩展：reconciler 沿 parentSession 上卷（`origin !== 'subagent'` 祖先）+ `getActivity`、
  host state 附 `activity: runningReconcile.getActivity()`、keeper 合并 subagents、tabs 画 cst-sub 徽标）。
- `node test/regression.cjs`：**93 断言**（宿主真源替身 + fetch 桩 + 只记账的 localStorage 桩：
  任何客户端写入即违规）。覆盖投影跟随/心跳零纳入/三动作转交/判活三态/liveAt 回蓝/
  启动时列表 pending ⇒ loading 占位且不显示会话 id、宿主 titles 首屏标题/DSH 实时列表优先于宿主投影/列表就绪立即回填标题/关闭空白归档且不包装 startSession/
  退避与 dispose/隐藏停表/宿主缺席置 `hostReady=false` 且不兜底。
- 宿主侧：`layers/l4-shell/capyclaw-workbench` 的 `test/tab-store.test.mjs`（真源与白名单四来源）、
  `host.test.mjs`（端点、拒客户端 running、持久化跨重启还原、补登记不加标签、规则三接线）、
  `running-tabs.test.mjs`（规则三 reconciler：真实 running/冷与子代理排除/幂等/懒解析；
  扩展：父空闲+运行子上卷纳父、嵌套孙上卷、冷子不上卷、子自身不占顶栏、getActivity 暴露与失败拍不清空）、
  `session-port.test.mjs`（AI 派发直达真源）。
- 链路集成：`@capyclaw/caption-map` 的 `test/workspaces-dropdown.test.mjs`（28 用例）。

## 设计来源（事故与收敛）
- 2026-11-20：单一职责拆分（管理插件 + UI 插件 + 长期 retain + 周期判活）。
- 2026-11-23：规则先行——`manage(id,source)` 白名单、心跳不再自动纳入、手势门控人为点开。
- 2026-11-23 夜：另一会话把「统一管理」误读成「所有运行中会话都要成为标签」，新增第四来源 `host`
  （session-watch 每 5s 纳入每个 live 会话）⇒ 2026-11-24 用户再投诉后整条移除。
- 2026-11-25 上午：第三次复发根因＝多窗口各持一份 ids、全量覆盖同一 localStorage 键；
  当时的修复是「读-合并-写 + storage 跟随」——**又一个补丁**。
- 2026-11-25（本次，架构收敛）：用户要求最简规则 ⇒ 真源搬宿主、客户端降为只读投影，
  三方合并/baseline/storage 跟随/手势推断/startSession 包装**整段删除**。
  三次复发的共同形状是「有第二份真源或第二个入口」，收敛后这两样在结构上都不存在。
- 2026-11-25（用户授权规则变更，当前对话明确提出）：① 侧栏点出来的话题默认固定
  （tabs document 委托监听会话树行 `data-row-key="session:<id>"` 的显式 click/Enter/Space）；
  ② 📌按钮删除；③ 正在运行的会话必进顶栏（宿主-only `running` 来源，`running-tabs.mjs`
  reconciler 按真实 running 判定直写真源，HTTP 拒客户端提交）；④ 规则三扩展：父有运行中子代理也按
  running 管理 + 标题前子代理数量徽标 + 关闭确认（宿主上卷 + 只读 activity 投影）。与第 2 条 `host` 事故本质不同，
  不得当作复发移除（见根 AGENTS.md 变更管制）。
