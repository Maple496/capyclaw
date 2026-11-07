# dsh 插件工程

**本仓库只做两件事：构建 dsh 插件、生成打包产物。**

不改 dsh 源码。dsh 是 npm 依赖（`@deepseek-ai/dsh`），所有扩展都通过 Cordis 官方扩展点
（`cordis.patch.yml` 的 `insert`）注入；仓库内全部 patch 操作均为 `insert`，
没有 `update`/`remove`。

> 测试不在本仓库职责内。npm 发布也不在：由 dsh 内的 **`@capyclaw/publisher` 插件**
> （源在本仓 `extensions/official/capyclaw-publisher/`）执行，见 [docs/PUBLISHING.md](docs/PUBLISHING.md)。

> **强制规则：所有插件必须基于 `@capyclaw/foundation` 的接口开发。**
> 不接受跳过基石层、自行实现插件装配的插件。规则与执行闸见
> [docs/POLICY.md](docs/POLICY.md)，接口规范见 [docs/spec/plugin-abi.md](docs/spec/plugin-abi.md)。

---

## 流水线

```
A 业务代码            B 打包                C 拼装                 D 二次打包
projects/*/src  →  artifacts/plugin/*  →  dist/suites/*/package  →  dist/plugins/*.zip
（唯一手写处）      （产物零手写）        （成员+依赖入包）         （每个 zip 独立可运行）

发布：dsh 内 @capyclaw/publisher 插件（publisher_preview 预演 → publisher_execute 真发布）
```

- **A**：`projects/<id>/src/` 只有业务实现；包外壳（package.json / plugin.mjs /
  cordis.patch.yml / dsh-suite.json / services.json）全部由 B 段的流水线生成。
- **B**：`npm run build` 产出可安装包源；产物目录里出现构建不产出的文件即失败（白名单闸）。
- **C**：`npm run assemble` 把 suite 的成员与依赖装进包内 `node_modules`，清单路径改写为
  `./node_modules/<包名>`——这样 suite 包才真正自包含。
- **D**：`npm run release-all` 对 suite 一律从拼装产物打包；`npm run verify:standalone`
  逐个解压验证（校验/加载/起服务），保证「每个被二次打包的安装包都能独立运行」。

```bash
npm install                     # 建立 workspace 链接

npm run build                   # A→B：构建三个 bridge 的插件包（→ 各自 artifacts/plugin/）
npm run check                   # 构建漂移（含未登记文件） + 结构/导出/patch/输出位置与新鲜度/publisher 等价性
npm run validate-all            # 校验全部插件结构
npm run assemble                # B→C：拼装 suite 包 → dist/suites/<bridge>/package/
npm run check:assemble          # 拼装产物是否落后于 B 段产物（CI 常态闸）

npm run release                 # 一键：build→lint→校验→assemble→zip→index→整源包→源校验→独立运行闸→registry
npm run release-all             # 只打包全部可发布插件 → dist/plugins/*.zip（suite 从拼装产物打包）
npm run release-index           # 只重建 dist/index.json
npm run release-source          # 只生成整源包 → dist/source/（默认保留最新 3 份）
npm run verify:standalone       # D 段运行闸：每个 zip 解压后可独立校验/加载/启动
npm run compose:suites          # 三个 suite 组合预览 → dist/suites/<bridge>/

npm run check-registry          # registry 一致性检查
npm run clean                   # dist 回收计划（dry-run）；clean:apply 执行
```

交付闸（每阶段保留完整日志与 JSON 结果）：

```bash
npm run verify:delivery                      # 构建/准入 + Host/内核测试 + L1–L5 + 独立运行闸（每个 zip 解压可用）
npm run verify:delivery -- --with-install    # 当前源码 tarball 安装及模块导入，非宿主激活
npm run verify:delivery -- --with-install --with-browser --with-dsh
# 最后一条追加 L6 及隔离真实 dsh 激活/工具执行/进程与端口回收
```

foundation/Host 改动需跑真实 dsh 层，CLI 可通过 `DSH_CLI` 指定；不可用时不能冒充已验证。
证据在 `dist/verification/`。`--with-dsh` 验证真实服务契约，不等同完整桌面/Web UI 或 LLM 体验测试。
L4 会重映射占用端口，不再要求停止用户常驻服务。

新建插件：

```bash
npm run create-plugin -- --name my-plugin
npm run validate-plugin -- extensions/official/my-plugin
```

---

## 目录结构

一个项目一个文件夹，基建单独一个文件夹：

