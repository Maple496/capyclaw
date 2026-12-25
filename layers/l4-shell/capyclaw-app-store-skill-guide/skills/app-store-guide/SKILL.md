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
- 用户要卸载应用、清除应用数据、看某个 app 的详情或调整展示顺序。

不适用：任务已被现有领域工具覆盖（直接进对应领域，别绕商店）；要改框架源码（商店不做这件事）。

## 新任务判断流程（核心）

1. `appstore_catalog`（可带 query/tag）拉目录。**逐条读 `intro`**：intro 写明这个 app 能解决什么任务、边界在哪。
2. 匹配判断：任务关键词 ↔ intro/capabilities/tags。命中 → 进入安装；没有命中 → 明确告诉用户「商店里没有能解决该任务的 app」，不要硬装。
3. `appstore_detail {id}` 看完整简介、capabilities、tools、来源（`sourceId`：`capyclaw-online` 在线 / `local` 本地回退目录）与安装状态 `installState`。
4. `appstore_install_preview {id}`（只读）看「将发生什么」：包名、版本、tarball、体积、写入的 profile、engines、数据目录、**权限**（`permissions[]`，risk `high` 的——子进程 / 桌面控制 / 凭据 / 麦克风——必须原样转述给用户；`permissionsDeclared:false` 表示目录与套件清单都没声明，要说「未声明」，不能说「没有权限」）。`installable:false` 时按 `code`（`NO_PACKAGE` / `ALREADY_INSTALLED` / `NO_BACKEND`）如实说明，不要继续。
5. **先向用户确认**预览内容，再 `appstore_install {id}`。工具面优先调用宿主注入的 `pluginManager.installBundle` 热应用（DSH 0.3.0-rc.5+ 自带 HMR）；宿主不支持热重载（未注入 `pluginManager`）时回退 CLI `dsh plugin add`。返回 `record.steps`（preflight / plugin-manager / verify 或 preflight / run / verify）与生效回执：`application:'applied'` → `hotEffectConfirmed:true / needsRestart:false`，**已热生效、无需重启**；`application:'restart-required'` → `needsRestart:true`（看 `restartReason`，已是写盘成功，重启 DSH 后生效）；回退 CLI → `needsRestart:true / restartReason:'no-plugin-manager'`。
6. 验证：`appstore_detail {id}` 的 `installState` 为 `enabled`、`installed:true`（profile 里已启用并装好）；**是否需要重启只看回执 `needsRestart` / `hotEffectConfirmed` / `restartReason`，不看状态名**。已热生效直接继续原任务；需重启则告知用户重启 DSH 后生效。然后按该 app 的 skill/工具面继续原任务。
7. 任务结束若用户不再需要：`appstore_uninstall_preview {id}` → 用户确认 → `appstore_uninstall {id}`（`purgeData:true` 会删应用数据，不可恢复，必须单独确认）。卸载同样优先 `pluginManager.removeBundle` 热卸载，回执判定同安装（`applied` 热生效 / `restart-required` 需重启 / 无管理器回退 `dsh plugin remove`）；本地 `link:` 开发包回退本地链接卸载，`needsRestart:true / restartReason:'linked-package'`。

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
| appstore_install | write | 真安装（预检 → 优先宿主 `pluginManager.installBundle` 热应用，缺席回退 `dsh plugin add` → 校验 → 记录），返回 `needsRestart / hotEffectConfirmed / restartReason`，需用户确认 |
| appstore_uninstall | write | 卸载（保护检查 → 优先 `pluginManager.removeBundle` 热卸载 / link 包本地卸载 / 缺席回退 `dsh plugin remove` → 校验 → 清记录），返回 `needsRestart / hotEffectConfirmed / restartReason`，需用户确认 |
| appstore_purge_data | write | 只清除应用数据、不卸载，需用户确认 |
| appstore_order | write | 已安装区 / 主区展示墙排序（scope=installed\|wall） |

HTTP 面同构：`/capyclaw/store/api/{status,catalog,app,state,install-preview,uninstall-preview,install,uninstall,purge-data,app-data,order,refresh,view,history}`，MCP 入口 `/capyclaw/store/mcp`。

## 目录来源与安装后端

