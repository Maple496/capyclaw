# 编辑器桥标准（Editor Bridge Contract）

所有「编辑器权威」的 workbench（Canvas / PPT / Browser / Ink）共用同一套桥协议。
（现状补记 2026-12-09：仓库在册的桥是四桥 ppt / canvas / browser / wall，清单 `tooling/build/bridges.mjs`；Ink 的归属待定。）
协议实现与一致性测试在 `@capyclaw/document-workbench`（`src/session` + `src/bridge`），
服务宿主在 `@capyclaw/service-host`；**业务包只提供 store/apply/tools/编辑器前端**，
不允许各自重写桥生命周期。

> 起因：2026-11-07 Canvas 桥故障——套件升级到 0.2.1 后复用了 9 小时前的 0.2.0 进程，
> 旧 owner 租约挂了 46 小时，41 条命令永久排队，工具每次白等 12 秒。下面每条语义
> 都对应那次故障的一个具体断点。

## 1. 复用必须同身份（service-host）

`listen()` 复用已有实例的条件：`service id`、`version`（包版本）、`contractVersion` 三者都相同。

- 契约版本相同只说明协议兼容，**不代表跑的是当前代码**。
- 版本不同 → 拒绝复用并抛错，错误信息带旧实例 `pid / version / contractVersion`，
  明确提示重启。宁可启动失败，也不要「新套件 + 旧进程」的假启动。

## 2. 租约状态机（session/lease）

`doc.owner = { id, ts, epoch }`，TTL 默认 10s（心跳 3s）。

| 状态 | 判定 | 含义 |
|---|---|---|
| `unclaimed` | 没有 owner | 从没有页面连过 |
| `live` | `now - ts <= TTL` | 页面在心跳 |
| `stale` | `now - ts > TTL` | 页面已掉线，可被新页面直接抢占 |

- `ownerStatus()` 投影：`{ id, age, epoch, live, state, ttl, meta }`。
- **stale 允许直接抢占**，不需要旧页面 `release`。
- 带 `meta`（能力）的 live owner 不会被无 `meta` 的旧页面用 `force` 抢走。

## 3. epoch 隔离旧回执（fencing）

- 每次所有权换人 `epoch + 1`；同一人续约不变。
- `POST /ack` 可带 `epoch`；与当前 owner 的 `epoch` 不一致的回执被丢弃。
- 目的：旧标签页在切换后「迟到回执」不能改写新页面的文档状态。

## 4. 未回执批次会过期（不许无限排队）

- `push` 记录 `pending_since`；`pending_age` 暴露在 `/status` 与 task status。
- 新 owner 接管时，`pending_age > pendingTtl`（默认 120s）的批次直接作废：
  清空 `cmds`、`applied_seq` 追平 `seq`，`error` 写明「批次 seq N 已过期（Xs 未回执），已丢弃」，
  journal 记 `pending-expired`。
- 目的：编辑器重连后不会把几小时前的旧命令一次性灌进文档。

## 5. 离线快速失败（工具侧）

- `requireEditor()` 先读 `/status`：`state !== 'live'` 或 `age > 15s` → 立即抛
  `EDITOR_OFFLINE`（毫秒级），只有「刚连上还没心跳」才用 grace 等。
- `push` 等待回执时若连续观测到 owner 不 live，立即返回失败，而不是耗满
  `pushBaseDeadlineMs`（12s）。
- 错误信息必须给编辑器地址与最近心跳时间，让模型一眼判断「桥断了」而不是重试。

## 6. 状态字段（healthz / status 统一）

```json
{
  "editorConnected": true,
  "editorState": "live",             // unclaimed | live | stale
  "editorOwner": { "id": "...", "age": 0.4, "epoch": 1, "live": true, "state": "live", "ttl": 10 },
  "pendingAge": 0,
  "seq": 45, "appliedSeq": 45, "stateSeq": 45
}
```

`/status` 另外提供 `editor_state`、`pending_age`（snake_case，与桥协议字段一致）。

## 7. 一致性闸

- 共享实现：`layers/l2-libraries/capyclaw-document-workbench/test/session.test.mjs`
  （状态机 / epoch / 过期重放）。
