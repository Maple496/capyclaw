# layers/l4-shell/ — 独立插件（解压即装）

8 个独立 DSH 插件，每个自带 `cordis.patch.yml` 声明自己那一行，经 `plugin-release` 打成 zip
分发（解压即装）。**它们不是套件**：没有 dsh-suite 组合、没有成员包，彼此独立启停。
除 `portal-hud`（只依赖 plugin-kit + window-kit）外，全部依赖 `@capyclaw/foundation`。
公共基建（六服务驱动 + core）由 `mirror/` 镜像统一提供，本目录插件只消费 `ctx.*` 服务，不自起端口/进程
（被控端/离线单装等例外在各自 README 说明，并经准入闸登记）。

> **归档（2026-11-30）**：已退役 / 未准入的包移入 `archive/official/`（保源码、移出
> 发布扫描面）。第一批：`chat-dock`、`caption-map-macos`、`publisher`、`ddr0-account`、
> `ddr0-client`、`my-works`、`llm-tempkey`、`port-sidebar`、`scrapling`、`windows-control`、
> `skin-aurora`、`ink-capture`；第二批（同日晚，按用户决定收敛产品线）：`launchpad`、
> `launch-engine`、`plugin-sync`、`offline-ddr0`，随附的 `launch-engine-suite` / `works-suite`
> 两个组合入口一并移入 `archive/b-suites/archive/`。归档目录不在 `discoverPlugins` / registry /
> npm-table / dist 范围内，源码仍可用 `release <路径>` 单独打包。

## 分类（职责归类，整改 P2-16）

### 准基建（组合根 / 安装器 / 启动 / 会话管理）

这类插件承担「基建-like」职责，但仍是独立插件而非 `layers` 运行时驱动——因为它们要么组合
其它插件、要么管安装/启动生命周期、要么服务在浏览器半，不符合宿主驱动层（defineDriver + ctx.provide）模型。

| 插件 | 职责 | 为何不是 layers 驱动 |
|---|---|---|
| `plugin-drop` | 插件拖放安装器（带 GUI） | 安装器 + 纯 client 件（登记豁免） |
| `session-keeper` | 会话保活/心跳/标签准入闸，对外唯一接口 `ctx.sessionKeeper` | **服务在浏览器半**（见下决策），宿主半是空操作 stub |

### 产品 / 功能插件

`delegation-channel`（给锁定会话补 subagent 出口政策 + 委派纪律硬闸）、
`skin-clean`（CapyClaw 品牌皮肤：水豚 logo + 字标 + 窗口名，无设置行）。

### GUI / client 底座（登记豁免 grandfathered）

纯浏览器半 GUI/底座件，无宿主工具面，准入闸登记豁免（目标 P5 清空，见 meta/foundation.allowlist.json）：
`portal-hud`、`chat-slot`、`caption-map`、`session-tabs`、`skin-clean`、`dsh-guizang-design`（第三方）。

## 决策记录

### session-keeper 不迁 runtime-driver（评估结论）

`ctx.sessionKeeper`（manage/unmanage/move/subscribe/getState）是**浏览器半服务**：宿主半
`index.js` 是空操作 `apply() {}`（inject=[]），存在的唯一理由是给 cordis 一个 Loader entry，
把浏览器半 `client/client.js`（inject ['sessions','uiSession']，`ctx.provide('sessionKeeper',...)`）
送进模块图。宿主驱动层（defineDriver + 宿主 ctx.provide）模型**不适用**于浏览器半服务，
故保持登记豁免（grandfathered），不注册为第七个宿主驱动。

### 会话副窗的三段演进（chat-dock → caption-map → chat-slot）

- 0.3.0 起副窗独立成 `@capyclaw/chat-dock`（已归档）；
- 2026-11-28 chat-dock 退役，停靠能力并进 `caption-map` 的 chat 半；
- 2026-11-30 再拆成独立的 `@capyclaw/chat-slot`：它用 CSS 变量 + `data-capyclaw-chat-panel`
  属性做 `position:fixed` 投影，不搬 DOM、不消费 `capyclaw:stage`/`capyclaw:dock` 舞台协议，
  挂载时立 `__CAPYCLAW_CHAT_DOCK_OWNER__` 让位标记。caption-map 只留区域映射 + 侧栏定宽 +
  `ctx.captionExtra` 挂载槽。

### dsh-guizang-design 第三方 vendoring

author op7418、独立 repo、AGPL-3.0-only。`bundledDependencies` 把 @capyclaw/foundation + plugin-kit +
playwright/puppeteer 整个打进产物——这是第三方自带副本，与本仓「零拷贝 shim 分发」范式不同，
属外部插件的独立分发选择，登记豁免接纳，不强行改造。
（当前仓内未保留该目录，历史决策保留。）


## B 插件私有耦合契约（文档化，整改 P2-16）

以下是 B 目录插件之间的**浏览器半私有协调契约**。它们与 `docs/suite-interop-standard.md`（宿主侧
能力描述符 / 产物信封 / 资产引用）是**不同层面**：互操作标准管宿主进程间的能力发现与数据交接；
这些契约管同一网页内窗口/栏位的 UI 协调。故**不迁互操作标准**（层面不符），在此文档化并各有契约测试钉死。

### 1. `ctx.captionExtra`（栏位挂载锚）

- **提供者**：`caption-map/client/client.js`。`ctx.provide('captionExtra', svc)`。
- **消费者**：`session-tabs/client/client.js`（inject [...,'captionExtra',...]，`anchor=ctx.captionExtra`，
  acquire 一枚 mount 节点把标签条 createRoot 进 caption-map 预留栏位）。
- **四成员契约**：acquire（交 mount/隐占位）/ getMount / release（对称）/ 卸载 unprovide。
- 测试：`caption-map/test/workspaces-dropdown.test.mjs`。

### 2. `capyclaw:stage` / `capyclaw:dock`（主区↔停靠件舞台协议）

- **主→副 `capyclaw:stage`** `{topId,rect,count,sid}`：`portal-hud` 账本顶层面板一变就发。
- **副→主 `capyclaw:dock`** `{hello,...}`：历史上由 chat-dock 在装载/状态变化时发；portal-hud 只接
  `{hello:true}` 并重发一次 stage（装载序无关）。
- **现状**：`chat-slot` 不消费这两条事件（纯 CSS 投影），`capyclaw:dock` 目前无派发者与消费者，
  契约在 `meta/plugin-contracts.json` 标记 retired，保留给未来的停靠实现。

### 3. window-kit 几何共享

`portal-hud` 与 `chat-slot` 共享 `@capyclaw/window-kit`（layers，窗口几何 + dsh DOM 探针底座，
登记豁免）做窗口摆位/几何账本，避免各写一套 DOM 探针。

### 4. `ctx.sessionKeeper`（会话保活）

`session-tabs` 消费 `session-keeper` 浏览器半提供的 `ctx.sessionKeeper`（见上决策），做受管标签的
保活/排序/准入。这是客户端注册表内的服务依赖，非宿主驱动依赖。

## 准入闸覆盖

本目录（`archive/` 除外）全部插件被 `scripts/checks/check-foundation-only.mjs` 扫描（bases 含 layers/l4-shell）。
标准迁移件走 createPlugin + 接口；登记豁免件在 meta/foundation.allowlist.json 有 reason + until。
新增插件必须过闸（`npm run check:foundation`）与 patch 闸（`npm run check:patches`）。
