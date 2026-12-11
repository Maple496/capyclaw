# npm 全量发布轮次报告（2026-11-26）

> 2026-11-30 补注：`@capyclaw/publisher` 已归档（源码在 `archive/official/capyclaw-publisher/`），当时的发布入口是 dsh 内的 `@capyclaw/version-sync`（`versionsync_scan` / `versionsync_publish`）。下文命令与数字记录的是 2026-11-26 当时的状态；文中提到的 `check-publisher-parity` 脚本也已随 publisher 归档一并删除。
>
> 2026-12-11 补注：发布策略已收敛为**只发 `@capyclaw/framework`**（`npm run release:framework`，见
> [PUBLISHING.md](PUBLISHING.md)）；`version-sync` 多包通道同时停用。本文是历史记录，不要再照此发版。

本轮目标（用户原话）：「把所有在 npm 上落后的版本全部推送上去，确保我之后通过 capyclaw
环境管理器能够直接运行最新版本」。

结论先说：**59 个可发布包全部在 registry 上，且每个包的 `dist-tags.latest` 都指向本地当前版本；
六个套件从 registry 安装后成员完整、可直接加载**。验证矩阵与证据见 §6。

---

## 1. 起点：55 个包「版本号已占、内容不同」

发布前的客观状态（`.tmp/npm-audit.json`，逐包比对 `registry.npmjs.org/<name>` 与本地
`package.json`）：

| 分类 | 数量 | 含义 |
| --- | --- | --- |
| BUMP-AND-PUBLISH | 55 | 本地版本号在 npm 上已存在，但 tarball 内容不同（npm 禁止同版本重发） |
| PUBLISH | 3 | 本地版本高于 npm latest，可直接发 |
| PUBLISH-NEW | 1 | 从未发布过的新包 |
| LOCAL-BEHIND | 0 | 本地落后于 npm 的包：没有 |

3 个「可直接发」是 `@capyclaw/capyclaw@0.14.17`、`session-keeper@0.8.0`、`session-tabs@0.10.0`；
1 个新包是 `@capyclaw/capyclaw-file-center@0.1.0`（`../capyclaw-app-suites/layers/l3-suites/capyclaw/file-center`，
上一轮发布收尾时才随 `capyclaw-suite` 一起纳入成员）。

`publisher_preview` 当时报 `version-drift 55` + `would-publish 4`，与审计口径一致。

## 2. 升版：用仓库自带工具，不手改版本号

55 个包逐个走 `scripts/release/bump.mjs <name> patch --write`（先 dry-run 55/55 通过再落盘，
55/55 成功）。该脚本会正确改写各包真实版本源，而不是只改 package.json：

- 普通包：`package.json` + 自身 `dsh-suite.json` 自条目；
- skill 包：bridge `build-plugin.mjs` 的 `SKILL_PACKAGES` 表项；
- workbench：`src/mcp/contract.mjs` 的 `PACKAGE_VERSION`；
- editor：`editorPackage.version`；
- suite：`build-plugin.mjs` 的 `suiteVersion` / `SUITE_VERSION`。

随后 `node scripts/release/bump.mjs --sync-refs --write` 同步 6 个清单里对本地包的 `^` 引用，
让 `foundation ^0.1.15` / `plugin-kit ^0.2.13` / `service-host ^0.1.12` 等与已发布版本对齐。

升版后必须重跑的下游链（顺序不能变）：

```
npm run build            # 重建各 bridge 产物（artifact 内的版本号取自源码，不是手改）
npm run assemble         # ppt / canvas / browser / wall
npm run assemble:capyclaw
npm run assemble:rsp
npm run gen-registry     # meta/capyclaw-registry.json
node scripts/release/gen-npm-table.mjs
npm run release-all      # 各包 zip + index.json
npm run release-source   # dist/source 整源包（必须晚于最新 zip，否则 check:outputs 报陈旧）
```

## 3. 事故一：4 个包「发布成功但 registry 查不到」

`publisher_execute` 返回 `{published: 59}`，逐包 status 都是 `published`；但事后按版本端点
（`/<name>/<version>?write=true`，绕过 doc 缓存）复核，有 4 个包查不到：

```
@capyclaw/ppt-suite@2.5.75
@capyclaw/ppt-workbench@2.5.75
@capyclaw/browser-suite@0.2.45
@capyclaw/canvas-suite@0.3.47
```

它们的 `time` 元数据里完全没有这些版本、也没有 unpublished 标记 —— 等于从未落库。

手工重发同版本，得到决定性证据：

