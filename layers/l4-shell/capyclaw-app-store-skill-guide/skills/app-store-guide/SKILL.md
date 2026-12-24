---
name: app-store-guide
description: 应用商店：社区 app-suite 的目录/简介/安装/卸载/展示管理；新任务先读 app 简介判断能否靠安装新插件解决。
whenToUse: 用户要打开应用商店、装/卸载插件、给插件排序、问「有没有能做 X 的插件」，或新任务超出已装领域能力面时用它；已装领域的具体操作（做 PPT/写文档/开网页/看屏幕/收发邮件/跑沙箱）直接进对应领域，不要绕商店。
---

# 应用商店（app-store-guide）

社区 app-suite 的目录、简介、安装、卸载与展示管理。本技能教你**用商店解决新任务**：先判断、再预览确认、后安装验证。

## 什么时候用

- 来了一个新任务，而当前已装套件的能力面覆盖不了它（例如要处理 git 仓库、要翻译长文）。
- 用户问「有没有能做 X 的插件 / 应用商店里有什么 / 帮我装一个 X」。
- 用户要整理主区展示：排序、卸载、清除应用数据、看某个 app 的详情。

不适用：任务已被现有领域工具覆盖（直接进对应领域，别绕商店）；要改框架源码（商店不做这件事）。

## 新任务判断流程（核心）

1. `appstore_catalog`（可带 query/tag）拉目录。**逐条读 `intro`**：intro 写明这个 app 能解决什么任务、边界在哪。
2. 匹配判断：任务关键词 ↔ intro/capabilities/tags。命中 → 进入安装；没有命中 → 明确告诉用户「商店里没有能解决该任务的 app」，不要硬装。
3. `appstore_detail {id}` 看完整简介、capabilities、tools、来源（`sourceId`：`capyclaw-online` 在线 / `local` 本地回退目录）与安装状态 `installState`。
4. `appstore_install_preview {id}`（只读）看「将发生什么」：包名、版本、tarball、体积、写入的 profile、engines、数据目录。`installable:false` 时按 `code`（`NO_PACKAGE` / `ALREADY_INSTALLED` / `NO_BACKEND`）如实说明，不要继续。
5. **先向用户确认**预览内容，再 `appstore_install {id}`。返回 `record.steps`（preflight / run / verify）与 `needsRestart:true`——装进 profile 后需**重启 DSH** 才生效。
6. 验证：`appstore_detail {id}` 的 `installState` 为 `enabled`、`installed:true`（profile 里已启用并装好）；装完需重启 DSH，新版本才被宿主加载（是否需要重启看回执 `needsRestart`，不看状态名）。然后按该 app 的 skill/工具面继续原任务。
7. 任务结束若用户不再需要：`appstore_uninstall_preview {id}` → 用户确认 → `appstore_uninstall {id}`（`purgeData:true` 会删应用数据，不可恢复，必须单独确认）。

## 安装状态以 profile 为唯一事实

`installState` 只由 profile 的 `dsh.profile.bundles` + `node_modules`（及 dependencies）推导，商店的安装记录只说明「怎么装的」、不参与判定；同一 profile 状态下 `/api/catalog`、`/api/app`、`/api/state`、工具与 UI 给出的 `installed` 一致：

| 状态 | 含义 |
| --- | --- |
| `enabled` | 已启用：bundle 在启用列表且包已装（刚装完也直接是 enabled；是否需重启看回执 `needsRestart`） |
| `disabled` | 已停用：包在 profile 里但未启用，到插件管理里启用（商店不提供启用按钮） |
| `broken` | 损坏：启用列表里有它但包不在，重新安装 |
| `not-installed` | 未安装（profile 里没有；可安装） |
| `unknown` | 读不到 profile，无法判断 |

`installed:true` 即 profile 里已装：enabled / disabled / broken（`pending-restart` 仅作历史词汇保留，不再由商店推导）。

## 工具面

