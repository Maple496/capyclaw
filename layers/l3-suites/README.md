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

## 当前项目（9 个，两条接入轨道）

### 轨道一：桥套件（统一流水线 runBridgeBuild）

| 项目 | 产物 | 说明 |
|---|---|---|
| [`ppt/`](ppt/README.md) | 10 个包 | PPTist 工作台：relay + 编辑器 + 32 个 `ppt_*` 工具 + skill + suite |
| [`canvas/`](canvas/README.md) | 6 个包 | Canvas 文档工作台：relay + 编辑器 + 22 个 `canvas_*` 工具 + 4 个 skill + suite |
| [`browser/`](browser/README.md) | 5 个包 | 浏览器操控工作台：Playwright 引擎 + 17 个 `browser_*` 工具 + 3 个 skill + suite |
| `wall/` | workbench + suite | 展示墙：主区空态选择器，零工具/零引擎/零文档模型，最精简工作台实例（纯消费方） |

四桥共用同一条流水线 `tooling/build/bridge-build.mjs` 与同一份项目清单 `tooling/build/bridges.mjs`；
差异只在各自 `build/build-plugin.mjs` 的配置对象里。workbench 入口 `plugin.mjs` 经
`createPlugin + rawPlugin`（raw@1，登记于基石准入闸），工具经 `registerWithDsh` 注册。

### 轨道二：新套件（手写宿主，源码即产物）

| 项目 | 产物 | 说明 |
|---|---|---|
| `capyclaw/` | workbench | CapyClaw 顶栏会话标签宿主：tab-store 唯一真源 + session-tabs 端点 + 工作区补登记 + 运行中会话纳入（2026-11-25 剥壳，子会话控制面已删除） |
| `rsp/` | workbench + skill | RSP/1 远程屏幕操控工作台：连接/观察/操控被控端设备 |
| `mail/` | workbench + skill | 邮件工作台：Himalaya CLI 引擎（复用用户自己的 IMAP/SMTP 配置）+ 三栏阅读/撰写 UI + 13 个 `mail_*` 工具 |

新套件不经 runBridgeBuild：`workbench/plugin.mjs`（raw@1 wrapper）+ `workbench/lib/host.mjs`
（手写宿主胶水，正向 suite-kit `./host` 脚手架收敛）+ `skill/`（skillProvider@1）。
能力经 toolHost 描述符注册，表面走 attachSurface。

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

**桥轨道**（带编辑器/工具/文档模型，走统一流水线）：
1. 建 `layers/l3-suites/<id>/{src,build,assets}`；
2. `build/build-plugin.mjs` 里写 `SKILL_PACKAGES` / `COPIES` / `kitInfra` / `required`，调 `runBridgeBuild`；
3. 在 `tooling/build/bridges.mjs` 的 `BRIDGES` 加一行；
4. `scripts/build-all.mjs`、e2e、registry 自动带上；仓根补 `build:<id>` / `check:<id>` 便捷脚本与 test:all。

**新套件轨道**（纯运行时宿主 + 技能，源码即产物）：
1. 建 `layers/l3-suites/<id>/{workbench,skill}`；
2. `workbench/plugin.mjs` 用 createPlugin+rawPlugin wrapper（参照 capyclaw/rsp），`lib/host.mjs` 消费 suite-kit 宿主脚手架；
3. `skill/` 用 createPlugin+skillProvider；dsh-suite.json 声明行 + 能力描述符；
4. 在 meta/foundation.allowlist.json 登记 raw@1（reason+until），仓根 test:all 加 workbench test。
