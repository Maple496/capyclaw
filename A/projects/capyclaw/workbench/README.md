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

宿主进程内插件（foundation ABI）：有 `ctx.webServer` 时挂宿主路由前缀，不单独占端口；工具经 `tools.registry` / `tools.descriptors` 能力注册。公共胶水收敛在 `@capyclaw/suite-kit/host` 的 `mountSuiteWorkbench`；`lib/host.mjs` 只保留 capyclaw 差异（sessionPort 装配 + agent-pending drain 端点 + 工作区补登记）。

## 顶栏标签通道（宿主 → 客户端 keeper）

顶栏标签由 `@capyclaw/session-keeper` 按来源白名单（`user-open`/`user-create`/`agent`）纳入。本工作台提供一条固定 drain 端点（路径独立于 mountPath，GET 返回 `{ ids }`，取走即清空，`no-store`）：

| 端点 | 来源 | 喂入方 |
| --- | --- | --- |
| `/capyclaw/session-tabs/agent-pending` | `agent` | `session-port.createSession`（AI 派发创建的会话） |

**2026-11-24：`host-pending`/`session-watch`（曾称规则④）已移除。** 它把每个运行中的非子代理会话（后台/定时/远程/别窗，含启动前已在跑的）自动入队加成顶栏标签，违背「标签只经用户点开/创建/AI 特定接口加入」的规则（用户再次投诉「不经过我就冒出来」）。远程/后台会话需要进顶栏时，由用户从侧栏点开或经 AI 特定接口派发。工作区成员补登记（下节）不加标签，保留。

## 工作区登记（规则⑤）

DSH 的 `session.create` 只有传 `workspaceId` 才登记工作区成员；**只传 `cwd` 创建不登记**，会话落「未分组」桶，不出现在对应目录的工作区清单里。远程客户端（工作台 GUI）新建恰恰只传 `cwd`，故本工作台经 `lib/workspace-attach.mjs` 补登记：

- **创建时**：`session-port.createSession` 成功后按 `cwd` 把会话登记进路径匹配的**已存在**工作区（best-effort，失败不阻断创建；传 `workspaceId` 时 DSH 已登记，不重复处理）。
- **周期补登记**：`createWorkspaceReconcile` 每 5s 把「运行中、非子代理、未被任何工作区认领」的会话按 `cwd` 补登记进匹配的已存在工作区（修复重启前已存在的远程会话，如 46d7）。带 `handled` 集合：已登记/已认领的会话不再重纳（尊重用户手动移出）；冷转 live、稍后新建工作区的会话会在后续拍被捕捉。

口径：**只登记进已存在的工作区，绝不擅自新建**；已被任何工作区认领的会话不搬动；子代理不参与。路径匹配用字符串规范化（分隔符/尾斜杠/Windows 不区分大小写），`attachSession` 自身再按 realpath 校验兜底。

**服务懒解析**：工作台装配可能早于 `sessionController`/`workspaceRegistry` 注册，故端口与补登记运行器都接受零参解析函数、用的时候现取（不被一次性快照定格成缺席）；服务晚注册也能用上，未就绪时静默重试。

## 测试

```bash
npm test
```

- `test/workbench.test.mjs`：核心工具面 / HTTP / MCP / 描述符 / 呈现面。
- `test/session-port.test.mjs`：会话端口 + AI 标签队列（入队/去重/上限/drain）+ 创建时工作区登记。
- `test/workspace-attach.test.mjs`：工作区登记（路径匹配 / 幂等 / 只登记已存在 / 补登记跳过规则 / 周期运行器 + handled / 懒解析）。
- `test/host.test.mjs`：宿主装配（agent-pending 端点 / host-pending 不再注册 / 工作区补登记接线 / __host__ / 释放）。