```
projects/     产品项目（每个项目自带 src / build / artifacts / assets）
  ppt/        PPTist 工作台：workbench + 8 个 skill + suite（10 个包）
  canvas/     Canvas 文档工作台：workbench + 4 个 skill + suite（6 个包）
  browser/    浏览器操控工作台：workbench + 3 个 skill + suite（5 个包）
  说明见 projects/README.md

build/        构建期基建（三项目共用，唯一实现）
  bridge-build.mjs       流水线：契约快照 / 共享快照 / 编辑器打包 / skill 包 / 组合锁
  bridges.mjs            项目清单（build-all、e2e、suite 对账都从这里取）
  supply.manifest.json   基建供应表（公共插件快照 + kit 拼接文件）
  sync-shared.mjs        公共插件快照生成
  lint-skills-core.mjs   技能 lint 公共核
  check-suite-drift.mjs  suite 元数据一致性闸

packages/     运行时基建
  ├─ 构建库（不加载进 dsh）
  │    @capyclaw/plugin-kit     插件 SDK：HTTP/MCP、校验、打包（pack/zip）、技能 provider
  │    @capyclaw/suite-kit      suite/domain 清单校验与组合（validate/compose/profile）
  └─ 基建级插件（发布产品）
       service-host / tool-host / asset-service / editor-host / service-broker
       skills-service    （独立技能服务，ppt-suite 依赖）
       （@capyclaw/*，均在 registry）
       state-service      （shared 源供给方，随工作台包构建内联）
       document-workbench （workbench 的运行时依赖）

tools/        插件工具链
  plugin-generator   脚手架（create-plugin）
  plugin-validator   结构与规范校验
  plugin-release     zip / index / 整源包打包与发布闸

extensions/   官方扩展（发布产品）
  official/     launchpad、launch-engine、plugin-sync、llm-tempkey、
                port-sidebar、scrapling、ddr0-client、publisher（npm 发布器）

scripts/      仓库运维入口（build-all、校验、registry 生成、发布、e2e）
docs/         工程文档（guides / reference）
```

---

## 插件长什么样

```js
// lib/index.mjs
export const name = 'my-plugin'
export const inject = ['skills']            // 声明依赖的服务

export function apply(ctx, config) {
  const skills = ctx.skills                 // 读取一次，热路径用局部变量
  ctx.provide('myService')                  // Cordis v4：必须先 provide 再赋值
  ctx.myService = { /* ... */ }

  ctx.on('dispose', () => { /* 清理 */ })
}
```

```yaml
# cordis.patch.yml：把插件行插入 Cordis 配置树
- insert:
    - id: my-plugin
      name: my-plugin
```

---

## 发布

发布对象由 `discoverPlugins()` + 支撑库清单收敛（`scripts/lib/publish-set.mjs`），
清单与 `capyclaw-registry.json` 一致（由 `npm run gen-registry` 生成，不要手改）。

**本仓没有发布命令。** 发布在 dsh 内由 `@capyclaw/publisher` 插件执行：
`publisher_preview({ root })` 预演 → `publisher_execute({ root, confirm: true })` 真发布。
一次性引导（插件自身首次上 npm）与细节见 [docs/PUBLISHING.md](docs/PUBLISHING.md)。

---

## npm 包