- 桥接层回归：`layers/l3-suites/canvas/test/offline.test.mjs`（离线秒失败、healthz 状态字段）。
- 复用身份：`layers/l1-drivers/capyclaw-service-host/test/reuse.test.mjs`。
- 快照漂移：`node tooling/build/check-suite-drift.mjs`（已并入 `npm run check`）——三个 bridge 的
  `src/mcp/shared` 与 `server/shared` 必须逐字节等于 `layers/` 源包。

## 8. 落地位置（为什么不放进 foundation）

`@capyclaw/foundation` 是 ABI / loader / ctx 层，所有插件都依赖它；桥运行时需要
HTTP server、store、journal、租约与静态资源，塞进 ABI 会让全生态背运行时依赖。
**能进 foundation 的是声明**（manifest 里 `requires.bridge`），实现留在
`document-workbench` + `service-host` 这两个「标准件」包里。

## 8. 声明与校验（ABI 层已有标准件）

`@capyclaw/foundation/abi` 导出 [`bridge.mjs`](../layers/l0-foundation/capyclaw-foundation/abi/bridge.mjs)：

| 导出 | 用途 |
|---|---|
| `BRIDGE_PROTOCOL_VERSION` / `DOC_MODEL_VERSION` | 协议与模型的版本真源（`1.0.0`） |
| `BRIDGE_CAPABILITY` / `DOC_MODEL_CAPABILITY` | 能力名 `editor.bridge` / `doc.model` |
| `declareBridge({ id, protocol, model })` | 工作台在 relay 里声明自己，冻结成标准形状 |
| `bridgeCapabilities(decl)` | 派生 suite 清单的 `provides.capabilities` |
| `assertBridgeRuntime(decl, health.bridgeInfo)` | 声明与运行时对账（巡检/启动） |

落地方式：

- 工作台 relay：`bridge: declareBridge({ id: 'canvas-workbench', model: DOC_MODEL_VERSION })`
- `workbench-framework` 把它注入 `/healthz` 的 `bridgeInfo` 字段
- suite 清单：workbench 条目声明
  `provides.capabilities: { "editor.bridge": "1.0.0", "doc.model": "1.0.0", … }`
- 一致性闸：`node tooling/build/check-bridge-conformance.mjs`（已并入 `npm run check`）
  —— 清单声明 / 适配器一致性 / 运行时 healthz 三方对齐，缺一即失败

运行示例（2026-11-07 实测）：

```
· ppt: 适配器一致（2 页 / 2 节点）
· ppt: 运行中 pid=17612 contract=2.4.0 bridgeModel=1.0.0
· canvas: 适配器一致（3 页 / 2 节点）
· canvas: 运行中 pid=23036 contract=1.0.0 bridgeModel=1.0.0
✓ 桥标准一致：声明 / 适配器 / 运行时（可达时）全部对齐
```

## 9. 依赖化：快照只剩一行转发

`server/shared/*.mjs` 与 `server/infra/**` 曾经是公共插件源码的**构建期拷贝**（三个
bridge 各一份）。现在它们只是**包依赖转发**：

```js
// server/shared/service-host.mjs
export * from '@capyclaw/service-host/src'

// server/infra/http.mjs
export * from '@capyclaw/plugin-kit/service/http'
```

- 生成器：`tooling/build/sync-shared.mjs`（转发文件 + `SHARED_MANIFEST.json` 记录包版本）
  与 `tooling/build/bridge-build.mjs` 的 `infraKitFiles`（同样输出转发）
- 四个 workbench（ppt / canvas / browser / wall）的 `package.json` 声明真实依赖：
  `service-host / tool-host / asset-service / editor-host`（浏览器套件不含 editor-host）
- 持久化后端 `FileStateBackend` 从 `state-service` 移入
  `@capyclaw/document-workbench/store/file-backend`，桥不再依赖 state 插件包
  （state-service 已于 2026-11-15 退役删包，这里是唯一实现源）
- 漂移闸 `tooling/build/check-suite-drift.mjs` 校验转发文件与包版本一致；
  `check:self-contained` 校验 tarball 闭包包含这些依赖

改一行公共实现，只需要动 `layers/`——三份拷贝的时代结束。
