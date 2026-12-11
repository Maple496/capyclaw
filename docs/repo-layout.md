# 仓库布局

**本仓只装框架。** app 套件（browser / ppt / canvas / rsp / mail / unkernel / demo …）在独立仓
`../capyclaw-app-suites`；研究方法、历史归档、其它项目镜像都不在本仓。

## 一、目录

```
layers/
  l0-foundation/        基石层：capyclaw-foundation（ABI/内核）、capyclaw-plugin-kit（插件 SDK）、
                        capyclaw-framework（bundle 包，dsh.framework.members）
  l1-drivers/           驱动层：每个包提供且只提供一个 ctx 服务
                        asset-service / editor-host / gateway / service-broker / service-host / tool-host
  l2-libraries/         库层（被组合、自身不挂载）：capyclaw-core（公共基建唯一声明点）/
                        host-shell / portal / suite-kit / window-kit
  l4-shell/             外壳层：workbench / session-keeper / session-tabs / file-center / caption-map /
                        chat-slot / plugin-drop / portal-hud / portal-hud-host / skin-clean /
                        delegation-channel

tooling/
  build/                框架构建与拼装：assemble-framework、check-image-admission、base（底座登记）
  tools/                打包/校验工具：plugin-release、plugin-validator
  scripts/              运维脚本
  templates/            插件模板

scripts/                框架自检（scripts/checks）、发布（scripts/release）、探针（scripts/sandbox）
meta/                   分层/契约/清单/版本表（architecture.json、plugin-contracts.json、
                        npm-table.md、capyclaw-registry.json、foundation.allowlist.json）
artifacts/framework/    框架拼装产物（gitignored）：package/（npm 发布源）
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

- 框架成员清单与拼装顺序由 `tooling/build/assemble-framework.mjs` 决定
  （成员来自 `@capyclaw/framework` 的 `dsh.framework.members`）；`meta/capyclaw-registry.json`
  是生成清单（`npm run gen-registry`，不要手改）。
- `npm run build` 是 `assemble:framework` 的别名。
- 套件构建（`build:*` → `artifacts/plugin` → `assemble` → `artifacts/suites`）在
  `../capyclaw-app-suites` 里，用该仓自己的 `package.json` 命令。

## 四、新增代码放哪里

- 新**基石能力**（ABI 端口、内核）→ `layers/l0-foundation/capyclaw-foundation`。
- 新**宿主服务驱动**（ctx 服务提供者）→ `layers/l1-drivers/`。
- 新**可复用框架库**（被套件组合、自身不挂载）→ `layers/l2-libraries/`。
- 新**外壳插件**（只摆位置、不持业务数据）→ `layers/l4-shell/`。
- 新**app 套件** → 独立仓 `../capyclaw-app-suites/layers/l3-suites/<id>/`，不在本仓新增；
  它通过 npm 依赖挂到 `@capyclaw/framework` 上。
- 改完跑：`npm run check` + 对应包测试；框架对外 API 变化再跑 `npm run test:all`。

## 五、仓库边界

- 只维护框架与它的构建/校验/发布工具。
- 不新增 `research/`、`mirror/`、`archive/`、`evolution/` 这类非框架顶层目录：需要在仓库外
  保留的历史材料放同级存档仓 `../capyclaw-attic/`（2026-12-11 已迁出）。
- 改动不跨仓：本仓任何层不得 import `../capyclaw-app-suites/`；反过来套件仓依赖本仓的
  `@capyclaw/framework`（npm 包或 link）。
