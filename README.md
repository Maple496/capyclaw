# dsh 插件工程

[![ci](https://github.com/Maple496/capyclaw/actions/workflows/ci.yml/badge.svg)](https://github.com/Maple496/capyclaw/actions/workflows/ci.yml)

**本仓库只做两件事：构建 dsh 插件、生成打包产物。**

不改 dsh 源码。dsh 是 npm 依赖（`@deepseek-ai/dsh`），所有扩展都通过 Cordis 官方扩展点
（`cordis.patch.yml` 的 `insert`）注入；仓库内全部 patch 操作均为 `insert`，
没有 `update`/`remove`。

> npm 发布不在本仓库：由 dsh 内的 **`@capyclaw/version-sync` 插件**
> （`versionsync_publish`，源在独立仓 `capyclaw-plugins/capyclaw-version-sync`）执行，见
> [docs/PUBLISHING.md](docs/PUBLISHING.md)。旧的 `@capyclaw/publisher` 已于 2026-11-30 退役，
> 源码归档在 `archive/official/capyclaw-publisher/`。

> **强制规则：所有插件必须基于 `@capyclaw/foundation` 的接口开发。**
> 不接受跳过基石层、自行实现插件装配的插件；唯一例外是 `meta/foundation.allowlist.json`
> 里**显式登记、带 `until` + `reason`** 的 `grandfathered` 插件（当前仅环境自举 `capyclaw`，
> 它必须在 foundation 缺席或损坏时仍能激活）。规则与执行闸见
> [docs/POLICY.md](docs/POLICY.md)，接口规范见 [docs/spec/plugin-abi.md](docs/spec/plugin-abi.md)。

---

## 仓库结构：按层级（layers）分组

> 2026-12-02 起，源码不再用 A/B/C/D 字母目录，而是**按运行时层级**放：
> 见 [docs/repo-layout.md](docs/repo-layout.md)。字母 `A/B/C/D 段` 只保留为
> **构建阶段**术语（A 业务 → B 打包 → C 拼装 → D 二次打包），与目录无关。

```
layers/l0-foundation/   基石层：foundation（ABI/内核）、plugin-kit
layers/l1-drivers/      驱动层：service-host / tool-host / asset-service / editor-host / service-broker / gateway
layers/l2-libraries/    库层：suite-kit / document-workbench / host-shell / window-kit
layers/l3-suites/       套件层：ppt / canvas / browser / wall / mail / rsp / unkernel / capyclaw / demo …
layers/l4-shell/        外壳层：portal-hud / portal-hud-host / session-keeper / session-tabs / caption-map / chat-slot / skin-clean / plugin-drop / delegation-channel / capyclaw

tooling/build/          唯一构建与拼装实现（bridge-build / assemble-app / app-scaffold / base 登记）
tooling/tools/          打包 / 校验 / 生成工具（plugin-release、plugin-generator、check 脚本库）
tooling/scripts/        运维脚本与旧产物检查脚本
mirror/                 公共基础组件成品（六组件 + 聚合包 @capyclaw/core），自带 index.json 与 dist/
artifacts/              分发产物：dist（套件 zip）、publish（独立插件 zip）、publish-c（组件 zip）、
                        suites（拼装中间产物）、verify / snapshots
dist/                   只放跨类产物：source/（整源包）、verification/、runtime/
archive/                归档（旧 B 段套件/项目、退役插件）
docs/ meta/ scripts/    文档、生成清单与准入表、运维入口（scripts/README.md）
```

| 层 | 放什么 | 谁消费 |
|---|---|---|
| **layers/** | 五层源码（L0 基石 → L4 外壳，依赖单向向下） | 全部构建流水线 |
| **tooling/** | 构建/拼装/打包/校验工具，唯一实现 | `npm run build` / `assemble` / `release` / `check` |
| **mirror/** | 六个基础组件成品 + `@capyclaw/core` 聚合包；自带 `index.json` 与 `dist/` | 所有 CapyClaw 功能插件的共同前提 |
| **artifacts/** | 分发产物与拼装中间产物（gitignored） | 终端用户装 `artifacts/dist`（套件）或 `artifacts/publish`（独立插件） |

`mirror/` 只装共用的基础组件，功能包留在 `layers/` 原地（只删掉 patch 里的公共行）。公共基建行只在 `@capyclaw/core` 里插一次，因此任一功能包都能单独卸载，不会再撞 `bundle-in-use`。代价是每个功能包都要求同一 profile 里启用 core（DSH 的 bundle manifest 没有依赖字段，无法自动带装）；`core` 的 zip 已把六个组件实体化，装一个包即基建齐备。`mirror/index.json` **不进**仓根 `index.json`，也不进整源包。

改组件或改 core 之后跑 `npm run d:sync`（同步 `layers/` → `mirror/`、重建 core、逐字节自检、出 zip、重建 mirror 索引）；提交前用 `npm run d:check`。workbench 是**成员包**（`dsh.member: true`，不带 `cordis.patch.yml`），`mcp-*` 行只由各自 suite 声明——这样套件与 workbench 同装也不会互相锁死卸载。

跨层的东西留在仓根：`index.json`（源索引）、`dist/`（整源包、验证证据、运行时）、`scripts/`、`docs/`、`meta/capyclaw-registry.json`。

## 根目录各是什么

```
layers/             五层源码（l0-foundation / l1-drivers / l2-libraries / l3-suites / l4-shell）
tooling/            构建、打包、校验、生成工具（build / tools / scripts / templates）
mirror/             公共基础组件成品（六组件 + 聚合包 core），自带 index.json 与 dist/
artifacts/          分发产物与拼装中间产物：dist / publish / publish-c / suites / verify / snapshots（gitignored）
archive/            归档：旧 B 段套件与项目、退役插件
research/           第三方研究快照（只读，不参与构建/发布；来源与许可证见 research/README.md）
index.json          源索引：file 指向 artifacts/dist/...、artifacts/publish/...、artifacts/publish-c/...（gitignored）
dist/               只放跨类产物：source/（整源包）、verification/、runtime/（gitignored）
docs/               文档（ARCHITECTURE / POLICY / guides / reference …），入口 docs/README.md，仓库布局见 docs/repo-layout.md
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
meta/foundation.allowlist.json   基石层准入表：raw 逃生舱（当前为空）/ drivers 驱动层 / grandfathered 登记豁免（npm run check:foundation 读取）
meta/npm-table.md                npm 包清单（npm run gen-npm-table 生成，README 内嵌同源）
```

临时目录（`.tmp-*`、`demo-*`、`out/`、`.deck-backup-*`）一律 gitignored，不要提交。

> 注意：`A/B/C/D 段` 是**构建阶段**术语（A 业务 → B 打包 → C 拼装 → D 二次打包）；
> 源码目录按**运行时层级**（`layers/l0..l4`）组织，两者不是一回事，见
> [docs/repo-layout.md](docs/repo-layout.md)。

## 流水线

```
构建（build）            拼装（assemble）        打包（release）
layers/l3-suites/*/src    →   artifacts/suites/<bridge>/package  →  artifacts/{dist,publish,publish-c}/*.zip
（唯一手写处）          （成员 + 依赖入包）        （每个 zip 独立可运行）
```

- **构建**：`npm run build` 读 `layers/l3-suites/<id>/src`，产出 `layers/l3-suites/<id>/artifacts/plugin`；
  产物目录里出现构建不产出的文件即失败（白名单闸）。
- **拼装**：`npm run assemble` 把 suite 的成员与依赖装进包内 `node_modules`，清单路径改写为
  `./node_modules/<包名>`——这样 suite 包才真正自包含。
- **打包**：`npm run release-all` 对 suite 一律从拼装产物打包，其它插件从源码打包；
  `npm run verify:standalone` 逐个解压验证（校验/加载/起服务）。
  产物按消费形态写进各组：`artifacts/dist` 套件（成员已内嵌）、`artifacts/publish` 独立插件（解压即装）、
  `artifacts/publish-c` 组件（供套件流水线拼装，不直接安装）；源索引是仓库根的 `index.json`。

```bash
npm ci                          # 按 package-lock.json 安装（node 版本见 .nvmrc、npm 版本见 packageManager；
                                # 新增/变更依赖时才用 npm install，并提交锁文件）

npm run build                   # 构建四个 bridge（ppt/canvas/browser/wall）的插件包（→ layers/l3-suites/<id>/artifacts/plugin/）
npm run check:repro             # 可复现闸：工具链钉死（.nvmrc/packageManager/lockfile）+ 两次干净构建产物指纹一致（CI 另在三套 OS 上对拍）
npm run check                   # 构建漂移（含未登记文件） + 结构/导出/patch/输出位置与新鲜度/registry 一致性
npm run validate-all            # 校验全部插件结构
npm run assemble                # 拼装全部 app → artifacts/suites/<app>/package/（标准见 docs/APP-STANDARD.md）
npm run check:assemble          # 拼装产物是否落后于源码（CI 常态闸）
npm run check:locks             # 组合锁闸：composition.lock.json 与拼装产物逐个成员一致
npm run check:apps              # App 标准闸：身份/单一职责/能力闭包/面唯一/版本/导入内聚

npm run release                 # 一键：build→lint→校验→assemble→zip→index→整源包→源校验→独立运行闸→registry
npm run release-all             # 只打包全部可发布插件 → artifacts/{dist,publish,publish-c}/*.zip（套件从拼装产物打包）
npm run release-index           # 只重建 index.json
npm run release-source          # 只生成整源包 → dist/source/（默认保留最新 1 份）
npm run verify:standalone       # 打包运行闸：每个 zip 解压后可独立校验/加载/启动
npm run compose:suites          # 三个 suite 组合预览 → artifacts/suites/<bridge>/（ppt/canvas/browser；wall 没有 suite 组合）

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
npm run create-plugin -- --name dsh-my-plugin --out ./my-plugins --yes
npm run validate-plugin -- ./my-plugins/dsh-my-plugin/plugin/dsh-my-plugin
```

---

## 目录结构

一个项目一个文件夹，基建单独一个文件夹：

```
layers/l3-suites/     产品项目（每个项目自带 src / build / artifacts / assets）
  ppt/        PPTist 工作台（bridge）：workbench + editor + 2 个 skill + suite（5 个包）
  canvas/     Canvas 文档工作台（bridge）：workbench + 4 个 skill + suite（6 个包）
  browser/    浏览器操控工作台（bridge）：workbench + 3 个 skill + suite（5 个包）
  wall/       展示墙（bridge）：workbench + suite（2 个包，零工具）
  capyclaw/   CapyClaw 顶栏会话标签宿主 + 文件中心（direct）：workbench + file-center
  rsp/        RSP/1 远程屏幕操控工作台（direct）：workbench + skill
  mail/       邮件工作台（direct）：workbench + skill
  unkernel/   Linux 沙箱工作台（direct）：workbench + skill
  demo/       演示工作台（direct，脚手架样例）：workbench + skill
  说明见 layers/l3-suites/README.md；新增 app 见 docs/APP-STANDARD.md §5 与 tooling/build/app-scaffold.mjs

tooling/build/        构建期基建（四个 bridge 项目共用，唯一实现）
  bridge-build.mjs            流水线：契约快照 / 共享快照 / 编辑器打包 / skill 包 / 组合锁
  apps.mjs                    App 注册表：扫描各 app 目录的 capyclaw.app.json，派生 APPS
  bridges.mjs                 桥套件视图：从 APPS 里取 kind=bridge 的项目（build-all、e2e、suite 对账都从这里取）
  lib/app-shape.mjs           App 形状读取器：闸与脚手架共用的只读口径（清单占用 / 表面入口 / workbench 字面量核对）
  app-scaffold.mjs            App 脚手架：一步生成接入即合规的 direct app 骨架
  check-app-standard.mjs      App 标准闸（npm run check:apps）：身份 / 单一职责 / 能力闭包 / 面唯一 / 版本等十条规则
  lib/workbench-probe.mjs     真实内核挂载探针：把真实插件入口挂进 foundation 内核逐面自检（闸与测试共用）
  check-workbench-conformance.mjs   工作台一致性闸（npm run check:conformance）：七面自检
  supply.manifest.json        基建供应表（公共插件快照 + kit 拼接文件）
  sync-shared.mjs        公共插件快照生成
  lint-skills-core.mjs   技能 lint 公共核
  check-suite-drift.mjs  suite 元数据一致性闸

layers/     运行时基建（五层，依赖单向向下；只列各层实际存在的包）
  l0-foundation/   基石层：@capyclaw/foundation（ABI/内核）、@capyclaw/plugin-kit（插件 SDK：HTTP/MCP、校验、打包、技能 provider）
  l1-drivers/      驱动层：service-host / tool-host / asset-service / editor-host / service-broker / gateway
  l2-libraries/    库层：suite-kit（suite/domain 清单校验与组合）、document-workbench（workbench 的运行时依赖）、host-shell、portal、window-kit
  l3-suites/       套件层：上方目录表里的各 app（另有被控端代理 rsp-agent-win，见 layers/l3-suites/README.md）
  l4-shell/        外壳层：独立插件，见下方

tooling/tools/        插件工具链
  plugin-generator   脚手架（create-plugin）
  plugin-validator   结构与规范校验
  plugin-release     zip / index / 整源包打包与发布闸

layers/l4-shell/   独立插件（发布产品，解压即装）
  plugin-drop、portal-hud、portal-hud-host、chat-slot、caption-map、session-keeper、session-tabs、
  skin-clean、delegation-channel、capyclaw；archive/ 保源码的退役件
archive/b-suites/     私有组合入口（当前无在册套件；archive/ 存已归档组合）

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

**本仓没有发布命令。** 发布在 dsh 内由 `@capyclaw/version-sync` 插件执行：
`versionsync_scan` 预演 → `versionsync_publish({ confirm: true })` 真发布（工具读的是当前
dsh profile 里链接的包，也就是本仓目录，没有 `root` 参数）。
一次性引导（插件自身首次上 npm）与细节见 [docs/PUBLISHING.md](docs/PUBLISHING.md)。

---

## npm 包

公开包全部在 [@capyclaw](https://www.npmjs.com/org/capyclaw) scope 下,源码即本仓库
(每个包的 `package.json` 声明 `repository.directory` 指向对应子目录):

<!-- npm-table-start(由 scripts/release/gen-npm-table.mjs 生成,勿手改) -->


### 构建库(layers/ · registry 外单独发布)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/document-workbench`](https://www.npmjs.com/package/@capyclaw/document-workbench) | 0.2.9 | 通用文档工作台框架：版本化文档会话、命令注册、桥路由、浏览器编辑器客户端与截图协 |
| [`@capyclaw/host-shell`](https://www.npmjs.com/package/@capyclaw/host-shell) | 0.1.8 | DSH 宿主壳标准件：零登录 auth-proxy、安全启动 start-saf |
| [`@capyclaw/plugin-kit`](https://www.npmjs.com/package/@capyclaw/plugin-kit) | 0.2.15 | DSH 插件基础设施标准件：HTTP/MCP、单实例锁、参数校验、技能 prov |
| [`@capyclaw/portal`](https://www.npmjs.com/package/@capyclaw/portal) | 0.1.17 | DSH 基础设施标准件：服务就绪后把它的页面弹成置顶小窗（Edge/Chromi |
| [`@capyclaw/suite-kit`](https://www.npmjs.com/package/@capyclaw/suite-kit) | 0.2.14 | DSH suite/domain 标准件（双重身份：构建期库 + 运行时库，暂不 |

### 基建插件(layers/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/asset-service`](https://www.npmjs.com/package/@capyclaw/asset-service) | 0.1.11 | DSH 公共资产插件：sha256 对象仓库、/assets 路由、base64 |
| [`@capyclaw/browser-skill-api`](https://www.npmjs.com/package/@capyclaw/browser-skill-api) | 0.2.10 | Browser skill：browser_* 工具契约、ref 快照语义、登录 |
| [`@capyclaw/browser-skill-browser`](https://www.npmjs.com/package/@capyclaw/browser-skill-browser) | 0.2.10 | Browser skill：浏览器操控总入口：按意图路由到实操、API 手册技能 |
| [`@capyclaw/browser-skill-ops`](https://www.npmjs.com/package/@capyclaw/browser-skill-ops) | 0.2.10 | Browser skill：快照→ref→动作→验证的互联网任务工作流 |
| [`@capyclaw/browser-suite`](https://www.npmjs.com/package/@capyclaw/browser-suite) | 0.2.51 | 浏览器操控宿主内嵌工作台（挂在 dsh 的 /capyclaw/browser， |
| [`@capyclaw/browser-workbench`](https://www.npmjs.com/package/@capyclaw/browser-workbench) | 0.1.28 | 浏览器操控工作台运行时：18 个 browser_* MCP 工具（导航/快照/ |
| [`@capyclaw/canvas-skill-api`](https://www.npmjs.com/package/@capyclaw/canvas-skill-api) | 0.3.9 | Canvas skill：canvas_* 工具契约、参数、命令白名单、撤销与页 |
| [`@capyclaw/canvas-skill-authoring`](https://www.npmjs.com/package/@capyclaw/canvas-skill-authoring) | 0.3.9 | Canvas skill：结构设计 → 块级写作 → 一次成稿 → 精修 |
| [`@capyclaw/canvas-skill-canvas`](https://www.npmjs.com/package/@capyclaw/canvas-skill-canvas) | 0.3.9 | Canvas skill：Canvas 总入口：按意图路由到成稿、执行、API  |
| [`@capyclaw/canvas-skill-editing`](https://www.npmjs.com/package/@capyclaw/canvas-skill-editing) | 0.3.9 | Canvas skill：指哪打哪的修改执行器：每步落盘、不审美、不审计、不回头 |
| [`@capyclaw/canvas-suite`](https://www.npmjs.com/package/@capyclaw/canvas-suite) | 0.3.54 | Canvas 宿主内嵌工作台（编辑器挂 dsh 的 /capyclaw/canv |
| [`@capyclaw/canvas-workbench`](https://www.npmjs.com/package/@capyclaw/canvas-workbench) | 0.2.30 | Canvas 文档工作台运行时：22 个 canvas_* MCP 工具（块级写 |
| [`@capyclaw/caption-map`](https://www.npmjs.com/package/@capyclaw/caption-map) | 0.4.9 | 区域映射 + 侧栏宽度固定：把侧栏底部入口行与面板列表映射到标题栏（Window |
| [`@capyclaw/capyclaw-file-center`](https://www.npmjs.com/package/@capyclaw/capyclaw-file-center) | 0.1.1 | CapyClaw 文件中心：唯一真源的共享文件目录（内容寻址字节 + 具名条目索 |
| [`@capyclaw/capyclaw-suite`](https://www.npmjs.com/package/@capyclaw/capyclaw-suite) | 0.1.8 | CapyClaw 顶栏会话标签宿主套件：tab-store 唯一真源 + 只读投 |
| [`@capyclaw/capyclaw-workbench`](https://www.npmjs.com/package/@capyclaw/capyclaw-workbench) | 0.1.11 | CapyClaw 顶栏会话标签宿主（标准接口版）：tab-store 唯一真源  |
| [`@capyclaw/chat-slot`](https://www.npmjs.com/package/@capyclaw/chat-slot) | 0.1.0 | 聊天窗停靠：把会话面板（标题 + 页签 + 正文 + 输入框）整块投影到侧栏列的 |
| [`@capyclaw/delegation-channel`](https://www.npmjs.com/package/@capyclaw/delegation-channel) | 0.1.2 | Subagent delegation channel for capyclaw |
| [`@capyclaw/editor-host`](https://www.npmjs.com/package/@capyclaw/editor-host) | 0.1.12 | DSH 公共编辑器宿主插件：静态托管、租约仲裁、心跳与连接状态，向插件提供 ct |
| [`@capyclaw/foundation`](https://www.npmjs.com/package/@capyclaw/foundation) | 0.1.29 | dsh 插件基石层：接口 ABI、插件加载器与内核服务 ctx.os |
| [`@capyclaw/framework`](https://www.npmjs.com/package/@capyclaw/framework) | 0.1.0 | CapyClaw 环境框架：一个包提供全部非 app 环境（基建服务 + 桌面外 |
| [`@capyclaw/gateway`](https://www.npmjs.com/package/@capyclaw/gateway) | 0.1.8 | 统一入口网关：把本会话产出的静态产物与工作台，挂到 DSH 自带 Web 服务的 |
| [`@capyclaw/mail-suite`](https://www.npmjs.com/package/@capyclaw/mail-suite) | 0.1.1 | 邮件工作台套件：workbench（本机 Himalaya 引擎 + 三栏页面  |
| [`@capyclaw/plugin-drop`](https://www.npmjs.com/package/@capyclaw/plugin-drop) | 0.1.8 | 把插件压缩包拖到插件页直接安装：自动解包、校验 package.json 与补丁 |
| [`@capyclaw/portal-hud`](https://www.npmjs.com/package/@capyclaw/portal-hud) | 0.5.0 | DSH 主区舞台（浏览器半）：把工作台 / 会话产物铺满主区那扇窗，会话跟着钉成 |
| [`@capyclaw/portal-hud-host`](https://www.npmjs.com/package/@capyclaw/portal-hud-host) | 0.5.0 | 主区舞台的宿主半：登记表/台账读取、GET /__portal_hud__/st |
| [`@capyclaw/ppt-editor`](https://www.npmjs.com/package/@capyclaw/ppt-editor) | 1.1.6 | PPT 工作台浏览器界面：PPTist 运行时资产 + 编辑器客户端（可选安装 |
| [`@capyclaw/ppt-skill-api`](https://www.npmjs.com/package/@capyclaw/ppt-skill-api) | 2.3.10 | PPT skill：PPTist 工具契约、稿件语法、容量、检查审计口径、错误处 |
| [`@capyclaw/ppt-skill-proposal`](https://www.npmjs.com/package/@capyclaw/ppt-skill-proposal) | 2.4.6 | PPT skill：叙事（SCQA/金字塔/一页一观点）+ 设计基线（单一强调色 |
| [`@capyclaw/ppt-suite`](https://www.npmjs.com/package/@capyclaw/ppt-suite) | 2.5.82 | PPT 工作台套件：workbench + 2 个独立 skill 包 + 文档 |
| [`@capyclaw/ppt-workbench`](https://www.npmjs.com/package/@capyclaw/ppt-workbench) | 2.5.82 | PPT 工作台运行时（headless 可用）：32 个 ppt_* MCP 工 |
| [`@capyclaw/rsp-suite`](https://www.npmjs.com/package/@capyclaw/rsp-suite) | 0.1.8 | RSP/1 远程屏幕控制端套件：workbench（画面只读 + 操控只写，rs |
| [`@capyclaw/service-broker`](https://www.npmjs.com/package/@capyclaw/service-broker) | 0.2.32 | DSH 服务中间件（唯一进程内插件）：按清单/结构化命令把各服务作为独立进程拉起 |
| [`@capyclaw/service-host`](https://www.npmjs.com/package/@capyclaw/service-host) | 0.1.14 | DSH 公共服务宿主插件：统一 HTTP 路由、健康检查、指标、单实例锁、端口复 |
| [`@capyclaw/session-keeper`](https://www.npmjs.com/package/@capyclaw/session-keeper) | 0.8.1 | Read-only tab projection + session keep- |
| [`@capyclaw/session-tabs`](https://www.npmjs.com/package/@capyclaw/session-tabs) | 0.10.1 | Thin browser-style session tab bar mount |
| [`@capyclaw/skin-clean`](https://www.npmjs.com/package/@capyclaw/skin-clean) | 0.2.7 | CapyClaw 品牌皮肤：侧边栏与欢迎页使用水豚 logo，侧边栏字标 Cap |
| [`@capyclaw/tool-host`](https://www.npmjs.com/package/@capyclaw/tool-host) | 0.3.8 | DSH 公共工具面插件：能力 DSL、工具注册表、参数校验、契约报告、MCP 协 |
| [`@capyclaw/wall-suite`](https://www.npmjs.com/package/@capyclaw/wall-suite) | 0.1.6 | 主区空态选择器（挂在 dsh 的 /capyclaw/wall，路由与端口由基建 |
| [`@capyclaw/wall-workbench`](https://www.npmjs.com/package/@capyclaw/wall-workbench) | 0.1.7 | 展示墙工作台运行时：主区空态选择器（列出已注册工作台类型，点选显式认领会话模式） |
| [`@capyclaw/window-kit`](https://www.npmjs.com/package/@capyclaw/window-kit) | 0.1.6 | 窗口几何与 dsh DOM 探针的唯一底座：fitRect 夹算式、frameL |
| [`capyclaw`](https://www.npmjs.com/package/capyclaw) | 0.15.0 | Portable DSH environment setup and profi |

### 工具链(tooling/tools/)

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/plugin-generator`](https://www.npmjs.com/package/@capyclaw/plugin-generator) | 1.0.1 | DSH 插件脚手架生成器：快速创建符合规范的插件骨架 |
| [`@capyclaw/plugin-validator`](https://www.npmjs.com/package/@capyclaw/plugin-validator) | 1.0.1 | DSH 插件强制验证工具：检查目录结构、依赖规范、代码质量 |
<!-- npm-table-end -->

---

## 贡献与安全

- 贡献流程：[CONTRIBUTING.md](CONTRIBUTING.md)，分层规范与评审细则见 [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)。
- 漏洞报告：[SECURITY.md](SECURITY.md)——走私密渠道，**不要**开公开 issue。
- 隐私闸：`npm run check:privacy` 会拦下本机绝对路径、真实邮箱与凭据；CI 强制执行。
  不要在提交里放截图、会话记录或 bench 快照，它们应由 `.gitignore` 挡住。
- 许可证：[MIT](LICENSE)，Copyright (c) 2026 maple496。

## 更多文档

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 架构与依赖方向
- [docs/PUBLISHING.md](docs/PUBLISHING.md) — 发布流程
- [docs/PLUGIN_DISTRIBUTION.md](docs/PLUGIN_DISTRIBUTION.md) — 插件分发
- [docs/guides/](docs/guides/) — 插件开发指南
- [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) — 贡献指南
