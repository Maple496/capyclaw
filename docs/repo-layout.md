# 仓库布局：框架仓

本仓只放**框架**源码与构建。app 套件（ppt / canvas / browser / rsp / mail / unkernel / demo …）
的源码在独立仓 `../capyclaw-app-suites`，本仓没有 `layers/l3-suites/`。分层真源是
[`meta/architecture.json`](../meta/architecture.json)。

## 一、顶层结构

```
layers/                 四层源码 + 工具层（依赖单向向下，L0 ← L4）
  l0-foundation/        基石层：foundation（ABI/内核/端口）、plugin-kit、caption-map
  l1-drivers/           驱动层：service-host / tool-host / asset-service /
                        editor-host / service-broker / gateway
  l2-libraries/         库层：suite-kit / document-workbench / host-shell / window-kit
  l4-shell/             外壳层：workbench / session-keeper / session-tabs / file-center /
                        portal-hud / portal-hud-host / chat-slot / skin-clean /
                        delegation-channel
tooling/
  build/                框架构建与拼装：assemble-framework、check-image-admission、base（底座登记）
  tools/                打包/校验/生成工具：capyclaw-plugin-release、plugin-validator
  scripts/              运维脚本 + 旧产物检查脚本（legacy-artifact-checks）
  templates/            脚手架模板

scripts/                框架自检（scripts/checks）、发布（scripts/release）、探针（scripts/sandbox）
meta/                   分层/契约/清单/版本表（architecture.json、plugin-contracts.json、
                        npm-table.md、capyclaw-registry.json）
mirror/                 公共基础组件成品：official/{foundation,tool-host,service-host,
                        asset-service,service-broker,editor-host} + official/capyclaw-core
                        + projects/capyclaw-core/build（core 构建器）+ scripts（同步/校验）
artifacts/              框架拼装产物（gitignored）：framework/package、verify/、snapshots/
dist/                   跨类产物：source/（整源包）、verification/、runtime/（gitignored）
archive/                归档：legacy-projects/、b-suites/、official/（退役插件）
research/               第三方研究快照（只读，不参与构建/发布；来源与许可证见 research/README.md）
docs/                   框架文档
```

**套件相关目录不在本仓**：`../capyclaw-app-suites/` 里有它自己的 `layers/l3-suites/`、
`tooling/`、`artifacts/suites/`、`docs/` 与 `meta/`。两边是独立 git 仓，框架不引用套件仓
（依赖方向是套件仓 → 框架）。

## 二、依赖方向（唯一允许的方向）

```
l4-shell ─┐
          ├─→ l2-libraries ─→ l1-drivers ─→ l0-foundation
l2-libraries ┘
```

- `l0-foundation` 的 `dependencies` 只有 `@capyclaw/plugin-kit`；不允许依赖任何上层包。
- 库与外壳（l2 / l4）通过 `createPlugin` + `implements` 声明能力，运行期拿 `ctx.os` 端口
  （`os.exec` / `os.workbench` / `os.web` …），不得直接依赖宿主内部实现。
- 检查器：`npm run check:foundation`（基石准入）、`npm run check:layers`（分层/依赖方向）、
  `npm run check:duplicates`（第二份实现）、`npm run check:contracts`（跨包通道登记）。

## 三、构建 / 拼装 / 发布

```bash
npm run assemble:framework        # 源码 → artifacts/framework/package（成员与底座内联）
npm run check:assemble:framework  # 产物与源码漂移检查（sourceHash）
npm run release:framework         # 装配 → 校验 → npm pack → 自包含闸 → 真机验证（干跑）
npm run release:framework -- --publish --confirm   # 同步到 npm
```

- 框架成员清单与拼装顺序由 `tooling/build/assemble-framework.mjs` 决定；`meta/capyclaw-registry.json`
  是生成清单（`npm run gen-registry`，不要手改）。
- `npm run build` 是 `assemble:framework` 的别名，不再构建任何 app 产物。
- 套件构建（`build:*` → `artifacts/plugin` → `assemble` → `artifacts/suites`）在
  `../capyclaw-app-suites` 里，用该仓自己的 `package.json` 命令。

## 四、mirror（基础组件成品）

`mirror/` 是 `layers/` 中六个基础组件的**逐字节成品**，外加聚合包 `@capyclaw/core`
（把六组件的依赖实体化，装一个包即基建齐备）。

```bash
npm run d:sync     # layers → mirror 同步 + 重建 core + 逐字节自检 + 出 zip + mirror/index.json
npm run d:check    # 只读校验（组件一致 / core 一致 / 六行声明合规 / A/B 侧无越权）
```

`mirror/index.json` **不并入**仓根 `index.json`，也不进整源包。

## 五、新增代码放哪里

- 新**基石能力**（ABI 端口、内核）→ `layers/l0-foundation/capyclaw-foundation`。
- 新**宿主服务驱动**（ctx 服务提供者）→ `layers/l1-drivers/`。
- 新**可复用框架库**（被套件组合、自身不挂载）→ `layers/l2-libraries/`。
- 新**外壳插件**（只摆位置、不持业务数据）→ `layers/l4-shell/`。
- 新**app 套件** → 独立仓 `../capyclaw-app-suites/layers/l3-suites/<id>/`，不在本仓新增；
  它通过 npm 依赖挂到 `@capyclaw/framework` 上。
- 改完跑：`npm run check` + 对应包测试；框架对外 API 变化再跑 `npm run test:all`。

## 六、research（第三方研究快照）

`research/` 保存对照分析用的第三方源码/文档快照（约 61 MB），与构建无关：
不参与 `build / assemble / release`，不进 `index.json`，`layers/` 与 `mirror/`
不得引用。清单、上游地址与许可证（MIT / GPL-3.0-only / LGPL-3.0）见
[`research/README.md`](../research/README.md)。

- GPL/LGPL 材料只读：借思路、不复制代码、不链接；`crossdesk*`、`minirtc` 属此类。
- MIT 材料可复用，但保留上游版权与许可声明；`billd-desk*` 属此类。
- 新增/删除快照时同步更新该 README 的清单。
