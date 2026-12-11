# DSH 插件打包与分发指南

## 1. 分发物一览

| 分发物 | 生成方式 | 落点 |
|---|---|---|
| npm 包（只发框架） | `npm run release:framework -- --publish --confirm`（见 [PUBLISHING.md](../PUBLISHING.md)） | npm registry（仅 `@capyclaw/framework`） |
| 单插件 ZIP | `pack-plugin` CLI / `dsh-release release` | `<A\|B\|C>/dist/<name>-<version>.zip`（按消费形态分类，见 §1.6） |
| 源索引 | `npm run release-index`（打包时自动重建） | `index.json` |
| 整源包 | `npm run release-source`（`npm run release` 已含） | `dist/source/dsh-plugin-source-*.zip` |
| registry 清单 | `npm run gen-registry` | `meta/capyclaw-registry.json` |
| suite 拼装包 | `npm run assemble`（`npm run release` 已含） | `../capyclaw-app-suites/artifacts/suites/<bridge>/package/`（自包含） |

zip 产物落各组 `artifacts/{dist,publish,publish-c}`，跨类产物（整源包/证据）落仓根 `dist/`，约定见 [PLUGIN_DISTRIBUTION.md](../PLUGIN_DISTRIBUTION.md)；
`npm run check:outputs` 同时校验位置与新鲜度（索引/整源包不得早于最新插件 zip）。

## 1.5 四段流水线与「独立可运行」的含义

```
A 业务代码 → B 打包（产物零手写） → C 拼装（成员 + 依赖入包） → D 二次打包（zip）
```

- **B**：`npm run build` 生成 `../capyclaw-app-suites/layers/l3-suites/<id>/artifacts/plugin/`。包外壳（package.json /
  plugin.mjs / cordis.patch.yml / dsh-suite.json / services.json）全部由 `tooling/build/bridge-build.mjs`
  生成；产物目录里出现任何构建不产出的文件，构建即失败（白名单闸）。
- **C**：`npm run assemble` 生成 `../capyclaw-app-suites/artifacts/suites/<bridge>/package/`。它把 suite 的成员包与依赖
  装进包内 `node_modules/`，并把 `dsh-suite.json` 的 `packages[].path` 改写为
  `./node_modules/<包名>`。没有这一步，suite 包只是仓库内的相对路径引用，解压即断。
  拼装时会记录源指纹（`assemble.json.sourceHash`），`npm run check:assemble` 用它判断
  bundle 是否落后于 B 段产物；`release-all` 拒绝打包过期 bundle（避免「装得上但内容是上一代」）。
- **D**：`npm run release-all` 对 suite 一律从拼装产物打包（zip 内自带成员与依赖）；
  其它插件从源码目录打包并内置 workspace 依赖。产物按消费形态落 `artifacts/{dist,publish,publish-c}`
  （见 §1.6），单包分发用 `dsh-release release <包名>` 同样自动归类。

## 1.6 三类产物：A / B / C

| 类 | 目录 | 判据 | 例子 |
|---|---|---|---|
| A 套件 | `artifacts/dist/` | 自己带 suite 清单且清单里有成员 | ppt-suite、canvas-suite、browser-suite，以及 capyclaw / rsp / mail 等带 suite 清单的 app 套件（wall-suite 已于 2026-12-11 退役） |
| B 独立 | `artifacts/publish/` | 既不是套件、也不被套件引用 | launchpad、plugin-drop、skin-clean |
| C 组件 | `artifacts/publish-c/` | 被任一 suite 清单列为成员 | workbench、skill、foundation、service-host |

`index.json` 的 `file` 指向分类目录并带 `class` 字段；旧布局 `dist/plugins/` 会在下次
`release --all` 时自动迁入 A/B/C。类别定义在
`tooling/tools/capyclaw-plugin-release/lib/classes.mjs`，判定在 `lib/surface.mjs`；
未来新增流水线类型只需在这两处各加一条。

