# 插件边界：分层、契约与真源

> 目标：**高内聚、低耦合、单一真源**。
> 这份文档回答三个问题：每个包只做什么（内聚）、包之间靠什么说话（耦合）、每份状态谁说了算（真源）。
> 强制手段不是文档，是 `npm run check:contracts` —— 契约登记表在 `meta/plugin-contracts.json`，代码与登记对不上就红。

---

## 1. 分层

依赖方向**只允许自上而下**：L0 ← L1 ← L2 ← L3 ← L4。反向依赖一律视为违规。

| 层 | 职责 | 包 |
| --- | --- | --- |
| **L0 契约底座** | 定义 ABI、插件装载、HTTP/MCP/校验/锁等通用件；**不含任何业务状态** | `foundation`(0.1.29)、`plugin-kit`(0.2.15) |
| **L1 驱动** | 每个包**只提供一个 ctx 服务**，或只独占一组 HTTP 前缀 | `service-host`→`serviceHost`、`editor-host`→`editorHost`、`asset-service`→`assets`、`tool-host`→`toolHost`、`service-broker`→`serviceBroker`、`gateway`→`/s` + `/__gateway__` |
| **L2 库** | 被套件组合的“半成品”，自身不挂载、不占前端槽 | `suite-kit`、`document-workbench`、`host-shell`、`window-kit` |
| **L3 套件** | 一个业务领域一个包：工具面 + 服务页 + 技能 | `ppt-bridge`、`canvas-bridge`、`browser-bridge`、`mail-suite`、`rsp-suite`、`unkernel-suite`、`capyclaw-suite` |
| **L4 外壳** | 只管“把东西放到屏幕上的哪里”，不持有业务数据 | `portal-hud`、`caption-map`、`chat-slot`、`session-keeper`、`session-tabs`、`skin-clean`、`plugin-drop` |

**两条接入轨道**是现状、不是目标：`document-workbench` 系（ppt/canvas/browser）与 `suite-kit` 系（mail/rsp/unkernel/capyclaw）。两者的**运行时骨架已收敛为一份**（`@capyclaw/suite-kit/src/workbench.mjs`，2026-11-30）；差异现在只剩业务内核：文档系用 `document-workbench` 的会话/模型/桥，套件系用 `suite-kit` 的清单/能力词表。收敛顺序见 §5。

---

## 2. 契约通道（只有这五条，别发明第六条）

| 通道 | 语义 | 规则 |
| --- | --- | --- |
| `ctx-service` | `ctx.provide('name')` 提供的服务 | **全局唯一提供者**，等于登记表里的 owner；读者用 `getService(ctx,'name')`，不自己缓存副本 |
| `window-global` | `window.__CAPYCLAW_*__` 全局锚点 | 单一写者；写者须在登记表里带 `coOwners` 才能有第二个写 |
| `window-event` | `CustomEvent('capyclaw:*')` | 事件名归派发者所有；监听方必须能在登记表 `readers` 里找到 |
| `http-prefix` | `webServer.register({path:'/xxx'})` 的前缀 | 一个前缀一个主人；跨包共享前缀必须走 `service-host` 的 `createSharedHost` |
| `prompt-section` | 系统提示段名（`capyclaw:*`） | 与 window 事件**共用前缀但不同通道**；order 决定先后，additive 不抢段 |

> `capyclaw:session-mode-lock`（tool-host `src/mode-gate.mjs:582`）和 `capyclaw:delegation-channel`（delegation-channel `lib/channel.mjs:34`）是 **prompt-section**，不是事件——这正是以前边界模糊的地方，现在登记表把它们分开列了。

---

## 3. 每份状态的单一真源

