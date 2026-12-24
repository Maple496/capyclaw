# @capyclaw/capyclaw-workbench

顶栏会话标签宿主（capyclaw 套件剥壳后的唯一运行时）。2026-11-25 用户授权删除了子会话控制面——7 个 `capyclaw_*` 工具、俄罗斯套娃控制台 UI、能力描述符/呈现面、`/capyclaw/capyclaw` 前缀挂载——只保留顶栏标签基础设施（根 `AGENTS.md` 三规则）。本包不再注册任何工具/描述符/portal 活动，选择墙不再出现「CapyClaw 子会话工作台」卡片。

## 顶栏标签通道（宿主真源 → 客户端 keeper 只读投影）

顶栏标签集合的**唯一真源**是 `lib/tab-store.mjs`（持久化在宿主 `work_meta` 的 `session-tabs:v1`）。客户端（keeper/tabs）只拿只读投影，写入全经三个动作端点（`own-server@1` 前缀 `/capyclaw/session-tabs` 下的路由，`no-store`）：

| 端点 | 方法 | 作用 |
| --- | --- | --- |
| `/capyclaw/session-tabs/state` | GET | 只读投影 `{ids,rev,titles,activity,running}`，所有窗口轮询这一份 |
| `/capyclaw/session-tabs/admit` | POST | 纳入，来源白名单校验（非法 ⇒ 400） |
| `/capyclaw/session-tabs/close` | POST | 关闭（只人为） |
| `/capyclaw/session-tabs/move` | POST | 排序 |

来源白名单（`TAB_SOURCES`）：`user-open`/`user-create`/`agent`（客户端可用）+ `running`（**宿主内部专用**）。`admit` 端点**拒绝客户端提交 `running`**。

**规则三（2026-11-25 用户新增）：正在运行的会话一定要出现在顶栏。** `lib/running-tabs.mjs` 的 `createRunningReconcile` 每 5s 把 live、非子代理、真实 running（`ctx.agents.get(id)?.status === 'running'`，即宿主 `agents` 服务的 `AgentStatus`）的会话 `tabStore.admit(id,'running')`（幂等）；冷会话/子代理排除。宿主-only，无客户端轮询通道。

state 端点另带三个**只读**附加字段（都不是第二份标签真源，ids/rev 仍唯一）：
`titles` = `{id:title}`，仅覆盖当前标签 id，来自 `os.sessions.sessionTitles(ids)`；失败时为空对象。
它让 session-keeper 在启动首屏直接显示真实标题，不必等 DSH 客户端拉全量会话列表
（DSH 实时列表就绪后仍以实时列表为准）；
`activity` = `{id:{running,subagents:[childIds]}}`（仅活跃条目），供标签画子代理徽标；
`running` = reconciler 自检 `{ready,agentsReady,scanned,active,at}`——`agentsReady:false` 说明宿主 `agents` 服务没解析出来、判活恒 false，**要让它看得见，不要静默**。

> **判活不得用 `getSnapshot()`**（2026-11-26 事故）：宿主侧的 Session 没有这个方法，`getSnapshot()` 只存在于 renderer 的 `dsh-api-session-controller/src/client/sessions/session.ts`。曾经这么写导致判活恒 `false`、`activity` 恒空、规则三静默失效一整天。正确判据与 DSH 内部一致：`dsh-agent/src/archive-admission.ts:28`、`dsh-api-session-controller/src/list.ts:133`、`.../state/controller.ts:142` 用的都是 `agent.status === 'running'`。

**2026-11-24：`host-pending`/`session-watch`（曾称规则④）已移除**——它「凡 live 就纳入」且经客户端队列中转，违背当时规则（用户投诉「不经过我就冒出来」）。**2026-11-25 的 `running` 来源与之本质不同**：按真实 running 判定、宿主直写真源、无客户端通道、用户当前对话明确授权（见根 `AGENTS.md` 规则三），不得当作复发移除。工作区成员补登记（下节）不加标签，保留。

## 工作区登记

DSH 的 `session.create` 只有传 `workspaceId` 才登记工作区成员；**只传 `cwd` 创建不登记**，会话落「未分组」桶。`lib/workspace-attach.mjs` 补登记：

- **周期补登记**：`createWorkspaceReconcile` 每 5s 把「运行中、非子代理、未被任何工作区认领」的会话按 `cwd` 补登记进匹配的已存在工作区。带 `handled` 集合：已登记/已认领的会话不再重纳（尊重用户手动移出）；冷转 live、稍后新建工作区的会话会在后续拍被捕捉。

口径：**只登记进已存在的工作区，绝不擅自新建**；已被任何工作区认领的会话不搬动；子代理不参与。路径匹配用字符串规范化（分隔符/尾斜杠/Windows 不区分大小写），`attachSession` 自身再按 realpath 校验兜底。

**服务懒解析**：装配可能早于 `sessionController`/`workspaceRegistry` 注册，故端口与补登记运行器都接受零参解析函数、用的时候现取（不被一次性快照定格成缺席）；服务晚注册也能用上，未就绪时静默重试。

## 承载形态

宿主进程内插件（foundation 标准接口组合，2026-12-03 起）：`plugin.mjs` = `createPlugin` 声明 `own-server@1` 前缀 `/capyclaw/session-tabs` + `requires:['os.web@^1','os.sessions@^1']`；`lib/host.mjs` 的 `createWorkbenchHost({config,log,sessions})` 装配 tabStore + 两个 reconciler + 路由分派（state/admit/close/move），不再 `inject:['webServer']`、不再直接访问宿主服务。会话/工作区/判活全部经 `os.sessions` 状态端口（`listSessions`/`sessionTitles`/`agentStatus`/`listWorkspaces`/`attachSession`），宿主服务名只出现在 foundation 的 dsh 适配器里。`lib/session-port.mjs` 已删除（迁移后无消费者）。

## 测试

```bash
npm test
```

- `test/workspace-attach.test.mjs`：工作区登记（路径匹配 / 幂等 / 只登记已存在 / 补登记跳过规则 / 周期运行器 + handled / 懒解析）。
- `test/tab-store.test.mjs`：标签真源（白名单四来源含宿主-only `running` / admit 幂等 / close / move / rev）。
- `test/host.test.mjs`：插件入口 spec 声明（own-server@1 + os.sessions/os.web、无 raw）+ state/admit/close/move 端点语义 + state 只读 `titles` 首屏投影/降级 + 持久化/释放/降级 + 工作区补登记 + 规则三（含自检与扩展上卷）。
- `test/running-tabs.test.mjs`：规则三 reconciler（只纳真实 running+live+非子代理 / 冷会话与子代理排除 / 幂等 / 懒解析 / 周期运行器 / **回归：判活只认 `agents.status`，不认 renderer 的 `getSnapshot()`**）。
- `test/host.test.mjs`：宿主装配（state/admit/close/move 端点 / 拒客户端提交 `running` / 无子会话前缀 / 工作区补登记与 running reconciler 接线 / 持久化 / 释放）。
