# @capyclaw/canvas-suite（Canvas 文档工作台套件）

一键安装的入口包。包含 Canvas 编辑器运行时、4 个独立 skill 包与文档工作台框架，套件负责锁定兼容版本。

公共基建（`os` / `toolHost` / `serviceHost` / `assets` / `serviceBroker` / `editorHost`）**不随本套件声明行**，
由 `@capyclaw/core` 统一提供；两个包需装在同一 profile 并同时启用。

```text
capyclaw-canvas-suite
├─ @capyclaw/service-host        公共基建：HTTP 宿主/健康/指标/锁/复用（行由 @capyclaw/core 声明）
├─ @capyclaw/tool-host           公共基建：能力 DSL/注册表/契约/MCP（行由 @capyclaw/core 声明）
├─ @capyclaw/asset-service       公共基建：sha256 对象资产/`/assets`（行由 @capyclaw/core 声明）
├─ @capyclaw/editor-host         公共基建：编辑器托管/租约/心跳（行由 @capyclaw/core 声明）
├─ @capyclaw/document-workbench  文档框架库：会话/命令/桥路由/编辑器客户端（非 row）
├─ @capyclaw/canvas-workbench    运行时：relay + editor + 22 个 canvas_* MCP 工具
├─ @capyclaw/canvas-skill-canvas     路由
├─ @capyclaw/canvas-skill-api        工具手册
├─ @capyclaw/canvas-skill-authoring  成稿
└─ @capyclaw/canvas-skill-editing    纯执行
```

安装后这些公共插件作为独立 row 出现在 profile 中，但行由 `@capyclaw/core` 声明：本套件
`dsh-suite.json` 只在 `base` 里引用它们，`rows` 只有 workbench 与 4 个 skill 包，不复制行。
`capyclaw-canvas-workbench`
优先通过 `ctx.serviceHost` / `ctx.toolHost` / `ctx.assets` / `ctx.editorHost`
使用它们，独立运行时再回退到 `server/shared/`（零拷贝转发，实现仍在 npm 依赖里）。

工作台是**宿主进程内插件**：编辑器路由挂 `ctx.webServer` 前缀，工具直接 `ctx.tools.register`，
因此 `services.json` 里没有 `canvas-workbench` 行，也不需要固定端口。
Canvas 的文档状态由 `server/store/*` + `@capyclaw/document-workbench` 直接落盘，
不依赖 `ctx.state`（state-service 已于 2026-11-15 退役）。

组合层是标准件 `@capyclaw/suite-kit` 的实例：

- `dsh-suite.json` 是唯一真源（packages / rows / checks / 端口 / 能力）；
- `cordis.patch.yml` 由 manifest 生成，不手写；
- 安装、组合、doctor 都用同一套 CLI。

## 安装

```bash
# 本地开发（在 layers/l3-suites/canvas 下执行）：
npm run build:plugin && npm run suite:validate

# 消费侧（dsh 环境）：
# 经 registry 或 zip 源安装本套件，一键获得上述全部包
```