```
npm error code E409
npm error 409 Conflict - PUT https://registry.npmjs.org/@capyclaw%2fppt-suite
npm error   - Cannot publish over previously staged version "2.5.75".
```

npm 11 的发布走 **staged / processing 管线**：`npm publish` 返回成功后版本仍可能在 registry
不可见数分钟（实测正常包 4.6–20.0 分钟）；极少数包会「staged 但永不转正」，此时既不可见也不可
同版本重发。这一步用 `npm --version` = 11.6.2 复现，`npm` CLI 没有可用于查看/推进 staged 队列的
子命令。

处置：给这 4 个包再升一个补丁号重发。第二轮：

| 包 | 第二轮版本 | 结果 |
| --- | --- | --- |
| `ppt-suite` | 2.5.76 | 14.7 分钟后可见 |
| `ppt-workbench` | 2.5.76 | 4.8 分钟后可见 |
| `browser-suite` | 0.2.46 | 30 分钟仍不可见（判定卡死） |
| `canvas-suite` | 0.3.48 | 30 分钟仍不可见（判定卡死） |

第三轮只重发卡死的两个：`browser-suite@0.2.47`（4.6 分钟可见）、
`canvas-suite@0.3.49`（20.0 分钟可见）。至此 4 个包全部上架。

补发时复用 publisher 自己的 `preparePublishDir`，保证发出的 tarball 与正式发布路径完全一致
（suite 用 `../capyclaw-app-suites/artifacts/suites/<id>/package` 的自包含产物，插件走 `stagePlugin` +
`makeSelfContained`）。脚本见 `.tmp/publish-set.mjs`，日志写入
`.tmp/publish-set-result.json`。

## 4. 事故二：publisher 的两个真实缺陷（已修）

`layers/l4-shell/capyclaw-publisher/server/impl.mjs`

### 4.1 漂移闸用错了比较对象（把「刚发成功」判成 drift）

原实现在 `alreadyPublished` 分支里用**源码树** `npm pack` 的 shasum 与 registry 上**自包含
tarball** 的 shasum 比较。两者天然不同（后者含 vendored `node_modules` 与拼装成员），于是
每发布成功一个包，下一次 preview 就把它报成 `version-drift` —— 实测 54 个包误报，
`publisher_preview` 直接 `ok:false`。

修法：先 `preparePublishDir()` 得到「真正要发的目录」，再比
`npm.localShasumOf(probe.publishDir)` 与 `npm.npmShasumOf()`；prepare 失败只告警跳过，
不阻断整批。

### 4.2 「published」可能是降级误报（谎报成功）

原回读只有 5 次 × 3 秒；超时后仅打印「发布后复核降级：registry shasum 暂不可见（副本延迟）」，
**仍然返回 `{status:'published'}`**。这正是 §3 里 4 个包「报成功、查不到」的直接原因。

修法：

- publish 输出命中 `/previously staged version/i` ⇒ 归类 `publish-pending`（不是失败，也不能算成功）；
- 成功则轮询 registry，最长 `DSH_PUBLISHER_VISIBILITY_TIMEOUT_MS`（默认 20 分钟，每 15 秒一次，
  每 60 秒打一行进度），超时返回 `publish-pending` 并提示「去 npmjs.com Staged Packages 审批，
  或换补丁号重发」；
- 只有拿到 shasum 且与本地一致，才返回 `published`。

新增导出 `PENDING_STATUSES`、`classifyPublishFailure(output)`、`summarizePublish(results)`；
`runPublish` 改用后者，有 pending 时打印「⚠ N 个包仍在 npm staged 管线里待转正」并以 pending 收尾。

### 4.3 回归测试

`layers/l4-shell/capyclaw-publisher/test/publish-status.test.mjs`（6 例）：

1. `Cannot publish over previously staged version` ⇒ `publish-pending`，且不属于失败集；
2. 其它 publish 错误 ⇒ `publish-failed`；
3. 全部 published/skipped ⇒ `ok:true`；
4. 有 pending ⇒ `ok:false` 且点名对应包；
5. 有失败 ⇒ `ok:false`；
6. 状态集互斥契约（pending / failed / done 三者不交叉）。

`layers/l4-shell/capyclaw-publisher/package.json` 补 `scripts.test`，并接入根 `test:all`。

因为改了 publisher 代码，`@capyclaw/publisher` 顺手 0.1.11 → 0.1.12 并单独发布（5.0 分钟可见）。
`node scripts/checks/check-publisher-parity.mjs` 仍为「✓ 发布工具与 publisher 等价（53 个可发布插件）」。

## 5. 事故三：磁盘写满（ENOSPC）与长路径删不掉