| 状态 | 真源 | 投影 / 读者 | 不许出现第二份 |
| --- | --- | --- | --- |
| 会话标签（打开/顺序/激活） | `layers/l3-suites/capyclaw/workbench/lib/host.mjs` 的 `createTabStore` | `/capyclaw/session-tabs/state`（只读）→ `session-keeper` → `session-tabs` 渲染 | 任何包都不得自建标签数组 |
| 主区当前显示什么 | `portal-hud`（`/__portal_hud__` 的 `claim`/`state`） | portal-hud client 渲染 | — |
| 侧栏区域映射 | `caption-map` | 客户端直绘 | — |
| 会话副窗停靠 | `chat-slot`（`__CAPYCLAW_CHAT_DOCK_OWNER__`） | 客户端直绘 | `chat-dock` 已退役 |
| 作品目录与版本 | 不再有独立底座：作品正文即各套件会话目录里的文件（`$DSH_HOME/ppt-sessions/<sid>/`、`$DSH_HOME/canvas-sessions/<sid>/`），与会话同生共死 | — | — |
| 文件字节 | `asset-service`（`/assets/<sha256>`） | `capyclaw-file-center`（索引层，`/capyclaw/files`） | file-center **不自己存字节** |
| 会话发布地址 | `gateway`（`/s/<会话id>/`） | `gateway_*` 工具 | — |
| 活动台账 | `portal-hud` | — | 套件不再向 `portal` 记活动（2026-11-30 已摘） |

---

## 4. 已登记的历史欠账（知道就行，别扩大）

| 项 | 现状 | 为什么不立刻动 |
| --- | --- | --- |
| `capyclaw:dock` 事件 | **已清理**（2026-12-03）：唯一派发者 `chat-dock` 已归档（2026-11-30），`portal-hud` 的监听分支已删除，事件不再存在；`capyclaw:stage` 保留（通用通知，当前无消费方） | 未来停靠协议需要时再新增事件，不要复活旧名 |
| `__CAPYCLAW_RENDER_SUSPENDED__` | **只写不读**：ppt / canvas 两条桥各写一份，无消费者 | 真正生效的是各桥自己的 visibility 处理 |
| ~~`skills` / `skillsHttp` 服务~~ | **已清理**（2026-11-30）：`skillsHttp` 是无读者的假契约面，`skills-service` 是无人消费却常驻的独立进程，两者连同 `@capyclaw/skills-service` 包一并删除 | — |
| ~~`caption-map` 一包四职~~ | **已拆**（2026-11-30）：聊天窗停靠独立成 `@capyclaw/chat-slot`，caption-map 只留区域映射 + 侧栏定宽 + `captionExtra` 挂载槽 | `captionExtra` 是 caption-map 自己布局里的锚点，拆出去会变成没有 layout owner 的服务，故保留 |
| `portal-hud` | **一包四职已拆**（2026-12-03）：浏览器半 `@capyclaw/portal-hud`（标准 `client-panel@1`，保留主区舞台）+ 宿主半 `@capyclaw/portal-hud-host`（`/__portal_hud__` 的 state / wall / claim 三条 HTTP 路由 + 活动台账），两包之间只有 HTTP | 空态墙是「会话尚未认领工作台」的选择入口（`POST /__portal_hud__/claim` + `builtinWallRow`），不是废弃残留，删掉等于删掉用户进入工作台的唯一入口 |
| `caption-map-macos` | 空操作垫片，macOS 已并入主包 | 已登记为 retired；源码已归档到 `archive/official/capyclaw-caption-map-macos`（2026-11-30） |

---

## 5. 收敛顺序（按风险从低到高）

