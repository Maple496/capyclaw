# @capyclaw/framework

CapyClaw 的**环境框架**：装这一个包，基建服务、桌面外壳、环境管理器全部就位；app 套件（浏览器 / PPT / Canvas / RSP / 邮件 / 沙箱 …）仍然独立安装。

## 它包含什么

成员清单是 `package.json` 里的 `dsh.framework.members`，唯一来源；装配时逐个解析成实体包，内嵌进本包 `node_modules`，并把每个成员自己 `cordis.patch.yml` 里声明的行汇总成一份 `cordis.patch.yml`。

- 基建（经 `@capyclaw/core` 的同一份声明）：`foundation`、`tool-host`、`service-host`、`asset-service`、`service-broker`、`editor-host`
- 桌面外壳：`window-kit`、`session-keeper`、`session-tabs`、`caption-map`、`portal-hud` + `portal-hud-host`、`skin-clean`、`chat-slot`
- 入口与服务：`gateway`、`delegation-channel`
- 顶栏标签宿主与文件中心：`capyclaw-workbench`（tab-store 唯一真源 + `/capyclaw/session-tabs/{state,admit,close,move}` + running reconciler）、`capyclaw-file-center`（共享文件目录 + `/capyclaw/files` + `file_*` 工具）
- 环境管理器：`capyclaw`（`capyclaw_status` / `capyclaw_setup` / `capyclaw_sync` 等工具面）

> 2026-12-09 起顶栏标签宿主与文件中心是本框架的成员，不再由 app 套件 `@capyclaw/capyclaw-suite` 携带：顶栏和文件中心是每个 profile 都要的环境能力，只装 `@capyclaw/framework` 时顶栏标签必须能用，不能因为「没装额外 app」显示「宿主标签服务未就绪」。

## 它不包含什么

- **app 套件**：那些是工作台（浏览器、PPT、Canvas、RSP、邮件、沙箱、演示、展示墙），按需单独装。
- **第三方插件**：`billion-context`、`dsh-mobile-plugin` 这类不归本包所有，仍由环境清单单独管理。

## 安装

```bash
dsh plugin add @capyclaw/framework
```

**不要**在同一 profile 里再单独启用 `@capyclaw/core`、`@capyclaw/session-keeper`、`@capyclaw/session-tabs`、`@capyclaw/caption-map`、`@capyclaw/portal-hud`、`@capyclaw/skin-clean`、`@capyclaw/chat-slot`、`@capyclaw/window-kit`、`@capyclaw/gateway`、`@capyclaw/delegation-channel`、`@capyclaw/capyclaw-workbench`、`@capyclaw/capyclaw-file-center` 或 `capyclaw`：它们已经是本包的成员，行由本包统一声明；两个 bundle 各自声明同一行会让卸载被 `bundle-in-use` 守卫拒绝。同样不要再安装 `@capyclaw/capyclaw-suite`（已退役，成员已并入本包）。

从旧环境迁移时，先禁用上述独立包，再启用本包。

## 装配

```bash
npm run assemble:framework        # 生成 cordis.patch.yml + artifacts/framework/package
npm run check:assemble:framework  # 产物是否落后于源码 / 成员是否缺件
```

成员行不是手抄的：每个成员包的 `cordis.patch.yml` 是它自己那一行的唯一来源，框架只做汇总与冲突检测（同 id 不同 name/config 直接报错）。

## 发版

```bash
npm run release:framework                          # 装配 → 漂移检查 → pack → 自包含闸 → 真机三阶段（干跑，不发布）
npm run release:framework -- --fast                # 跳过真机验证（CI / 无网环境）
npm run release:framework -- --publish --confirm   # 真发布到 npm（同版本已存在则中止）
```

框架包必须从拼装产物直接 `npm publish`（`bundledDependencies` 才会进 tarball），不能走 version-sync。
证据落在 `dist/release/`：sourceHash、tarball sha256、自包含闸与真机三阶段结果。