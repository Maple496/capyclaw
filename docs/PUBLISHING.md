# 发布到 npm

**本仓库只发布一个包：`@capyclaw/framework`。**

2026-12-11 起（用户规则，见 [AGENTS.md](../AGENTS.md)「仓库定位与 npm 同步范围」）：
以前会同步很多个分开的插件（基建库 / 桥 / skill / workbench / 工具链 / suite），
现在全部收敛进框架包；npm 上只更新框架，其余 `@capyclaw/*` 包不再发版。
app suite 后续迁到独立项目开发，届时同样不在本仓发布。
唯一例外（2026-12-17 用户授权）：应用商店（`app-store-workbench` + `app-store-skill-store-guide`）作为
内置成员随框架包一起发布，不再单独发 `@capyclaw/app-store-suite`。

## 一条命令

```bash
npm run release:framework                          # 装配 → 漂移检查 → pack → 自包含闸 → 真机三阶段（干跑，不发布）
npm run release:framework -- --fast                # 跳过真机验证（CI / 无网）
npm run release:framework -- --publish --confirm   # 真发布；同版本已在 registry 上则按字节幂等
```

顺序即失败即停：**assemble 永远由源码重算产物**，不允许拿旧产物发版。

## 前置条件

```bash
npm whoami        # 未登录则 npm adduser（或设 NODE_AUTH_TOKEN）
```

`@capyclaw` 作用域已存在；框架包 `publishConfig.access` 为 `public`。

## 为什么必须从拼装产物直接发

`@capyclaw/framework` 把成员与底座依赖闭包全部内联，靠 `bundledDependencies` 进 tarball
（`tooling/build/assemble-framework.mjs`）。`npm publish` 只认 `artifacts/framework/package`
里那份 `node_modules`；走 staging 复制会把 `node_modules` 剥掉，发出去就是空壳。
所以框架只走 `scripts/release/release-framework.mjs`，从拼装产物直接 `npm pack` / `npm publish`。

## 发布语义

- **证据**：`dist/release/framework-<版本>-<时间戳>.json`（`sourceHash`、tarball `sha256`、
  自包含检查与真机验证结果）。
- **幂等**：`--publish --confirm` 遇到同版本已在 registry 时不直接失败——比对 `dist.integrity`，
  字节一致按「已发过」跳过；不一致拒绝覆盖，请先升版本。
- **传播**：npm 的 PUT 返回 202 后还要异步传播才可见（实测十几分钟）。脚本轮询到可见为止
  （`CAPYCLAW_PUBLISH_GRACE_MS`，默认 15 分钟），再用 `dist.integrity` 证明 registry 上的字节
  就是本地验证过的那份。超时只代表「还没传播完」（证据里 `pendingPropagation`），
  用 `npm view @capyclaw/framework@<版本> version` 复核，**不要**当成失败重发。
- **漂移闸**：`sourceHash` 覆盖 12 个成员 + 依赖闭包内 21 个本地包的文件内容：只改代码不升版本时，
  `npm run check:assemble:framework` 会红；`--check` 还会逐个核对产物内闭包版本与文件内容。
- **发布前置**：`release:framework` 会先校验工作区干净（调试可 `--allow-dirty`）、拼装并跑
  `npm run check` 全量门禁，再打包/验证/发布；registry 探活非 404 失败会中止，不把网络错误当「版本不存在」。

## 版本

```bash
node scripts/release/bump.mjs @capyclaw/framework patch --write
npm run check:assemble:framework
```

bump 只动框架包（单包模式）。`--all` 是多包时代遗留，按本仓规则不再使用。
发版前 `npm run check:npm-table` 必须一致（清单由 `npm run gen-npm-table` 从框架包生成）。

## 真机验证

`scripts/sandbox/verify-framework-dsh.mjs` 在一次性 sandbox 里装 **npm 上的**框架与 suite 再跑
场景，分三阶段：A 只装框架；B 框架 + 全部 suite；C 卸载其中一套。`--fast` 跳过。
目前它引用的 5 个 suite（ppt / browser / canvas / rsp / mail）是已经发布的历史版本——
app suite 迁到独立项目后，这 5 个固定版本要继续复用还是一并移出，需要单独决定；
在那之前它验证的是「框架 + 现存已发布 suite」的兼容性。

## 已退役的发布路径

- **多包发布 `@capyclaw/version-sync`**（`versionsync_scan` / `versionsync_publish`）：不再使用。
  它读 profile 里链接的全部包，与「只发框架」相反；npm 侧永不「退役」，只是不再调用。
- **`@capyclaw/publisher`**：2026-11-30 退役，源码归档在 `archive/official/capyclaw-publisher/`。
- **逐包发布**（SUPPORT_LIBS 基建库、`@capyclaw/ppt-bridge` 等桥、skill、workbench、工具链）：
  2026-12-11 起停止关注。历史版本仍留在 npm，本仓不再发新版；需要时用
  `node scripts/release/deprecate-legacy.mjs` 干跑列出本仓 44 个 `@capyclaw/*` 非框架包，
  确认后加 `--apply` 逐个打 deprecate 标记（只打标记、不删包，可随时用
  `npm deprecate <pkg> ""` 撤销），而不是继续维护一条发布链。
- **环境清单 pin**：随 `capyclaw` 环境管理器于 2026-12-10 移除，不再存在。

## 其它套件（app suite）

browser / ppt / canvas / rsp / mail / unkernel / demo 等套件的源码**已迁出本仓**，位于同级独立仓
`../capyclaw-app-suites`（其内路径仍是 `layers/l3-suites/...`），与本仓通过 `@capyclaw/framework`
产物衔接；它们不是本仓的发布对象，也不在本仓演进。
