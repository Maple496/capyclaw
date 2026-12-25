# @capyclaw/app-store-suite（应用商店）

社区 app-suite 的目录 / 简介 / 安装 / 卸载 / 展示管理。目录 = 在线源（capyclaw.com）+ 本地源合并；安装后端只有 `capyclaw-url`
（真安装：**优先宿主注入的 `pluginManager`**（Cordis 服务，`installBundle` / `removeBundle`）热应用——`application:'applied'` 即热生效（DSH 0.3.0-rc.5+ 自带 HMR），`'restart-required'` 已写盘但需重启；`pluginManager` 缺席时回退 DSH 自己的 `dsh plugin --profile <p> add <套件包地址>` / `remove <包名>`（需重启）；本地 `link:` 开发包卸载走本地链接卸载并需重启）。**没有模拟安装**：目录里没有可安装包的条目不可安装（`NO_PACKAGE`）。
安装状态以 profile 为唯一事实（`enabled / disabled / broken / not-installed / unknown`；词汇表保留 `pending-restart` 但不再由商店推导）。商店 `state.json` 只是安装/卸载历史与展示顺序，不参与判定。

## 结构

- `workbench/`：宿主工作台表面（workbench@1，domain=app-store（R9：domain==app id），mountPath=/capyclaw/store）
  - `lib/sources.mjs`：**依赖倒置接缝**。`CatalogSource`（listApps/getApp/refresh/realtime/meta）与 `InstallBackend`（canInstall/preview/install/uninstall）两个接口 + 注册表；内置 `createHttpSource`（在线目录：DSH 插件市场 format-1 索引经 `normalizeDshMarketIndex` 归一并用包内 catalog.json 富化，也兼容旧 `{apps}` 目录；失败回退缓存快照、绝不抛错）、`npmTarballUrl`（npm registry 标准 tarball 地址）、`createLocalSource`（id `local`，包内 catalog.json 回退目录）、`createUrlBackend`（唯一安装后端 `capyclaw-url`，参数 `pluginManager` 可选；返回 `hotApply: !!manager`）。有 `pluginManager` 时：预检 `preflightInstall` → `manager.installBundle(tarball, { enabled:true, expected:{name,version} })` → 校验 `verifyInstalled`（不通过用 `manager.removeBundle(pkg)` 回滚，`rollback:{ok,error?}` → `VERIFY_FAILED`）；`application:'applied'` → `needsRestart:false / hotEffectConfirmed:true`，`'restart-required'` → `needsRestart:true / hotEffectConfirmed:false / restartReason`，`'failed' | 'cancelled'` 或 reject → `PLUGIN_MANAGER_FAILED`（`incompatible*` → `INCOMPATIBLE_DSH`，`already-installed*` → `ALREADY_INSTALLED`；带 `managerError / application / steps`）。未注入 `pluginManager` 时回退原 CLI 路径：记录 profile 快照 → `dsh plugin add` → 校验 `verifyInstalled`（`needsRestart:true / hotEffectConfirmed:false / restartReason:'no-plugin-manager'`；失败用 `lib/cli-diagnostics.mjs` 把 DSH 原文归类为稳定错误码（`INCOMPATIBLE_DSH` 带 allow-version remedy / `PROFILE_LOCKED` / `PROFILE_BUSY` / `TARBALL_UNREACHABLE` / `INTEGRITY_MISMATCH` / `PNPM_FAILED`），带 `retryable / remedy / restored / stderrTail / diagnosticsLog`；命令退出 0 但三处不齐 → `VERIFY_FAILED` 并自动 `dsh plugin remove` 回滚（`rollback.ok`）；DSH 已 `restored` 时不重复回滚）。卸载分两种来源：`dependencies[pkg]` 以 `link:` 开头的本地链接安装 → **本地链接卸载**（删 dependencies 条目、从 `dsh.profile.bundles` 摘掉、删除 junction 符号链接本身不删目标目录、写回 package.json、不经 pnpm/DSH CLI/pluginManager；`needsRestart:true / hotEffectConfirmed:false / restartReason:'linked-package'`）；其余有 `pluginManager` 时 `manager.removeBundle(pkg)` → `verifyRemoved`（`applied` 热生效 / `restart-required` 需重启 / `failed | cancelled | reject` → `PLUGIN_MANAGER_FAILED` / 校验不通过 `VERIFY_FAILED`），无 `pluginManager` 时回退 `dsh plugin remove` → `verifyRemoved`。store 层：同一 app 的安装/卸载**互斥**（进行中再点 → `OP_IN_PROGRESS`，带 op/phase）、不同 app 串行排队、`inflightOps()` 暴露阶段；`broken`（启用列表里有它但包丢失）允许**重新安装**：先清残留再装，`record.reinstalled:true`，enabled/disabled 仍 `ALREADY_INSTALLED`。
  - `lib/install-state.mjs`：安装状态机（读 profile 的 `dsh.profile.bundles` + `node_modules`）、依赖者扫描 `scanDependents`、商店自身保护 `STORE_SELF`。
  - `lib/history.mjs`：浏览历史 `history.json`（`{count,lastAt}`，最近查看排序）。
  - `lib/store.mjs`：目录聚合（所有 activeSources 并行、按 app.id 先到先得去重 → 在线源先注册即在线优先）、安装/卸载预览、安装状态、浏览历史、展示排序；状态原子落盘 `<profileDir>/plugin-data/app-store/state.json`。启动时一次性清掉模拟安装时代的记录（`backend=local-demo` / `simulated:true`）。
  - `lib/tools.mjs` + `lib/routing.mjs`：AI 工具面 `appstore_*`（catalog/detail/sources/install_preview/install/uninstall_preview/uninstall/purge_data/order）与领域路由。
  - `lib/workbench.mjs`：HTTP 面 `/api/*` + MCP `/mcp` + 静态 UI。
   - `ui/`：商店界面只有一个应用网格（`#catalogGrid`）：头部 logo/标题/一句说明/刷新按钮 + 搜索/标签过滤 + 详情卡 + 安装/卸载预览确认弹窗。不再分区（无已安装区/商店目录区/主区展示墙/最近查看），也不显示来源/在线/本地/云端/已安装/已启用等角标徽章；详情不含「来源」块与安装状态行。卡片与详情底部只放「详情」+ 唯一动作按钮，按服务端 `app.installed === true` 分流：已安装 →「卸载」；未安装 →「安装」（没有可安装包时禁用并显示「暂无可安装包」）。卡片与详情显示 downloads / views / size / publishedAt，缺字段显示「—」，没有评分。
   - `lib/catalog.json`：本地回退目录（18 条，只含文字元数据 + install，含 intro 供 AI 判断新任务；其中 `app-store` 自引用条目保留作占位、版本同步 0.3.0，运行时 `createLocalSource().listApps()` 过滤掉它）；下载量/浏览量/体积/发布时间以在线目录为准。静态内容放 lib/ 才能进拼装产物（data/ 被拼装器当运行时状态剔除）。
   - `lib/catalog.schema.json` + `lib/catalog-validate.mjs`：目录形状的唯一真源（draft 2020-12，在线/本地目录共用）与同义的手写校验器（不引 ajv）。两级：`errors`=必填/形状错误，`warnings`=缺建议字段（`engines` / `author` / `license` / `permissions`）。**只报告不拦截**：`store.catalogReport()` 在每次合并目录后产出 `{ entries, errorCount, warningCount, issues }`，`appstore_catalog` 的 `catalog`、`appstore_detail` 的 `catalogIssues`、`GET /api/catalog` 的 `catalog` 透出；单测 `catalog-validate.test.mjs` 保证随包 catalog.json 零 error。CI 可用 `validateCatalogDocument` 卡在线目录。
   - `lib/permissions.mjs`：权限词表与归一（`subprocess` / `desktop-control` / `credentials` / `microphone` 为 high，`network` / `filesystem` 为 medium，`http` / `tools` / `workbench` 为 low）。来源两级：目录条目 `permissions`（source=catalog）→ 套件 `dsh-suite.json` 各成员 `requires.capabilities` + 成员/外壳 `package.json` 的 `dsh.requires.capabilities`（source=manifest，`datadirs.mjs` 的 `readPermissions` 按 **已装包 → 工作区真源 → 拼装产物** 读取）。安装预览（`appstore_install_preview` / `/api/install-preview`）返回 `permissions[]` + `permissionsDeclared` + `permissionsNote`；都没声明时 `permissionsDeclared:false`，UI 与 AI 必须如实说「未声明」。详情卡与安装确认弹窗按风险分色显示权限 chip。
