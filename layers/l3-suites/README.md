# layers/l3-suites/ — 产品项目

一个项目一个文件夹。每个项目目录内部结构一致，互不放对方的代码：

```
layers/l3-suites/<项目>/
  src/          项目自己的代码（手写，构建输入）
    server/     手写服务端运行时（构建时拷进 workbench 包）
    mcp/        MCP 工具、capabilities、契约
    core/       领域逻辑
    editor/     编辑器前端逻辑 + index.html
    skills/     SKILL.md 技能源
  build/        项目自己的构建期代码（只声明差异：包表、拷贝表、基建子集、sanity 清单）
  artifacts/    构建产物（纯生成，勿手改）
    contract/   契约快照
    plugin/     可安装 npm 包源（workbench + skill-* + suite）
  assets/       项目自己的运行时资产（PPTist / Canvas 内核 bundle）
  test/         项目测试（可选）
```

共享构建流水线在仓根 `tooling/build/`，公共插件与 kit 在 `layers/`——项目目录里不放基建。
命令行入口统一走仓根 `npm run build` / `npm run build:<项目>`；单项目也可
`cd layers/l3-suites/<项目> && npm run build:plugin`。

## 当前项目（9 个 app：4 个 bridge + 5 个 direct；另有 2 个非套件目录，见下）

### 轨道一：桥套件（kind: bridge，统一流水线 runBridgeBuild）

| 项目 | 产物 | 说明 |
|---|---|---|
| [`ppt/`](ppt/README.md) | 5 个包 | PPTist 工作台：relay + 编辑器 + 32 个 `ppt_*` 工具 + 2 个 skill + suite |
| [`canvas/`](canvas/README.md) | 6 个包 | Canvas 文档工作台：relay + 编辑器 + 22 个 `canvas_*` 工具 + 4 个 skill + suite |
| [`browser/`](browser/README.md) | 5 个包 | 浏览器操控工作台：Playwright 引擎 + 18 个 `browser_*` 工具 + 3 个 skill + suite |
| `wall/` | workbench + suite | 展示墙：主区空态选择器，零工具/零引擎/零文档模型，最精简工作台实例（纯消费方） |

四桥共用同一条流水线 `tooling/build/bridge-build.mjs` 与同一份项目清单 `tooling/build/bridges.mjs`
（从各 app 的 `capyclaw.app.json` 派生）；差异只在各自 `build/build-plugin.mjs` 的配置对象里。
workbench 入口 `plugin.mjs` 是 workbench@1 标准接口，由 `bridge-build.mjs` 的 `renderWorkbenchEntry` 生成：
`createPlugin({ requires: ['os.workbench@^1'], implements: [workbench({ id, mountPath, domain, title, suite, controlMode, setup })] })`。
`workbenchAbi: 'workbench'` 在 build-plugin.mjs 里必填，`controlMode` 只在入口显式声明一处
（文档类 `interface`，浏览器类写 `{ mode: 'workbench', controlMode: 'browser' }`）；工具面、描述符、
自检、表面握手由内核适配器装配，应用只提供 `setup`。

### 轨道二：直连套件（kind: direct，源码即产物）

| 项目 | 产物 | 说明 |
|---|---|---|
| `capyclaw/` | workbench + file-center | CapyClaw 顶栏会话标签宿主：tab-store 唯一真源 + session-tabs 端点 + 工作区补登记 + 运行中会话纳入（2026-11-25 剥壳，子会话控制面已删除） |
| `rsp/` | workbench + skill | RSP/1 远程屏幕操控工作台：连接/观察/操控被控端设备 |
| `mail/` | workbench + skill | 邮件工作台：Himalaya CLI 引擎（复用用户自己的 IMAP/SMTP 配置）+ 三栏阅读/撰写 UI + 12 个 `mail_*` 工具 |
| `unkernel/` | workbench + skill | Linux 沙箱工作台（aarch64 Alpine 用户态，一块终端） |
| `demo/` | workbench + skill | 演示工作台：`app-scaffold.mjs` 生成的样例 app（纯本地文本统计） |

