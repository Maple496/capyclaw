# @capyclaw/browser-bridge（私有工作区）

浏览器操控工作台套件的中台：Playwright 引擎、ref 快照交互、MCP 工具服务、
插件包构建与 skill 源。与 `layers/l3-suites/ppt` / `layers/l3-suites/canvas` 同构，构建产物在 `artifacts/plugin/`。
构建流程调用仓库级 `tooling/build/bridge-build.mjs`；本项目声明 Browser 配置，保留手写 host 与无编辑器的差异。

## 结构

```
browser/
├── src/
│   ├── mcp/
│   │   ├── engine.mjs              # Playwright 控制器（懒启动/探测链/ref 注册表/动作互斥/安全门控）
│   │   ├── contract.mjs            # 契约版本 1.0.0 / 包版本
│   │   ├── tools.mjs               # 工具 facade
│   │   ├── tools/kernel/           # define/registry/ports/output（I/O 端口注入）
│   │   ├── tools/capabilities/     # 8 个能力模块 → 17 个 browser_* 工具
│   │   └── shared/                 # 公共插件零拷贝转发（构建期 sync-shared 生成）
│   ├── server/                     # 手写服务端运行时：relay / routes / mcp / constants
│   └── skills/                     # 3 个技能源：browser / browser-api / browser-ops
├── build/
│   ├── build-plugin.mjs            # 构建 5 个包（workbench + 3 skill + suite）
│   └── lint-skills.mjs             # 技能 lint（frontmatter/工具名/技能名/契约对账）
├── test/                           # 33 项单测（engine 纯函数/契约/relay mock/host）
└── artifacts/                      # 构建产物（纯生成，勿手改）
    ├── contract/                   #   browser-contract.json
    └── plugin/
        ├── capyclaw-browser-workbench/     # 运行时（relay + 工作台 UI + demo）
        ├── capyclaw-browser-skill-browser/
        ├── capyclaw-browser-skill-api/
        ├── capyclaw-browser-skill-ops/
        └── capyclaw-browser-suite/         # 套件（dsh-suite.json / services.json / 生成 patch）
```

## 命令

```bash
npm run build:plugin      # 构建 5 个包
npm run check:plugin      # 构建产物漂移检查
npm run lint:skills       # 技能 lint
npm test                  # 33 项单测
npm run start:workbench   # 仅开发：起独立 relay（绑定地址见启动日志）
```

## 设计口径

- **snapshot + ref**：动作只引用快照里 `ref=eN` 的元素，不猜 CSS 选择器；
  ref 过期报 `STALE_SNAPSHOT`（可恢复错误，提示重新快照）。
- **嵌在宿主里**：`plugin.mjs` 只转出 `server/embedded-host.mjs`，它把桥与可视化工作台挂到
  `ctx.webServer` 的前缀下（缺省 `/capyclaw/browser`），17 个工具用 `ctx.tools.register`
  直接注册进 dsh——不监听端口、不拉 relay 子进程，生命周期随 dsh。
- **安全默认**：仅 http(s)、拒绝带凭据 URL、`browser_evaluate` 默认关闭、
  页面内容视为不可信数据（写进 MCP instructions 与技能）。
- **诚实边界**：不做反爬/风控绕过；快照只覆盖主框架；无浏览器时结构化报错。

## 地址

- 生产：`/capyclaw/browser/`（宿主前缀路由，同源相对路径）
- 工具：dsh 原生工具名 `browser_*`（17 个）
- 仅开发：`npm run start:workbench` → 自起独立 relay，绑定地址见启动日志，自带 `/mcp`

## 测试接入

- 单测：`layers/l3-suites/browser/test/*.test.mjs`（e2e L3 内也会跑）
- e2e：L1（套件 validate/compose/registry）、L3（relay + MCP + 真浏览器离线冒烟 +
  host 模板 + 15 skill 包）、L4（broker 消费 services.json）、L5（发布闸/zip/抽检）
