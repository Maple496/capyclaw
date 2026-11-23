# B/official/ — 独立插件（解压即装）

23 个独立 DSH 插件，每个自带 `cordis.patch.yml` 声明自己那一行，经 `plugin-release` 打成 zip
分发（解压即装）。**它们不是套件**：没有 dsh-suite 组合、没有成员包，彼此独立启停。
除 `portal-hud`（只依赖 plugin-kit + window-kit）外，全部依赖 `@capyclaw/foundation`。
公共基建（六服务驱动 + core）由 `D/` 镜像统一提供，本目录插件只消费 `ctx.*` 服务，不自起端口/进程
（被控端/离线单装等例外在各自 README 说明，并经准入闸登记）。

## 分类（职责归类，整改 P2-16）

### 准基建（组合根 / 安装器 / 启动 / 会话管理）

这类插件承担「基建-like」职责，但仍是独立插件而非 `C/packages` 运行时驱动——因为它们要么组合
其它插件、要么管安装/启动生命周期、要么服务在浏览器半，不符合宿主驱动层（defineDriver + ctx.provide）模型。

| 插件 | 职责 | 为何不是 C/packages 驱动 |
|---|---|---|
| `launch-engine` | 组合根：bundle/entry 开关转发 plugin-sync、服务进程转发 serviceBroker，激活证据 fiberPhase=active | 自己不实现开关/进程，只编排既有基建（requires os.plugins + os.net） |
| `launchpad` | dsh-stack DSL 启动模式管理，经 dshd 拉起（bin/launchpad.mjs + server.mjs） | 启动期工具，非运行时服务驱动 |
| `plugin-sync` | 插件安装/同步器 | 安装生命周期，非运行时服务 |
| `plugin-drop` | 插件拖放安装器（带 GUI） | 安装器 + 纯 client 件（登记豁免） |
| `session-keeper` | 会话保活/心跳/标签准入闸，对外唯一接口 `ctx.sessionKeeper` | **服务在浏览器半**（见下决策），宿主半是空操作 stub |

### 产品 / 功能插件

`publisher`（发布闸，raw@1）、`llm-tempkey`（临时密钥，own-server@1）、`port-sidebar`（端口侧栏）、
`scrapling`（抓取，经 serviceBroker 拉 Python）、`windows-control`（经 serviceBroker 拉 windows-mcp）、
`ddr0-client`（DDR0 客户端，带 standalone-server）、`offline-ddr0`（离线画廊，注入 ctx.workStore/ctx.assets）、
`ink-capture`（墨水采集板，挂 DSH 网页端口 /plugins/ink-capture-board，不自起端口）。

### GUI / client 底座（登记豁免 grandfathered）

纯浏览器半 GUI/底座件，无宿主工具面，准入闸登记豁免（目标 P5 清空，见 meta/foundation.allowlist.json）：
`portal-hud`、`chat-dock`、`caption-map`、`caption-map-macos`、`session-tabs`、`skin-aurora`、`skin-clean`、
`dsh-guizang-design`（第三方）、`ddr0-account`、`my-works`。

## 决策记录

### session-keeper 不迁 runtime-driver（评估结论）

`ctx.sessionKeeper`（manage/unmanage/move/subscribe/getState）是**浏览器半服务**：宿主半
`index.js` 是空操作 `apply() {}`（inject=[]），存在的唯一理由是给 cordis 一个 Loader entry，
把浏览器半 `client/client.js`（inject ['sessions','uiSession']，`ctx.provide('sessionKeeper',...)`）
送进模块图。宿主驱动层（defineDriver + 宿主 ctx.provide）模型**不适用**于浏览器半服务，
故保持登记豁免（grandfathered），不注册为第七个宿主驱动。它是「第七个 ctx 服务」但属客户端注册表，
与六宿主驱动正交。

### dsh-guizang-design 第三方 vendoring

author op7418、独立 repo、AGPL-3.0-only。`bundledDependencies` 把 @capyclaw/foundation + plugin-kit +
playwright/puppeteer 整个打进产物——这是第三方自带副本，与本仓「零拷贝 shim 分发」范式不同，
属外部插件的独立分发选择，登记豁免接纳，不强行改造。

## B 插件私有耦合契约（文档化，整改 P2-16）

以下是 B 目录插件之间的**浏览器半私有协调契约**。它们与 `docs/suite-interop-standard.md`（宿主侧
能力描述符 / 产物信封 / 资产引用）是**不同层面**：互操作标准管宿主进程间的能力发现与数据交接；
这些契约管同一网页内窗口/栏位的 UI 协调。故**不迁互操作标准**（层面不符），在此文档化并各有契约测试钉死。

### 1. `ctx.captionExtra`（栏位挂载锚）

- **提供者**：`caption-map/client/client.js:486`（darwin 变体 `caption-map-macos/client/client.js:344`，
  仅 darwin provide，win32/纯 web no-op）。`ctx.provide('captionExtra', svc)`。
- **消费者**：`session-tabs/client/client.js:450,453`（inject [...,'captionExtra',...]，`anchor=ctx.captionExtra`，
  acquire 一枚 mount 节点把标签条 createRoot 进 caption-map 预留栏位）。
- **四成员契约**：acquire（交 mount/隐占位）/ getMount / release（对称）/ 卸载 unprovide。
  测试：`caption-map-macos/test/region-map.test.mjs:317`、`caption-map/test/workspaces-dropdown.test.mjs:428`。

### 2. `capyclaw:stage` / `capyclaw:dock`（主区↔副窗舞台协议）

- **主→副 `capyclaw:stage`** `{topId,rect,count,sid}`：`portal-hud/client/client.js:1671` 账本顶层面板
  一变就发；`chat-dock/client/client.js:1620` 听→钉/放副窗。
- **副→主 `capyclaw:dock`** `{open,stowed,visible,rect,pinnedId}`：`chat-dock/client/client.js:1371` 每次
  nativeNotify 发；`portal-hud/client/client.js:1810` 听，浮标恢复行据此显隐。
- **hello 握手**：chat-dock 装载发 `capyclaw:dock{hello:true}`（client.js:1623），portal-hud 收到重发一次
  stage → 装载序无关。
- 测试：`chat-dock/test/swap-contract.test.mjs`（双向契约 + hello）、`portal-hud/test/teardown.test.mjs:158`
  （dock 监听装载挂/卸载摘，防旧闭包永驻）、`chat-dock/test/teardown.test.mjs:56`（stage 监听对称摘）。

### 3. window-kit 几何共享

`portal-hud` 与 `chat-dock` 共享 `@capyclaw/window-kit`（C/packages，窗口几何 + dsh DOM 探针底座，
登记豁免）做窗口摆位/几何账本，避免各写一套 DOM 探针。

### 4. `ctx.sessionKeeper`（会话保活）

`session-tabs` 消费 `session-keeper` 浏览器半提供的 `ctx.sessionKeeper`（见上决策），做受管标签的
保活/排序/准入。这是客户端注册表内的服务依赖，非宿主驱动依赖。

## 准入闸覆盖

本目录全部插件被 `scripts/checks/check-foundation-only.mjs` 扫描（bases 含 B/official）。
标准迁移件走 createPlugin + 接口；raw@1（publisher）与登记豁免件在 meta/foundation.allowlist.json
有 reason + until。新增插件必须过闸（`npm run check:foundation`）与 patch 闸（`npm run check:patches`）。
