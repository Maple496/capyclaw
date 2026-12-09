# @capyclaw/plugin-kit（插件底层协议库）

> 运行时公共服务已经拆到 `@capyclaw/service-host`、`@capyclaw/tool-host`、`@capyclaw/asset-service`、`@capyclaw/editor-host`。
> 新插件优先使用这些公共插件（`ctx.*`），或用 `@capyclaw/*` 包直接 import；`server/shared/` 只是零拷贝转发，不要当作快照副本。
> 本包只保留纯函数/传输/存储算法，供公共插件和旧插件使用。

后续插件不要各自重复实现这些机制。按本包的接口接入，PPT 只是第一个消费者，新的 `plugin-development` 脚手架是第二个消费者。

## 提供什么

| 模块 | 能力 |
|---|---|
| `service/http` | 安全响应头、JSON/text 响应、body 上限、query 解析、loopback 监听（可挂 handler） |
| `service/mcp-http` | 通用 MCP Streamable HTTP 处理器（initialize/ping/tools/list/tools/call） |
| `service/server` | 独立 HTTP 服务通用启动器：loopback bind、标准 healthz、HTTP 超时与关停 |
| `service/api` | `createServiceApi(name, version, capabilities)`：公共服务 API 契约（插件之间只通过这份描述判断兼容性） |
| `service/static` | 静态文件服务公共核心（路径穿越防护 / 挂载前缀归一 / 相对路径解码等纯函数），service-host 与 editor-host 共用 |
| `tools/validate` | inputSchema 子集校验（required/type/enum/maxLength/maxItems/additionalProperties） |
| `tools/result` | 工具结果归一化：MCP 面与 DSH 原生面共用，把 handler 的各种返回形态统一成 MCP content 块（保留空串、不伪造 'ok'） |
| `skills/provider` | 扫描 `skills/*/SKILL.md`，按需加载，自动 frontmatter 校验 |
| `editor/transport` | 浏览器 → 本机服务的 fetch/JSON 封装 |
| `editor/lease` | “显示即连接”的编辑器租约与自动挂接 |
| `editor/heartbeat-worker.js` | 不受标签页节流的心跳 Worker |
| `editor/heartbeat` | 编辑器「在场租约」心跳节奏常量的单一真源（如 `HEARTBEAT_INTERVAL_MS`），browser-safe |
| `editor/shadow` | 影子显示器（shadow display）：有插件但没有真实窗口时自动拉起无头 Chromium 附加编辑器渲染像素 |
| `store/journal-store` | 原子 JSON 状态、append-only journal、命名 checkpoint |
| `store/session-mode` | 会话模式写闸的唯一标准实现（2026-12-08 收敛），套件不得各持副本：`createSessionModeRegistry` / `claimSessionMode` / `claimOnActivate` / `assertSessionMode` / `bindToolsToSessionMode` / `sessionModeMessage`；锁终生固化，不提供 unlock/release |
| `store/session-state` | 会话状态模块：一个 JSON 文件（`<DSH_HOME>/capyclaw/session-state.json`）、两个命名空间，没有数据库、没有服务 |
| `store/blob-store` | 纯内容仓库：按 sha256 存不可变对象，不关心文件关系 |
| `store/content-store` | 旧 `content-store` 名称到新职责分层的兼容导出（`BlobStore` / `ContentStore` / `ContentStoreClient` / `ContentStoreBackend`） |
| `workspace/manager` | 中间层：work manifest、文件归属、版本 CAS、catalog、生命周期 |
| `runtime/context` | 读取当前 runtime 的端口、目录、namespace，并创建 scoped WorkspaceClient |
| `ledger` | capyclaw 全插件统一操作/状态台账（append-only JSONL，每 profile 一份 `plugin-data/capyclaw/plugin-log.jsonl`） |
| `config` | 插件配置解析统一入口：ctx config → 环境变量 → defaults 的优先级链 |
| `tuning` | 运行时调优层：默认值与进化搜索 founder 基线一致，可用 `DSH_TUNING_JSON`（按包名分组）或 `setTuning` 覆盖 |
| `cli` | CLI 脚手架（纯函数）：bin 脚本只写命令表 + 用法文本 + 业务逻辑，参数解析/导入守卫/失败退出归这里 |
| `util/fs-lock` | 同步文件锁：给 registry / workspace manifest 这类元数据用 |
| `util/http` | HTTP 小工具唯一实现：MIME 表、HTML 转义、loopback 判定、常量时间比较 |
| `packaging/pack` | 插件打包：按 package.json `files` 收集文件、自检（含 manifest 语义校验）、写 ZIP |
| `packaging/zip` | 极简跨平台 ZIP 读写（无外部依赖），store 写、store + deflate 读 |
| `packaging/self-contained` | 自包含打包（vendoring）全流水线唯一实现，统一 zip 与 npm 两条分发通道的自包含语义 |

## 职责边界

- 编排中间层在 `@capyclaw/suite-kit`：打包插件、分配端口、创建 runtime、校验
  `requires`、声明 work 的文件范围、维护 catalog 和生命周期。
- `BlobStore` 只接收字节，按内容 hash 存储；它不知道文件名、作品、runtime。
- `WorkspaceManager` 是中间层的 workspace 实现：解释“哪些对象属于同一个 work、
  谁能改、版本是多少”，并把可展示的目录写到 `catalog/works.json`。
- 插件通过 `WorkspaceClient` 访问自己的 namespace；新文件自动进入当前 work
  的 manifest，不会串到别的 runtime。
- `WorkspaceBackend` 把 state/journal/checkpoint 映射到对象仓库；可选 `journalPath` 把 append-only journal 写到 runtime 自己的 logs，避免 O(n²) 对象重写。PPT 已接入。

## 使用方式

```js
import { listen, send, sendText, readBody } from '@capyclaw/plugin-kit/service/http'
import { createMcpHandler } from '@capyclaw/plugin-kit/service/mcp-http'
import { createSkillProvider } from '@capyclaw/plugin-kit/skills/provider'
import { createEditorLease } from '@capyclaw/plugin-kit/editor/lease'
import { JournalStore } from '@capyclaw/plugin-kit/store/journal-store'
import { BlobStore, WorkspaceManager, WorkspaceClient, WorkspaceBackend } from '@capyclaw/plugin-kit'
import { runtimeContextFromConfig, createRuntimeStoreClient } from '@capyclaw/plugin-kit/runtime/context'
```

本地插件包可以在构建期把 kit 源码快照进自己的包（`server/infra/`），这样插件仍然可以独立分发：

```bash
node layers/l0-foundation/capyclaw-plugin-kit/bin/sync.mjs --out <plugin>/server/infra --force
```

快照会写 `INFRA_MANIFEST.json`（版本、hash、文件清单），升级 kit 后重新同步并提交。

## 兼容性契约

- kit minor 版本只新增导出，不改变已有函数签名；
- breaking change 必须 major；
- 插件包应锁定 kit 的精确版本/快照，不要跨 major 混用；
- 任何插件暴露的 `/healthz` 至少返回 `{ ok, version, contractVersion }`；
- 任何插件暴露的 `/metrics` 使用稳定的指标名；
- 任何 MCP 工具调用前必须经过 `validateToolArguments`。

## 测试

```bash
cd layers/l0-foundation/capyclaw-plugin-kit
npm test
```
