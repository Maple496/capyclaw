# dsh 插件工程

[![ci](https://github.com/Maple496/capyclaw/actions/workflows/ci.yml/badge.svg)](https://github.com/Maple496/capyclaw/actions/workflows/ci.yml)

**本仓库只做一件事：维护框架代码，拼装成 `@capyclaw/framework` 插件，同步到 npm。**

不改 dsh 源码。dsh 是 npm 依赖（`@deepseek-ai/dsh`），所有扩展都通过 Cordis 官方扩展点
（`cordis.patch.yml` 的 `insert`）注入；仓库内全部 patch 操作均为 `insert`，
没有 `update`/`remove`。

> npm 上只维护一个包：`@capyclaw/framework`（`npm run release:framework`）。以前分开发的
> 基建库包已收敛进框架；桥 / 工作台 / skill / 工具链等 app 相关包随 app 迁出，不再同步到 npm，见
> [docs/PUBLISHING.md](docs/PUBLISHING.md)。
>
> app suite（browser / ppt / canvas / rsp / mail / unkernel / demo …）已迁到独立项目开发（`capyclaw-app-suites`），
> 本仓只维护框架；迁移前遗留的 app 相关能力仍由框架包提供宿主侧服务。

> **强制规则：所有插件必须基于 `@capyclaw/foundation` 的接口开发。**
> 不接受跳过基石层、自行实现插件装配的插件；唯一例外是 `meta/foundation.allowlist.json`
> 里**显式登记、带 `until` + `reason`** 的 `grandfathered` 插件（GUI 件 / 静态资产包 /
> 被控端代理 / 纯 bundle 等暂不适用 ABI 的包）。规则与执行闸见
> [docs/POLICY.md](docs/POLICY.md)，接口规范见 [docs/spec/plugin-abi.md](docs/spec/plugin-abi.md)。

---

## 仓库结构：按层级（layers）分组

> 2026-12-02 起，源码不再用 A/B/C/D 字母目录，而是**按运行时层级**放：
> 见 [docs/repo-layout.md](docs/repo-layout.md)。字母 `A/B/C/D 段` 只保留为
> **构建阶段**术语（A 业务 → B 打包 → C 拼装 → D 二次打包），与目录无关。

```
layers/l0-foundation/   基石层：foundation（ABI/内核）、plugin-kit
layers/l1-drivers/      驱动层：service-host / tool-host / asset-service / editor-host / service-broker / gateway
layers/l2-libraries/    库层：suite-kit / host-shell / window-kit / portal
layers/l4-shell/        外壳层：portal-hud / portal-hud-host / session-keeper / session-tabs / caption-map / chat-slot / skin-clean / delegation-channel / capyclaw

tooling/build/          框架拼装与构建基建（assemble-framework / base / 镜像准入）
tooling/tools/          校验与旧 zip 链工具（plugin-validator、plugin-release）
tooling/scripts/        运维脚本与旧产物检查脚本
mirror/                 公共基础组件成品（六组件 + 聚合包 @capyclaw/core），自带 index.json 与 dist/
artifacts/              分发产物：dist（zip）、publish（独立插件 zip）、publish-c（组件 zip）、verify / snapshots、
                        framework（框架拼装产物，npm 发布源）
dist/                   只放跨类产物：source/（整源包）、verification/、runtime/
archive/                归档（旧套件/项目、退役插件）
docs/ meta/ scripts/    文档、生成清单与准入表、运维入口（scripts/README.md）
```

> app 套件（browser / ppt / canvas / rsp / mail / unkernel / demo …）**不在本仓**：
> 源码与构建已迁到独立项目 `capyclaw-app-suites`（与本仓平级），本仓只维护框架。

| 层 | 放什么 | 谁消费 |
|---|---|---|
| **layers/** | 四层源码（L0 基石 → L4 外壳，依赖单向向下） | 框架拼装与发布 |
| **tooling/** | 构建/拼装/打包/校验工具，唯一实现 | `npm run build` / `assemble` / `release` / `check` |
| **mirror/** | 六个基础组件成品 + `@capyclaw/core` 聚合包；自带 `index.json` 与 `dist/` | 所有 CapyClaw 功能插件的共同前提 |
| **artifacts/** | 分发产物与拼装中间产物（gitignored） | 框架拼装产物 `artifacts/framework`（npm 发布源）；旧 zip 链 |

`mirror/` 只装共用的基础组件，功能包留在 `layers/` 原地（只删掉 patch 里的公共行）。公共基建行只在 `@capyclaw/core` 里插一次，因此任一功能包都能单独卸载，不会再撞 `bundle-in-use`。代价是每个功能包都要求同一 profile 里启用 core（DSH 的 bundle manifest 没有依赖字段，无法自动带装）；`core` 的 zip 已把六个组件实体化，装一个包即基建齐备。`mirror/index.json` **不进**仓根 `index.json`，也不进整源包。

改组件或改 core 之后跑 `npm run d:sync`（同步 `layers/` → `mirror/`、重建 core、逐字节自检、出 zip、重建 mirror 索引）；提交前用 `npm run d:check`。workbench 是**成员包**（`dsh.member: true`，不带 `cordis.patch.yml`），`mcp-*` 行只由各自 suite 声明——这样套件与 workbench 同装也不会互相锁死卸载。

跨层的东西留在仓根：`index.json`（源索引）、`dist/`（整源包、验证证据、运行时）、`scripts/`、`docs/`、`meta/capyclaw-registry.json`。

## 根目录各是什么

```
layers/             四层源码（l0-foundation / l1-drivers / l2-libraries / l4-shell）
tooling/            构建、打包、校验、生成工具（build / tools / scripts / templates）
mirror/             公共基础组件成品（六组件 + 聚合包 core），自带 index.json 与 dist/
artifacts/          分发产物与拼装中间产物：dist / publish / publish-c / framework / verify / snapshots（gitignored）
archive/            归档：旧套件与项目、退役插件
research/           第三方研究快照（只读，不参与构建/发布；来源与许可证见 research/README.md）
index.json          源索引：file 指向 artifacts/dist/...、artifacts/publish/...、artifacts/publish-c/...（gitignored）
dist/               只放跨类产物：source/（整源包）、verification/、runtime/（gitignored）
docs/               文档（ARCHITECTURE / POLICY / guides / reference …），入口 docs/README.md，仓库布局见 docs/repo-layout.md
meta/               生成清单与准入表（registry / npm-table / foundation.allowlist），勿手改
scripts/            运维入口（bootstrap / checks|release|verify|…），见 scripts/README.md
node_modules/       workspace 依赖

README.md           本文件：流水线与仓库结构
LICENSE             MIT
package.json        根 workspace + 全部 npm 脚本
package-lock.json   依赖锁
.nvmrc              Node 版本（CI 读取）
.gitignore / .gitattributes

meta/capyclaw-registry.json      仓库插件清单（zip 分发与结构检查用；npm run gen-registry 生成，不再是 npm 发布集合）
meta/foundation.allowlist.json   基石层准入表：raw 逃生舱（当前为空）/ drivers 驱动层 / grandfathered 登记豁免（npm run check:foundation 读取）
meta/npm-table.md                npm 包清单（只列框架包；npm run gen-npm-table 生成，README 内嵌同源）
```

临时目录（`.tmp-*`、`demo-*`、`out/`、`.deck-backup-*`）一律 gitignored，不要提交。

> 注意：`A/B/C/D 段` 是**构建阶段**术语（A 业务 → B 打包 → C 拼装 → D 二次打包）；
> 源码目录按**运行时层级**（`layers/l0..l4`）组织，两者不是一回事，见
> [docs/repo-layout.md](docs/repo-layout.md)。

## 流水线

```
拼装（assemble）                      发布（release）
layers/**（框架插件）  →  artifacts/framework/package  →  npm @capyclaw/framework
（唯一手写处）          （成员 + 依赖入包）             （自包含、从产物直发）
```

- **拼装**：`npm run assemble:framework` 把框架成员与依赖闭包装进包内 `node_modules`，
  清单路径改写为 `./node_modules/<包名>`，并写 `version-matrix.json`——框架包因此自包含。
- **发布**：`npm run release:framework` 一条命令覆盖「装配 → 漂移检查 → pack → 自包含闸 →
  真机验证（可 `--fast`）→ `npm publish`」，只从 `artifacts/framework/package` 发，
  细节见 [docs/PUBLISHING.md](docs/PUBLISHING.md)。
- **app 套件**（browser / ppt / canvas / rsp / mail / unkernel / demo）已迁到独立项目
  `capyclaw-app-suites`，本仓不再构建/拼装/打包它们。

```bash
npm ci                          # 按 package-lock.json 安装（node 版本见 .nvmrc）

npm run assemble:framework      # 框架拼装 → artifacts/framework/package
npm run check                   # 全套结构/元数据/拼装漂移闸
npm run check:repro             # 可复现闸：工具链钉死 + 两次干净拼装指纹一致
npm run test:all                # 各包单元/契约测试
npm run release:framework       # 发布干跑（装配 + 验证，不发布）
npm run release:framework -- --publish --confirm   # 真发布到 npm
npm run check:assemble:framework# 拼装产物是否落后于源码（CI 常态闸）
npm run release                 # 旧 zip 链（保留待退役，不是框架发布路径）
npm run clean                   # dist 回收计划（dry-run）；clean:apply 执行
```

旧 zip 交付链（`release*` / `verify:delivery` / `verify:standalone`）仍留在仓库里，
按 AGENTS.md「仓库定位」一节属于保留待退役项，**不是**框架发布路径；框架发布只看
`release:framework`。

---

## 目录结构

一个项目一个文件夹，基建单独一个文件夹：

```
app 套件不在本仓：源码与构建在独立项目 `capyclaw-app-suites`（与本仓平级）。
  ppt / canvas / browser / mail / rsp / unkernel / demo … 的 src / build / artifacts / assets 全部在那里。

layers/     运行时基建（四层，依赖单向向下；只列各层实际存在的包）
  l0-foundation/   基石层：@capyclaw/foundation（ABI/内核）、@capyclaw/plugin-kit（插件 SDK：HTTP/MCP、校验、打包、技能 provider）
  l1-drivers/      驱动层：service-host / tool-host / asset-service / editor-host / service-broker / gateway
  l2-libraries/    库层：suite-kit（suite/domain 清单校验与组合）、host-shell、portal、window-kit
  l4-shell/        外壳层：独立插件，见下方

tooling/build/    框架拼装与构建基建：assemble-framework.mjs / base.mjs / check-image-admission.mjs / lib/
tooling/tools/    插件工具链：plugin-validator（结构与规范校验）、plugin-release（旧 zip 链）
tooling/templates/ 插件模板

layers/l4-shell/   独立插件（框架成员，随框架包分发）
  plugin-drop、portal-hud、portal-hud-host、chat-slot、caption-map、session-keeper、session-tabs、
  skin-clean、delegation-channel、capyclaw；archive/ 保源码的退役件
archive/b-suites/     私有组合入口（当前无在册套件；archive/ 存已归档组合）

scripts/      仓库运维入口（校验、registry 生成、框架发布）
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

**只发布框架包。** 一条命令覆盖「拼装 → 漂移检查 → 打包 → 自包含闸 → 真机验证 → 发布」：

```bash
npm run release:framework                          # 干跑：装配 + 验证，不发布
npm run release:framework -- --fast                # 跳过真机验证（CI / 无网）
npm run release:framework -- --publish --confirm   # 真发布到 npm
```

框架包必须从拼装产物 `artifacts/framework/package` 直接 `npm publish`（否则
`bundledDependencies` 不进 tarball），细节见 [docs/PUBLISHING.md](docs/PUBLISHING.md)。

其它 `@capyclaw/*` 包**不再同步到 npm**：历史版本仍留在 registry，但本仓不再为它们发版；
需要时按 npm 政策逐步 deprecate。app suite 源码已迁到独立项目，同样不再是本仓的发布对象。

---

## npm 包

npm 上本仓只维护一个包 [`@capyclaw/framework`](https://www.npmjs.com/package/@capyclaw/framework)，
源码在 `layers/l0-foundation/capyclaw-framework/`；其余 `@capyclaw/*` 包不再同步（见上节）。

<!-- npm-table-start(由 scripts/release/gen-npm-table.mjs 生成,勿手改) -->

### 框架包（唯一同步到 npm 的产物）

| 包 | 版本 | 说明 |
|---|---|---|
| [`@capyclaw/framework`](https://www.npmjs.com/package/@capyclaw/framework) | 0.1.8 | CapyClaw 环境框架：一个包提供全部非 app 环境（基建服务 + 桌面外壳 + 顶栏会话标签宿主 + 文件中心），app 套件保持独立安装 |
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
