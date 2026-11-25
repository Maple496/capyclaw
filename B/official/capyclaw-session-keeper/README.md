# @capyclaw/session-keeper

DSH Web shell 的**顶栏标签只读投影 + 会话保活 + 心跳判活**——纯管理、零 UI。

## 最简规则（2026-11-25 定稿，最高优先级）

> **规则真源与变更管制**：用户规则全文在工作区根 `AGENTS.md`（DSH 自动载入每个会话）；
> `test/rule-contract.cjs` 是规则契约测试（源码结构绊线，独立于行为测试）。
> 任何改动使契约测试失败时，**禁止改测试迁就实现**——停下向用户请求授权。

用户要求（原话）：「用最简的规则，而不是每次都加新的补丁，导致整个管理越来越乱」。
因此规则写成**两条结构约束**，而不是散落在各处的检查点：

**规则一：标签集合只有一份，只有宿主进程能写。**
- 真源 = `A/projects/capyclaw/workbench/lib/tab-store.mjs`（宿主侧，持久化在 `work_meta` 的 `session-tabs:v1`）。
- 客户端（本插件、session-tabs、任何窗口）只拿到**只读投影** `GET /capyclaw/session-tabs/state`。
- 客户端**没有**任何集合存储：无 localStorage、无跨窗口合并、无 storage 事件跟随。
  ⇒ 多窗口互相覆盖在结构上不可能发生（第三次复发的根因被消灭，而不是被拦截）。

**规则二：只有三个动作能改集合，来源白名单三选一。**
- 动作：`admit(id, source)` / `close(id)` / `move(id, toIndex)`（`POST /capyclaw/session-tabs/{admit,close,move}`）。
- `source ∈ {user-open, user-create, agent}`，白名单在真源里校验，非法 ⇒ 400 拒绝：

| 来源 | 含义 | 触发入口 |
|---|---|---|
| `user-open` | 人为点开 | 点击已有标签；标签栏「📌 固定当前会话到顶栏」 |
| `user-create` | 人为创建 | 标签栏「+」新建会话 |
| `agent` | AI 经特定接口派发 | `capyclaw_open_session` / `conductor_spawn_subsession` ⇒ 宿主 `session-port.createSession` 成功后直接 `admit(id,'agent')` |

- **客户端没有任何纳入口径**：心跳只判活，不纳入；不推断用户手势；不包装宿主 `startSession`。
  想加标签只有一条路——把显式意图 POST 给宿主。
- 副作用：**侧栏/快捷键打开会话不再自动进顶栏**（那是宿主导航，不是标签动作）。需要它进顶栏时，
  用户点标签栏的 📌（`user-open`）。这是有意的取舍：少一条推断路径，就少一类「莫名其妙开标签」。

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
- `manage(id, source)`：转交 `admit`。非法来源由**宿主**拒绝并回 `ok:false`（客户端 `console.warn`）。
- `unmanage(id)`：转交 `close`；另做上面那一处「关空白即归档」。
- `move(id, toIndex)`：转交 `move`（拖拽排序的序也由宿主持有）。
- `subscribe(fn)`：订阅状态发布（内容签名去重）；返回退订函数。
- `getState()`：`{phase, ids, activeId, sessions, beatAt}`。
  - `ids`：宿主权威投影（`state.ids` **只在 `adopt(ids)` 里赋值一次**，别处不得改）。
  - `activeId`：当前主会话（首个 `retainedBy.mainView>0`），只用于判活/📌 判定，不用于纳入。
  - `sessions[id]`：`{title, running, updatedAt, status, awaiting, lastBeat}`；`status ∈ alive|stalled|missing`。

## 对内职责
1. **投影**：`pullState()` 周期拉 `state`（防重入；失败 30s 退避，未装 capyclaw 时 404 不刷屏），
   `adopt` 后对差集释放保活、对新集建立保活。