- `skill/`：`app-store-guide` 技能——新任务先读 intro 判断能否靠安装解决，再预览、确认、安装、验证。

## 命令

```bash
npm run suite:validate   # suite-kit 校验清单
npm run suite:compose    # 生成 cordis.patch.yml
npm test                 # workbench 单测（install-state/sources/store/tools/url-backend/ui）
```

## HTTP 面

`/api/status`、`/api/catalog`、`/api/app`、`/api/state`、`/api/install-preview`、`/api/uninstall-preview`、
`/api/install`、`/api/uninstall`、`/api/purge-data`、`/api/app-data`、`/api/order`、`/api/wall-*`、`/api/refresh`、
`/api/view`（POST `{id}`：记一次查看 + 匿名上报）、`/api/history`（最近查看）。
`/api/catalog` 与 `appstore_catalog` 附 `catalog`（目录规范报告，只列有问题的条目）；`/api/status` 含 `hotApply`（是否已接入宿主 `pluginManager`），其 `capabilities` 含原有 `catalogSchema` / `permissions` 等项，接入热应用时追加 `hotApply`。`/api/install` 与 `/api/uninstall` 响应透传 `needsRestart / hotEffectConfirmed / restartReason`（`/api/uninstall` 不再写死 `needsRestart:true`）。
业务错误码 → 状态码：参数类 400；`NO_PACKAGE` / `NO_BACKEND` 501；`ALREADY_INSTALLED` / `NOT_INSTALLED` / `INCOMPATIBLE_DSH` / `BUNDLE_REJECTED` / `INTEGRITY_MISMATCH` / `OP_IN_PROGRESS` / `DEPENDENTS` / `STORE_SELF` 409；
`PROFILE_LOCKED` / `PROFILE_BUSY` 423（可重试）；`NO_EXEC_PORT` / `DSH_CLI_MISSING` 500；`DSH_CLI_FAILED` / `PNPM_FAILED` / `TARBALL_UNREACHABLE` / `VERIFY_FAILED` 502；`DSH_CLI_TIMEOUT` 504。
失败响应统一带诊断字段（`retryable / remedy / restored / exitCode / stderrTail / diagnosticsLog / consistency / rollback / steps` 等），UI 与 AI 工具面都透出；`GET /api/ops` 返回进行中的安装/卸载与阶段。