| 工具 | kind | 用途 |
| --- | --- | --- |
| appstore_catalog | read | 目录列表（query/tag/installedOnly 过滤；带 installState、views/size 等目录数据） |
| appstore_detail | read | 单个 app 的完整简介、安装状态与安装记录 |
| appstore_sources | read | 信息源/后端注册表；http 源附 meta（url/fetchedAt/stale/error/count），`stale:true`＝在线目录不可达、正在用缓存快照 |
| appstore_install_preview | read | 安装预览（只读、不发命令） |
| appstore_uninstall_preview | read | 卸载预览：依赖者、受保护原因、将被删的数据目录 |
| appstore_install | write | 真安装（预检 → `dsh plugin add` → 校验 → 记录），需用户确认 |
| appstore_uninstall | write | 卸载（保护检查 → `dsh plugin remove` → 校验 → 清记录），需用户确认 |
| appstore_purge_data | write | 只清除应用数据、不卸载，需用户确认 |
| appstore_order | write | 已安装区 / 主区展示墙排序（scope=installed\|wall） |

HTTP 面同构：`/capyclaw/store/api/{status,catalog,app,state,install-preview,uninstall-preview,install,uninstall,purge-data,app-data,order,refresh,view,history}`，MCP 入口 `/capyclaw/store/mcp`。

## 目录来源与安装后端

目录来自 `CatalogSource` 注册表、安装走 `InstallBackend` 注册表（见 workbench/lib/sources.mjs）。
- `capyclaw-online`（http，realtime）：默认拉 `https://capyclaw.com/store/catalog.json`；不可达时回退本地缓存快照（`stale:true`），没有缓存则返回空、不影响本地源。**绝不抛错**。下载量、浏览量、体积、发布时间等数字字段以在线目录为准。
- `local`（local）：包内 catalog.json 回退目录，只含文字元数据；缺数字字段时显示「—」，不要当成 0。
两源合并、同 id 在线优先。可用环境变量 `APP_STORE_CATALOG_URL` 或 suite 行配置 `config.catalogUrl` 覆盖地址；`config.catalogUrl: false` 关闭在线源（`config.catalogCachePath` 可改缓存文件位置，缺省 `plugin-data/app-store/catalog-cache.json`）。

安装后端只有 `capyclaw-url`：**没有模拟安装**。目录条目带 `install.tarball`（或 `install.file`）才可安装，没有则 `appstore_install_preview` 返回 `installable:false / NO_PACKAGE`、`appstore_install` 报 `NO_PACKAGE`——如实告诉用户这个 app 暂时没有发布包，不要换别的办法装。

安装七步：预检（`NO_PACKAGE` / `DOWNLOAD_FAILED` / `INCOMPATIBLE_DSH` / `ALREADY_INSTALLED`）→ 预览 → `dsh plugin --profile <p> add <tarball>` → 校验（包版本 + 启用列表，不通过 `VERIFY_FAILED` 且**不自动回滚**）→ 记录 → `needsRestart:true` → 读回 installState 为 `enabled`（`/api/state`、工具、UI 同步显示已安装）；重启 DSH 后宿主才加载新插件。卸载完成后 profile 立刻变化，各层读回 `not-installed` / `installed:false`。

## 失败如实上报

`NO_PACKAGE`（没有可安装包）、`INCOMPATIBLE_DSH`（运行中的 DSH 版本不满足 engines.dsh）、`DOWNLOAD_FAILED`、`NO_EXEC_PORT`（宿主缺 os.exec 端口）、`DSH_CLI_MISSING`（找不到 dsh 命令）、`DSH_CLI_FAILED`（dsh/pnpm 退出非 0）、`DSH_CLI_TIMEOUT`、`VERIFY_FAILED`、`DEPENDENTS`（有已启用 bundle 依赖它，卸载被拒）、`STORE_SELF`（不能卸载商店自身）。不要伪造成功。

## 展示管理

- 已安装区与商店共用同一份 installed 列表与 order；拖动排序 → `appstore_order {order:[ids]}`（`scope:'wall'` 为主区展示墙）。
- 详情卡内容＝catalog 的 intro/capabilities/tools/author/license/version + 下载量/浏览量/包大小/发布时间。没有评分。
- 「最近查看」来自本地浏览历史（`/api/history`）；打开详情会匿名上报一次浏览（`POST <在线目录 base>/api/view`，失败静默）。

## 边界

- 目录会联网拉取（GET 在线目录）；安装由 DSH 自己的 pnpm 通道从 capyclaw.com 下载套件包，平台不保存插件本体；不修改框架源码；不替用户决定卸载或清除数据。