1. ~~profile 去重：core 与 6 个独立基建包重复声明~~ **已完成**（32 → 25 个 bundle）
2. ~~退役包摘除：`portal`、`chat-dock`、`sync-panel`、`floating-plugins`~~ **已完成**
3. ~~契约归属登记 + 强制闸~~ **已完成**（`meta/plugin-contracts.json` + `check:contracts`，33 条）
4. ~~`skills` / `skillsHttp` 空转服务移除（broker 侧，含清单）~~ **已完成**（2026-11-30）
5. ~~`caption-map` 拆出“停靠”~~ **已完成**（2026-11-30，新包 `@capyclaw/chat-slot`）；`captionExtra` 经核查保留
6. **已完成**：`capyclaw:dock` 死事件（2026-12-03 删监听 + 契约条目）；`portal-hud` 一包四职已拆（2026-12-03：浏览器半 `@capyclaw/portal-hud` + 宿主半 `@capyclaw/portal-hud-host`），空态墙待与「未来选择协议」一起设计
7. ~~两条 workbench 轨道（`document-workbench` vs `suite-kit`）收敛成一条~~ **运行时已收敛**（2026-11-30）：relay 骨架只有一份实现，住 `@capyclaw/suite-kit/src/workbench.mjs`；工作台包里的 `server/workbench-framework.mjs` 退化为构建生成的包身份薄壳（先前是同一份 339 行文件被拷进 8 个包）。`document-workbench` 仍是 ppt/canvas/browser 的业务内核（会话/模型/桥/客户端），与 suite-kit 的「清单+能力词表+挂载脚手架」是两层不同职责，不再重复。

8. ~~embedded 宿主「面」装配（工具/描述符/`__host__`/握手/台账/释放）在生成模板与 browser 手写宿主各一份~~ **已完成**（2026-12-02）：先收敛到 `@capyclaw/suite-kit/workbench-faces` 单一实现，同日再下沉为内核端口 `ctx.os.workbench`（见第 10 条）；`tooling/build/bridge-build.mjs` 生成模板与 `layers/l3-suites/browser/src/server/embedded-host.mjs` 都只声明数据并调用六个 helper，「怎么装配」只有一份代码。

9. ~~一次性子进程（mail/browser/ppt 共 5 处直接 `child_process.spawn`）绕过 ABI~~ **已完成**（2026-12-02）：内核新增 `os.exec` 端口（`layers/l0-foundation/capyclaw-foundation/lib/subsystems/exec.mjs`，超时/杀进程/输出采集/截断只有一份实现），mail（himalaya）、browser（Chromium 安装/孤儿进程）、ppt（LibreOffice 渲染/系统 curl 兜底）全部改走宿主注入的 `ctx.os.exec.spawn`/`execFile`；`scripts/checks/check-child-process.mjs` 的债务表已清零，ALLOWED 只留进程边界所有者（broker / host-shell / portal / rsp-agent 等）。

10. ~~工作台面装配的实现住在 L2 库、应用不得不 import `@capyclaw/suite-kit`~~ **已完成**（2026-12-02）：下沉为内核端口 `ctx.os.workbench`，唯一实现 `layers/l0-foundation/capyclaw-foundation/lib/workbench/faces.mjs`（`BASE_CAPABILITIES` 恒含 `os.workbench`，宿主服务由 `lib/host/dsh.mjs` 的 `workbench()` 现查）。桥套件生成模板与 browser 手写宿主改为 `resolveWorkbenchFaces(ctx)` 后调用 `faces.*`：有内核端口就用端口，内核缺席（standalone/单测）才动态回退 suite-kit 的兼容 re-export（仍是同一份实现）。应用层对 suite-kit 的**静态**依赖因此归零，依赖方向为「应用 → ABI → 内核」，L0 不 import L2。