目录来自 `CatalogSource` 注册表、安装走 `InstallBackend` 注册表（见 workbench/lib/sources.mjs）。
- `capyclaw-online`（http，realtime）：默认拉 `https://capyclaw.com/api/client/dsh-market/index.json`（DSH 插件市场索引 format-1，online 数据来自 `api/client/dsh-market/index.json`）；也兼容旧 `{apps:[...]}` 目录形状（如旧地址 `store/catalog.json`）。format-1 每条插件归一为商店 app：包名去 scope/去尾部 `-suite` 得 id，`versions` 按 `publishTimestamp` 取最新版本，`install.tarball` 按 npm registry 规则推导，文字字段用包内 `lib/catalog.json` 富化。不可达时回退本地缓存快照（`stale:true`），没有缓存则返回空、不影响本地源。**绝不抛错**。format-1 没有下载量/浏览量等数字字段：缺字段就显示「—」，不要当成 0；旧目录里的数字字段以在线目录为准。
- `local`（local）：包内 catalog.json 回退目录，只含文字元数据；缺数字字段时显示「—」，不要当成 0。
两源合并、同 id 在线优先；已退役的商店自身 `@capyclaw/app-store-suite` 在 format-1 归一与本地源 `listApps()` 中都会被过滤（`appstore_catalog` 不会返回 `app-store` 自己，`getApp('app-store')` 也查不到）。可用环境变量 `APP_STORE_CATALOG_URL` 或 suite 行配置 `config.catalogUrl` 覆盖地址；`config.catalogUrl: false` 关闭在线源（`config.catalogCachePath` 可改缓存文件位置，缺省 `plugin-data/app-store/catalog-cache.json`）。在线响应形状只有 `{apps:[...]}` 或 `{format:1, plugins:[...]}` 两种合法，其它报 `BAD_CATALOG`。

安装后端只有 `capyclaw-url`：**没有模拟安装**。目录条目带 `install.tarball`（或 `install.file`）才可安装，没有则 `appstore_install_preview` 返回 `installable:false / NO_PACKAGE`、`appstore_install` 报 `NO_PACKAGE`——如实告诉用户这个 app 暂时没有发布包，不要换别的办法装。

安装流程：预检（`NO_PACKAGE` / `DOWNLOAD_FAILED` / `INCOMPATIBLE_DSH` / `ALREADY_INSTALLED`；`broken` 例外——允许重新安装）→ 预览 → **优先宿主 `pluginManager.installBundle(tarball, { enabled:true, expected:{name,version} })`**（HMR 热应用；`application:'applied'` → `needsRestart:false / hotEffectConfirmed:true` 已热生效；`'restart-required'` → `needsRestart:true / hotEffectConfirmed:false / restartReason`；`'failed' | 'cancelled'` 或 reject → `PLUGIN_MANAGER_FAILED`，带 `application / managerError / steps`）→ 校验（包版本 + 启用列表 + node_modules 三处；不齐 → `VERIFY_FAILED`，用 `pluginManager.removeBundle(pkg)` 回滚并带 `rollback`）。**未注入 `pluginManager` 时回退 CLI**：记录 profile 快照 → `dsh plugin --profile <p> add <tarball>` → 校验（不齐 → `VERIFY_FAILED`，自动 `dsh plugin remove` 回滚并带 `rollback`）→ `needsRestart:true / hotEffectConfirmed:false / restartReason:'no-plugin-manager'`；DSH/pnpm 退出非 0 时用 `lib/cli-diagnostics.mjs` 归类错误码（见下）并带 `retryable / remedy / restored / stderrTail / diagnosticsLog`；若 DSH 已 `restored` 则不重复回滚，否则检查三处是否半成品并自动 remove 收尾。两种路径成功后都读回 installState 为 `enabled`（`/api/state`、工具、UI 同步显示已安装）；是否加载新插件以回执 `needsRestart / hotEffectConfirmed / restartReason` 为准。卸载：本地 `dependencies[pkg]` 为 `link:` 的包走本地链接卸载（`needsRestart:true / restartReason:'linked-package'`，不调用 `removeBundle`）；其余优先 `pluginManager.removeBundle(pkg)` 热卸载（判定同安装），未注入时回退 `dsh plugin --profile <p> remove <pkg>`（`restartReason:'no-plugin-manager'`）。同一 app 的安装/卸载进行中再点 → `OP_IN_PROGRESS`（带 op/phase），等它结束；不同 app 串行排队。卸载完成后 profile 立刻变化，各层读回 `not-installed` / `installed:false`。

