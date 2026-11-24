# dsh 插件工程

**本仓库只做两件事：构建 dsh 插件、生成打包产物。**

不改 dsh 源码。dsh 是 npm 依赖（`@deepseek-ai/dsh`），所有扩展都通过 Cordis 官方扩展点
（`cordis.patch.yml` 的 `insert`）注入；仓库内全部 patch 操作均为 `insert`，
没有 `update`/`remove`。

> 测试不在本仓库职责内。npm 发布也不在：由 dsh 内的 **`@capyclaw/publisher` 插件**
> （源在本仓 `B/official/capyclaw-publisher/`）执行，见 [docs/PUBLISHING.md](docs/PUBLISHING.md)。

> **强制规则：所有插件必须基于 `@capyclaw/foundation` 的接口开发。**
> 不接受跳过基石层、自行实现插件装配的插件。规则与执行闸见
> [docs/POLICY.md](docs/POLICY.md)，接口规范见 [docs/spec/plugin-abi.md](docs/spec/plugin-abi.md)。

---

## 仓库结构：按分发形态分三组

```
A/  套件类（需要完整流水线）        B/  独立类（解压即装）        C/  组件类（供 A 拼装 + 打包工具）
├── projects/  三个套件工程          ├── official/  独立插件        ├── packages/  公共组件
│   ppt / canvas / browser          ├── suites/    组合入口        ├── tools/     打包/校验/生成
├── build/     A 类流水线代码        └── dist/      本类 zip         └── dist/      本类 zip
├── artifacts/ 拼装中间产物
└── dist/      本类 zip
```

