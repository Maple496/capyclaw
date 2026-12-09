# 仓库布局：按运行时层级组织

> 2026-12-02 起生效。旧的 `A/ B/ C/ D/` 字母目录已不存在；字母 `A/B/C/D 段`
> 仅作为**构建阶段**术语保留（A 业务 → B 打包 → C 拼装 → D 二次打包）。

## 一、顶层结构

```
layers/                 五层源码（依赖单向向下，L0 ← L4）
  l0-foundation/        基石层：foundation（ABI/内核/端口）、plugin-kit
  l1-drivers/           驱动层：service-host / tool-host / asset-service /
                        editor-host / service-broker / gateway
  l2-libraries/         库层：suite-kit / document-workbench / host-shell / window-kit
  l3-suites/            套件层：ppt / canvas / browser / wall / mail / rsp / unkernel / demo /
                        capyclaw（各含 src / workbench / build / artifacts）
  l4-shell/             外壳层：portal-hud / session-keeper / session-tabs /
                        caption-map / chat-slot / skin-clean / plugin-drop / delegation-channel

tooling/
  build/                唯一构建/拼装实现：bridge-build、assemble-app、app-scaffold、
                        apps（app 声明的发现/校验/派生）、base（底座登记）、suite-fingerprint
  tools/                打包/校验/生成工具：capyclaw-plugin-release、plugin-generator、…
  scripts/              运维脚本 + 旧产物检查脚本（legacy-artifact-checks）
  templates/            脚手架模板

mirror/                 公共基础组件成品：official/{foundation,tool-host,service-host,
                        asset-service,service-broker,editor-host} + official/capyclaw-core
                        + projects/capyclaw-core/build（core 构建器）+ scripts（同步/校验）
                        + index.json / dist/（自带一份源索引与 zip）

artifacts/              分发产物与拼装中间产物（gitignored）
  dist/                 套件 zip
  publish/              独立插件 zip
  publish-c/            组件 zip
  suites/<bridge>/package/  套件拼装产物（成员与底座已进包内 node_modules）
  verify/ snapshots/    验证证据与快照

dist/                   跨类产物：source/（整源包）、verification/、runtime/（gitignored）
archive/                归档：legacy-projects/、b-suites/、official/（退役插件）
research/               第三方研究快照（只读，不参与构建/发布；来源与许可证见 research/README.md）
docs/  meta/  scripts/  文档、生成清单与准入表、运维入口
```

## 二、依赖方向（唯一允许的方向）

```
l4-shell  →  l3-suites  →  l2-libraries  →  l1-drivers  →  l0-foundation
                                          ↘（应用层只依赖 ctx.os 端口，不 import 上层库）
```

- `l0-foundation` 的 `dependencies` 只有 `@capyclaw/plugin-kit`；不允许依赖任何上层包。
- 应用（l3 / l4）通过 `createPlugin` + `implements` 声明能力，运行期拿 `ctx.os` 端口
  （`os.exec` / `os.workbench` / `os.web` …），不得直接 import `@capyclaw/suite-kit` 等 L2 库。
- 检查器：`npm run check:foundation`（基石准入）、`npm run check:duplicates`（脚本 `scripts/checks/check-duplicate-helpers.mjs`；第二份实现）、`npm run check:contracts`（跨包通道登记）。

## 三、构建 / 拼装 / 打包

```
layers/l3-suites/*/src
  → npm run build            （bridge-build 生成 artifacts/plugin/<pkg>）
  → npm run assemble         （tooling/build/assemble-app.mjs → artifacts/suites/<bridge>/package）
  → npm run release-all      （tooling/tools/capyclaw-plugin-release → artifacts/{dist,publish,publish-c}/*.zip）
```

- APP 注册表唯一来源：各 app 目录下的 `capyclaw.app.json`（声明即注册；
  `tooling/build/apps.mjs` 只做发现/校验/派生，`npm run check:apps` 校验）。
- 底座登记唯一来源：`tooling/build/base.mjs` 的 `BASE_LAYER` + `LAYER_NAMES`
  （`basePackageDir()` 按层解析 `layers/<layer>/<pkg>`）。
