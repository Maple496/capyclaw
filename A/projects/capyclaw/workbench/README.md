# @capyclaw/capyclaw-workbench

CapyClaw 子会话工作台运行时：让 AI 在同一宿主进程内发起、驱动、查询、关闭 DSH 子会话（俄罗斯套娃），并代用户读写 DSH 设置。挂在 dsh 的 `/capyclaw/capyclaw` 前缀下，能力经描述符注册供上层编排器发现。

## 工具面（7 个）

| 工具 | 作用 |
| --- | --- |
| `capyclaw_open_session` | 创建子会话并发出第一条指令 |
| `capyclaw_send_message` | 向运行中/空闲子会话继续发消息 |
| `capyclaw_list_sessions` | 列出子会话及状态 |
| `capyclaw_session_transcript` | 读取子会话转录 |
| `capyclaw_close_session` | 关闭子会话 |
| `capyclaw_settings_get` | 读取 DSH 设置 |
| `capyclaw_settings_set` | 写入 DSH 设置 |

## 控制台

`ui/` 提供同源嵌入 DSH GUI 的套娃控制台，可直接查看/操作子会话。

## 承载形态

宿主进程内插件（foundation ABI）：有 `ctx.webServer` 时挂宿主路由前缀，不单独占端口；工具经 `tools.registry` / `tools.descriptors` 能力注册。公共胶水收敛在 `@capyclaw/suite-kit/host` 的 `mountSuiteWorkbench`；`lib/host.mjs` 只保留 capyclaw 差异（sessionPort/session-watch 装配 + 两个 drain 端点）。

## 顶栏标签通道（宿主 → 客户端 keeper）

顶栏标签由 `@capyclaw/session-keeper` 按来源白名单纳入。本工作台提供两条固定 drain 端点（路径独立于 mountPath，GET 返回 `{ ids }`，取走即清空，`no-store`）：

| 端点 | 来源 | 喂入方 |
| --- | --- | --- |
| `/capyclaw/session-tabs/agent-pending` | `agent` | `session-port.createSession`（AI 派发创建的会话） |
| `/capyclaw/session-tabs/host-pending` | `host` | `lib/session-watch.mjs` 周期差分宿主会话列表 |

`session-watch`（规则④）每 5s 差分 `sessionQuery.listSessions()`，把**运行中（live）的非子代理会话**入队——覆盖远程 LiveShare fork、定时任务等不走 `createSession` 的路径，含启动前就在跑的会话；冷会话不纳入，变 live 时再纳入；子代理（`header.origin==='subagent'`）不占标签。没有 `sessionQuery` 时不启动。keeper 取走后以 `host` 来源纳入顶栏（enroll 会 retain，连带把会话 materialize 进客户端目录，会话记录可见性一并解决）。

## 工作区登记（规则⑤）

DSH 的 `session.create` 只有传 `workspaceId` 才登记工作区成员；**只传 `cwd` 创建不登记**，会话落「未分组」桶，不出现在对应目录的工作区清单里。远程客户端（工作台 GUI）新建恰恰只传 `cwd`，故本工作台经 `lib/workspace-attach.mjs` 补登记：

- **创建时**：`session-port.createSession` 成功后按 `cwd` 把会话登记进路径匹配的**已存在**工作区（best-effort，失败不阻断创建；传 `workspaceId` 时 DSH 已登记，不重复处理）。
- **启动时一次性补登记**：`createWorkspaceReconcile` 把「运行中、非子代理、未被任何工作区认领」的会话按 `cwd` 补登记进匹配的已存在工作区（修复重启前已存在的远程会话，如 46d7）。首次成功即停，不持续干扰用户手动移出。

口径：**只登记进已存在的工作区，绝不擅自新建**；已被任何工作区认领的会话不搬动；子代理不参与。路径匹配用字符串规范化（分隔符/尾斜杠/Windows 不区分大小写），`attachSession` 自身再按 realpath 校验兜底。没有 `sessionQuery`/`workspaceRegistry` 时不启动。

## 测试

```bash
npm test
```

- `test/workbench.test.mjs`：核心工具面 / HTTP / MCP / 描述符 / 呈现面。
- `test/session-port.test.mjs`：会话端口 + 两条标签队列（入队/去重/上限/drain）+ 创建时工作区登记。
- `test/session-watch.test.mjs`：宿主探测（live 纳入 / 冷转 live / 子代理跳过 / 容错 / 防重入）。
- `test/workspace-attach.test.mjs`：工作区登记（路径匹配 / 幂等 / 只登记已存在 / 补登记跳过规则 / 一次性运行器）。
- `test/host.test.mjs`：宿主装配（两个 drain 端点 / watch 接线 / 工作区补登记接线 / __host__ / 释放）。