| 组 | 放什么 | 谁消费 |
|---|---|---|
| **A/** | 套件工程、构建/拼装代码（`A/build`）、产物（`A/dist`）与拼装中间产物（`A/artifacts`） | 终端用户装 `A/dist` 的套件 |
| **B/** | 可独立运行的插件（`B/official`）、私有组合入口（`B/suites`）与产物（`B/dist`） | 终端用户按需装 `B/dist` |
| **C/** | 公共组件（`C/packages`）、打包/校验/生成工具（`C/tools`）与产物（`C/dist`） | 被 A 类拼装、被三类打包共用 |
| **D/** | 公共基础组件：六个服务提供者（foundation / tool-host / service-host / asset-service / service-broker / editor-host）+ 聚合包 `@capyclaw/core`；自带 `index.json` 与 `dist/` | 所有 CapyClaw 功能插件的共同前提 |

`D/` 只装共用的基础组件，功能包留在 A/B 原地（只删掉 patch 里的公共行）。公共基建行只在 `@capyclaw/core` 里插一次，因此任一功能包都能单独卸载，不会再撞 `bundle-in-use`。代价是每个功能包都要求同一 profile 里启用 core（DSH 的 bundle manifest 没有依赖字段，无法自动带装）；`core` 的 zip 已把六个组件实体化，装一个包即基建齐备。D 自带 `D/index.json`，**不进**仓根 `index.json`，也不进整源包。

改组件或改 core 之后跑 `npm run d:sync`（同步 C/packages → D、重建 core、逐字节自检、出 zip、重建 D 索引）；提交前用 `npm run d:check`。三个 workbench 是**成员包**（`dsh.member: true`，不带 `cordis.patch.yml`），`mcp-*` 行只由各自 suite 声明——这样套件与 workbench 同装也不会互相锁死卸载。

跨类的东西留在仓根：`index.json`（源索引）、`dist/`（整源包、验证证据、运行时）、`scripts/`、`docs/`、`meta/capyclaw-registry.json`。

## 根目录各是什么

```
A/ B/ C/            源码三组（见上）
D/                  公共基础组件（六个组件 + 聚合包 core），自带 index.json 与 dist/
index.json          源索引：file 指向 A/dist/...、B/dist/...、C/dist/...（gitignored）
dist/               只放跨类产物：source/（整源包）、verification/、runtime/（gitignored）
docs/               文档（ARCHITECTURE / CONTRIBUTING / POLICY / guides / reference …），入口 docs/README.md
meta/               生成清单与准入表（registry / npm-table / foundation.allowlist），勿手改
scripts/            运维入口（bootstrap / build-all / e2e-all + checks|release|verify|…），见 scripts/README.md
node_modules/       workspace 依赖

README.md           本文件：流水线与仓库结构
LICENSE             MIT
package.json        根 workspace + 全部 npm 脚本
package-lock.json   依赖锁
.nvmrc              Node 版本（CI 读取）
.gitignore / .gitattributes

meta/capyclaw-registry.json      可发布插件清单（npm run gen-registry 生成）
meta/foundation.allowlist.json   基石层 raw@1 插件白名单（准入闸读取）
meta/npm-table.md                npm 包清单（npm run gen-npm-table 生成，README 内嵌同源）
```

临时目录（`.tmp-*`、`demo-*`、`out/`、`.deck-backup-*`）一律 gitignored，不要提交。

> 注意：`A/B/C 段` 是**构建阶段**的旧称（A 业务 → B 打包 → C 拼装 → D 二次打包），
> 与上面的 **A/B/C 目录分组**不是一回事；目录分组看的是「分发物谁消费」。
> 新增的 **D/ 目录**（公共基础组件）与那个「D 二次打包」阶段同名但无关，别混。

## 流水线

```
构建（build）            拼装（assemble）        打包（release）
A/projects/*/src    →   A/artifacts/suites/<bridge>/package  →  A|B|C/dist/*.zip
（唯一手写处）          （成员 + 依赖入包）        （每个 zip 独立可运行）
```

- **构建**：`npm run build` 读 `A/projects/<id>/src`，产出 `A/projects/<id>/artifacts/plugin`；
  产物目录里出现构建不产出的文件即失败（白名单闸）。
- **拼装**：`npm run assemble` 把 suite 的成员与依赖装进包内 `node_modules`，清单路径改写为
  `./node_modules/<包名>`——这样 suite 包才真正自包含。
- **打包**：`npm run release-all` 对 suite 一律从拼装产物打包，其它插件从源码打包；
  `npm run verify:standalone` 逐个解压验证（校验/加载/起服务）。
  产物按消费形态写进各组：`A/dist` 套件（成员已内嵌）、`B/dist` 独立插件（解压即装）、
  `C/dist` 组件（供 A 类流水线拼装，不直接安装）；源索引是仓库根的 `index.json`。

```bash
npm install                     # 建立 workspace 链接

npm run build                   # 构建三个 bridge 的插件包（→ A/projects/<id>/artifacts/plugin/）
npm run check                   # 构建漂移（含未登记文件） + 结构/导出/patch/输出位置与新鲜度/publisher 等价性
npm run validate-all            # 校验全部插件结构
npm run assemble                # 拼装 suite 包 → A/artifacts/suites/<bridge>/package/
npm run check:assemble          # 拼装产物是否落后于构建产物（CI 常态闸）

npm run release                 # 一键：build→lint→校验→assemble→zip→index→整源包→源校验→独立运行闸→registry
npm run release-all             # 只打包全部可发布插件 → A|B|C/dist/*.zip（套件从拼装产物打包）
npm run release-index           # 只重建 index.json
npm run release-source          # 只生成整源包 → dist/source/（默认保留最新 1 份）
npm run verify:standalone       # 打包运行闸：每个 zip 解压后可独立校验/加载/启动
npm run compose:suites          # 三个 suite 组合预览 → A/artifacts/suites/<bridge>/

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
npm run validate-plugin -- B/official/my-plugin
```

---

## 目录结构

一个项目一个文件夹，基建单独一个文件夹：

```
A/projects/     产品项目（每个项目自带 src / build / artifacts / assets）
  ppt/        PPTist 工作台：workbench + 8 个 skill + suite（10 个包）
  canvas/     Canvas 文档工作台：workbench + 4 个 skill + suite（6 个包）
  browser/    浏览器操控工作台：workbench + 3 个 skill + suite（5 个包）
  说明见 A/projects/README.md

A/build/        构建期基建（三项目共用，唯一实现）
  bridge-build.mjs       流水线：契约快照 / 共享快照 / 编辑器打包 / skill 包 / 组合锁
  bridges.mjs            项目清单（build-all、e2e、suite 对账都从这里取）
  supply.manifest.json   基建供应表（公共插件快照 + kit 拼接文件）
  sync-shared.mjs        公共插件快照生成
  lint-skills-core.mjs   技能 lint 公共核
  check-suite-drift.mjs  suite 元数据一致性闸

C/packages/     运行时基建
  ├─ 构建库（不加载进 dsh）
  │    @capyclaw/plugin-kit     插件 SDK：HTTP/MCP、校验、打包（pack/zip）、技能 provider
  │    @capyclaw/suite-kit      suite/domain 清单校验与组合（validate/compose/profile）
  └─ 基建级插件（发布产品）
       service-host / tool-host / asset-service / editor-host / service-broker
       skills-service    （独立技能服务，ppt-suite 依赖）
       （@capyclaw/*，均在 registry）
       document-workbench （workbench 的运行时依赖）

C/tools/        插件工具链
  plugin-generator   脚手架（create-plugin）
  plugin-validator   结构与规范校验
  plugin-release     zip / index / 整源包打包与发布闸

B/official/   独立插件（发布产品，解压即装）
  launchpad、launch-engine、plugin-sync、llm-tempkey、
  port-sidebar、scrapling、windows-control、ddr0-client、publisher（npm 发布器）
B/suites/     私有组合入口（launch-engine-suite，不发 npm）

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
清单与 `meta/capyclaw-registry.json` 一致（由 `npm run gen-registry` 生成，不要手改）。

**本仓没有发布命令。** 发布在 dsh 内由 `@capyclaw/publisher` 插件执行：
`publisher_preview({ root })` 预演 → `publisher_execute({ root, confirm: true })` 真发布。
一次性引导（插件自身首次上 npm）与细节见 [docs/PUBLISHING.md](docs/PUBLISHING.md)。

---

## npm 包

公开包全部在 [@capyclaw](https://www.npmjs.com/org/capyclaw) scope 下,源码即本仓库
(每个包的 `package.json` 声明 `repository.directory` 指向对应子目录):

<!-- npm-table-start(由 scripts/release/gen-npm-table.mjs 生成,勿手改) -->


### 构建库(C/packages/ · registry 外单独发布)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/document-workbench`](https://www.npmjs.com/package/@capyclaw/document-workbench) | 0.2.3 | 通用文档工作台框架：版本化文档会话、命令注册、桥路由、浏览器编辑器客户端与截图协 |
| [`@capyclaw/host-shell`](https://www.npmjs.com/package/@capyclaw/host-shell) | 0.1.3 | DSH 宿主壳标准件：零登录 auth-proxy、安全启动 start-saf |
| [`@capyclaw/plugin-kit`](https://www.npmjs.com/package/@capyclaw/plugin-kit) | 0.2.7 | DSH 插件基础设施标准件：HTTP/MCP、单实例锁、参数校验、技能 prov |
| [`@capyclaw/portal`](https://www.npmjs.com/package/@capyclaw/portal) | 0.1.12 | DSH 基础设施标准件：服务就绪后把它的页面弹成置顶小窗（Edge/Chromi |
| [`@capyclaw/skills-service`](https://www.npmjs.com/package/@capyclaw/skills-service) | 0.2.2 | 可选 standalone 技能 HTTP 聚合服务：按套件清单 provide |
| [`@capyclaw/suite-kit`](https://www.npmjs.com/package/@capyclaw/suite-kit) | 0.2.0 | DSH suite/domain 标准件（双重身份：构建期库 + 运行时库，暂不 |

### 基建插件(C/packages/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/asset-service`](https://www.npmjs.com/package/@capyclaw/asset-service) | 0.1.5 | DSH 公共资产插件：sha256 对象仓库、/assets 路由、base64 |
| [`@capyclaw/editor-host`](https://www.npmjs.com/package/@capyclaw/editor-host) | 0.1.6 | DSH 公共编辑器宿主插件：静态托管、租约仲裁、心跳与连接状态，向插件提供 ct |
| [`@capyclaw/foundation`](https://www.npmjs.com/package/@capyclaw/foundation) | 0.1.10 | dsh 插件基石层：接口 ABI、插件加载器与内核服务 ctx.os |
| [`@capyclaw/gateway`](https://www.npmjs.com/package/@capyclaw/gateway) | 0.1.1 | 统一入口网关：把本会话产出的静态产物与工作台，挂到 DSH 自带 Web 服务的 |
| [`@capyclaw/service-broker`](https://www.npmjs.com/package/@capyclaw/service-broker) | 0.2.26 | DSH 服务中间件（唯一进程内插件）：按清单/结构化命令把各服务作为独立进程拉起 |
| [`@capyclaw/service-host`](https://www.npmjs.com/package/@capyclaw/service-host) | 0.1.6 | DSH 公共服务宿主插件：统一 HTTP 路由、健康检查、指标、单实例锁、端口复 |
| [`@capyclaw/tool-host`](https://www.npmjs.com/package/@capyclaw/tool-host) | 0.3.1 | DSH 公共工具面插件：能力 DSL、工具注册表、参数校验、契约报告、MCP 协 |
| [`@capyclaw/window-kit`](https://www.npmjs.com/package/@capyclaw/window-kit) | 0.1.0 | 窗口几何与 dsh DOM 探针的唯一底座：fitRect 夹算式、frameL |
| [`@capyclaw/work-store`](https://www.npmjs.com/package/@capyclaw/work-store) | 0.3.1 | DSH 通用作品持久化底座：SQLite(node:sqlite) 作品目录 + |

### 工具链(C/tools/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/plugin-generator`](https://www.npmjs.com/package/@capyclaw/plugin-generator) | 1.0.1 | DSH 插件脚手架生成器：快速创建符合规范的插件骨架 |
| [`@capyclaw/plugin-validator`](https://www.npmjs.com/package/@capyclaw/plugin-validator) | 1.0.1 | DSH 插件强制验证工具：检查目录结构、依赖规范、代码质量 |

### 官方插件(B/official/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/caption-map`](https://www.npmjs.com/package/@capyclaw/caption-map) | 0.3.1 | 区域映射 + 侧栏宽度固定 + 聊天窗停靠：把侧栏底部入口行与面板列表映射到 W |
| [`@capyclaw/caption-map-macos`](https://www.npmjs.com/package/@capyclaw/caption-map-macos) | 0.1.3 | macOS 版区域映射 + 侧栏宽度锁定（可选） + 聊天窗停靠：把侧栏底部入口 |
| [`@capyclaw/capyclaw`](https://www.npmjs.com/package/@capyclaw/capyclaw) | 0.2.0 | Portable DSH environment setup and profi |
| [`@capyclaw/chat-dock`](https://www.npmjs.com/package/@capyclaw/chat-dock) | 0.2.1 | 会话副窗：把 dsh 自己的会话面板钉成输入框正上方那扇停泊窗 |
| [`@capyclaw/ddr0-account`](https://www.npmjs.com/package/@capyclaw/ddr0-account) | 0.1.2 | 把「账号与余额」接到 ddr0.com：用 ddr0 账号登录，显示 point |
| [`@capyclaw/ddr0-client`](https://www.npmjs.com/package/@capyclaw/ddr0-client) | 1.0.5 | ddr0.com 客户端 - 在 DSH 中直接登录和浏览 ddr0 内容 by |
| [`@capyclaw/launch-engine`](https://www.npmjs.com/package/@capyclaw/launch-engine) | 0.1.3 | 按需激活引擎（组合根）：按 capability 注册表把「要求」解析成有序激活 |
| [`@capyclaw/launchpad`](https://www.npmjs.com/package/@capyclaw/launchpad) | 1.1.4 | 启动清单管理器 / 启动器：DSL 描述启动模式，管理界面点击启动、编辑、校验， |
| [`@capyclaw/llm-tempkey`](https://www.npmjs.com/package/@capyclaw/llm-tempkey) | 1.0.5 | DDH 千帆临时 Key 分发客户端：校验主站登录态 → 签发临时 LLM Ke |
| [`@capyclaw/my-works`](https://www.npmjs.com/package/@capyclaw/my-works) | 0.1.2 | 我的作品：DSH 侧边栏里的作品库 |
| [`@capyclaw/offline-ddr0`](https://www.npmjs.com/package/@capyclaw/offline-ddr0) | 1.9.0 | 真离线版 ddr0 + 作品/会话统一持久化地基：接口快照与作品代码打包在插件内 |
| [`@capyclaw/plugin-drop`](https://www.npmjs.com/package/@capyclaw/plugin-drop) | 0.1.2 | 把插件压缩包拖到插件页直接安装：自动解包、校验 package.json 与补丁 |
| [`@capyclaw/plugin-sync`](https://www.npmjs.com/package/@capyclaw/plugin-sync) | 0.1.3 | 把运行中的 dsh 插件集合与外部清单对齐：报告差异、按清单启用/停用 bund |
| [`@capyclaw/port-sidebar`](https://www.npmjs.com/package/@capyclaw/port-sidebar) | 1.0.6 | 在 DSH 右侧边栏稳定展示一个本机端口页面：每个会话的侧边栏都确保存在指向该端 |
| [`@capyclaw/portal-hud`](https://www.npmjs.com/package/@capyclaw/portal-hud) | 0.4.1 | DSH 主区舞台：把工作台 / 会话产物铺满主区那扇窗，会话跟着钉成副窗（副窗那 |
| [`@capyclaw/publisher`](https://www.npmjs.com/package/@capyclaw/publisher) | 0.1.5 | npm 发布器：插件页里把打包好的插件包拖进来就能发布或更新到 npm，发布后可 |
| [`@capyclaw/scrapling`](https://www.npmjs.com/package/@capyclaw/scrapling) | 1.1.7 | Scrapling 网页抓取集成：HTTP 抓取 + 纯 Node CSS 选择 |
| [`@capyclaw/session-keeper`](https://www.npmjs.com/package/@capyclaw/session-keeper) | 0.6.0 | Session keep-alive, heartbeat and tab-ad |
| [`@capyclaw/session-tabs`](https://www.npmjs.com/package/@capyclaw/session-tabs) | 0.9.0 | Thin browser-style session tab bar mount |
| [`@capyclaw/skin-aurora`](https://www.npmjs.com/package/@capyclaw/skin-aurora) | 0.1.3 | 极光皮肤：给 DSH Web 界面换上深空青紫极光配色与半透明星云底色，可在设置 |
| [`@capyclaw/skin-clean`](https://www.npmjs.com/package/@capyclaw/skin-clean) | 0.2.1 | CapyClaw 品牌皮肤：侧边栏与欢迎页使用水豚 logo，侧边栏字标 Cap |
| [`@capyclaw/windows-control`](https://www.npmjs.com/package/@capyclaw/windows-control) | 0.1.2 | Windows 桌面控制：托管 windows-mcp（UIA 树 / 截图 / |

### PPT 桥(A/projects/ppt/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/ppt-editor`](https://www.npmjs.com/package/@capyclaw/ppt-editor) | 1.1.0 | PPT 工作台浏览器界面：PPTist 运行时资产 + 编辑器客户端（可选安装 |
| [`@capyclaw/ppt-skill-api`](https://www.npmjs.com/package/@capyclaw/ppt-skill-api) | 2.3.4 | PPT skill：PPTist 工具契约、稿件语法、容量、检查审计口径、错误处 |
| [`@capyclaw/ppt-skill-proposal`](https://www.npmjs.com/package/@capyclaw/ppt-skill-proposal) | 2.4.0 | PPT skill：叙事（SCQA/金字塔/一页一观点）+ 设计基线（单一强调色 |
| [`@capyclaw/ppt-suite`](https://www.npmjs.com/package/@capyclaw/ppt-suite) | 2.5.70 | PPT 工作台套件：workbench + 2 个独立 skill 包 + 文档 |
| [`@capyclaw/ppt-workbench`](https://www.npmjs.com/package/@capyclaw/ppt-workbench) | 2.5.70 | PPT 工作台运行时（headless 可用）：32 个 ppt_* MCP 工 |

### Canvas 桥(A/projects/canvas/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/canvas-skill-api`](https://www.npmjs.com/package/@capyclaw/canvas-skill-api) | 0.3.3 | Canvas skill：canvas_* 工具契约、参数、命令白名单、撤销与页 |
| [`@capyclaw/canvas-skill-authoring`](https://www.npmjs.com/package/@capyclaw/canvas-skill-authoring) | 0.3.3 | Canvas skill：结构设计 → 块级写作 → 一次成稿 → 精修 |
| [`@capyclaw/canvas-skill-canvas`](https://www.npmjs.com/package/@capyclaw/canvas-skill-canvas) | 0.3.3 | Canvas skill：Canvas 总入口：按意图路由到成稿、执行、API  |
| [`@capyclaw/canvas-skill-editing`](https://www.npmjs.com/package/@capyclaw/canvas-skill-editing) | 0.3.3 | Canvas skill：指哪打哪的修改执行器：每步落盘、不审美、不审计、不回头 |
| [`@capyclaw/canvas-suite`](https://www.npmjs.com/package/@capyclaw/canvas-suite) | 0.3.42 | Canvas 宿主内嵌工作台（编辑器挂 dsh 的 /capyclaw/canv |
| [`@capyclaw/canvas-workbench`](https://www.npmjs.com/package/@capyclaw/canvas-workbench) | 0.2.22 | Canvas 文档工作台运行时：22 个 canvas_* MCP 工具（块级写 |

### Browser 桥(A/projects/browser/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/browser-skill-api`](https://www.npmjs.com/package/@capyclaw/browser-skill-api) | 0.2.4 | Browser skill：browser_* 工具契约、ref 快照语义、登录 |
| [`@capyclaw/browser-skill-browser`](https://www.npmjs.com/package/@capyclaw/browser-skill-browser) | 0.2.4 | Browser skill：浏览器操控总入口：按意图路由到实操、API 手册技能 |
| [`@capyclaw/browser-skill-ops`](https://www.npmjs.com/package/@capyclaw/browser-skill-ops) | 0.2.4 | Browser skill：快照→ref→动作→验证的互联网任务工作流 |
| [`@capyclaw/browser-suite`](https://www.npmjs.com/package/@capyclaw/browser-suite) | 0.2.38 | 浏览器操控宿主内嵌工作台（挂在 dsh 的 /capyclaw/browser， |
| [`@capyclaw/browser-workbench`](https://www.npmjs.com/package/@capyclaw/browser-workbench) | 0.1.20 | 浏览器操控工作台运行时：18 个 browser_* MCP 工具（导航/快照/ |

### Wall 桥(A/projects/wall/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/wall-suite`](https://www.npmjs.com/package/@capyclaw/wall-suite) | 0.1.0 | 主区空态选择器（挂在 dsh 的 /capyclaw/wall，路由与端口由基建 |
| [`@capyclaw/wall-workbench`](https://www.npmjs.com/package/@capyclaw/wall-workbench) | 0.1.0 | 展示墙工作台运行时：主区空态选择器（列出已注册工作台类型，点选显式认领会话模式） |

### CapyClaw 子会话工作台(A/projects/capyclaw/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/capyclaw-workbench`](https://www.npmjs.com/package/@capyclaw/capyclaw-workbench) | 0.1.0 | CapyClaw 子会话工作台运行时：7 个 capyclaw_* 工具（创建/ |
<!-- npm-table-end -->

---

## 更多文档

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 架构与依赖方向
- [docs/PUBLISHING.md](docs/PUBLISHING.md) — 发布流程
- [docs/PLUGIN_DISTRIBUTION.md](docs/PLUGIN_DISTRIBUTION.md) — 插件分发
- [docs/guides/](docs/guides/) — 插件开发指南
- [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) — 贡献指南