## 失败如实上报

`NO_PACKAGE`（该 app 尚未发布安装包，不是安装故障）、`PLUGIN_MANAGER_FAILED`（宿主 `pluginManager` 安装/卸载失败、被拒绝或抛错；看 `application / managerError / steps`，如实转述，不要伪造成 CLI 失败或成功；`pluginManager` 缺席本身会自动回退 CLI，不报此码）、`INCOMPATIBLE_DSH`（运行中的 DSH 版本不满足 engines.dsh；**不可重试**，`remedy` 给出 allow-version 命令，是否承担风险由用户决定）、`BUNDLE_REJECTED`（DSH 拒绝启用；不可重试）、`INTEGRITY_MISMATCH`（包校验值不符；不可重试）、`TARBALL_UNREACHABLE`（网络/404；可重试一次）、`PROFILE_LOCKED` / `PROFILE_BUSY`（profile 正被占用；可稍后重试）、`OP_IN_PROGRESS`（同一 app 操作进行中，等它结束）、`DOWNLOAD_FAILED`、`NO_EXEC_PORT`（宿主缺 os.exec 端口）、`DSH_CLI_MISSING`（找不到 dsh 命令）、`PNPM_FAILED` / `DSH_CLI_FAILED`（dsh/pnpm 其它失败）、`DSH_CLI_TIMEOUT`（pnpm 可能仍在后台跑：先刷新看状态，不要马上重复安装）、`VERIFY_FAILED`（装后/卸后三处不齐：安装后已自动回滚，见 rollback）、`DEPENDENTS`（有已启用 bundle 依赖它，卸载被拒）、`STORE_SELF`（不能卸载商店自身）。失败返回里带 `retryable / remedy / restored / consistency / rollback / stderrTail / diagnosticsLog`，据此向用户说明下一步。不要伪造成功。

## 展示管理

- 商店界面只有一个应用网格（不再有已安装区/商店目录区/主区展示墙/最近查看分区，也没有拖动排序）：每张卡片底部只有「详情」+ 唯一动作按钮，按服务端 `app.installed === true` 分流——已安装 →「卸载」；未安装 →「安装」（没有可安装包时禁用并显示「暂无可安装包」）。详情卡底部同样按此规则。不显示来源/在线/本地/云端/已安装/已启用等角标徽章，详情不含「来源」块与安装状态行。
- `appstore_order {order:[ids]}` 仍可调整已安装区/目录顺序（`scope:'wall'` 为主区展示墙顺序），只是 UI 不再提供拖动入口。
- 详情卡内容＝catalog 的 intro/capabilities/tools/author/license/version/permissions + 下载量/浏览量/包大小/发布时间（不含来源与安装状态行）。没有评分。
- `appstore_catalog` 返回里的 `catalog.issues` 列出不符合目录规范（catalog.schema.json）的条目：`errors` 是形状/必填错误，`warnings` 是缺 `engines`/`author`/`license`/`permissions` 等建议字段。只报告不拦截；推荐 app 时若它有 warnings（尤其缺 `permissions`）可顺带提醒用户。
- 浏览历史（`/api/history`）仍由后端记录，但商店界面不再显示「最近查看」区；打开详情会匿名上报一次浏览（仅旧版商店目录 `/store/catalog.json`、`/store/index`、`/store/` 映射为 `POST <同前缀>/api/view`，失败静默）；新的 format-1 市场索引（`api/client/dsh-market/index.json`）没有上报端点，不上报。

## 边界

- 目录会联网拉取（GET 在线目录）；安装/卸载优先经宿主注入的 `pluginManager` 热应用（HMR），不支持时回退 DSH 的 CLI/pnpm 通道从 capyclaw.com 下载套件包；平台不保存插件本体；不修改框架源码；不替用户决定卸载或清除数据。