## 安装/卸载热生效（宿主 pluginManager 优先）

- `host.pluginManager`（foundation workbench 适配器注入的 Cordis 服务，由 `setup({ host })` 经独立参数传给 `createStoreWorkbench`）同时具备 `installBundle` / `removeBundle` 时，`createUrlBackend` 标记 `hotApply:true` 并优先调用它（不经过 `os.exec.spawn` / CLI）。
- 生效判定以回执为准：`application:'applied'` → `needsRestart:false`、`hotEffectConfirmed:true`；`application:'restart-required'` → `needsRestart:true`、`hotEffectConfirmed:false`、`restartReason` 透传；`failed / cancelled / reject` → `PLUGIN_MANAGER_FAILED`（带 `managerError / application`；`incompatible*` → `INCOMPATIBLE_DSH`，`already-installed*` → `ALREADY_INSTALLED`）；安装后校验不通过 → `VERIFY_FAILED` + `rollback`（用 `removeBundle` 回滚）。
- `pluginManager` 缺席 → 回退 CLI：`needsRestart:true`、`hotEffectConfirmed:false`、`restartReason:'no-plugin-manager'`（安装/卸载均校验 profile 后返回）。
- 本地 `link:` 开发包卸载仍走本地链接卸载：`needsRestart:true`、`hotEffectConfirmed:false`、`restartReason:'linked-package'`，不调用 `pluginManager.removeBundle`。
- 预览：`installPreview.hotApply` 与 `uninstallPreview.hotApply` 表示当前后端/安装来源是否可热应用；`link:` 包即使后端接入了管理器也为 `false`。`needsRestartNote` 只作中性说明（“支持 HMR 热重载时立即生效；否则重启 DSH 后生效”），不预设结果。
- UI 与工具面均按响应/`record` 的 `hotEffectConfirmed`、`needsRestart`、`restartReason` 决定提示，不再一律提示重启或写死 CLI 命令。

