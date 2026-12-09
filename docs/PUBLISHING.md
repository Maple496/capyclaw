# 发布到 npm

**本仓库默认不发布任何东西。** 仓库职责到 `dist/` 产物为止；npm 发布由 dsh 内的
**`@capyclaw/version-sync` 插件**执行（`versionsync_*` 工具面，源在独立仓
`capyclaw-plugins/capyclaw-version-sync`）。旧的 `@capyclaw/publisher` 已于 2026-11-30 退役，
源码归档在 `archive/official/capyclaw-publisher/`，不再作为发布路径。

唯一例外是环境框架包 `@capyclaw/framework`：它必须从拼装产物直接 `npm publish`
（否则 `bundledDependencies` 会被剥掉），用 `npm run release:framework`，见「框架包」一节。

## 前置条件

```bash
# 1. npm 账号已登录（一次性，发布机/dsh 宿主机）
npm whoami        # 未登录则 npm adduser（或设 NODE_AUTH_TOKEN）

# 2. 组织 @capyclaw 已创建（作用域包需要）
# https://www.npmjs.com/org/create
```

## 发布流程（dsh 内）

本机 profile 已装（桌面 profile 的 `bundles` 里有 `version-sync`，符号链接指向独立仓
`capyclaw-plugins/capyclaw-version-sync`）；换机器时先装：

```bash
dsh plugin add @capyclaw/version-sync
```

在 dsh 里对 AI 说「扫描一下哪些包该发布 / 同步发布」，对应工具调用：

> 工具读的是**当前 dsh profile 里安装的包**（本仓各目录以符号链接接进 profile），
> 没有 `root` 参数。suite 的链接指向 `artifacts/suites/<id>/package`，所以先
> `npm run assemble` 再发布；否则发出去的还是上一次的拼装产物。

1. `versionsync_scan` — 只读：逐包比对本地版本与 npm，给出
   ahead（可发）/ in-sync / behind / diverged / unpublished / unreadable。
   `checkRegistry:false` 可离线只列本地版本。
2. `versionsync_publish({ confirm: true })` — 真发布；不带 `confirm` 时只做
   `npm publish --dry-run` 预演。依赖按拓扑排序，被依赖者先发；`only` 限定单包，
   `tag` 指定 dist-tag（默认 latest），`maxPackages` 限制单次数量。
3. `runningsnapshot_scan` / `build` / `publish` — 把当前正在运行的插件清单打成
   一份可安装快照包（`@capyclaw/capyclaw-snapshot`），用于复刻环境；`confirm` 前同样只预演。

支撑库（`scripts/lib/publish-set.mjs` 的 `SUPPORT_LIBS`，共 5 项）：
plugin-kit / suite-kit / document-workbench / host-shell / portal。它们先于功能包发布。

## 环境清单 pin：发版时自动前移

`capyclaw` 管理器装什么，由 `layers/l4-shell/capyclaw/manifest.js` 每行 `spec` 的 pin 决定；
pin 停在旧版本时，装新 profile 的机器拿到的还是旧包。`npm run release` 因此把
`refresh-manifest-pins` 放在第一步（`scripts/release/release.mjs` 的 `STEPS[0]`）：

```bash
npm run manifest:pins          # 只报告：registry 上有更新的行 + 差值
npm run manifest:pins:apply    # 前移 pin（release 自动跑这一步）
```

- **只进不退**：pin 已比 registry 新（本次发版刚 bump）时保持不动；跨大版本只报告、不改写
  （大版本跳变是决策，不是自动动作）。
- 查不到的行（private 包 / 未发布）打印 `skip: not on registry`，不视为失败。
- 查到的版本按 semver 同主版本号前移，写入 `manifest.js` 后由既有单测
  （`layers/l4-shell/capyclaw/test/package.test.mjs`）守住「pin 与 optional/provider 契约」。

## 发布内容：suite 发已拼装产物，其它包按 `files` 原样发

`npm publish` 会剥离 `node_modules`，所以「发出去的东西必须自带依赖」是第一条约束：

| 包类型 | 从哪里发 | 依赖从哪来 |
|---|---|---|
| 真 suite（`dsh-suite.json` 含成员） | profile 链接的 `artifacts/suites/<bridge>/package` | `npm run assemble` 已把成员与依赖闭包内联、路径改写、写好 `bundledDependencies` |
| 其它包（workbench / skill / 公共插件 / 支撑库） | profile 链接的源码目录（如 `layers/l0-foundation/capyclaw-plugin-kit`、`layers/l4-shell/capyclaw-plugin-drop`） | 装机时由 `dsh plugin add` 按 `package.json` 从 registry 解析（依赖本身已在 npm 上） |

version-sync 的发布动作（`lib/publish.mjs:303-386`）：把待发包**复制到临时 staging**、按本次要发的
本地版本改写 manifest 里的依赖版本，再跑 `npm pack --dry-run` 与内容闸（package.json 必在包内、
UTF-8 合法、无密钥/绝对路径泄漏、依赖不得残留 `file:`/本地 spec），通过后 `npm publish`
（始终 `ignoreScripts`）。它**不做**依赖内联——那是 assemble 的事。

因此：

- 发 suite 前**必须先跑 `npm run assemble`**，否则 profile 里链接的还是上一次的拼装产物；
- 支撑库（plugin-kit / suite-kit / document-workbench / host-shell / portal）必须先于功能包发，
  version-sync 按拓扑排序，被依赖者先发。

## 框架包：`npm run release:framework`（唯一不经 version-sync 的发布路径）

