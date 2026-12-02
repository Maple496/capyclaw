> **历史记录（对象已删除）**：本文分析的 `@capyclaw/work-store`（`~/.dsh/works/works.db`）
> 已于 **2026-12-01** 随「作品改为与会话绑定」一并删除——作品正文现在就在各套件的会话目录里
> （`$DSH_HOME/ppt-sessions/<会话id>/deck.json`、`$DSH_HOME/canvas-sessions/<会话id>/state.json`），
> 只剩会话模式锁与顶栏标签状态，落在 `<DSH_HOME>/capyclaw/session-state.json`（`@capyclaw/plugin-kit/store/session-state`）。
> 文中「work-store 不在 core 却是跨套件硬契约」「信封未进生产（artifacts 0 行）」两条判断，
> 后来被生产数据证实，并直接导致了 2026-12-01 的删除。
> 本文保留原始数据与推理，作为**为什么删**的依据；其中的 API、路径、脚本名一律不再可用。

# capyclaw 基础设施插件分工与边界审查报告

日期：2026-11-23 · 方式：只读源码审查（六方向并行深审 + lead 自查 + 关键结论亲手复核）。审查阶段未改任何现有文件；审查后按用户指令「彻底执行直到验收」进入整改实施（见 §七）。
范围：layers 15 个运行时基建包、mirror/ 公共组件分发、layers/l3-suites 9 个套件工程、layers/l4-shell 23 个独立插件、tooling/build 流水线、tooling/tools 工具链、scripts/checks 治理闸、meta/ 准入清单、docs/ 声明架构。

用户三问：
1. 基建插件分工是否合理、职责是否清晰、是否单一职责？
2. 与具体被注册的 suite 插件是否有清晰边界？
3. suite 接入基建是否有合理的接口和标准？

---

## 一、总体结论（三问直答）

**Q1：分工基本清晰，单一职责不彻底，治理层与现实严重脱节。**
运行时驱动层（service-host / tool-host / asset-service / editor-host / service-broker / work-store）职责正交、接口面干净，数据层「字节 / 逻辑信封+版本 / 文档模型+并发」三层边界经源码核验守住（无双写、无重复存储）。但存在五类毛边：
- foundation 内核混入业务名词与 dsh 默认宿主细节（kernel.mjs 硬编码 listBundles/setPluginEnabled、'/assets/' 路由、直 import createDshHost）；
- skills-service 是 ppt 专属业务混进基建，且整条 HTTP 技能路当前空转；
- suite-kit 构建期/运行时双重身份同包；foundation/kit 只是 plugin-kit 别名而非独立纯层；
- 「同一件事多条路」：两套静态实现、两层租约语义+心跳常量漂移、MCP 装配逻辑两份；
- 治理闸扫不到套件侧、POLICY 文档计数过期、raw 逃生舱理由失实——**纸面规则与执行现实脱节是本仓库最大的系统性问题**。

**Q2：声明边界清晰，执行边界半清晰。**
「套件零互依赖、依赖单向套件→基建、唯一耦合面=公共契约」在数据层真实成立（work_assets 仅引用索引、interop 注入 putAsset/getAsset 不 import asset-service）。但：
- layers/l3-suites 全部 workbench 是裸 Cordis 手写 inject/apply，完全在准入闸管辖之外；
- 套件直连 ctx.serviceHost/editorHost/tools，不走 own-server/ui-panel/tool-provider ABI——ABI 在套件侧被架空；
- workStore 没有 os.works 能力面，逼出 safeGet(ctx,'workStore') 绕道，且它是 mode_lock/会话模式契约的依赖却不在 core 六组件里；
- layers/l4-shell 插件互相耦合走私有 ctx 锚点与 window 事件（ctx.captionExtra、capyclaw:stage/dock），不经互操作标准。

**Q3：接口设计本身合理可复用，但落地不统一（三轨并行），互操作标准两大核心承诺未进生产。**
- 合理面：ABI 11 kind + os.* 硬门禁 + 15 稳定错误码；toolHost 描述符注册表 + listSurfaces 单一投影；suite-kit surface/interop 助手；服务注入 + assertServiceApi 版本断言；patch「只有自己那一行」在全部 9 项目成立。
- 三轨现状：①文档桥（ppt/canvas/browser/wall）= bridges.mjs 加一条记录 + runBridgeBuild 统一流水线，承诺成立；②非文档套件（capyclaw/conductor/rsp）= 手写宿主 + suite-kit compose + file: 本地依赖，无流水线、无根 build/check 脚本，「加一条记录」承诺不成立；③ink 是未登记死 stub（无 package.json、空产物）。
- 互操作标准 v0.3.1 的资产信封（§B.4）只有验证脚本在跑，嵌入握手（§C.7）只有三个新套件接了；ppt/canvas/browser 三个主力产能声明 embeddable:true 却无 /embed.js + /api/surface，各存各的媒体仓——**标准写在纸上，主力产能在标准外**。

---

## 二、分层职责地图（现状认定）