**每个 zip 都必须能独立运行**：`npm run verify:standalone` 逐个解压最新版本并验证——
suite 走 `dsh-suite validate` + 成员在包内 + `services.json` 路径可解析；
普通包 `import(main)` 校验 `name/apply` 导出；服务型包真起进程探 `/healthz`。

**两个闸在 CI 里常态跑**（`.github/workflows/ci.yml`）：
`npm run check:assemble`（拼装产物不得落后于 B 段）与 `npm run verify:standalone`
（每个 zip 解压后可校验/加载/起服务）。

## 2. 打包单个插件

```bash
node tooling/tools/capyclaw-plugin-generator/bin/pack-plugin.mjs ./my-plugins/my-service/plugin/my-service
```

产物：

```text
artifacts/publish/capyclaw-my-service-1.0.0.zip
```

打包器行为（与 `dsh-release release` **同一实现**，不存在第二条打包路径）：

- 先过插件规范验证，再过发布闸（`private` / `publishConfig.access` / `engines.dsh` /
  `dsh.bundle.patch` 真实存在 / 依赖里不许 `link:` `file:`）；
- 始终包含 `package.json`、`README.md`、`LICENSE*`、`THIRD_PARTY_NOTICES.md`（存在时）；
- 按 `package.json.files` 收集，支持目录、文件和 `!` 排除项；
- 打包前对 staged 产物自检：`package.json`、`main`、`dsh.bundle.patch`、`dsh.suite`；
- 把工作区内的运行时依赖（plugin-kit / foundation）内置进 `node_modules/`；
- 打包后自动重建 `<out>/index.json`，索引不会落后于 zip；
- 使用内置 ZIP 写入器，不依赖 PowerShell，Windows/macOS/Linux 结果一致。

安装：

```bash
# 解压后
dsh plugin --profile web add /path/to/unzipped-plugin
```

## 3. 打包 suite / domain

suite 本身也是 npm 包，用同一条命令打包：

```bash
node tooling/tools/capyclaw-plugin-generator/bin/pack-plugin.mjs ./my-plugins/my-service/plugin/capyclaw-my-service-suite
```

domain 包用 `dsh-domain stage`：

```bash
node layers/l2-libraries/capyclaw-suite-kit/bin/dsh-domain.mjs stage \
  ./my-plugins/my-service/domains/my-service \
  --out ./dist/domain-my-service
```

## 4. 一键发布（zip + index + 整源包 + 校验）

```bash
npm run release
```

链路：build → lint → validate-all → release-all（`artifacts/{dist,publish,publish-c}/`）→ release-index →
release-source（整源包，保留最新 1 份）→ verify-source（按 `plugin-source/1` 校验）→
check:outputs（位置 + 新鲜度）→ gen-registry。

只跑其中几步：`node scripts/release/release.mjs --only build,release-all`。
整源包也可单独生成：`npm run release-source`。

## 5. 本地产物回收

`dist/` 里的验证证据与运行时状态只对本地有意义，按需回收（默认 dry-run）：

```bash
npm run clean                                  # 打印计划：verification 保留 10 次 + runtime 状态
npm run clean:apply                            # 真删：verification / runtime / source / plugins 全量
node scripts/release/clean.mjs --verification --keep 3 --yes   # 只清验证证据，保留 3 次
node scripts/release/clean.mjs --plugins --yes                 # 每个插件只留最新 1 个版本并重建索引
```

## 6. 发布前检查

- [ ] `npm run check` 通过（构建零漂移 / exports / patches / foundation / 产物位置与新鲜度 / registry 一致性）
- [ ] `node tooling/tools/capyclaw-plugin-validator/bin/cli.mjs <目录>` 通过
- [ ] `dsh-suite validate` / `dsh-domain validate` 通过
- [ ] 打包产物解压后有 `package.json`
- [ ] 安装到干净 profile 后 `/healthz` 返回 200
- [ ] MCP `initialize` / `tools/list` / `tools/call` 正常
- [ ] 不把 `node_modules`（除内置依赖）、`.git`、日志打进单插件 ZIP