11. ~~工作台插件只能走 `raw@1` 逃生舱：一个插件在同一个 `apply` 里同时装 HTTP 路由、工具面、描述符与自检，标准接口表达不了~~ **已完成（2026-12-02）**：ABI 新增复合接口 `workbench@1`（`abi/kinds.mjs`），应用只声明 `id/mountPath/domain/setup`，由 `lib/adapters/workbench.mjs` 统一装配工具面、能力描述符、`__host__` 自检、表面握手与活动台账；`tooling/build/bridge-build.mjs` 的 `workbenchAbi` 选项让生成入口直接产出标准插件。四个桥套件工作台全部迁出 `raw@1`：browser 手写宿主先行，ppt/canvas/wall 三个生成模板按同一开关随后完成。随后两个直连套件按同一模式迁出：mail 是首个样板（`lib/host.mjs` 只留 `setup`，复用 suite-kit `setupSuiteWorkbenchHost` 宿主包模式，描述符面经 `publishDescriptors` 保持 `contract/capabilities.json` 原形状）；rsp 接续迁出，并为「工具面就位后才该执行」的会话模式守卫与常驻连接启动，在 `setup` 返回值上新增 `afterFaces()` 钩子（适配器在工具面/描述符面之后、自检之前调用）。allowlist raw 段共删七条工作台（`browser`/`ppt`/`canvas`/`wall`/`mail`/`rsp`/`unkernel`，10→6→5→4→3），应用不再 import foundation 内部或 suite-kit 装配库，也不再拿原生 `ctx`；`unkernel` 是最后一个迁出的直连套件（数据目录解析改为读窄宿主包的 `profileContext`，pool 释放挂在 `afterFaces()` 上），raw 只剩 `capyclaw`（自管标签真源 + 4 条 exact 路由，需单独设计）、`gateway` 与 `capyclaw-file-center`。
12. ~~统一入口网关必须走 `raw@1`：要同时挂 `/s` 与 `/__gateway__` 两条根前缀并在同一 apply 里装配 `gateway_*` 工具面~~ **已完成（2026-12-02）**：`own-server@1` 新增 `mounts`（多前缀，只支持嵌入宿主网页端口；`handler` 与 `mounts` 二选一、前缀去重由 schema `extra` 校验），适配器逐前缀 `webServer.register({kind:'prefix'})`、`stop` 后逆序注销，handler 收到完整 `req.url`，不依赖 serviceHost；网关的 `gateway_*` 工具面改走 `tool-provider@1`（`prefixNamespace:false` 保持工具名不变）。`layers/l3-suites` 与 `meta/foundation.allowlist.json` 里 gateway 的 raw 登记已删除，raw 10→3→2（只剩 capyclaw 套件宿主与 file-center）。验证：foundation 适配器测试覆盖多前缀挂载/卸载顺序/无网页端口报 `E_CAP_MISSING`/形状校验，gateway 19 个 HTTP 契约测试全绿。后续同日收紧：`tool-provider@1` 的 `namespace` 由无条件必填改为「`prefixNamespace` 未关闭时必填」（schema `extra` 与适配器语义对齐，`prefixNamespace:false` 不必再写用不到的字段）；内核新增只读端口 `os.web.origin()`（gateway 用它把 `open` 补成完整地址，插件仍拿不到 `webServer` 本体、注册路由只能走 own-server/http-router）；token 恢复「挂载即生成」（`own-server@1` 的 `start` 钩子里 `resolveToken()`，用户第一次用之前也能在 `DSH_HOME` 找到 `gateway-token`，首个控制面请求仍惰性兜底）。gateway 契约测试 21 个（HTTP 19 + 插件形状/内存宿主装载 2）全绿。

13. ~~三条直连工作台仍各自装配 MCP 入口与 relay 升级路径~~ **MCP 入口已完成**（2026-12-02）：收敛为 `@capyclaw/suite-kit/src/mcp.mjs` 的唯一实现——`createWorkbenchMcp({ toolHost, registry, name, version, instructions })` 用 tool-host 原生的 **registry 形态**（活引用：工具增删不必重建 handler），`attachMcpRoute(app, handler, { guard })` 只管挂载；mail/rsp/unkernel 三个直连套件只提供 registry 与说明文案（`guard` 的「错误码 → HTTP 状态」映射留在业务侧）。此前逐字重复的 `{ tools, callTool: 归一化(registry.TOOL_IMPL[name]) }` ×3 已删除，旧 relay 形态不再有生产调用方。桥套件的同类能力仍在 `suite-kit/src/workbench.mjs`（同一包、同一语义，叠加契约快照与请求体上限）。