公开包全部在 [@capyclaw](https://www.npmjs.com/org/capyclaw) scope 下,源码即本仓库
(每个包的 `package.json` 声明 `repository.directory` 指向对应子目录):

<!-- npm-table-start(由 scripts/gen-npm-table.mjs 生成,勿手改) -->


### 构建库(packages/ · registry 外单独发布)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/document-workbench`](https://www.npmjs.com/package/@capyclaw/document-workbench) | 0.2.0 | 通用文档工作台框架：版本化文档会话、命令注册、桥路由、浏览器编辑器客户端与截图协 |
| [`@capyclaw/host-shell`](https://www.npmjs.com/package/@capyclaw/host-shell) | 0.1.0 | DSH 宿主壳标准件：零登录 auth-proxy、安全启动 start-saf |
| [`@capyclaw/plugin-kit`](https://www.npmjs.com/package/@capyclaw/plugin-kit) | 0.2.2 | DSH 插件基础设施标准件：HTTP/MCP、单实例锁、参数校验、技能 prov |
| [`@capyclaw/skills-service`](https://www.npmjs.com/package/@capyclaw/skills-service) | 0.2.0 | DSH 独立技能服务：聚合 @capyclaw/ppt-skill-* 的 SK |

### 基建插件(packages/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/asset-service`](https://www.npmjs.com/package/@capyclaw/asset-service) | 0.1.2 | DSH 公共资产插件：sha256 对象仓库、/assets 路由、base64 |
| [`@capyclaw/editor-host`](https://www.npmjs.com/package/@capyclaw/editor-host) | 0.1.2 | DSH 公共编辑器宿主插件：静态托管、租约仲裁、心跳与连接状态，向插件提供 ct |
| [`@capyclaw/foundation`](https://www.npmjs.com/package/@capyclaw/foundation) | 0.1.4 | dsh 插件基石层：接口 ABI、插件加载器与内核服务 ctx.os |
| [`@capyclaw/service-broker`](https://www.npmjs.com/package/@capyclaw/service-broker) | 0.2.4 | DSH 服务中间件（唯一进程内插件）：按清单/结构化命令把各服务作为独立进程拉起 |
| [`@capyclaw/service-host`](https://www.npmjs.com/package/@capyclaw/service-host) | 0.1.2 | DSH 公共服务宿主插件：统一 HTTP 路由、健康检查、指标、单实例锁、端口复 |
| [`@capyclaw/tool-host`](https://www.npmjs.com/package/@capyclaw/tool-host) | 0.1.2 | DSH 公共工具面插件：能力 DSL、工具注册表、参数校验、契约报告、MCP 协 |

### 工具链(tools/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/plugin-generator`](https://www.npmjs.com/package/@capyclaw/plugin-generator) | 1.0.0 | DSH 插件脚手架生成器：快速创建符合规范的插件骨架 |
| [`@capyclaw/plugin-validator`](https://www.npmjs.com/package/@capyclaw/plugin-validator) | 1.0.0 | DSH 插件强制验证工具：检查目录结构、依赖规范、代码质量 |

### 官方扩展(extensions/official/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/ddr0-client`](https://www.npmjs.com/package/@capyclaw/ddr0-client) | 1.0.2 | ddr0.com 客户端 - 在 DSH 中直接登录和浏览 ddr0 内容 by |
| [`@capyclaw/launch-engine`](https://www.npmjs.com/package/@capyclaw/launch-engine) | 0.1.1 | 按需激活引擎（组合根）：按 capability 注册表把「要求」解析成有序激活 |
| [`@capyclaw/launchpad`](https://www.npmjs.com/package/@capyclaw/launchpad) | 1.1.2 | 启动清单管理器 / 启动器：DSL 描述启动模式，管理界面点击启动、编辑、校验， |
| [`@capyclaw/llm-tempkey`](https://www.npmjs.com/package/@capyclaw/llm-tempkey) | 1.0.2 | DDH 千帆临时 Key 分发客户端：校验主站登录态 → 签发临时 LLM Ke |
| [`@capyclaw/plugin-sync`](https://www.npmjs.com/package/@capyclaw/plugin-sync) | 0.1.1 | 把运行中的 dsh 插件集合与外部清单对齐：报告差异、按清单启用/停用 bund |
| [`@capyclaw/port-sidebar`](https://www.npmjs.com/package/@capyclaw/port-sidebar) | 1.0.3 | 在 DSH 右侧边栏稳定展示一个本机端口页面：每个会话的侧边栏都确保存在指向该端 |
| [`@capyclaw/publisher`](https://www.npmjs.com/package/@capyclaw/publisher) | 0.1.0 | npm 发布执行器：在 dsh 内以原生工具完成 capyclaw 插件工程的发 |
| [`@capyclaw/scrapling`](https://www.npmjs.com/package/@capyclaw/scrapling) | 1.1.5 | Scrapling 网页抓取集成：HTTP 抓取 + 纯 Node CSS 选择 |
| [`@capyclaw/windows-control`](https://www.npmjs.com/package/@capyclaw/windows-control) | 0.1.0 | Windows 桌面控制：托管 windows-mcp（UIA 树 / 截图 / |

### PPT 桥(projects/ppt/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/ppt-skill-api`](https://www.npmjs.com/package/@capyclaw/ppt-skill-api) | 2.3.0 | PPT skill：PPTist 工具契约、参数、状态、撤销 |
| [`@capyclaw/ppt-skill-authoring`](https://www.npmjs.com/package/@capyclaw/ppt-skill-authoring) | 2.3.0 | PPT skill：deck_brief → clean 简洁版式成稿 |
| [`@capyclaw/ppt-skill-design`](https://www.npmjs.com/package/@capyclaw/ppt-skill-design) | 2.3.0 | PPT skill：design token、版式、反 AI slop |
| [`@capyclaw/ppt-skill-editing`](https://www.npmjs.com/package/@capyclaw/ppt-skill-editing) | 2.3.0 | PPT skill：指哪打哪的修改执行器：每步落盘、不审美、不审计、不回头验证 |
| [`@capyclaw/ppt-skill-narrative`](https://www.npmjs.com/package/@capyclaw/ppt-skill-narrative) | 2.3.0 | PPT skill：SCQA、金字塔、一页一观点、deck_brief |
| [`@capyclaw/ppt-skill-ppt`](https://www.npmjs.com/package/@capyclaw/ppt-skill-ppt) | 2.3.0 | PPT skill：PPT 总入口：按意图路由到执行、成稿、审美、审计、研究技能 |
| [`@capyclaw/ppt-skill-research`](https://www.npmjs.com/package/@capyclaw/ppt-skill-research) | 2.3.0 | PPT skill：外部资料、数据、配图研究，产出分析卡 |
| [`@capyclaw/ppt-skill-visual-check`](https://www.npmjs.com/package/@capyclaw/ppt-skill-visual-check) | 2.3.0 | PPT skill：只读审计与按需截图，报告 pass/blocking |
| [`@capyclaw/ppt-suite`](https://www.npmjs.com/package/@capyclaw/ppt-suite) | 2.5.0 | PPT 工作台套件：workbench + 8 个独立 skill 包 + 4  |
| [`@capyclaw/ppt-workbench`](https://www.npmjs.com/package/@capyclaw/ppt-workbench) | 2.4.5 | PPT 工作台运行时：27 个 ppt_* MCP 工具（导入/导出 PPTX  |

### Canvas 桥(projects/canvas/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/canvas-skill-api`](https://www.npmjs.com/package/@capyclaw/canvas-skill-api) | 0.3.0 | Canvas skill：canvas_* 工具契约、参数、命令白名单、撤销与页 |
| [`@capyclaw/canvas-skill-authoring`](https://www.npmjs.com/package/@capyclaw/canvas-skill-authoring) | 0.3.0 | Canvas skill：结构设计 → 块级写作 → 一次成稿 → 精修 |
| [`@capyclaw/canvas-skill-canvas`](https://www.npmjs.com/package/@capyclaw/canvas-skill-canvas) | 0.3.0 | Canvas skill：Canvas 总入口：按意图路由到成稿、执行、API  |
| [`@capyclaw/canvas-skill-editing`](https://www.npmjs.com/package/@capyclaw/canvas-skill-editing) | 0.3.0 | Canvas skill：指哪打哪的修改执行器：每步落盘、不审美、不审计、不回头 |
| [`@capyclaw/canvas-suite`](https://www.npmjs.com/package/@capyclaw/canvas-suite) | 0.3.0 | Canvas 编辑器运行时（独立端口服务，编辑器权威桥）+ 4 个独立 skil |
| [`@capyclaw/canvas-workbench`](https://www.npmjs.com/package/@capyclaw/canvas-workbench) | 0.2.0 | Canvas 文档工作台运行时：22 个 canvas_* MCP 工具（块级写 |

### Browser 桥(projects/browser/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/browser-skill-api`](https://www.npmjs.com/package/@capyclaw/browser-skill-api) | 0.2.0 | Browser skill：browser_* 工具契约、ref 快照语义、登录 |
| [`@capyclaw/browser-skill-browser`](https://www.npmjs.com/package/@capyclaw/browser-skill-browser) | 0.2.0 | Browser skill：浏览器操控总入口：按意图路由到实操、API 手册技能 |
| [`@capyclaw/browser-skill-ops`](https://www.npmjs.com/package/@capyclaw/browser-skill-ops) | 0.2.0 | Browser skill：快照→ref→动作→验证的互联网任务工作流 |
| [`@capyclaw/browser-suite`](https://www.npmjs.com/package/@capyclaw/browser-suite) | 0.2.0 | 浏览器操控运行时（独立端口服务，Playwright 引擎、有头可见、登录态持久 |
| [`@capyclaw/browser-workbench`](https://www.npmjs.com/package/@capyclaw/browser-workbench) | 0.1.0 | 浏览器操控工作台运行时：15 个 browser_* MCP 工具（导航/ref |
<!-- npm-table-end -->

---

## 更多文档

- [ARCHITECTURE.md](ARCHITECTURE.md) — 架构与依赖方向
- [docs/PUBLISHING.md](docs/PUBLISHING.md) — 发布流程
- [docs/PLUGIN_DISTRIBUTION.md](docs/PLUGIN_DISTRIBUTION.md) — 插件分发
- [docs/guides/](docs/guides/) — 插件开发指南
- [CONTRIBUTING.md](CONTRIBUTING.md) — 贡献指南