- 拼装产物指纹：`npm run check:assemble`（`sourceHash`）。
- 发布分类：套件 → `artifacts/dist`，独立插件 → `artifacts/publish`，
  组件 → `artifacts/publish-c`（`tooling/tools/capyclaw-plugin-release/lib/classes.mjs`）。

## 四、mirror（基础组件成品）

`mirror/` 是 `layers/` 中六个基础组件的**逐字节成品**，外加聚合包 `@capyclaw/core`
（把六组件的依赖实体化，装一个包即基建齐备）。

```bash
npm run d:sync     # layers → mirror 同步 + 重建 core + 逐字节自检 + 出 zip + mirror/index.json
npm run d:check    # 只读校验（组件一致 / core 一致 / 六行声明合规 / A/B 侧无越权）
```

`mirror/index.json` **不并入**仓根 `index.json`，也不进整源包。

## 五、与旧布局的对照

| 旧位置 | 新位置 |
| --- | --- |
| `A/projects/<suite>` | `layers/l3-suites/<suite>` |
| `A/build` | `tooling/build` |
| `A/artifacts/{suites,verify,snapshots}` | `artifacts/{suites,verify,snapshots}` |
| `A/dist` | `artifacts/dist` |
| `B/official/<plugin>` | `layers/l4-shell/<plugin>` |
| `B/official/archive` | `archive/official` |
| `B/projects` | `archive/legacy-projects` |
| `B/suites` | `archive/b-suites` |
| `B/dist` | `artifacts/publish` |
| `C/packages/<pkg>` | `layers/{l0-foundation,l1-drivers,l2-libraries}/<pkg>` |
| `C/tools` | `tooling/tools` |
| `C/dist` | `artifacts/publish-c` |
| `C/templates` | `tooling/templates` |
| `D` | `mirror` |
| `B/scripts` | `tooling/scripts` |

迁移是用一次性脚本 `codemod` 完成（路径引用 + 目录搬移 + `.gitignore` + 根脚本 +
profile 链接重指），随后跑 `npm run check` / `npm run test:scripts` / `npm run assemble`
验证。旧 A/B/C 的 README 归档在 `docs/history/layout-abc/`。

## 六、新增插件 / 套件放哪里

- 新**基石能力**（ABI 端口、内核）→ `layers/l0-foundation/capyclaw-foundation`。
- 新**宿主服务驱动**（ctx 服务提供者）→ `layers/l1-drivers/`。
- 新**可复用框架库**（被套件组合、自身不挂载）→ `layers/l2-libraries/`。
- 新**工具面套件**（app）→ `layers/l3-suites/<id>/`，并在该目录放一份 `capyclaw.app.json`
  （声明即注册，不需要改共享文件）、在 `tooling/build/base.mjs` 如需底座则加 `BASE_LAYER`。
  不提供 app 表面的特殊成员（如只以 bundle 安装的被控端 `rsp-agent-win`）放进
  `meta/architecture.json` 的 `sidecars`（`path` + `role` + `reason`）；本地未完成的占位目录登记
  `ignoredPaths`。三者之外 L3 顶层目录 `check:layers` 直接红。
- 新**外壳插件**（只摆位置、不持业务数据）→ `layers/l4-shell/`。
- 改完跑：`npm run check`（含 `check:foundation` / `check:layers` / `check:apps` / `check:assemble`）
  + 对应包测试 + `npm run assemble`。

## 七、research（第三方研究快照）

`research/` 保存对照分析用的第三方源码/文档快照（约 61 MB），与构建无关：
不参与 `build / assemble / release`，不进 `index.json`，`layers/` 与 `mirror/`
不得引用。清单、上游地址与许可证（MIT / GPL-3.0-only / LGPL-3.0）见
[`research/README.md`](../research/README.md)。

- GPL/LGPL 材料只读：借思路、不复制代码、不链接；`crossdesk*`、`minirtc` 属此类。
- MIT 材料可复用，但保留上游版权与许可声明；`billd-desk*` 属此类。
- 新增/删除快照时同步更新该 README 的清单。
