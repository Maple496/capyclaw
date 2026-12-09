# @capyclaw/ppt-suite（PPT 工作台套件）

一键安装的入口包。包含 PPT 运行时、实时编辑器、2 个 skill 包与文档工作台框架，套件负责锁定兼容版本。

公共基建（`os` / `toolHost` / `serviceHost` / `assets` / `serviceBroker` / `editorHost`）**不随本套件声明行**，
由 `@capyclaw/core` 统一提供；两个包需装在同一 profile 并同时启用。

```text
@capyclaw/ppt-suite
├─ @capyclaw/service-host    公共基建：HTTP 宿主/健康/指标/锁/复用（行由 @capyclaw/core 声明）
├─ @capyclaw/tool-host       公共基建：能力 DSL/注册表/契约/MCP（行由 @capyclaw/core 声明）
├─ @capyclaw/asset-service   公共基建：sha256 对象资产/`/assets`（行由 @capyclaw/core 声明）
├─ @capyclaw/editor-host     公共基建：编辑器托管/租约/心跳（行由 @capyclaw/core 声明）
├─ @capyclaw/document-workbench 文档框架库：会话/命令/桥路由/编辑器客户端（非 row）
├─ @capyclaw/ppt-workbench   运行时：relay + 存储 + 32 个 ppt_* MCP 工具（headless 可用）
├─ @capyclaw/ppt-editor      实时编辑器静态资产（role: ui，无 cordis 行；运行时启动时解析挂载）
├─ @capyclaw/ppt-skill-api          工具手册（稿件语法/契约/容量/检查审计）
└─ @capyclaw/ppt-skill-proposal     方案架构（叙事 + 设计 + 证据分析卡）
```

安装后这些公共插件作为独立 row 出现在 profile 中，但行由 `@capyclaw/core` 声明：本套件
`dsh-suite.json` 只在 `base` 里引用它们，`rows` 只有 workbench 与 skill 包，不复制行。
`capyclaw-ppt-workbench` 优先通过
`ctx.serviceHost` / `ctx.toolHost` / `ctx.assets` / `ctx.editorHost`
使用它们，独立运行时再回退到 `server/shared/`（零拷贝转发，实现仍在 npm 依赖里）。

PPT 的 journal/checkpoint 由 `server/store/*` + `@capyclaw/document-workbench` 直接落盘，
不依赖 `ctx.state`（state-service 已于 2026-11-15 退役）。

组合层是标准件 `layers/l2-libraries/capyclaw-suite-kit` 的第一个实例：

- `dsh-suite.json` 是唯一真源（packages / rows / checks / 端口 / 能力）；
- `cordis.patch.yml` 由 manifest 生成，不手写；
- 安装、组合、doctor 都用同一套 CLI，后续别的组合可以复用。

## 安装

```bash
# 本地开发：先构建出套件产物
npm run build                     # 在仓库根目录
# 产物在 layers/l3-suites/ppt/artifacts/plugin/capyclaw-ppt-suite

# 安装到 profile（dsh 自带的插件安装）
dsh plugin --profile <profile> install layers/l3-suites/ppt/artifacts/plugin/capyclaw-ppt-suite
```

安装后：

- 原生工具组 `ppt_*` 出现；
- 工作台挂在 dsh 自己的 HTTP 端口下（默认前缀 `/capyclaw/ppt`），**不占用独立端口**；
- 打开该前缀即为实时编辑器（`@capyclaw/ppt-editor` 成员提供静态资产，运行时自动解析挂载）；
- 会话 skill 目录出现 2 个 PPT skill（`pptist-api` / `pptmaster-proposal`）。

运行时与编辑器是**两个成员包、两条版本节奏**：`@capyclaw/ppt-workbench` 可以
headless 独跑（批量改稿/导出，无界面）；`@capyclaw/ppt-editor` 是 UI 线，独立
semver，只在与运行时**契约 major 一致**时才被挂载（不查包版本相等；契约不配套
宁可不挂）。兼容判定走 suite 清单的 capability 区间（editor
`requires.capabilities['ppt.runtime']`），界面改版不拖着运行时发版。

## 标准件命令

```bash
# 在仓库根目录
npm --prefix layers/l3-suites/ppt run suite:validate
npm --prefix layers/l3-suites/ppt run suite:compose
node layers/l2-libraries/capyclaw-suite-kit/bin/dsh-suite.mjs doctor --profile web
```

`doctor` 会检查 `ppt-health` 和 `ppt-contract`（`contractVersion` major=2），并检查组合后 row id 是否重复。

## 不要重复装

套件已经包含 workbench、editor 和 2 个 skill 包的成员声明。再单独安装 `capyclaw-ppt-workbench`、`capyclaw-ppt-editor` 或任一 `capyclaw-ppt-skill-*` 会产生重复的 `ppt-workbench-host` / `ppt-skill-*` 行（editor 无行，但契约 major 混装会触发降级）。二选一：

- 普通用户：只装 `@capyclaw/ppt-suite`；
- 开发者：单独装 `capyclaw-ppt-workbench`（headless）/ `capyclaw-ppt-editor` / 某个 `capyclaw-ppt-skill-*`，方便分别调试；workbench 与 editor 包版本各自独立，只须契约 major 配套。

## 版本策略

PPT 包组版本同步从 `2.2.0` 起步；公共基建（service-host / tool-host / asset-service / editor-host）由 `@capyclaw/core` 统一提供与升版，本套件不再各自锁版本。版本规则：

- Workbench 工具契约不兼容变化 → contract major +1，workbench 与 2 个 skill 包 major 同步；editor 只须契约快照 major 跟上（包版本独立）；
- editor 包是 UI 线，独立 semver：版本源是构建配置 `editorPackage.version`（`node scripts/release/bump.mjs @capyclaw/ppt-editor --set X --write` 单独升），不派生自 workbench；
- 单个 skill 只改文案/流程 → 该 `capyclaw-ppt-skill-*` 单独升 minor/patch；
- 公共插件升级 → 在 D 段升版 `@capyclaw/core`（`node mirror/scripts/sync.mjs`），套件无需跟版；
- 本地开发直接装构建产物（上面的 `dsh plugin install`），发布到 npm 时依赖按各自版本正常安装。

## 验证

```bash
# 在仓库根目录
npm run build
node --test layers/l3-suites/ppt/test/*.test.mjs
```
