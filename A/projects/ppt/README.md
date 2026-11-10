# @capyclaw/ppt-bridge（Keynote/PPTist 工作台中间件）

PPT 工作台的构建工场：桥契约、studio 核心逻辑、MCP 工具服务的**单一真源**在
`src/`，经 `build/build-plugin.mjs` 组装出 10 个可发布 npm 包（`artifacts/plugin/`）。
构建流程由仓库级 `A/build/bridge-build.mjs` 统一实现，本文件只声明 PPT 的包表、
源拷贝、基建拼接与产物校验配置。本包是 private workspace 成员，不发布；发布产物全部走 `artifacts/plugin/` 子包。

## 快速开始

```bash
npm run build:plugin        # 组装 10 个插件包（32 个 MCP 工具）
npm run check:plugin        # 校验产物是否最新（漂移检查）
npm run lint:skills         # skill frontmatter / 工具名 / 路由对账
npm run suite:validate      # 用 @capyclaw/suite-kit 校验套件 manifest
npm run suite:compose       # 组合预览 → <repo>/A/artifacts/suites/ppt
npm run start:workbench     # 起开发 relay（端口由 OS 分配，日志里打印实际地址；生产挂在 dsh 的 /capyclaw/ppt，无端口）
```

根仓库 `npm run build` / `npm run check` 会并行覆盖 PPT、Canvas、Browser 三个 bridge；
各 bridge 共用 `A/build/bridge-build.mjs` 的流水线，差异由各自 `build/build-plugin.mjs` 声明。

### 改版本号（只走一条命令）

版本落在三处：`build/build-plugin.mjs` 的 `SUITE_VERSION`、`src/mcp/contract.mjs` 的
`PACKAGE_VERSION`、`package.json` 的 `version`。**不要手改**（2026-11-10 的教训：手改漏了
`package.json`，全仓 `single-source` 测试变红，另一个会话用 `git checkout` 修它，把同文件里
未提交的改动一起吃掉）。`build-plugin.mjs` 在构建前会断言三者一致，不一致直接失败并打印命令：

```bash
node scripts/release/bump.mjs @capyclaw/ppt-workbench --set 2.5.54 --write
npm run build:plugin && node ../../../build/assemble-suite.mjs
```

## 目录

```
src/
  core/                # 纯 deck 域：颜色/文本/版式/审计/快捷指令/ops（零 DOM 依赖）
  editor/              # 编辑器逻辑：装载/会话/传输/截图 + index.html（esbuild → editor/app.js）
  mcp/                 # MCP 工具服务：kernel + capabilities（能力 → registry 自动派生）
    shared/            #   基建快照（构建期生成，勿手改）
  server/              # 手写服务端运行时：relay / routes / store / mcp / runtime
  skills/              # 8 个 PPT 技能源（构建期分别拷入 8 个 skill 包）
  apps/                # 旧桌面 .works 壳源码（历史遗留，不再构建）
build/
  build-plugin.mjs     # src/* → artifacts/plugin 10 包；契约快照；composition.lock
  lint-skills.mjs      # skill 对账
assets/                # PPTist bundle（ppt-full-app.js；PPT_ASSET 环境变量可覆盖）
artifacts/             # 构建产物（纯生成，勿手改）
  contract/            #   工具契约快照（ppt-contract.json）+ op 契约
  plugin/
    capyclaw-ppt-workbench/   # 运行时包：relay + editor + 32 个 ppt_* MCP 工具
    capyclaw-ppt-skill-*/     # 8 个单 skill provider 包（路由/叙事/审美/工具/成稿/执行/审计/研究）
    capyclaw-ppt-suite/       # 组合包：dsh-suite.json + services.json + 生成的 cordis.patch.yml
```

独立 HTTP 技能服务 `@capyclaw/skills-service` 已按基建归位：`C/packages/capyclaw-skills-service/`。

## 承载形态（一种，基建决定）

workbench 是**宿主进程内的插件**：`plugin.mjs` 只转出 `server/embedded-host.mjs`，由它
把编辑器与桥挂到 `ctx.webServer` 的前缀下（默认 `/capyclaw/ppt`），把工具直接
`ctx.tools.register` 进宿主。**业务不选端口、不拉进程、不写 MCP 行**——端口与生命周期
都是基建的事，DSH 重启即随宿主一起起停。