`npm run release-all` / `release-source` 突然 `ENOSPC: no space left on device`。定位结果：

- `dist/verification/` 累计 **8.5 GB / 268,198 个文件**（历史 delivery 验证目录，单个
  `capyclaw-dsh-*` 里塞着隔离 profile，每个 466–498 MB）；
- `%TEMP%` 里 10 月底到 11 月初的隔离工作区残留 **27 GB**（`dsh-workspace-changes-*`、
  `dsh-product-*`、`dsh-stack-*`）；
- 本机 `npm-cache/_cacache` 11 GB。

清理时踩到一个真实坑：这些目录里存在 **超过 Windows MAX_PATH(260) 的深层 node_modules 路径**，
`rd /s /q` 与 PowerShell `Remove-Item` 都只能删掉表层文件、目录仍在（报
`The system cannot find the path specified`）。改用 `node:fs` 的
`rmSync(dir, { recursive: true, maxRetries, retryDelay })` 才删干净（Node 在 Windows 上走宽字符
API）。清理脚本：`.tmp/clean-verification.mjs`、`.tmp/clean-temp.mjs`。

释放后 C 盘可用空间 1.3 GB → 23.0 GB。**建议**：`dist/verification/` 只保留最近 1–2 次
delivery 运行，历史目录及时清（单个就能占近 500 MB）。

## 6. 验证矩阵（本轮全部真实执行）

| 验证 | 命令 | 结果 |
| --- | --- | --- |
| 发布前审计 | `node .tmp/npm-audit.mjs` | 55 需升版 / 3 可直接发 / 1 新包 / 0 落后 |
| 全量门禁 | `npm run check` | EXIT=0（含 exports、patches、foundation、ports、duplicates、address、outputs、assemble、assemble:capyclaw、assemble:rsp、component-versions、bridge、visibility、parity、npm-table、image-admission） |
| 单元/契约测试 | `npm run test:all` | EXIT=0（24 个包，末包 rsp/workbench 94/94） |
| 交付门禁 | `npm run verify:delivery` | **10/10 passed**，standalone「全部 61 个安装包解压后可独立校验/加载/启动」 |
| 发布后审计 | `node .tmp/publish-audit.mjs` | **可发布包 59 个：已上架 59，缺失 0，latest 未指向本地 0** |
| 从 registry 安装套件 | `node .tmp/install-suites.mjs` | 6 个套件全部安装成功且成员完整：capyclaw 2/2、rsp 2/2、ppt 13/13、canvas 13/13、browser 11/11、wall 7/7 |

最新一次 delivery 运行目录：
`dist/verification/2026-11-25T21-23-23-924Z-rXDkKH/`（`summary.json` 在其中）。

## 7. 顺带修掉的一个测试抖动（会让门禁假红）

`layers/l0-foundation/capyclaw-foundation/test/network-lifecycle.test.mjs` 的
「real shared HTTP host ...」用例原本用 `fetch` 请求被测宿主。本机 Windows 动态端口范围是
**1024–15000**（`netsh int ipv4 show dynamicport tcp`：start=1024，count=13977），
`listen(0)` 拿到的临时端口有概率落进 Fetch 规范的 bad-port 列表（6000、6665–6669、10080…），
于是 `npm run test:all` 并发跑时偶发 `TypeError: fetch failed / bad port`，单独跑却 15/15 通过。

修法：该用例改用 `node:http` 发请求（要验证的是「宿主真的在服务 HTTP」，不是 undici 的端口
黑名单）。测试目录不在 `files` 白名单内，改动不影响已发布 tarball，因此无需升版重发。

## 8. 残余与下一步

1. **运行中的宿主需要重启**才能加载本轮及上一轮的三项改动：
   `staticCacheMode` 默认 `validate → ttl`（`layers/l1-drivers/capyclaw-service-host/src/tuning.mjs`）、
   `capyclaw-file-center` 插件（已进 `capyclaw-suite@0.1.5` 成员）、publisher 的两个修复。
   profile 侧两个包是符号链接指向 `layers` 源码，重启即生效，无需重新拼装。
2. **npm staged 管线不可控**：正常转正 4.6–20 分钟；卡死时只能换补丁号重发，且要等满超时才能
   判定。publisher 现在会如实报 `publish-pending`，不再谎报成功 —— 遇到 pending 时按提示处理
   （npmjs.com → Staged Packages 审批，或补丁号重发）。
3. 本次未做真实 GUI 端到端点击验证（需重启宿主，会中断当前会话）。已验证的是：套件从 registry
   可安装且成员完整、61 个安装包可独立加载、61 个包门禁全绿。