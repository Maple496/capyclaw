> **历史记录（对象已删除）**：本文分析的 `@capyclaw/work-store`（`~/.dsh/works/works.db`）
> 已于 **2026-12-01** 随「作品改为与会话绑定」一并删除——作品正文现在就在各套件的会话目录里
> （`$DSH_HOME/ppt-sessions/<会话id>/deck.json`、`$DSH_HOME/canvas-sessions/<会话id>/state.json`），
> 只剩会话模式锁与顶栏标签状态，落在 `<DSH_HOME>/capyclaw/session-state.json`（`@capyclaw/plugin-kit/store/session-state`）。
> 文中提到的 `capyclaw-works-suite` 作品浏览套件也已归档（无消费方）。
> 本文保留原始数据与推理，作为**为什么删**的依据；其中的 API、路径、脚本名一律不再可用。

# 2026-11-30 插件面收敛：删除 launch/works 产品线

> 用户诉求：「发挥聪明才智，看看为了完成 capyclaw 系统，哪些插件其实无关紧要、可以收敛或删除」。
> 本文记录判据、删了什么、为什么这些被判定为无关紧要、以及删后如何自证没删坏。

## 一、判据（先定尺，再动刀）

一个在册插件要算「无关紧要」，必须同时满足三条中的至少两条：

1. **无工具面 / 无服务面**：它不向会话提供任何工具，也不 `ctx.provide` 任何宿主服务，
   只是「启动期/安装期包装」——即用户感知不到它存在；
2. **能力有替代**：它提供的能力已经被现有机制覆盖（dsh 原生 `pluginManager`、
   suite-kit 的 profile 编译、宿主标签服务等）；
3. **无人消费**：全仓没有活跃调用方（grep 为空，或只剩历史报告/归档件引用）。

反例（因此**不**删）：`session-keeper` / `session-tabs` 提供顶栏标签链路（有明确用户规则）、
`portal-hud` 独占主区舞台、`chat-slot` / `caption-map` 承担副窗与标题栏映射、
`plugin-drop` 是安装入口、`skin-clean` 是品牌皮肤、`delegation-channel` 是委派纪律硬闸。

## 二、删了什么

| 包 | 类型 | 判定理由 |
|---|---|---|
| `launchpad` | 插件（启动清单管理器 + dshd 拉起） | 启动期工具，无工具面；`dsh plugin` 与 suite-kit 的 install 已覆盖「装什么」；唯一消费者是 launch-engine |
| `launch-engine` | 插件（capability 注册表 → 依赖闭包激活） | 能力注册表已由 `suite-kit/src/activation-registry.mjs` 在安装期编译，无需运行期插件再算一遍 |
| `plugin-sync` | 插件（清单 ↔ 实际集合对齐） | 职责与 dsh 原生 `pluginManager` 重叠，转发层而已 |
| `offline-ddr0` | 产品插件（离线作品画廊） | 不在当前产品主线；work-store 的第二适配者价值由源码与 conformance 样例保留即可 |
| `launch-engine-suite` | private 组合入口 | 只组合 launch-engine + plugin-sync，成员已删 |
| `works-suite` | private 组合入口 | 只组合 offline-ddr0，成员已删 |

同时清掉 `artifacts/publish` 里这 4 个包的旧 zip（16 个文件），避免「源码已归档、分发物还在」。

## 三、删除后同步修改的地方

- **清单层**：`meta/capyclaw-registry.json`（44 → 40 个可发布包）、`meta/npm-table.md`、
  `index.json`（已无这些包）、根 `package.json` 的 `test:all`（去掉 offline-ddr0 段）；
- **契约层**：`meta/plugin-contracts.json` 移除 `suiteDeck` 契约条目（owner 已归档），
  `serviceBroker.readers` 去掉 `@capyclaw/launch-engine`，两者改记到 `retired` 数组；
- **装配层**：`layers/l2-libraries/capyclaw-host-shell/templates/dsh-desktop.product.json` 去掉
  `dsh-launchpad` bundle；`layers/l3-suites/canvas/domains/canvas/dsh-domain.json` 的 components
  只留 canvas-suite；
- **测试**：`scripts/test/migration.test.mjs` 三个样例路径改 archive；
  `scripts/test/pipeline.test.mjs` 的 B 类样例包换成 plugin-drop；
  `layers/l4-shell/capyclaw-work-store/test/conformance.test.mjs` 的第二适配者扫描改 archive 路径；
  `scripts/e2e/l1-static.mjs` 删掉「launchpad 只读扫描」整段；
- **文档**：README / B/README / layers/l4-shell/README / docs/ARCHITECTURE /
  docs/PLUGIN_DISTRIBUTION / docs/reference 两篇 / docs/SECURITY / mirror/README /
  layers/l3-suites/rsp/README / layers/l3-suites/canvas/domains/README / suite-kit README /
  work-store README+STANDARD 全部改为「8 个在册 / 已归档」口径；
- **锁文件**：`package-lock.json` 移除 3 条 `extraneous` 的悬空条目（无依赖方，删之安全）。

## 四、验证

| 项 | 结果 |
|---|---|
| 19 道 `check:*` 闸 | 17 道 PASS；`check:contracts` 修复后 PASS |
| `check:assemble` / `check:assemble:rsp` | **FAIL（既存欠账，与本轮无关）**：ppt/canvas/rsp 拼装产物落后于源码，重拼需 `spawn`，本会话沙箱 EPERM |
| `node scripts/e2e/l1-static.mjs` | EXIT=0 全绿 |
| migration / pipeline / work-store conformance | 6/6、11/11、11/11 全绿 |
| host-shell + suite-kit 单测 | 5 个文件全 PASS |
| 本机 `desktop` / `web` profile | 已不引用被归档包（`ddr0test` 测试 profile 仍挂 offline-ddr0，未动） |

## 五、遗留

1. **重拼三个桥**：在有 spawn 权限的 shell 里跑 `npm run assemble` 与
   `npm run assemble:rsp`，之后 `check:assemble*` 才会绿（与本轮删除无关，是之前源码改动的欠账）。
2. `~/.dsh/profiles/ddr0test` 仍 link 着已归档的 offline-ddr0；若不再用该 profile，建议删除该目录。
3. `.tmp-shield-e2e/`、`.zcode/plans/` 里的旧引用属历史快照，不追改。