2. **保活**：对投影内每个会话 `ctx.sessions.retain(id,{source:'sessionKeeper'})`；移出投影即释放。
3. **判活**：`BEAT_MS=5000` 轮询 + 列表/状态变更即时补拍；页面隐藏暂停、回可见补一拍。
   `missing`（目录消失）/`stalled`（running 且 `max(updatedAt, 实时流 liveAt)` 超 `STALL_MS=120000` 无进展）/`alive`；
   `awaiting` 读 `uiSession.sessionStatus`。

常量：`BEAT_MS=5000`、`STALL_MS=120000`、`POLL_BACKOFF_MS=30000`；
端点 `STATE_PATH='/capyclaw/session-tabs/state'`、`ACTION_PATH='/capyclaw/session-tabs/'`。
**本插件不持有任何持久化键**（旧 `capyclaw.sessionKeeper.v1` 已停用，宿主真源接管）。

## 边界（不做什么）
不渲染 UI；不持久化标签；不推断用户手势；不包装宿主方法；不取消/停止会话；
`uiWorkspace` 仅用于「关空白即归档」。`inject:['sessions','uiSession','uiWorkspace']`
（uiSession 缺席 awaiting 恒 false；uiWorkspace 缺席则不归档，照常投影）。

## 安装 / 回滚
- 安装：`plugin_manager install_bundle target=link:<本目录绝对路径>`（已 link 进 desktop profile；
  客户端改动刷新 GUI 生效）。
- **宿主半必须单独部署**：profile 加载的是拼装产物
  `A/artifacts/suites/capyclaw/package/node_modules/@capyclaw/capyclaw-workbench`，
  不是 `A/projects/capyclaw/workbench` 源码。改宿主侧后必须
  `npm run assemble:capyclaw`（自检 `npm run check:assemble:capyclaw`）**再重启宿主**。
  漏这一步 ⇒ `state` 端点 404 ⇒ 顶栏整个空掉、连「+」也加不进标签（2026-11-25 傍晚事故）。
  自检：`GET http://127.0.0.1:<GUI端口>/capyclaw/session-tabs/state` 应返回 200 `{ids,rev}`。
- 宿主缺席时 `getState().hostReady === false`，session-tabs 显示
  「⚠ 宿主标签服务未就绪，请重启宿主」。**客户端绝不兜底造标签**（那会重新引入第二份真源）。
- 回滚：`plugin_manager set_plugin target=@capyclaw/session-keeper enabled=false`——释放全部保活、清定时器、撤服务。
- 消费方：`inject:['sessionKeeper']` 后 `getState()/subscribe(...)`；加标签必须 `manage(id, 合法来源)`。

## 验证边界
隔离浏览器无法通过宿主鉴权（root 401），故无运行截图；视觉确认请在已鉴权 GUI 刷新（Ctrl+R）。
- `node test/rule-contract.cjs`：**47 断言**（结构约束：真源在宿主且只有 list/admit/close/move；
  白名单恰好三个；客户端不得出现 localStorage/storage 监听/合并/手势/startSession 包装；
  `state.ids` 只有一处赋值且在 adopt 内；tick/beat 不得纳入；无 host-pending/agent-pending/session-watch；
  session-port 必须 `admit(sessionId,'agent')`；tabs 只用两种 user 来源且必须有 📌 入口）。
- `node test/regression.cjs`：**67 断言**（宿主真源替身 + fetch 桩 + 只记账的 localStorage 桩：
  任何客户端写入即违规）。覆盖投影跟随/心跳零纳入/三动作转交/判活三态/liveAt 回蓝/
  关空白归档且不包装 startSession/退避与 dispose/隐藏停表/宿主缺席置 `hostReady=false` 且不兜底。
- 宿主侧：`A/projects/capyclaw/workbench` 的 `test/tab-store.test.mjs`（真源与白名单）、
  `host.test.mjs`（端点、持久化跨重启还原、补登记不加标签）、`session-port.test.mjs`（AI 派发直达真源）。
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