14. ~~`workbench@1` 标准插件不再声明宿主服务依赖，适配器却假设 `webServer` 已就绪~~ **已修（2026-12-02，事故复盘）**：迁移到 `workbench@1` 后，入口只 `inject: ['os']`，而 dsh 的 `webServer` 是 Cordis `Service`（`constructor` 里才 `provide`、`listen` 后才可用），并发加载下适配器 `start()` 读到 `getService(ctx,'webServer') === undefined` 就按缺失报 `E_CAP_MISSING`——而该错误走的是 loader 的软路径，不在 dsh 的「entry did not activate」计数里，于是**桌面宿主里六个工作台全部静默不挂载**：`/capyclaw/{browser,ppt,canvas,rsp,mail}/__host__` 全 404，portal-hud 主区因此空白（`/capyclaw/session-tabs/state` 由 capyclaw raw 宿主提供，仍 200，容易误判「只是主区坏了」）。旧 raw 入口靠 `inject: ['webServer']` 由 Cordis 延迟激活，迁移时丢了这条语义。修法（都收回内核，不改各插件入口）：① `lib/adapters/workbench.mjs` 的 `start()` 对 `webServer` 做有界轮询（250ms×32，最多 8s）；② `abi/spec.mjs` 的 `createPlugin.apply` 在 mount 前对 `requires` 缺失能力做同样的有界等待（`apply` 可返回 `Promise<disposer>`，Cordis 支持异步 apply；超时才抛标准 `E_CAP_MISSING`），修好 gateway 的 `os.web/os.tools` 时序；③ foundation 0.1.27、D 集同步、8 套件重拼装。验证：隔离 `diag` profile 启动后六个工作台 `__host__` 全 200、gateway `/s/` 200、无 `did not activate`；foundation 200 个测试、gateway 21 个测试全绿。

> 剩余未收敛项只剩 `capyclaw` 工作台（自管标签真源 + 4 条 exact 路由，需单独设计）；**2026-12-03 也已完成**：`capyclaw-workbench` 迁 `own-server@1` 前缀 + `os.sessions` 状态端口，`capyclaw-file-center` 迁 `own-server@1` 多前缀 + `service-provider@1` + `native-tools@1`，`meta/foundation.allowlist.json` 的 raw 段清空（0 条）；旧的 `mountSuiteWorkbench`（ctx 版宿主胶水）已随本轮删除（迁 workbench@1 后生产零消费者，只留测试引用的第二路径等于留隐患）。mail/rsp/unkernel 三个直连套件里 `attachSurface` 的 `if (config.attachSurface !== false)` 死分支与对 `@capyclaw/suite-kit/surface` 的静态 import 也已删除（业务 app 不再自挂 `/api/surface` / `/embed.js`，契约测试改为断言业务 app 返回 404）——表面握手唯一装配点是 `workbench@1` 适配器的 `attachSurfaceFace`。骨架层、宿主面装配、工作台插件形状、MCP 端点装配与套件宿主启动器现在都已是单一真源（依次见第 7/8/10/11 条与第 12 条）。

---

## 6. 加包 / 改契约时的自检

1. 新包属于哪一层？只能在**本层或更下层**找依赖。
2. 要 `ctx.provide` 吗？一个服务只能有一个提供者——先查 `meta/plugin-contracts.json`。
3. 要用 `window.__CAPYCLAW_*__` 或 `CustomEvent` 吗？先登记，否则 `npm run check:contracts` 直接红。
4. 要在 `webServer` 上挂前缀吗？前缀必须在登记表里，且只有 owner 的源码里能出现。
5. 这份状态是不是已经有真源了？见 §3，有就别新建。

跑闸：

```bash
npm run check:contracts   # 契约归属
npm run check             # 全链（含上面这道）
npm run check:profile     # profile 里不许有实体副本
```