直连套件不经 runBridgeBuild：`workbench/plugin.mjs` 是 workbench@1 入口
（`createPlugin({ requires: ['os.workbench@^1'], implements: [workbench({ …, controlMode, setup })] })`），
`workbench/lib/host.mjs` 的 `setup` 用 suite-kit `./host` 的 `setupSuiteWorkbenchHost(..., { bindSessionMode: true })`
收敛公共宿主胶水（参照 `rsp/workbench/plugin.mjs`、`rsp/workbench/lib/host.mjs`），
外加 `skill/`（skillProvider@1）。能力经 toolHost 描述符注册；描述符面与表面握手
（`embed.js` / `visibility.js` / `api/surface`）均由内核 `workbench@1` 适配器装配
（`layers/l0-foundation/capyclaw-foundation/lib/adapters/workbench.mjs`），app 自己不再挂这三条路由。
例外：`capyclaw/` 的宿主走 `ownServer`（`requires: ['os.web@^1.0.0', 'os.sessions@^1.0.0']`），不是 workbench@1。

### 非套件目录（布局清理决策记录）

- `ink/`：**未准入本地原型**（不在 git 索引，visibility 自动排除，闸/registry/build 均跳过）。
  有 src/editor + src/server（旧 MCP 壳）+ tests，但无 package.json/无构建入口。发布形态是
  `archive/official/capyclaw-ink-capture`。为避免销毁未跟踪源码不做物理删除，在此登记正式排除；
  若复活按轨道一/二打包，否则保持现状。
- `rsp-agent-win/`：**被控端代理插件**（@local/rsp-agent-win，dsh.bundle.patch，自听 8765，零运行时依赖）。
  语义上属 `layers/l4-shell/`（独立插件，非套件项目）；物理迁移**暂缓**——
  `docs/reports/rsp-capture-fix-plan.md` 记录另一会话正在并发编辑其 index.js/lib/capture.mjs 等，
  现在迁移会冲突/丢数据。闸已覆盖（登记豁免按包名；check-no-new-ports 有路径豁免 :71/:73）。
  待并发会话结束后移 layers/l4-shell。

## 新增项目

规范全文见 [`docs/APP-STANDARD.md`](../../docs/APP-STANDARD.md) §5（接入步骤、`setup` 返回契约、
工具语义表、一致性测试）；下面只列要点，细则不在本文重复。

**桥轨道**（带编辑器/工具/文档模型，走统一流水线）：
1. 建 `layers/l3-suites/<id>/{src,build,assets}`，并放一份 `capyclaw.app.json`
   （`kind: "bridge"`，必填 `title` / `surface` / `suite`）——声明即注册，不需要改共享清单；
2. `build/build-plugin.mjs` 里写 `SKILL_PACKAGES`（有 skill 包时）/ `COPIES` / `kitInfra` / `required`，调 `runBridgeBuild`；
   - `workbenchAbi: 'workbench'` 必填（浏览器类工作台写 `{ mode: 'workbench', controlMode: 'browser' }`）；
   - `host.layout`：带文档内核/编辑器的写 `'document'`（缺省，需 `journalFile`），只起 relay 的写 `'service'`；
   - 工具语义表外置为 `build/tool-semantics.mjs`，经 `host.toolSemantics` 交给模板渲染；
3. `npm run build:<id>` 生成清单；`tooling/build/bridges.mjs` 的 `BRIDGES` 从 `APPS` 派生，
   `scripts/build-all.mjs`、e2e、registry 自动带上；仓根补 `build:<id>` / `check:<id>` / `assemble:<id>` 便捷脚本与 test:all；
4. 跑 `npm run check:apps`（App 标准闸）与 `npm run check:conformance`（七面自检），再 `npm run assemble:<id>`。

**直连套件轨道**（纯运行时宿主 + 技能，源码即产物，`kind: direct`）：
1. 用脚手架生成骨架：`node tooling/build/app-scaffold.mjs --id <id> --title "<名称>" --tool-prefix <id>_ --skill <技能名>`
   （生成 `capyclaw.app.json`、`dsh-suite.json`、workbench@1 入口、`lib/host.mjs`、路由卡、可见性接线与契约测试）；
2. 按 `docs/APP-STANDARD.md` §5 接线与自检：补 ROUTING / SKILL.md 文案与自己的工具，
   `suite:validate` → app 自带测试 → `npm run check:apps` → `npm run assemble -- --app <id>` →
   `node tooling/build/check-workbench-conformance.mjs <id>`；把 workbench 测试加进仓根 `test:all`。
   不需要再登记 raw@1（`meta/foundation.allowlist.json` 的 raw 段为空，app 表面没有 raw 豁免）。