| 形态 | 何时 | 说明 |
|---|---|---|
| embedded（生产） | 宿主给了 `ctx.webServer` | 不监听端口；编辑器 `http://127.0.0.1:<dshPort>/capyclaw/ppt/`，工具名 `ppt_*`，路由与插件同生命周期 |
| standalone（仅开发） | 直接跑 `npm run start:workbench` | `server/relay.mjs`（`--port` 缺省 0，OS 分配；日志打印实际地址），自带 `/mcp` + `/healthz`，用来离线调工具/编辑器 |

## 边界与约定

- **窗口与地址是基建能力，业务只声明**：workbench 在产物 `services.json` 里声明
  `window: { title, width, height, anchor }`（源在 `build/build-plugin.mjs` 顶层），
  只影响浮标里的标题/端点文案，**不参与窗口行为**。插件就绪时把「当前编辑地址」
  记进 `$DSH_HOME/portal-ledger.json`（`@capyclaw/portal` 的 `recordActivity`），DSH
  右下角的浮动图标（`@capyclaw/portal-hud`）显示地址与次数（99+ 封顶），**用户点条目**
  才在 dsh 界面里开一扇窗口（注册在整帧浮层 `shell.overlay`、`createPortal` 到
  `document.body`，方案同 `dsh-univer-office` 浮窗，坐标按视口算、不会被插槽容器拽到
  屏幕底部；最大化让出 `--dsh-frame-top-clearance`，不会盖住 dsh 自己的标题条）。
  系统宿主窗口只在显式调 `POST /__portal_hud__/open` 时用，按地址去重。
  `DSH_PORTAL=0` 可彻底关掉系统窗口。
- **op 按域实现**：`src/core/ops/<domain>.js` 一处注册；新增 op 必须同步
  `contract/ops.json` 与 `src/core/ops/index.js` 的 `OP_MODULES`。
- **MCP 能力一个模块一个关注点**：`src/mcp/tools/capabilities/*.mjs`；新增能力只在
  `capabilities/index.mjs` 加一行，registry 自动派生工具面/契约/instructions。
  能力之间禁止互相 import，只能依赖 `kernel` 端口、`domains` 辅助和 `core` 域。
- `@capyclaw/ppt-workbench` 的 version 必须与 `src/mcp/contract.mjs` 的
  `PACKAGE_VERSION` 一致（构建脚本强校验）。
- 8 个 skill 包的 version/files/publishConfig 由 `build-plugin.mjs` 生成，不要手改。
- 图片等二进制资源只进对象仓库（`objects/<sha256>`），deck 里只保存
  `/assets/<sha256>` 引用；导出 PPTX 时临时编码回 base64。

## 桥契约（v1 摘要）

```
GET   /api/desktop/works/ppt-bridge             → {seq,cmds,applied_seq,error,deck?,shot_req,shot}
POST  /api/desktop/works/ppt-bridge             {title?,cmds:[op…]} → seq
POST  /api/desktop/works/ppt-bridge/ack         {seq,applied,error}
POST  /api/desktop/works/ppt-bridge/state       {deck}
POST  /api/desktop/works/ppt-bridge/shot-request → {shot_req}
POST  /api/desktop/works/ppt-bridge/shot-result {req,data}
GET   /api/desktop/works/ppt-bridge/watch?seq=&shot=  （长轮询，变化即返）
```

op 全表见 `contract/ops.json`；MCP 工具清单见生成的 `contract/ppt-contract.json`。

## 运行时依赖（外部，不在本仓库）

- dsh 运行时（`@deepseek-ai/dsh`）：工作台行由套件 `dsh-suite.json` 声明、插件在宿主进程内
  挂 `ctx.webServer` 前缀并 `ctx.tools.register` 工具（不再需要 `dsh-mcp-client` 行）
- PPTist bundle 运行真源在桌面仓；本仓 `assets/ppt-full-app.js` 独立持有同源副本
