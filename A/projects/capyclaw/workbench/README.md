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

宿主进程内插件（foundation ABI）：有 `ctx.webServer` 时挂宿主路由前缀，不单独占端口；工具经 `tools.registry` / `tools.descriptors` 能力注册。

## 测试

```bash
npm test
```
