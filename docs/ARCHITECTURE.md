# 架构（框架仓）

本仓只维护 **capyclaw 框架**：内核、宿主驱动、库、外壳与构建工具，最终拼装成唯一产物
`@capyclaw/framework` 并同步到 npm。用用户的话说：**框架等于操作系统，套件等于 app**。

**app 套件不在本仓。** ppt / canvas / browser / rsp / mail / unkernel / demo 等套件的源码、
套件构建流水线（桥构建、组合拼装、打包）与套件标准文档，都在同级独立仓
`../capyclaw-app-suites`；本仓没有 `layers/l3-suites/`，也不产出 `artifacts/suites/`。
套件侧架构说明见该仓 `docs/ARCHITECTURE.md`。

## 1. 仓库边界

| 属于本仓 | 不属于本仓 |
| --- | --- |
| 框架源码（`layers/`）、框架构建（`tooling/`）、清单（`meta/`） | 套件源码（`../capyclaw-app-suites/layers/l3-suites/`） |
| 框架插件拼装（`artifacts/framework/package`） | 套件拼装产物（该仓 `artifacts/suites/`） |
| 框架自检（`npm run check` / `test:all`） | 套件验收（桥构建、工作台契约、可见性闸） |
| 发布 `@capyclaw/framework`（`release:framework`） | 其它 `@capyclaw/*` 包不再发布（见 AGENTS.md） |

## 2. 目录与分层

分层真源是 `meta/architecture.json`（`check:layers` 按它校验），共四层源码 + 工具层：

| 目录 | 层 | 职责 |
| --- | --- | --- |
| `layers/l0-foundation/` | L0 | 契约底座：ABI、内核、插件 SDK（`capyclaw-foundation`、`capyclaw-plugin-kit`、`capyclaw-framework` 发布外壳） |
| `layers/l1-drivers/` | L1 | 宿主驱动：每个包提供且只提供一个 `ctx` 服务（`service-host`、`service-broker`、`asset-service`、`editor-host`、`gateway`、`tool-host`） |
| `layers/l2-libraries/` | L2 | 被套件组合的半成品，自身不挂载（`suite-kit`、`window-kit`、`portal` 端口活动台账） |
| `layers/l4-shell/` | L4 | 外壳与呈现：只决定放到屏幕哪里，不持业务数据（会话与标签、文件中心、工作台、HUD、skin） |
| `tooling/` | T | 构建工具，只在构建期运行，不属于运行期分层 |

其它顶层目录：`scripts/`（框架自检、发布、探针）、`meta/`（分层/契约/清单/版本表）、
`artifacts/`（框架拼装产物，gitignored）、`docs/`（框架文档）。仓内只有框架材料：
研究快照、历史归档、其它项目镜像都不在 `layers/` 之外另开顶层目录。

**依赖方向**：L0 ← L1 ← L2/L4；同一层内允许互相引用；L2/L4 不得反向依赖 L1 的宿主实现细节，
只通过 `ctx` 服务契约交互。框架源码**不得**依赖 `../capyclaw-app-suites/`（反向依赖由该仓负责）。

## 3. 框架插件拼装

```bash
npm run assemble:framework      # 源码 → artifacts/framework/package
npm run check:assemble:framework # 产物与源码漂移检查（sourceHash）
```

`tooling/build/assemble-framework.mjs` 读取成员清单，把框架包与其依赖闭包内联进
`artifacts/framework/package/node_modules`，生成 `cordis.patch.yml` 的 `insert` 项，并以
`bundledDependencies` 随 tarball 发布。`npm publish` 必须从该目录直发（见
[PUBLISHING.md](PUBLISHING.md)）。

## 4. 运行模型

- **宿主**：框架以 dsh 插件形态挂载；`cordis.patch.yml` 只做 `insert`，不改 dsh 源码。
- **服务**：L1 驱动向 `ctx` 提供服务（HTTP 宿主、服务总线、资产、编辑器宿主、工具面）；
  配置与装配由 `service-host` / `service-broker` 负责。
- **呈现**：`portal-hud` / `portal-hud-host` / `chat-slot` / `window-kit` 决定屏幕布局；套件的 UI
  由套件自己提供，框架只给挂载点与可见性订阅器（`capyclaw-foundation/client/visibility.js`
  是唯一实现）。
- **会话与标签**：真源在宿主 `capyclaw-workbench/lib/tab-store.mjs`，规则见 AGENTS.md
  「顶栏会话标签规则」。
- **文件**：`capyclaw-file-center` 提供跨领域文件入口，不经领域路由。

## 5. 套件如何接进来（外仓）

套件经 npm 依赖挂到框架产物上，通过 Cordis 扩展点注册工作台/工具/技能。套件必须遵守的标准
（bridge 契约、工作台契约、表面生命周期、文档模型、套件互操作）文档已随源码迁到
`../capyclaw-app-suites/docs/`。框架侧承诺的 ABI 在
[spec/plugin-abi.md](spec/plugin-abi.md) 与 [reference/plugin-structure.md](reference/plugin-structure.md)。

改框架对外 API / 导出面时，跑 `npm run test:all` 与
`npm run verify:consumer -- --app-repo ../capyclaw-app-suites`（拼装产物与消费者 import 对账 +
消费者测试），详见 [reference/app-consumer-contract.md](reference/app-consumer-contract.md)。

## 6. 发布

唯一发布物 `@capyclaw/framework`：`npm run release:framework -- --publish --confirm`。
其余 `@capyclaw/*` 包不再发版（历史版本留在 registry，按需 deprecate）。

## 7. 历史

四套件同仓时代的完整架构记录（桥流水线、组合拼装、套件内部结构）已随套件迁到
`../capyclaw-app-suites/docs/ARCHITECTURE.md`；本仓 `docs/history/` 保留历史文档，不再更新。