## 在线目录

- 缺省地址 `https://capyclaw.com/api/client/dsh-market/index.json`（DSH 插件市场索引 format-1：`{format:1, title, description, plugins:[{name, title, description?, author?, homepage?, repository?, metadata?:{keywords?}, versions:[{version, publishTimestamp, source, engines?:{dsh?}}]}]}`）。
- 两种响应形状都接受：
  - **旧目录** `{apps:[...]}`（同 `lib/catalog.json` 的 apps；如旧地址 `https://capyclaw.com/store/catalog.json`）：原样使用，向后兼容。
  - **format-1 市场索引**：`normalizeDshMarketIndex` 把每个插件归一成商店 app——包名恰为 `@capyclaw/app-store-suite`（已退役的商店自身）的插件直接跳过（不显示自己）；其余包名去 scope、去尾部 `-suite` 得 `id`（非法/空跳过，按 id 去重先到先得）；`versions` 按 `publishTimestamp`（Unix 秒）降序取最新版本，`publishedAt` 为该版本 ISO 时间，`engines.dsh` 只在最新版本声明时保留到 app 与 install；`install = {backend:'capyclaw-url', package, version, tarball}`，tarball 由 `npmTarballUrl` 按 npm registry 规则推导（`https://registry.npmjs.org/<包名>/-/<裸包名>-<版本>.tgz`，scoped 包文件名去 scope）。文字字段优先用包内 `lib/catalog.json` 同 id/同 package 的条目富化（name/tagline/intro/tags/capabilities/tools/icon/color/license/community），未命中用插件 title/description/metadata.keywords 与默认值（icon `🧩`、color `#5b9bd5`、community `false`）。**不产出 downloads/views/size/stats**（没有数据源：缺字段 UI 显示「—」，不伪造 0）。本地回退源 `createLocalSource` 的 `listApps()` 同样过滤 `package === '@capyclaw/app-store-suite'` 的条目（`getApp('app-store')` 返回 null），避免已退役的独立商店套件在商店里重复出现/自己装自己。
  - 两者都不匹配 → `BAD_CATALOG`（错误消息说明两种合法形状）。
- 覆盖：环境变量 `APP_STORE_CATALOG_URL` 或 suite 行 `config.catalogUrl`；关闭：`config.catalogUrl: false`。
- 富化目录：`createHttpSource({ enrichCatalogPath })` 缺省为包内 `lib/catalog.json`（仅收到 format-1 时懒读；读不到只警告不阻断，按无 fallback 归一）；传 `null` 关闭，传数组则直接作为 fallbackApps。
- 缓存：`config.catalogCachePath`，缺省与 statePath 同目录 `catalog-cache.json`（原子写 tmp+rename）；缓存写 `{source:{...响应 source, id, url, format?}, fetchedAt, apps}`（format-1 存归一后的 apps，source 带 `format:1`）。在线不可达 → 用缓存，`stale:true`；无缓存 → 返回 `[]`，本地目录照常。
- 观测：`GET /api/status` → `online:{url,fetchedAt,stale,error,count}`；`appstore_sources` 的 http 源附 `meta`；`POST /api/refresh` 清缓存重拉。
- 安装后端 `capyclaw-url`：平台不下载、不存插件本体；`host.pluginManager` 存在时把 tarball 地址交给 `pluginManager.installBundle` 热应用（卸载走 `removeBundle`），缺席时回退 DSH 的 `dsh plugin add/remove`。
- 浏览上报：**仅旧版商店目录**（pathname 以 `/store/catalog.json`、`/store/index`、`/store/` 结尾）映射为 `POST <同前缀>/api/view {id}`（`catalog.json` 换成 `api/view`，query/hash 透传），3s 超时、失败静默，同一页面会话同一 app 只报一次；`config.reportViews:false` 关闭，`catalogUrl:false` 时没有上报地址。新的 format-1 市场索引（`…/api/client/dsh-market/index.json`）没有 `/api/view` 上报端点：`viewReportUrl` 返回 `null`、不上报（`/api/status` 的 `viewReport:{url:null,enabled:false}`）。
