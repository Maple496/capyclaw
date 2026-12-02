# state-service 退役：引擎早已搬家，薄壳删掉

日期：2026-11-15
涉及包：`@capyclaw/state-service`（0.1.1，private，已删除）

## 为什么

用户问：「这个 @capyclaw/state-service 是不是已经无用了，是否已经完全被 @capyclaw/portal-hud 能力覆盖了？」

先澄清一半：**不是被 portal-hud 覆盖**。两者不在同一层——state-service 是宿主 driver
（`ctx.state`：原子写、journal、checkpoint、replayPending），portal-hud 是纯 UI 插件
（浮标 + 窗口，宿主半只读 `GET /__portal_hud__/state`，没有任何状态写入能力）。

但另一半成立：**它确实已经空转**，原因有三：

1. **核心引擎已经搬家。** `FileStateBackend`（原子写 + journal 512 KB 轮转 + checkpoint）
   早已移入 `@capyclaw/document-workbench/store/file-backend`
   （`layers/l2-libraries/capyclaw-document-workbench/src/store/file-backend.mjs`）。
   state-service 剩下的只是 re-export 薄壳 + `PersistentStore` 门面 + `replayPending` + 服务注册。
2. **零消费方。** 全仓没有任何插件 `inject: ['state']` 或 `ctx.get('state')`。
   document-workbench 的 session 自带 journal/checkpoint/恢复；PPT 有自己的
   `layers/l3-suites/ppt/src/server/runtime/recovery.mjs`；PPT / canvas 套件 README 明确写着
   「不依赖 ctx.state，因此套件不安装 @capyclaw/state-service」。
3. **构建与装载早已不带它。** `tooling/build/supply.manifest.json` 的 publicShared 只有
   service-host / tool-host / asset-service / editor-host；活 profile 的 bundles 与
   cordis.patch.yml 都不装载 state-service。

顺带说明：2026-11-15 surface-merge 删掉的是 surface-suite 自己的 state/journal API 与
store（写 `$DSH_HOME/surfaces/`），不是 state-service——两次退役容易记混。

## 删了什么

- 包目录 `layers/l4-shell/capyclaw-state-service/`（6 文件：package.json、README.md、
  cordis.patch.yml、dsh-suite.json、lib/host.mjs、src/index.mjs）。
- `meta/foundation.allowlist.json`：drivers 里的 `@capyclaw/state-service` 条目（基建 6→5）。
- `scripts/lib/publish-set.mjs`：SUPPORT_LIBS 移除。
- `layers/l4-shell/capyclaw-publisher/server/impl.mjs`、
  `archive/legacy-projects/capyclaw-publisher/src/server/impl.mjs`：DEFAULT_SUPPORT_LIBS 各移除一行。
- `tooling/build/check-suite-drift.mjs`：PUBLIC_PACKAGES 移除（否则删包后报「缺少 dsh-suite.json」）。
- `layers/l2-libraries/capyclaw-host-shell/templates/dsh-desktop.product.json`：infra 移除
  `packages/dsh-state-service`。
- 根 `package-lock.json`：workspace 条目与 `node_modules/@capyclaw/state-service` 两条目。
- 活 profile `~/.dsh/profiles/desktop/package.json` 的 link 依赖，以及 profile 与根
  `node_modules/@capyclaw/` 下的两个 junction。

## 改了什么（单一真源指向 document-workbench）

- `layers/l2-libraries/capyclaw-document-workbench/src/store/file-backend.mjs`：头注释注明这里是
  唯一实现源；日志前缀 `[state-service]` → `[document-workbench]`。
- 文档：`docs/POLICY.md`（33→32 插件、driver 6→5）、`docs/FOUNDATION.md`（23→22、driver 6→5、
  subsystems 树 state.mjs 标「取消」、迁移表标退役）、`docs/BRIDGE-STANDARD.md`、
  `docs/ARCHITECTURE.md`、`docs/guides/plugin-development.md`（删 `ctx.state` 行与示例导入，
  注明持久化直接用 document-workbench/store/file-backend）、`docs/reference/public-plugins.md`
  （删 state-service 行，转发表与「两者不要同时写 state.json」段落改写）。
- README：根 README 架构树、`C/README.md`、service-host（C 与 D 两份同步）、plugin-kit
  README/INTEGRATION、document-workbench README、suite-kit 注释示例、PPT/canvas 的
  README.package / README.suite 及其 artifact 副本。
- `node scripts/release/gen-npm-table.mjs` 重生 `meta/npm-table.md` 与根 README 内嵌表（53 包）。

## 验证

- 全仓 grep `state-service`：仅剩退役说明与历史报告（`docs/reports/2026-11-14-surface-suite-crash-restore.md`
  按惯例保留不动）；json / yml / lock / 清单零残留。
- `node tooling/build/check-suite-drift.mjs` ✓（ppt / canvas / browser 三套件一致）。
- `npm run check:parity` ✓（45 个可发布插件，发现集 / 发布闸 / 支撑库一致）。
- `npm run check:npm-table` ✓（53 包）。
- `npm run check:foundation` ✓：22 个插件，标准迁移 10，raw 2，driver 5，豁免 5（阶段 P0），跳过 suite 1。

## 留下的唯一真源

状态持久化（原子写 / journal / checkpoint / 恢复）从此只有一个实现：
`@capyclaw/document-workbench/store/file-backend`（库，不是插件，不注册 `ctx.*`）。
需要崩溃重放的消费方自己写 replay 循环（PPT 的 recovery.mjs 就是例子），
不再有 `ctx.state` 服务，也不再有第二个包 re-export 同一份引擎。