`@capyclaw/framework` 把成员与底座依赖闭包全部内联，靠 `bundledDependencies` 进 tarball；
version-sync 的 staging 会 `copyTree` 掉 `node_modules`（与 0.1.9 套件空壳同一形状），
所以框架必须从 `artifacts/framework/package` 直接发：

```bash
npm run release:framework                          # 装配 → 漂移检查 → pack → 自包含闸 → 真机三阶段（干跑）
npm run release:framework -- --fast                # 跳过真机验证（CI / 无网）
npm run release:framework -- --publish --confirm   # 真发布；同版本已在 registry 上则中止
```

- 证据：`dist/release/framework-<版本>-<时间戳>.json`（sourceHash、tarball sha256、自包含与真机结果）。
- 发布是幂等的：`--publish --confirm` 遇到「同版本已在 registry 上」不会直接失败——先比对
  `dist.integrity`，字节一致就按「已经发过」跳过并照样落证据，不一致才拒绝覆盖（请先升版本）。
- npm 的 PUT 返回 202 后，新版本还要经过异步传播才可见（实测十几分钟）。脚本会轮询到可见为止
  （`CAPYCLAW_PUBLISH_GRACE_MS`，默认 15 分钟），可见后再核对 registry 的 `dist.integrity` 与本地
  tarball 完全一致，才算发布成功；超时只说明「还没传播完」，证据里记 `pendingPropagation`，
  稍后用 `npm view @capyclaw/framework@<版本> version` 复核即可，**不要**当成发布失败重发。
- 真机验证可单独跑：`node scripts/sandbox/verify-framework-dsh.mjs --tarball <tgz>`；它用干净
  `DSH_HOME` + `dsh --from-default-profile web` 默认底座，三阶段（仅框架 / 框架 + 7 套件 / 卸一个套件）。
- `sourceHash` 覆盖成员**文件内容**：只改代码不升版本，`npm run check:assemble:framework` 也会红。
- 自包含闸对框架同样生效：`node scripts/checks/check-self-contained.mjs --framework`。

仓内分发件（`artifacts/dist` 的 zip 与 `artifacts/framework/package`）另有一道自包含闸：`node scripts/checks/check-self-contained.mjs`
用真实 `npm pack --dry-run` 断言直接依赖与传递闭包都在 tarball 内（`npm run release` 的第 4 步
就是它；`npm run check` 不含这一步）。框架包可用 `--framework` 只查它，`--suites` 会把两者一起查。

## 版本管理

用统一 bump 工具（默认 dry-run，`--write` 落盘；取代了旧的手改清单脚本）：

```bash
node scripts/release/bump.mjs @capyclaw/ppt-skill-narrative patch --write  # 单包（npm 名或目录名）
node scripts/release/bump.mjs --all patch --write                          # 全部可发布包
node scripts/release/bump.mjs @capyclaw/ppt-suite --set 2.5.0 --write      # 显式设版本
node scripts/release/bump.mjs --sync-refs --write    # 把各 dsh-suite.json 的 ^ 引用收口到本地当前版本
```

- bump 会同时更新：`package.json`、bridge 构建脚本的 SKILL_PACKAGES 表行、
  workbench 的 `contract.mjs` `PACKAGE_VERSION`、suite 的 `dsh-suite.json` 顶层 version；
  **不动引用**（引用跟踪 npm 已发布版本，何时收口用 `--sync-refs`）。
- bump 落盘后：`npm run build`（重生成 lock/契约快照）→ `npm run gen-registry`。
- PPT skill 包的 version/files/publishConfig 由 `build-plugin.mjs` 生成，不要手改
  （版本经 bump 工具改表行，不直接改产物）。
- `@capyclaw/ppt-workbench` 等四个 workbench（ppt / canvas / browser / wall，
  `layers/l3-suites/{ppt,canvas,browser,wall}/src/mcp/contract.mjs`）的版本必须与各自 `src/mcp/contract.mjs`
  的 `PACKAGE_VERSION` 一致（构建脚本强校验，bump 工具会同步更新）。

## 常见问题

- **扫描结果不对**：`versionsync_scan` 的 ahead/behind/diverged 按 npm 已发布版本比对；
  `unpublished` 表示本地包还没上过 npm。先确认没有本地手工改版本导致 diverged。
- **可安装性**：dry-run 自带 pack 闸（`npm pack --dry-run`，断言 package.json 必在包内）；
  main/patch 的可达性由仓内 `npm run check:exports` / `npm run check:patches` 保证。
  沙箱级全量安装验证走本仓 `npm run verify:install`。
- **zip 分发**：`npm run release-all` 的产物在 `dist/`（gitignored），
  整源包用 `npm run release-source`，标准校验用 `npm run verify-source`。

### npm 侧已知限制（2026-11 实测）

- **新建包名 429**：短时间连续创建多个新包名会触发 registry 的账号/网络级限流，
  报错形如 `429 ... as user undefined: rate limited exceeded`。已有包发新版本不受影响。
  冷却窗口实测超过 17 小时（约 24 小时），期间只能等待；补发时逐包 `only` 发布即可。
- **暂存版本冲突**：个别包的发布会进 registry staged 区（未立即上架），
  再发同版本报 `409 Cannot publish over previously staged version "x.y.z"`。
  查看/批准需 npm ≥ 11.15 的 `npm stage list|approve`（批准要 2FA），
  或到 npmjs.com 的 Staged Packages 页操作；无法操作时**升 patch 版本重发**最省事：
  `node scripts/release/bump.mjs <pkg> patch --write && npm run build`
- 发布后 `npm view <pkg> version` 可能短暂滞后（registry 副本），以 `versionsync_publish`
  的逐包结果为准，稍后复核。
