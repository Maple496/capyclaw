# App 市场接口（装 / 卸一个 app）

一个 app = 一个可安装套件包。装 app 就是装套件包，卸 app 就是卸套件包；
接口只做三件事：**发现**（读已安装包自带的清单）、**安装**（registry spec）、
**卸载**（计划 + 确认）。2026-12-09 落地的是前置接口，市场 UI 尚未实现。

真源：

- 清单契约 [layers/l0-foundation/capyclaw-foundation/abi/app-manifest.mjs](../layers/l0-foundation/capyclaw-foundation/abi/app-manifest.mjs)
- 运行时读写 [layers/l4-shell/capyclaw/lib/app-manifest.mjs](../layers/l4-shell/capyclaw/lib/app-manifest.mjs)
- 工具与 HTTP 路由 [layers/l4-shell/capyclaw/index.js](../layers/l4-shell/capyclaw/index.js)

## 1. 发现：随包清单

安装侧**不读仓库**，只读每个已安装套件包根目录里的 `capyclaw.app.json`
（`assemble` 由工作区声明生成，`schemaVersion: 1`）。字段闭集：

| 字段 | 说明 |
| --- | --- |
| `schemaVersion` / `id` / `kind` / `title` / `surface` | 身份与展示；`kind` = `direct` \| `bridge` |
| `version` | 套件包精确版本（不是 app 源码版本） |
| `hasTools` | 有工具面时省略，只有 `false` 才写 |
| `description` / `categories` / `homepage` / `publisher` / `license` / `icon` | 市场展示信息（可选） |
| `lifecycle.dataDirs[]` | `{ scope, path }`；`scope` ∈ `home`（`$DSH_HOME`）\| `profile`，`path` 必须是相对路径、不含 `.`/`..`、不重复 |
| `supersedes[]` | 本 app 取代的旧独立包名（如 `@capyclaw/browser-skill-api`），用于发现冲突并停用旧包 |
| `runtime.suite` | 套件包名，安装侧据此识别 bundle |
| `runtime.mountPath` | 工作台挂载前缀（可选；没有工作台面的 app 不写） |

`id` 只有一个来源：工作区目录名。随包清单把它固化下来，安装侧不再推断。

## 2. 三个工具 + 一个只读 HTTP 面

| 入口 | 用途 |
| --- | --- |
| `capyclaw_apps` | 只读：列出已安装 app（id / 标题 / 版本 / bundle / enabled / mountPath / dataDirs / supersedes），`includeManifest:true` 带完整清单；同时是 `GET /capyclaw/environment/api/apps`（`?manifest=1`） |
| `capyclaw_app_install` | `spec`（registry `name@version`）、`dryRun`（默认 **true**）、`confirm`（真安装时必须等于 `spec`）、`requestId` |
| `capyclaw_app_uninstall` | `id`（app id 或 bundle 名）、`dryRun`（默认 **true**）、`purgeData`（默认 **false**）、`confirm`（真卸载时必须等于 app id） |

安全契约（三条都是结构约束，不是提示文案）：

1. **默认 dry-run**。真正安装/卸载要同时给 `dryRun:false` 且 `confirm` 精确等于
   `spec` / app id；确认串不匹配直接 `blocked`，不执行。
2. **只认 registry spec**。`install` 拒绝本地路径 / `link:`——这类依赖不可移植，
   不该通过市场安装。
3. **卸载边界**：只认 app。CapyClaw 环境自身（`@capyclaw/framework` 及其成员，含顶栏标签宿主
   `capyclaw-workbench` 与 `capyclaw-file-center`）不是 app，本工具永远不把它当卸载目标；
   `bundle-in-use` / `stop-profile` 时先 `setBundleEnabled(false)` 再重试一次删除，仍失败就如实上报
   第一次原因；数据目录只在 `purgeData:true` 时删，且只删清单声明、通过路径校验的目录
   （越界、符号链接、重复项一律拒绝）。

结果都写操作日志（`app-install` / `app-uninstall`），失败不能让日志掩盖安装结果。

## 3. 开发者：仓库里加 / 删一个 app

加：

1. `node tooling/build/app-scaffold.mjs --id <id> --title "…" --tool-prefix <id>_ --skill <skill-name>`
   生成最小可运行 app（声明、路由卡、可见性接线、契约测试）。
2. 在 app 目录写 `capyclaw.app.json`（可选 `lifecycle.dataDirs`、`supersedes`、
   `categories` 等）；套件版本由套件 `package.json` 唯一决定。
3. `npm run check:apps` → `npm run assemble:<id>` → `node tooling/build/check-app-standard.mjs <id>`。
4. 发布套件包后，运行时用 `capyclaw_app_install` 安装。

删：

1. 删掉 `layers/l3-suites/<id>/`；`npm run check:layers` 的 R1 完备性会一直报红，
   直到目录消失（或登记为 `ignoredPaths` / `sidecars`）。
2. **同时清理根 `package.json`** 里这个 app 的 `build:<ns>` / `assemble:<id>` /
   `check:assemble:<id>` / `test:all` 条目——这些脚本仍是手写的共享登记表，
   `npm run check:test-manifest` 会检查测试覆盖面，删 app 时漏删条目不会被自动发现。
3. 运行时删已安装的 app：先 `capyclaw_app_uninstall` dry-run 看计划，
   再 `dryRun:false` + `confirm:<id>`；需要清用户数据时才加 `purgeData:true`。

## 4. 当前缺口（诚实清单）

- **没有市场 UI**：只有工具面与只读 HTTP 面，宿主不提供搜索/详情页/一键安装按钮。
- **没有远程目录**：发现来源是「已安装」，不是「可安装」；要装什么得先知道 registry spec。
- **仓库侧删除仍需手改根 `package.json`**（构建/拼装/测试脚本是共享登记表）；
  运行侧卸载不影响仓库。
- starter manifest（`layers/l4-shell/capyclaw/manifest.js`）仍是手写 pin，
  改成声明驱动属于后续工作（P1）。