| 层 | 包 | 职责 | 接口面 | 认定 |
|---|---|---|---|---|
| 基石 ABI | foundation/abi (1249行) | 描述符构建/校验/loader 状态机/15 错误码/bridge 协议常量 | createPlugin/defineDriver，纯声明无反向依赖 | 边界干净 ✓ |
| 内核实现 | foundation/lib (kernel 163 + host 326 + adapters 705 + 子系统~400) | os 门面/装配/dsh 服务翻译/能力探测/11 kind 适配 | ctx.os | 混入业务名词 ✗ |
| HTTP 底座 | service-host (616) | 端口/路由/healthz/metrics/单实例锁/端口复用/discovery | ctx.serviceHost = os.net | 清晰 ✓ |
| 编辑器托管 | editor-host (168) | 静态托管(ETag/gzip)+在场租约+心跳 | ctx.editorHost = os.ui | 清晰，静态实现与 service-host 重复 △ |
| 同源入口 | gateway (1428, raw@1) | /s/<会话id>/ + /__gateway__/* + 4 工具 + 上游反代 | webServer.register + ctx.tools | raw 理由失实 △ |
| 进程管理 | service-broker (2384) | 按清单拉独立进程/doctor/ready/bootState | ctx.serviceBroker = os.proc | 机制健全但负载≈0，暗依赖 portal △ |
| 工具/能力 | tool-host (901) | 能力 DSL/注册表/校验/契约报告/MCP 壳/registerWithDsh/描述符+listSurfaces/mode-gate | ctx.toolHost = os.tools | 清晰 ✓（自报版本与 pkg 不符）|
| 字节资产 | asset-service (311) | sha256 对象仓 + /assets 路由 + base64 写入闸 | ctx.assets = os.assets | 清晰 ✓ |
| 作品/版本 | work-store (1123) | SQLite 作品目录+不可变版本+journal/checkpoint+artifacts 信封 (API 1.2.0) | ctx.workStore（无 os 能力面）| 不在 core、无 ABI 面 ✗ |
| 文档内核 | document-workbench (2824, 纯库) | 文档模型/schema+owner 租约(epoch fencing)+FileStateBackend+桥/客户端协议 | npm 依赖 import | 定位成立，checkpoint 投影业务泄漏 △ |
| 技能聚合 | skills-service (223, 独立进程) | 扫目录聚合 SKILL.md，HTTP /skills | GET /healthz /skills /skills/:name | ppt 专属+空转 ✗ |
| 运行时原语 | plugin-kit (3120, 纯库) | http send/listen、createMcpHandler、serviceApi 断言、fs-lock、blob/workspace、validate、packaging | npm 依赖 | 清晰 ✓ |
| 套件协议 | suite-kit (1872, 库) | 构建期清单 validate/compose/profile + 运行时 capability 词表/orchestration 闸/Mandate/embed 握手/surface 挂载 | npm 依赖 | 双重身份 △ |
| 进程启动 | host-shell (841, 库/bin) | auth-proxy 零登录反代/start-safe 清端口/single-instance | bin=dsh-host | 清晰 ✓ |
| OS 弹窗 | portal (654, 库) | services.json window 声明→Chromium --app 置顶小窗+ledger | 动态 import | 清晰，但被 broker 暗依赖 △ |
| Web 几何 | window-kit (589, client 库) | fitRect/mainPanel/conversationRoot 唯一份 | dsh.client.external 共享 | 清晰 ✓（grandfathered）|
| 舞台 GUI | portal-hud (layers/l4-shell) | 主区舞台摆窗，surfaceRows=toolHost.listSurfaces∪manifest∪台账探活 | inject webServer | 产品 GUI，真源表述失实 △ |

窗口/进程三层分界成立：host-shell=进程启动、portal=OS 弹窗、window-kit+portal-hud=Web 内几何/舞台。portal 在 C（通用基建库）vs portal-hud 在 B（具体产品 GUI）分界合理。
HTTP 三层分界成立：service-host=端口/路由底座、editor-host=编辑器静态+在场租约、gateway=同源入口+工具；createServer 已集中于 plugin-kit/service/http.mjs:103，editor-host/gateway 只出 route handler。

---

## 三、发现清单（按严重度，证据均经实读/实跑/grep 核验）

### 高（架构承诺未兑现 / 治理失效）

**H1. foundation 准入闸对套件侧全盲（四方印证 + lead 复核）。**
`scripts/checks/check-foundation-only.mjs:86` 只扫 `['layers', 'layers/l4-shell']`；layers/l3-suites 全部 workbench 都是手写 inject/apply（统一模板 `tooling/build/bridge-build.mjs:503` 亦然），无一走 createPlugin/raw@1/defineDriver；`meta/foundation.allowlist.json` 无任何 workbench 条目。mirror/README.md:61-64 把 workbench 定为「成员包+宿主进程内插件」，但准入三层（raw/driver/grandfathered）没有它的槽位。conductor/capyclaw/rsp 的 package.json 声明 @capyclaw/foundation 依赖却零 import。`check-cordis-patches.mjs:31` 同样只扫 C/B。**「所有插件必须经 ABI」在 suite 侧是一纸空文，且流水线产物本身即 POLICY 禁止形态。**

**H2. workStore 无 ABI 能力面 + 不在 core，却是跨套件契约的依赖。**
caps/dsh/contract 均无 os.works；`meta/foundation.allowlist.json:43` 声称「foundation 经 Host 适配层消费」不实。套件绕道 `safeGet(ctx,'workStore')`（`layers/l3-suites/conductor/workbench/lib/host.mjs:47`、`tooling/build/bridge-build.mjs:589`），非 os requires 不硬门禁（`abi/loader.mjs:169`）。core 六组件=foundation/tool-host/service-host/asset-service/service-broker/editor-host（`mirror/projects/capyclaw-core/build/build.mjs:36-41`），work-store 仅 works-suite standalone 声明（`archive/b-suites/capyclaw-works-suite/suite-compose.json:97,150-170`）。缺席时静默降级：conductor 仅 warn「编排计划仅内存保存」。而 claimSessionMode/getSessionMode（mode_lock 功能，ppt/canvas/browser/rsp 四处 session-mode.test.mjs；`rsp workbench/lib/host.mjs:74 bindToolsToSessionMode`）建在它上面——**一个可选组件承载了跨套件硬契约**。

**H3. skills-service 是 ppt 专属业务，整条 HTTP 技能路空转。**
`layers/l4-shell/capyclaw-skills-service/src/server.mjs:134/141/143` 硬编码 `capyclaw-ppt-skill-*`/`ppt-skill-*` 前缀，description/homepage 均指 ppt。全仓无 skills.url 配置 → broker 瘦客户端（`lib/skills-client.mjs:8-39`，仅 list/get）永不激活 `ctx.provide('skills')`（`host.mjs:46-49`）。DSH 原生自带 SkillRegistry，全部 10 个 skill 包实际走进程内 skillProvider@1（`foundation skill-provider.mjs:21-40`）注册进原生注册表；skills-service 进程（~/.dsh/services.json 唯一服务，port 7130）聚合同一批 plugin.mjs 却无人读。将来若配 skills.url，provide('skills') 会与原生 SkillRegistry 撞服务名。core README:11 宣称 discover 即提供 skills 与代码不符。**基建里混着一个无人消费的业务专属进程。**

**H4. 资产信封标准未进生产代码（lead grep 复核：29 处命中全在定义/验证/测试）。**
`registerBytesArtifact/materializeArtifact`（`layers/l4-shell/capyclaw-work-store/src/interop.mjs:25,54`）仅被 `scripts/verify/verify-interop-loop.mjs:43,54`、`verify-conductor-loop.mjs:53,72` 与 work-store 测试调用。ppt 导出落本地盘（`src/mcp/tools/domains/offline-render.mjs:226`）、图片走自营 /media 仓（`src/mcp/bridge-client.mjs:111-125`）；browser `engine.mjs:2257` 只在报错文案提 materialize。标准 §B.4「已跑通」只是脚本演示，**主力产能的产物交接仍在标准外**。

**H5. 表面声明与实现脱节（lead grep 复核）。**
ppt/canvas/browser 描述符 `embeddable:true`（`bridge-build.mjs:681`、`browser embedded-host.mjs:198`）但不提供 /embed.js + /api/surface；attachSurface 仅 capyclaw/conductor/rsp 接（各自 `workbench/lib/workbench.mjs:123/126/174`）。标准 §C.7 嵌入握手对三个主力文档桥未覆盖——**声明可嵌入，实际嵌不进去**。

**H6. POLICY/闸注释/allowlist 计数严重过期。**
`docs/POLICY.md:138` 称 raw 0/driver 5/豁免 0/跳过 4，实跑闸为 raw 2/driver 6/豁免 9/跳过 0；:146「grandfathered 必须为空」vs 实际 9 条（均 until P5）。`check-foundation-only.mjs:10`「6 个基建插件」、:13「grandfathered 必须为空」注释同样过期；allowlist $comment「5 个」实 6 条 driver。

**H7. 桥系工具注册绕过 registerWithDsh 标准路径（修在模板，一处修全桥受益）。**
统一模板 `tooling/build/bridge-build.mjs:651` 直接 `tools.register`（=ctx.tools.register），缺 registerWithDsh 的 caller-session ALS、图像准入、isError 归一（`tool-host src/index.mjs:359-426`）。描述符面走了 toolHost（:684 registerCapabilityDescriptor、:617 modeGate），工具本体却没走——半接入。foundation host/dsh.mjs:34-40 已收敛到 registerWithDsh，模板应跟进。

### 中（职责毛边 / 标准不统一）

**M1. 业务名词进内核。** `foundation/lib/kernel.mjs:89-98` 硬编码 listBundles/setPluginEnabled，:146 硬编码 '/assets/' 路由，:14 直 import createDshHost 与 :5「不认识 dsh」矛盾——违反 `docs/FOUNDATION.md:568`「内核只认识接口」。应下沉 host 层。

**M2. gateway raw 理由失实（两方印证）。** `gateway/plugin.mjs:4-7` 称「http-router→独立端口、raw 唯一能 HTTP+工具」；实际 `net.mjs:12` 已同源嵌入，own-server@1 + tool-provider@1 皆非 exclusive、组合合法（`spec.mjs:187` 只禁 exclusive 混用）。真实约束=两条根前缀（/s/ + /__gateway__/）而 own-server unique-by-id 单 mount（`kinds.mjs:208/216`）表达不了。raw 可留，但 allowlist 理由应改为「双根前缀+同 apply 工具面」，删过期端口论；补 http-router host:'web' 选项后重评 2 个 raw（gateway/publisher）能否退役。

**M3. 两套静态实现。** service-host.static（无 ETag/gzip，`src/index.mjs:208`）vs editor-host staticRoutes（ETag/gzip/301，:56），safeJoin/mime 重复。应抽公共 static 核心，editor-host 只加缓存层。

**M4. 两层租约语义 + 心跳常量漂移。** ①plugin-kit `editor/lease.mjs:17` 标签页在场租约（TTL10，无 epoch）→ editor-host 消费；②document-workbench `session/lease.mjs` 文档 owner 租约（epoch fencing:64-65）→ 桥 /claim(:238)。sharedKitFiles 的 lease.mjs 是零拷贝 shim 非第三份。漂移：`heartbeat-worker.js:48` 每 4s + 注释「5 秒判过期」vs dw `client:29 heartbeatMs:3000` / ARCHITECTURE:230「心跳 3s TTL10s」——常量靠注释手工对齐（plugin-kit lease:9-10）。应明确两层语义 + TTL/心跳常量单一真源，worker 改 3s 删 stale 注释。

**M5. 数据层业务泄漏（两处）。** dw `model/manifest.mjs:28-29`、`ops.mjs:62/120` 默认 `doc.deck.slides`；work-store `index.mjs:476-497` listCheckpoints 解析 slides/seq/applied_seq——违 work-store 自身 STANDARD:101「不解析 payload」。checkpoint 投影应改通用 meta，PPT 形状移套件适配层。

**M6. offline-ddr0 私开句柄 + 第二 blob 实例。** `layers/l4-shell/capyclaw-offline-ddr0/lib/workstore.mjs:21` 私开 createWorkStore 违 STANDARD V2-1（:186-189，其 STORAGE-MIGRATION.md:17 已自批）；另起 createFileAssetStore + 局部路由 /api/works/media/file（STANDARD:177）。应统一走 ctx.assets/ctx.workStore 注入。

**M7. suite-kit 双重身份。** capability 词表/orchestration 闸/Mandate/embed/surface 是运行时纯函数协议件，被三家消费（host.mjs:9、workbench.mjs:9、plan-store.mjs:7、engine.mjs:6）；根入口 export * 令构建脚本连带拉入运行时件。不是第二个 foundation（foundation=宿主耦合 ABI，suite-kit=宿主无关协议），但包名掩盖运行时标准件身份。应拆 build-time/runtime 两包或文档化。

**M8. kit 非纯 facade。** `foundation/kit/index.mjs:6` 全量转发 plugin-kit（含 DSH_* 环境变量读取，`plugin-kit/src/runtime/context.mjs:20-50`），注释自认「import 它不构成可移植性证明」。两 kit 零重叠（别名关系），放行 kit 等于放行 plugin-kit——POLICY「可移植 facade」落空。应做收敛纯子集或废弃 kit 并修订 POLICY 承认 plugin-kit。

**M9. 描述符两套语义。** 桥系逐工具注册、produces/consumes=[]（`bridge-build.mjs:691-692`）；新套件 capability 级带类型契约（`conductor contract/capabilities.json:20-22`）。标准 §B.6 词表未接桥系 → conductor 按类型发现不到资产交接能力。

**M10. 新套件胶水重抄。** safeGet/路由冲突探测/__host__/portal/disposers 在 capyclaw/conductor/rsp 三处手抄（`conductor host.mjs:57-70`、`rsp host.mjs:47-50`）；桥模板已收敛但新套件不复用（`bridge-build.mjs:1265 host:null` 手写通道）。`conductor host.mjs:12` 硬编码本机绝对路径 diag 日志随包发布（capyclaw 用 os.tmpdir()+env 开关，应对齐）。

**M11. broker 机制大面积空转 + 隐藏 UI 耦合。** canvas/browser/wall 的 services.json 均 {"services":[]}；runtime-driver@1 仅 foundation/test 消费、生产零使用；broker 实际只拉 skills-service 一个进程（且该进程空转，见 H3）。清单发现/合并/冲突检测健全（`manifest.mjs:87-196`）但当前负载≈0。隐藏耦合：`mirror/projects/capyclaw-core/build/build.mjs:73` 注释「portal 不声明 row（纯库），但 service-broker 运行时动态 import 它来开窗」——进程管理器暗依赖 UI 开窗件。

**M12. validator 版本表过期 + 口径不一。** `tooling/tools/capyclaw-plugin-validator/lib/index.mjs:33-40` tool-host ^0.1.0/suite-kit ^0.1.0，实际 ^0.3.x/^0.2.0，intersects 不匹配生警告噪音；L267 接受 plugin-kit 直依赖为 legacy，宽于 POLICY。tool-host 自报 1.2.0/0.3.0（`src/index.mjs:435-436`）vs package.json 1.1.0/0.3.1。三闸（形态/import 面/导出目标）职责不同非重复，但 validate-all 覆盖 A 而 check:foundation 不覆盖。

**M13. portal-hud 真源表述失实。** 标准称 listSurfaces 唯一运行时真源，实为并集（`layers/l4-shell/capyclaw-portal-hud/index.js:328-336`，注释 322-327 明言不能短路 manifest/台账）。文档应改「富化主源+探活并集」。（listSurfaces 放 tool-host 本身合理：surface 是描述符字段 `descriptors.mjs:138-156`，管「能力→表面投影」而非 UI 实现。）

**M14. 构建面分裂。** BRIDGES 只 4 项；ink 是旧架构死 stub（无 package.json、空产物，`check-package-exports.mjs:14` 注释称未准入）；根 package.json 的 compose:suites/test:all 不含 wall 与新套件；layers/l3-suites/README.md 仍只列 3 项目。

**M15. onInstall/onUpgrade 空承诺。** `foundation/lib/adapters/lifecycle-hook.mjs:36-41` 仅登记无执行消费者（spec/plugin-abi.md:134 自认）。应接安装器或降级为纯声明。

### 低（归类/文档/小重复）

**L1.** `abi/index.mjs:20` 导出 createLoader 与 FOUNDATION.md:100「不提供自建内核通道」矛盾；bridge.mjs:43 抛裸 Error（应走稳定错误码）；caps.mjs 能力版本全常量 '1.0.0'，版本化名义化。
**L2.** rsp-agent-win 归类错位：是被控端代理插件（@local/rsp-agent-win，dsh.bundle.patch，自听 8765，`check-no-new-ports.mjs:73` 已豁免），放 layers/l3-suites 违背「项目=套件」布局；根目录遗留 bench/截图调试件。建议移 layers/l4-shell 并纳入闸。
**L3.** mirror/official 镜像未在 ARCHITECTURE 登记（仅 A/B/C）；relay.mjs 仍存在（ppt/canvas/wall 的 src/server/relay.mjs 与 embedded-host.mjs 双模并存）——ARCHITECTURE:122-124 描述 relay 独立入口不算全错，是 mirror/README 只讲进程内一面的漂移。
**L4.** layers/l4-shell 混着「准基建」：launch-engine（组合根，requires os.plugins+os.net，开关转发 plugin-sync、进程转发 serviceBroker，自己不实现）、launchpad（dsh-stack DSL 启动模式，bin/launchpad.mjs+server.mjs）、plugin-sync/plugin-drop（安装器）、session-keeper（提供 ctx.sessionKeeper: manage/unmanage/move/subscribe/getState——六驱动之外的第 7 个 ctx 服务，grandfathered 而非注册 driver）。
**L5.** B 插件互相耦合不走互操作标准：session-tabs 薄 UI 消费 ctx.sessionKeeper 且挂进 caption-map 的 ctx.captionExtra 锚点；portal-hud↔chat-dock 靠 capyclaw:stage/capyclaw:dock 两条 window 事件契约协调，几何共享 window-kit。这些私有契约未文档化。
**L6.** dsh-guizang-design 是第三方（author op7418、独立 repo、AGPL-3.0-only），bundledDependencies 把 @capyclaw/foundation+plugin-kit+playwright/puppeteer 整个 vendoring 进产物——B 侧唯一真实源码副本案例（A 侧已澄清非拷贝，见下）。
**L7.** MCP 装配逻辑两份：`workbench-framework.mjs:257-274` 自拼 handler+契约拒绝 vs tool-host createMcpHandler。实现唯一（plugin-kit/src/service/mcp-http.mjs），shim 零拷贝，但装配入口应统一。
**L8.** workbench-framework 模板字节拷入 N 包（`bridge-build.mjs:1441-1445`，--check 防漂移）；heartbeat-worker.js 是唯一真文件拷贝（worker 需真实路径，合理，copyChecked 防漂移 `bridge-build.mjs:81-84`）。可打包消除模板拷贝。
**L9.** skills-service README:14 说扫 lib/index.mjs，实读 plugin.mjs。

### 澄清（审查中排除的误判，不是问题）

- **「基建源码被拷进套件分发」已过时**：`tooling/build/sync-shared.mjs:64 shimText` 生成一行 re-export（「实现只存在于 <pkg>，此处零拷贝」），`bridge-build.mjs:1306-1307` 落盘到 src/mcp/shared 与 workbench/server/shared 两处；supply.manifest publicShared 驱动的是 shim 生成而非源码拷贝。真正的标准接口 = **npm 包依赖 + foundation ABI 描述符 + suite-kit 清单**，shim 仅为稳定导入路径兼容层。不违反 POLICY 精神。
- **数据层无双写**：work_assets 仅引用索引（`db.mjs:28`「字节委托 ctx.assets」、`index.mjs:86 ON CONFLICT DO NOTHING`）；interop.mjs:8/27/56 注入 putAsset/getAsset 不 import asset-service；driver lib/host.mjs:9 不内嵌 blob 仓。
- **journal/checkpoint 非重复概念**：同一 FileStateBackend 契约的两后端（dw file-backend 唯一源 / work-store sqlite 后继，STANDARD:116-124 刻意不 import dw），一会话同一时刻只用一个后端。
- **document-workbench「构建库」与「共享内核」不矛盾**：非插件（无 ctx/不挂行）+ 模型/并发协议单一真源，二者皆真；消费=npm 依赖（build-plugin workspaceDeps + role:support 实体化进 node_modules）。README 补「运行时被 import」消歧即可。
- **两 kit 零重叠**：foundation/kit 是 plugin-kit 别名，非第二套实现。
- **ppt skill 包只有 2 个**（api/proposal），非 8 个；8 个其他 skill 包属 browser×3/canvas×3/rsp/conductor。
- **patch 纪律成立**：「只有自己那一行」在全部 9 项目均成立。

---

## 四、九项目接入一致性总表

| 项目 | 构建 | 宿主形状 | 描述符面 | 资产/信封 | 表面 |
|---|---|---|---|---|---|
| ppt | 统一 runBridgeBuild | 模板生成 inject=['webServer'] | 有：逐工具、produces/consumes 空 | ctx.assets.put＋自营 /media 仓；无信封 | 未接（却声明 embeddable）|
| canvas | 统一 | 同上 | 同上 | workStore 懒解析；无信封 | 未接 |
| browser | 统一 | 手写 inject（同构模板） | 有：手写同构 | createFileStore 本地仓；无信封 | 未接 |
| wall | 统一（host 手写精简） | 手写 inject | 无（零工具，纯消费方） | workStore 懒解析 | 未接（自身即墙）|
| capyclaw | 无构建，源码即产物 | 手写 inject/apply | 有：contract 真源 | 不用 assets；无信封 | 接 attachSurface |
| conductor | 无构建 | 手写 inject/apply | 有：contract 真源 | workStore 作品化（唯一真用） | 接 |
| rsp | 无构建 | 手写 inject/apply | 有：contract 真源 | 仅会话模式用 workStore | 接 |
| ink | 无构建入口、无 package.json、artifacts 全空 | 无（旧 MCP streamable-http 壳） | 无 | 无 | 无 |
| rsp-agent-win | 独立 DSH 插件（非套件） | 手写 inject=[]，自听 8765 | 无 | 无 | 无 |

清单两种方言：老桥成品（ppt artifacts dsh-suite.json）description 说「公共基建由 @capyclaw/core 统一提供」但 components 仍重复列 layers 四驱动，packages 另带 service-broker+skills-service；新套件（conductor dsh-suite.json）无 components，tool-host/service-host 以 packages role:provider 声明（npm 解析风格）；works-suite 明确「不重复声明提供者行」。三种写法并存。

---

## 五、整改建议（按优先级）

### P0 治理补课（低成本高回报，先让规则与现实一致）
1. **闸扩面**：check-foundation-only.mjs:86 加扫 layers/l3-suites；给 workbench/member 设第四准入类或迁 raw@1 登记；check-cordis-patches.mjs:31 同步扩面。
2. **文档同步闸输出**：POLICY.md:138/146、check-foundation-only.mjs:10/13 注释、allowlist $comment、core README:11、skills-service README:14、mirror/README 补双模说明、ARCHITECTURE 登记 D 镜像。
3. **raw 理由重写**：gateway/publisher allowlist reason 改「双根前缀+同 apply 工具面」，删过期端口论；评估 own-server 补 host:'web' 选项+多 mount 后 raw 能否退役。
4. **workStore 入 ABI**：补 os.works 能力面+Host accessor（或修正 allowlist:43 不实声明）；文档明示 work-store 需 standalone 显式启用；评估纳入 core（mode_lock 硬依赖它）。

### P1 标准落地（让主力产能进标准）
5. **桥系补 attachSurface**：修统一模板一处，ppt/canvas/browser 全受益；embeddable 声明与端点一致。
6. **桥系接信封**：导出路径走 registerFileArtifact（注入 ctx.assets.put），图片自营 /media 仓迁 ctx.assets；browser 上传边缘接 materializeArtifact。
7. **工具注册改 registerWithDsh**：修 bridge-build.mjs:651 模板；MCP 装配统一到 createMcpHandler 入口。
8. **描述符语义统一**：桥系补 produces/consumes 类型契约，接 §B.6 词表，让 conductor 能按类型发现资产交接能力。
9. **新套件胶水抽共享模板**：消除 capyclaw/conductor/rsp 三处手抄；conductor 硬编码 diag 路径改 os.tmpdir()+env。
10. **skills 决策**：删 HTTP 路（skills-service+broker 瘦客户端）或按 provides.skills 声明通用化扫描+解决 provide('skills') 撞名；明文标准路径=skillProvider@1 进程内。

### P2 结构优化（单一职责补课）
11. **foundation 拆包**：abi（纯声明）+ kernel/host（实现）；业务名词（listBundles/setPluginEnabled/'/assets/'）下沉 host 层；kit 收敛纯 facade 或废弃并修订 POLICY。
12. **suite-kit 拆 build-time/runtime 两包**（或文档化双重身份）。
13. **静态实现抽公共核心**（service-host/editor-host 共享）；租约 TTL/心跳常量单一真源（worker 4s→3s，删 stale 注释），明文「在场租约 vs 所有权租约」两层。
14. **checkpoint 投影通用化 meta**，PPT 形状移套件适配层（dw+work-store 两处）。
15. **offline-ddr0 统一注入** ctx.assets/ctx.workStore，消第二 blob 实例。
16. **布局清理**：ink 删或重建；rsp-agent-win 移 layers/l4-shell；根脚本面补 wall+新套件；layers/l3-suites/README 更新；B 侧准基建（launch-engine/launchpad/plugin-sync/session-keeper）显式归类，session-keeper 评估注册 driver；B 插件私有耦合契约（ctx.captionExtra、capyclaw:stage/dock）文档化或迁互操作标准。
17. **ABI 小修**：onInstall/onUpgrade 接安装器或降级声明；createLoader 导出与文档矛盾处理；bridge 裸 Error 改稳定错误码；能力版本化落实。

---

## 六、一句话总评

**这套基建的「设计图纸」是好的——驱动层正交、数据层三层边界真实守住、ABI/描述符/互操作标准的接口设计合理可复用；但「施工验收」没跟上——准入闸扫不到套件侧、标准两大核心承诺（信封/嵌入）只有新套件和验证脚本在用、主力文档桥半接入、文档计数与 raw 理由过期失实。当前最需要的不是再加新基建，而是让闸覆盖全部插件、让三个主力桥进标准、让文档与代码对齐。**

---

### 附：审查方法
六方向并行源码深审（foundation 基石 / hosting 托管层 / proc-tools 进程工具技能 / data 数据层 / buildsdk 构建与 SDK / suites 九项目接入一致性），lead 自查 layers/l4-shell 边界+清单方言+work-store 归属+文档漂移，关键高严重度结论（闸盲区 H1、信封未进生产 H4、表面脱节 H5）由 lead 独立 grep/read 复核坐实。全部证据为实读文件/实跑闸/grep 验证。审查阶段未改任何现有文件；整改实施阶段（§七）由 lead + 5 个文件所有权互斥的实施子代理执行，改动均经闸与测试验证。

---

## 七、整改执行结果（2026-11-23，用户指令「你来彻底执行 直到达到验收标准为止」）

执行模型：lead 统筹 + 5 个实施子代理（ws-bridge 桥模板 / ws-data 数据层 / ws-hosting 托管层 / ws-skills 技能与版本 / ws-glue 新套件胶水），文件所有权互斥、禁触清单写死在各自任务里，lead 负责 foundation/闸/登记表/文档/布局并亲手复核关键结论。P0(4)/P1(6)/P2(7) 共 17 项全部落地或形成决策记录并实施。

### 7.1 逐项结果

| 项 | 状态 | 关键改动（证据） |
|---|---|---|
| P0-1 闸扩面+workbench 准入 | ✅ 落地 | check-foundation-only.mjs bases +layers/l3-suites+archive/b-suites、收集 +dsh.member；check-cordis-patches +layers/l3-suites+archive/b-suites+mirror/official。7 个 workbench 迁 raw@1（plugin.mjs 入口 createPlugin+rawPlugin wrapper；四桥改 renderWorkbenchEntry 模板+重建 artifacts，三新套件手写 wrapper）；ppt-editor/rsp-agent-win 登记豁免。allowlist raw 2→9、grandfathered 9→11。闸输出 **50 插件/标准 24/raw 9/driver 6/豁免 11/跳过 suite 9** |
| P0-2 文档同步 | ✅ 落地 | POLICY §四重写（计数以闸实时输出为准+分类表）；闸头注释、allowlist $comment、core README:11（skillsHttp）、mirror/README（workbench 双模+skillsHttp+work-store 可选注）、ARCHITECTURE（目录表 9 项目/15 包/23 B/D 镜像/B-suites、约束 4 两轨道、构建链四桥、relay 双模段）全部对齐 |
| P0-3 raw 理由重写 | ✅ 落地+决策 | gateway/plugin.mjs:4-7 头注释+allowlist gateway/publisher reason 改「双根前缀+同 apply 工具面，own-server unique-by-id 单 mount 表达不了，os.net 已同源嵌入，旧独立端口论作废」。**own-server 退役评估=保留**：llm-tempkey:40 生产用户+e2e 在用，单 mount 语义契合；多 mount 支持后再评迁移 |
| P0-4 workStore 入 ABI | ✅ 落地+决策 | os.works 能力面 4 文件：host/dsh.mjs works() 访问器、host/caps.mjs backendFor 探测、host/contract.mjs HOST_SERVICE_CONTRACT['os.works']、kernel.mjs 可选 getter（缺席返 null 不抛错）。**决策：work-store 保持 standalone 不进 core**——可选持久化层（asset-service 才是必需字节仓），缺席降级内存态良性且 os.caps.has('os.works') 可探测；进 core 需改 D 全集 ~12 处硬编码「6」断言且 work-store 带 dsh.suite 脆弱。foundation 148/148 |
| P1-5 桥 attachSurface | ✅ 落地 | bridge-build.mjs:865-880 import suite-kit/surface attachSurface，GET <前缀>/embed.js + /api/surface，EMBED_PROTOCOL_VERSION=1 复用单一真源；artifacts:386-400。ppt/canvas/browser/wall 全受益，embeddable 声明与端点一致 |
| P1-6 桥资产信封 | ✅ 落地 | bridge-build.mjs:702-727 import work-store/interop registerFileArtifact/registerBytesArtifact，workStore 缺席优雅回落（工具原样返回不登记）；artifacts:221-246 |
| P1-7 registerWithDsh+MCP 统一 | ✅ 落地 | bridge-build.mjs:752-766 toolHost.registerWithDsh({tools,systemPrompt},registry,{domain})（服务级自动注入 modeGate）+ :769 老宿主降级路径；artifacts:271-288。MCP 装配统一 createMcpHandler 入口 |
| P1-8 描述符 produces/consumes | ✅ 落地 | bridge-build.mjs:506-546 真实 per-tool 语义表（ppt_export_pptx produces artifact:file/pptx、consumes artifact:deck 等）+ DEFAULT_SEMANTICS:546；描述符 :828-831 semanticsFor(tool.name)，接 §B.6 词表 |
| P1-9 新套件胶水共享+diag | ✅ 落地 | suite-kit 新增 src/host.mjs（mountSuiteWorkbench+resolveWorkStore，exports ./host），三宿主消费去重（capyclaw/conductor/rsp host.mjs import，只留各自差异）；conductor DIAG_LOG 硬编码本机路径→env 门控 CAPYCLAW_WB_DIAG+os.tmpdir()；端口闸三条旧豁免合并到 suite-kit/host.mjs。suite-kit 45/45、三宿主全绿 |
| P1-10 skills 决策 | ✅ 落地（保留+通用化） | broker 瘦客户端 api.name skills→skillsHttp（避撞 DSH 原生 SkillRegistry 占用的 'skills'）；skills-service 发现逻辑改按清单 provides.skills（去硬编码 ppt 前缀）；标准路径明文=skillProvider@1 进程内→原生 SkillRegistry，HTTP 聚合=可选 standalone 默认不启用。core/D README skillsHttp 同步 |
| P2-11 foundation 业务名词下沉+kit | ✅ 落地+决策 | 新建 abi/assets.mjs（ASSET_URL_PREFIX/ASSET_REF_PREFIX/assetUrl/assetRef）；kernel os.assets.url 用 assetUrl、pluginManager 方法名用 HOST_SERVICE_CONTRACT（不再硬编码 dsh 名）、caps os.plugins 探测用 contract；asset-service 用 ASSET_URL_PREFIX。**createDshHost 默认保留**（文档化便利，宿主无关经 options.host 覆盖，拆默认会破 createKernel(ctx) 公共 API）。**kit 决策=保留有意稳定别名**（非重复实现，移除前提=消费者全迁 descriptor ABI） |
| P2-12 suite-kit 身份 | ✅ 落地（文档化不拆包） | README 构建期/运行时模块表+依赖方向+为何暂不拆；package.json description；src/index.mjs 头注释。API/逻辑零改动 |
| P2-13 静态公共核心+租约常量 | ✅ 落地 | plugin-kit/src/service/static.mjs 8 纯函数（safeJoin 等），service-host+editor-host 消费（响应政策留各宿主）；plugin-kit/src/editor/heartbeat.mjs HEARTBEAT_INTERVAL_MS=3000 真源，worker 4000→3000+drift 测试，dw client DEFAULTS 用常量；两层租约语义（在场 vs 所有权）头注 |
| P2-14 checkpoint 投影通用化 | ✅ 落地 | dw projection.mjs（sessionCheckpointFields+projectCheckpoint），manifest/ops 去 deck.slides 猜测；work-store listCheckpoints 删 payload 解析+options.project；PPT/canvas 形状下沉 store/shape.mjs；plugin-kit WorkspaceBackend 通用信封+project 合并 base（lead 修契约一致：project 返回扩展字段、backend 合并 base）；standalone relay 接线 |
| P2-15 offline-ddr0 注入 | ✅ 落地 | workstore.mjs standalone 门控（注入句柄优先，非 standalone 降级 warn 绝不私开第二实例）；media.mjs 核实已委托 ctx.assets（无需改）。offline-ddr0 115/115 |
| P2-16 布局清理 | ✅ 落地+决策 | ink 文档化排除（未跟踪原型，不物理删不可恢复源码）；rsp-agent-win 迁移暂缓（并发会话编辑中，闸按包名覆盖）；根脚本 +build:wall/check:wall/lint wall/test:all 全量链；layers/l3-suites/README 重写 9 项目两轨道；layers/l4-shell/README 归类 23+准基建 5+耦合契约文档化；session-keeper 评估=保持 grandfathered（浏览器半服务，宿主驱动模型不适用）；validate-all 加 visibility 过滤（与 foundation 闸一致，跳过未跟踪 WIP） |
| P2-17 ABI 小修 | ✅ 落地 | 裸 Error 3 处→AbiError(E_SCHEMA)（bridge:43/visibility:67/lifecycle-hook:15）；onInstall/onUpgrade 降级声明对齐 plugin-abi.md:134+createHookRegistry.run() 集成点+4 测试；createLoader 边界文档化（abi/index 注释+plugin-abi.md bullet，保留导出因 12 测试经 abi 导入）；能力版本化已落实（loader satisfies→E_CAP_MISSING）无需改。foundation 148/148 |

### 7.2 决策记录汇总（有意识的取舍，非遗漏）

- **work-store 不进 core**：可选持久化层 vs 必需字节仓的不对称是合理的；os.works+os.caps.has 让降级可探测，文档化可选持久化契约。进 core 的代价（D 全集 ~12 处硬编码+脆弱 dsh.suite）大于收益。
- **own-server@1 保留**：有生产用户（llm-tempkey），单 mount 语义契合；gateway/publisher 因双根+工具面才用 raw。多 mount 支持后再评退役。
- **foundation/kit 保留为稳定别名**：非重复实现，是未迁 descriptor ABI 旧应用的兼容门面；移除前提=消费者全迁。
- **createDshHost 默认保留**：foundation 本就是 dsh 基石包，宿主无关性经 options.host 覆盖（createMemoryHost 一致性测试已证）；拆默认破公共 API，P2 级不值得。
- **suite-kit 双重身份文档化不拆包**：构建期/运行时模块同包但依赖方向清晰，拆包收益暂不抵迁移成本。
- **skills-service 保留+通用化（非删）**：去 ppt 专属、按 provides.skills 发现、解决撞名；标准路径明文进程内 skillProvider@1。
- **ink 文档化排除 / rsp-agent-win 迁移暂缓 / session-keeper 保持 grandfathered**：均因并发会话活跃或浏览器半服务模型不适用，记录理由待时机成熟。

### 7.3 治理闸与测试结果

治理闸（npm run check 全链 + validate-all）全绿：
- check:foundation：50 插件，标准 24 / raw 9 / driver 6 / 豁免 11（P0），跳过 suite 9。
- check:patches：61 文件 YAML 可解析。check:exports：40 package.json。
- check:ports：670 源文件，自开端口 0，豁免 17。check:duplicates：804 文件，4 类各一份，豁免 1。
- check:address：238 说明文件无端口。check:outputs/assemble/component-versions/bridge/visibility/parity/npm-table 全过。
- validate-all：退出码 0（43 插件，41 过，2 可选失败不影响退出码）。

包测试（隔离实跑）：foundation 148、plugin-kit 61、tool-host 72、service-broker 19、skills-service 6、validator 7、suite-kit 45、document-workbench 103、work-store 57、service-host 17、editor-host 17、offline-ddr0 115、asset-service 12、conductor workbench 14、rsp workbench 81、capyclaw workbench 50。四桥产物重建（npm run build exit 0）+ D 镜像同步（d:sync 自检通过，7 包，六行只由组件自己与 core 声明）。

**test:all 全量链实跑：30 个包/脚本组、1851 测试全过、0 失败、exit 0**（scripts 115 / migration 6 / build 25 / foundation 148 / kit 61 / tool-host 72 / asset-service 12 / service-host 17 / host-shell 8 / service-broker 19 / skills-service 6 / suite-kit 45 / document-workbench 103 / portal 21 / editor-host 3 / gateway 19 / window-kit 44 / work-store 57 / validator 7 / portal-hud 126 / chat-dock 93 / caption-map-macos 16 / offline-ddr0 115 / ppt 191 / canvas 117 / browser 239 / wall 21 / capyclaw workbench 50 / conductor workbench 14 / rsp workbench 81）。foundation 网络端口抖动本次未复现。

### 7.4 并发 WIP 与已知抖动（如实标注，非整改引入）

- **layers/l4-shell/capyclaw**（未跟踪「环境锁定器」新插件，创建于整改开始前）：包名/平台/依赖不合规，属并发/用户 WIP。validate-all 加 visibility 过滤后与 foundation 闸同口径跳过未跟踪件，不再误判。
- **session-watch**（capyclaw 会话探测）：并发用户驱动会话把模块改为 v2（按 live 首拍纳入，修复远程会话进不了顶栏漏洞）并自行对齐测试，capyclaw workbench 50/50 全过。lead 未触碰。
- **rsp-agent-win**：并发会话编辑中，validate-all 可选失败（缺 main/meta），不影响退出码，迁移暂缓。
- **foundation network-lifecycle 端口抖动**：test:all 全量链下真实 HTTP host 的 OS 端口分配竞态（port:0→port=0→fetch bad port），隔离重跑 148/148 全过（累计 3 次），非整改回归（foundation 改动不碰 net）。

### 7.5 验收结论

P0/P1/P2 共 17 项全部落地或形成决策记录并实施；治理闸全绿、相关包测试全绿、文档与代码对齐、本报告附执行结果。审查指出的最大系统性问题——「纸面规则与执行现实脱节」——已系统性纠正：准入闸覆盖全部插件（含套件侧）、三个主力桥进互操作标准（信封+嵌入+registerWithDsh+描述符语义）、文档计数与 raw 理由与代码一致。剩余为有意识决策（work-store standalone、own-server 保留等）与并发 WIP（已标注），不构成本整改的未竟项。

## 八、后验收复核与收尾（2026-11-23）

用户要求复核最初三个目标是否真正达成，并收好尾。复核结论：

1. **基建分工/单一职责**：主要运行时职责边界已落到代码与闸。foundation 提供 ABI/kernel，六个 driver 按 ctx 服务隔离；静态路径计算收敛到 plugin-kit 纯函数，而 HTTP 响应策略仍由各宿主掌管；work-store 作为可选持久化层通过 `os.works` 暴露，不把 SQLite 强塞进 core。仍有有意兼容面（`foundation/kit` 稳定别名、suite-kit 构建期/运行时双身份），已记录移除/拆分前提，不伪称职责已完全纯化。
2. **与 suite 的边界**：方向保持 suite→公共基建、套件间经描述符/信封/资产引用互通；新套件宿主共用 `suite-kit/host`，四桥与手写新套件两种接入轨道已在文档明示。闸覆盖 layers/l3-suites+archive/b-suites 成员包；private B UI/window 耦合留在其正确层并有契约文档/测试。
3. **suite 接入接口与标准**：raw@1 入口、能力版本校验、registerWithDsh、逐工具 produces/consumes、attachSurface 与 work-store 信封形成可执行接口；四桥模板和新套件脚手架均有回归测试。`check`、`validate-all`、`d:check` 复验通过；研究资料例外和并发可选包状态如下。

本轮为避免把第三方研究资料误判成发布产物，在 `check-output-locations` 中仅豁免仓根 `research/` 子树；ZIP 未移动、未删除，其他目录中的 `.zip/.tgz` 仍受输出闸检查。新增纯 helper `scripts/lib/output-locations.mjs` 与回归测试 `scripts/test/output-locations.test.mjs`，覆盖 research 根/嵌套及相似目录边界；该测试已并入根 `test:scripts`。

最终复验：`npm run check` 全绿（foundation 50 插件：标准 24/raw 9/driver 6/豁免 11/跳过 suite 9；outputs、四套件 assemble、组件版本、bridge、visibility、parity、npm-table 58 包、图像准入 6/6 均通过）；`npm run validate-all` exit 0（43 插件，42 通过，唯一失败为可选并发 WIP `layers/l3-suites/rsp-agent-win` 缺 main/meta）；`npm run d:check` exit 0（六组件与 D 镜像同步，core 7 包无越权）。第二轮 `npm run test:all` exit 0，30 组 **1885 测试、0 失败**，含新增 research 路径回归。此前一次全量运行中 RSP modifiers 测试偶发 1 失败，但隔离重跑两次以及最终全量运行均通过；不改动并发 RSP 代码/测试。

因此，最初三项目标不是仅文档宣称：职责、suite 边界和接入标准都有对应实现/闸/测试证据，达到本轮验收。边界上的兼容决策与并发 WIP 均显式列明。