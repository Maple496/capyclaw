# 套件互联标准（Suite Control & Interop Standard）

- 版本：v0.3.1（单一真源：墙/编排器/AI 同读运行时能力注册表；ppt/browser/canvas 表面接线 + desktop profile 安装完成，见 §E）
- 适用：CapyClaw 各套件（browser / ppt / canvas / capyclaw / rsp …）在「一个 agent、一个会话」下的协同。
- 参考场景：`帮我做一个关于 xxx 的 PPT，然后发布到 bilibili 社区` —— 从一句话到上线，全程一条会话。
- 三个子标准：**A 操控区分**、**B 数据交流**、**C 衔接编排**；**D 参考分镜**把三者串起来。

> **2026-11-25 退休注记（用户授权）**：`conductor-suite` 已彻底删除（源码 `layers/l3-suites/conductor`、产物 `artifacts/suites/conductor`、profile 登记、starter 清单与 `scripts/verify/verify-conductor-loop.mjs`）；`capyclaw-suite` 就地剥壳为**顶栏会话标签宿主**（tab-store 真源 + session-tabs 端点，0 工具 / 0 描述符 / 0 呈现面，选择墙不再有其卡片）。下文涉及 conductor 与 capyclaw 工具面的 v0.3 落地记录为**历史存档**；描述符发现、闸/Mandate、attachSurface、作品化等机制仍留在公共层，未来任何编排器仍可按本标准实现。

> 一句话：**套件是"手"，契约是"接口"，资产仓库是"传送带"，编排器是"唯一知道全链路的人"——而编排器自己也只是一件平级的作品。**

---

## 1. 总原则：面向接口工作，互不耦合（最高优先级）

这是所有子标准的前提，违反它的设计一律不采纳。

1. **套件之间零直接依赖。** 不 import 对方代码、不点对点 RPC、不共享内部模型。`ppt` 不知道 `browser` 存在，`browser` 也不知道 `ppt` 存在。
2. **唯一耦合面 = 公共契约。** 只有三样东西是共享的，且都住在公共层（`@capyclaw/core` / `asset-service` / `suite-kit` / `tool-host` / `service-broker`），不属于任何套件：
   - **能力描述符**（capability descriptor）：我能做什么、输入输出是什么。
   - **产物信封**（artifact envelope）：我产出/消费的东西是什么类型、谁产的。
   - **资产引用**（asset ref，规范形 `@asset/<sha256>`）：东西本体在哪。
3. **依赖方向单向。** 只允许 `套件 → 公共契约/基建`，绝不 `套件 → 套件`。编排器是唯一知道"整条链"的地方；套件只知道自己那一环。
4. **契约版本化 + 向后兼容。** 各套件独立演进、独立装卸——保住现有"各包只声明自己那一行、互不共用、可独立卸载（不触发 `bundle-in-use`）"的性质。
5. **数据经仓库中转，不见面。** 生产者把产物放进资产仓库、留下引用就走；消费者凭引用自取。两者不直接握手（见 B）。
6. **能力经发现，不硬编码。** 编排器通过公共**能力描述符面**（`ctx.toolHost` 的 `registerCapabilityDescriptor` / `discoverCapabilities`，API 1.1.0 `tools.descriptors`）发现能力，而不是写死对方的工具名。（v0.3 落地：注册发现住在 tool-host——公共工具面；`service-broker` 的 `services.json` 只是进程运行事实，不承担能力注册。）**v0.3.1 单一真源**：同一注册表的 `listSurfaces()` 投影（描述符 `surface` 字段按 `embedPath` 去重）是**表面成员资格的唯一运行时真源**——portal-hud/墙、编排器、AI 都读它；manifest 台账（bundles + `config.mountPath`）仅在 toolHost 缺席时兜底，活动台账只富化 `lastAt/title`，不再决定成员。能力加了、表上就有；套件卸载、表上就掉。
7. **编排器也是平级作品（v0.2 新增）。** "更高一层的 AI"不是一个特殊的层，而是**一个和 pptsuite 结构相同的 suite 作品，只是声明了调度类能力**。推论：
   - **可替换**：自研编排器或参考实现（如 `dsh-superagent`，见 §G） interchangeable，套件不感知。
   - **可嵌套**：编排器可以被另一个编排器编排（它自己也是作品）。
   - **可嵌入**：编排器同样遵守双模呈现契约（C.7），能作为子窗口出现。
   - **无 god object**：不存在凌驾于契约之上的超级组件；调度能力本身也走描述符 + 确认闸。

> 推论：新增一个套件 = 注册一份能力描述符 + 声明它产出/消费的产物类型，**不需要改动任何已有套件**。新增一个编排器同理。

---

## A. 操控区分标准：接口操控 vs 浏览器操控

### A.1 两种"手"的定义

| | 接口操控（interface） | 浏览器操控（browser） |
|---|---|---|
| 机制 | 调套件原生工具/API（`ctx.tools` 里的 `ppt_*` / `canvas_*`） | 驱动真实 Chromium（`browser_*`：快照→ref→动作） |
| 面向 | 自己拥有、暴露了控制接口的套件 | 任意 web 表面，尤其外部站点 |
| 精度 | 结构化、精确（按块 id 改稿、设图表数据） | 视觉/交互式、近似（点按钮、填表单） |
| 速度/成本 | 快、省 token | 慢、token 重 |
| 状态所在 | 套件的文档模型（稿件/deck） | 活页面 + 登录会话 |
| 可靠性 | 高（走契约） | 较低（UI 会漂移） |
| 登录 | 通常无需外部登录 | 依赖用户已登录的浏览器 |
| 典型风险 | 低（本地产物） | 高（外部、不可逆） |

> 澄清：操控浏览器 = **驱动真实 Chromium**，不是自造浏览器内核。

### A.2 判定规则（决策树）

```
目标是否暴露了原生控制接口（工具/API）？
├─ 有 → 该接口能否完成此动作？
│        ├─ 能 → 【接口操控】（默认、首选）
│        └─ 不能（接口缺这能力）→ 【浏览器操控】兜底
└─ 无（外部站点，如 bilibili）→ 【浏览器操控】
```

补充两条：
- **外部世界一律浏览器**：没有你的接口的站点，只能像人一样操作。
- **浏览器可作"观察/校验"手**：即便有接口，也可用浏览器看一眼渲染结果做视觉校验（次要用途，不用于主操作）。

### A.3 判定维度（给编排器的打分项）

接口可用性 ＞ 动作是否需结构化精度 ＞ 状态在文档模型还是活页面 ＞ 是否不可逆外部动作。
**默认接口优先；浏览器是"外部世界的手 + 接口缺口的兜底 + 视觉校验"。**

### A.4 统一能力描述符（让 agent 面向"能力"而非"模式"）

沿用 `browser-contract.json` 已有的 `{name, kind, capability, inputSchema}`，扩展成所有套件共用的描述符。**关键：描述符里不出现"对方套件"，只出现"产物类型"。**

```jsonc
{
  "name": "ppt_export_pptx",
  "suite": "ppt",
  "controlMode": "interface",          // interface | browser
  "kind": "write",                     // read | write | control（control=会话/导航控制，如 browser_tabs/ppt_history）
  "capability": "artifact.export",
  "consumes": ["artifact:deck"],        // 只认类型，不认套件
  "produces": ["artifact:file/pptx"],
  "auth": null,                         // 外部能力才需要，如 "bilibili:login"
  "risk": "low",                        // low | high(不可逆外部)
  "confirm": false,                     // high 风险强制 true
  "surface": { "embeddable": true, "embedPath": "/capyclaw/ppt" },  // 双模呈现声明，见 C.7
  "inputSchema": { /* ... */ }
}
```

```jsonc
{
  "name": "bilibili.publish",
  "suite": "browser",
  "controlMode": "browser",
  "kind": "write",
  "capability": "external.publish",
  "consumes": ["artifact:file/*", "meta:title", "meta:desc"],
  "produces": ["result:url"],
  "auth": "bilibili:login",
  "risk": "high",
  "confirm": true
}
```

编排器按 `consumes/produces` 的类型做链式匹配，**不关心也不应关心**某能力属于哪个套件、走哪种模式。

**实现（已落地）**：`@capyclaw/suite-kit/capability`（`layers/l2-libraries/capyclaw-suite-kit/src/capability.mjs`）：
- 词表常量 `CONTROL_MODES / KINDS / RISK_LEVELS / TYPE_VOCAB / ENVELOPE_TYPE_MAP`；
- `validateCapabilityDescriptor` / `validateCapabilityCatalog`（name 唯一；`risk:high` 强制 `confirm:true`；`surface.embeddable:true` 必须给以 `/` 开头的 `embedPath`）；
- `fromContractTool(tool, {suite, controlMode, …})` 把现有契约工具零改造映射成描述符；
- `canConsume(descriptor, types)` / `findProducers(catalog, type)` 做类型链式匹配（支持结尾 `/*` 通配）。
- 验证：`scripts/verify/verify-capability-descriptors.mjs` 把真实 browser 契约（18 工具）+ ppt 契约（32 工具）+ 组合能力 `bilibili.publish` 共 **51 个能力全部校验合法**，并验证 `artifact:file/pptx → ppt_export_pptx` 的类型发现与「ppt 导出 → bilibili 发布」链式匹配。

**注册/发现面（v0.3 已落地）**：`tool-host` API 升 **1.1.0**（新增能力组 `tools.descriptors`）：
- `registerCapabilityDescriptor(descriptor, {suite, baseUrl})`：结构校验（name/suite/capability/controlMode/kind 必填）+ 可注入 `validateCapabilityDescriptor` 深度校验；同名幂等覆盖；`baseUrl` 是该套件 MCP 端点基址（调度用）。
- `discoverCapabilities({name, suite, controlMode, kind, produces, consumes})`：按类型匹配（结尾 `/*` 通配）返回 `{descriptor, suite, baseUrl}` 列表。
- `unregisterCapabilityDescriptor(name)` / `capabilityCatalog()`。
- `listSurfaces()`（v0.3.1）：把注册表投影成表面行 `{id:'<suite>-workbench', title, path, suite, lastAt:''}`——取描述符 `surface.embedPath`（须以 `/` 开头），`embeddable:false && standalone:false` 不投影，按 path 去重。**这是墙/portal-hud 的唯一成员来源**。
- 各套件启动时把自己的 `contract/capabilities.json`（描述符真源）注册进来，卸载时反注册——**装卸即发现即生效**。历史上 capyclaw-suite（7 描述符）与 conductor-suite（6 描述符）曾按此接线（两者 2026-11-25 退休/剥壳，见顶部注记）。**现状（2026-12-08）**：七个工作台都是 `workbench@1` 标准插件，描述符统一由内核适配器 `attachCapabilityFace`（foundation `lib/workbench/faces.mjs`）按 `registry.TOOLS` 逐工具注册——browser（18，入口 `controlMode:'browser'`）、ppt（32）、canvas（22）、demo（2）、wall（0 工具，无描述符）；mail（12）、rsp（12）、unkernel（1）走 setup 返回的自定义 `publishDescriptors({ baseUrl })`，保留各自 contract 的描述符形状（返回 `{ registered, names }`，同步/异步均可，`names` 由适配器统一注销）。`controlMode` 词表只有 `interface | browser`（真源 foundation `abi/control-mode.mjs`），且只在入口 `workbench({ … })` 声明一处——canvas/ppt 入口曾写成 app 名，54 条描述符整批被注册表拒收且只 warn，见 `docs/spec/plugin-abi.md` §4.11。真实挂载自检：`node tooling/build/check-workbench-conformance.mjs`。
- **portal-hud 单一真源（v0.3.1）**：`surfaceRows()` 在 `toolHost.listSurfaces` 在场时**只认注册表投影**（卸载即下墙，台账不兜底成员）；toolHost 缺席才回退 manifest `readRegistration()`。验证：portal-hud 测试全绿 + `scripts/verify/verify-activation-smoke.mjs`（真实宿主 apply；2026-11-25 剥壳后断言 capyclaw 0 工具 / 0 表面 / 4 条 session-tabs 端点，HUD 不再出现 capyclaw/conductor 卡片）。

---

## B. 数据交流标准：套件间产出物 / 素材交换

### B.1 原则：引用交接，不传字节、不传路径

跨套件的一切数据，以**资产引用**经共享 `asset-service` 交接。
- 规范引用形：`@asset/<sha256>`（沿用既有 `@asset/<sha256>` 约定，`@media/<sha>` 为兼容别名）；HTTP 展开形 `<base>/assets/<sha256>` 由 `resolveRefs`/`resolveArtifact` 纯函数生成，**引用本身永远保持规范形**。
- 生产者：`ctx.assets.put(buffer, contentType)` → 得 `{id, url:'/assets/<sha256>'}`，把引用写进产物信封，**放下就走**。
- 消费者：凭引用 `ctx.assets.get(id)` 或 GET `/assets/<id>` 自取，**不问生产者是谁**。
- 两者不直接握手 → 天然解耦（呼应总原则 5）。

### B.2 两层模型：原始资产 vs 逻辑产物（必须分清）

| | 原始资产 raw asset | 逻辑产物 artifact / document |
|---|---|---|
| 是什么 | 不可变字节（一个 .pptx、一张 PNG） | 有身份、可演进的东西（"那份 deck"） |
| 标识 | `sha256`（内容寻址） | `artifactId`（信封 id）+ 谱系链（跨版本稳定的是链根） |
| 存哪 | `asset-service`（已有） | 原生模型在套件内（各套件的会话目录）；没有独立的信封表（B.3 已移除） |
| 可变性 | 不可变、去重、可长缓存 | 可编辑；每次导出=一个 raw 快照=一条新信封 |

**关键**：交给 browser 去上传的，是**导出后的 raw asset（.pptx 文件）**，不是活着的 deck 模型。
所以标准链路是：`逻辑文档 → 导出 → raw asset → 引用交接`。

### B.3 产物信封（Artifact Envelope）——raw asset 之上的标准层（**已移除，2026-12-01**）

> **现状**：信封层连同 `work-store` 的作品目录/版本/journal/checkpoint 一起删除了。
> 原因是它从来没有消费者：生产库 `artifacts` 表恒为 0 行，`work_versions` 只有 11 行且无调用方，
> 桥的导出工具（`ppt_export_pptx` / `canvas_export` / 两个 `*_screenshot`）在宿主边界的登记包装
> 也从未产出过一条信封。跨套件交接的实际形态是**直接传本机文件路径或 `@asset/<sha256>`**，
> 不需要中间层。
>
> 保留的设计结论（仍然成立）：交给 browser 上传的是**导出后的 raw asset**，不是活着的文档模型；
> 链路是 `逻辑文档 → 导出 → raw asset → 引用交接`，逻辑身份用 `assetRef` 或文件路径表达即可。
>
> 下面这段是移除前的设计记录，仅供追溯，**不要照着实现**。

原设计：`asset-service` 只是"字节仓库"（sha256→bytes+contentType），没有类型/来源/逻辑身份。

```jsonc
{
  "artifactId": "art_df827d69d79849eb92ef",  // 注册时生成（art_+20hex）
  "version": 3,                              // 沿 lineage.parent 自动 +1
  "type": "pptx",                            // 信封短词词表，见 B.6
  "mime": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "assetRef": "@asset/<sha256>",             // 指向不可变字节（规范形）
  "title": "季度汇报",
  "producer": "ppt_export_pptx",             // 只记能力名，不记套件实例
  "producerSuite": "ppt",                    // 仅作溯源标注，消费者不得依赖
  "workId": "ppt:deck:s-123",                // 软引用（无 FK），可空
  "sessionId": "s-123",
  "lineage": { "parent": "art_…", "root": "art_…", "stepId": "step_…", "sources": ["@asset/<sha256-of-cover>"] },
  "meta": {},
  "createdAt": 1763530200000, "updatedAt": 1763530200000, "deletedAt": null
}
```

- `producer` 只记**能力名** → 消费者无需认识生产者。
- `lineage.sources` 让"这份 PPT 用了哪些采集来的素材"可追溯（也用于安全标注，见 B.8）；`lineage.parent/root` 构成版本谱系链，`artifactChain(id)` 回溯到根（上限 64 防环）。
- **服务 API**（`ctx.workStore`）：`registerArtifact(input)` / `getArtifact(id)` / `listArtifacts(query)` / `deleteArtifact(id)`（软删）/ `resolveArtifact(id, urlBase)`（展开 URL，assetRef 不变）/ `artifactChain(id)`。注册时自动把资产写进 `work_assets`（role='artifact'）。
- **互操作助手**（`@capyclaw/work-store/interop`，纯函数，`putAsset/getAsset` 注入，**不 import asset-service**）：
  - `registerBytesArtifact(store, putAsset, bytes, input)`：字节入库 + 注册信封一步完成；
  - `registerFileArtifact(store, putAsset, filePath, input)`：本机文件（如 ppt 导出产物）入库 + 注册；
  - `materializeArtifact(store, getAsset, artifactId, {dir, name})`：凭信封取字节物化成本机文件（供 `browser_upload` 这类只认文件路径的能力消费），返回 `{path, envelope}`。
- **HTTP 查询面**：`GET /works/artifacts`（work/session/type/producer/suite/q/sort/limit/offset/deleted 筛选）、`GET /works/artifacts/<id>[/chain]`（`?base=` 展开 URL）。

### B.4 正向交接：ppt 的产出物如何让 browser 拿到（现行做法）

```
ppt_export_pptx(interface)
  → 导出 .pptx 到本机文件路径（工具返回 { ok, path, title }）
  → 编排器把该路径作为 bilibili.publish 的输入
bilibili.publish(browser)
  → browser_upload({selector:'input[type=file]', files:[path]}) 驱动浏览器上传
```
ppt 与 browser **全程不见面**，只通过「本机文件路径」衔接；不再经过信封或 `artifactId`。
（旧的信封链路 `registerFileArtifact → materializeArtifact` 已随本节记录一起删除，见 B.3 说明。）

### B.5 反向供给：ppt 能否拿到其他环节处理的素材？——能

```
browser（或其他套件）采集/处理出封面图
  → registerBytesArtifact(store, ctx.assets.put, pngBytes, {type:'image', …})
  → envelope {type:'image', assetRef:@asset/<sha256>, lineage.sources:[来源]}
ppt_image(interface)
  → 凭 assetRef 的 sha256 插入（ppt_image 的 attachment_id 本就是 sha256，天然兼容）
```
- 现有 `ppt_image` 已接受 sha256 `attachment_id`，**反向供给几乎零改造**。
- 标准要补的：把"素材来自哪个环节/是否外部采集"写进 `lineage.sources`，供 ppt 与确认闸使用。
- 统一口径：跨套件素材一律走共享 `asset-service`；套件本地 media 仓应引用/导入它，而不是各存一份。

### B.6 类型契约词表（consumes/produces 的公共语言）

两层词表，公共层版本化（`suite-kit/capability` 的 `TYPE_VOCAB` + `work-store/envelope` 的 `ARTIFACT_TYPES`）：
- **能力侧**（描述符 consumes/produces）：`artifact:deck`、`artifact:canvas`、`artifact:file/pptx`、`artifact:file/pdf`、`artifact:image/png`、`artifact:dataset/json`、`artifact:text/markdown`、`artifact:file/*`、`meta:title`、`meta:desc`、`result:url` …
- **会话/设置/编排域**（v0.3 新增，历史上 capyclaw/conductor 使用；词表留在公共层）：`session:subsession`（子会话句柄）、`session:turn`、`session:list`、`session:transcript`、`settings:snapshot`、`settings:patch`、`meta:plan`（编排计划）、`meta:capabilities`（能力目录）。`TYPE_RE` 前缀扩为 `artifact|meta|result|session|settings`；词表外类型只 warning 不 error（允许演进）。
- **信封侧**（raw 快照 type 短词）：`pptx / docx / xlsx / pdf / html / markdown / text / json / csv / image / video / audio / zip`。
- 桥接：`ENVELOPE_TYPE_MAP`（`artifact:file/pptx → pptx` …）；逻辑文档类（`artifact:deck/canvas`）无 raw 映射——它们不是可交接的字节，交接前必须先导出。
- 新增类型=加词条，不改套件。编排器做类型匹配；不匹配时走**导出/转换适配器**（也是一种能力，`controlMode: interface`）。

### B.7 作用域 / 生命周期 / 权限

- 资产默认归当前 work/session（`asset-service` 的 workspace 后端已按 work 作用域）；信封带 `workId/sessionId` 软引用，可按会话查询。
- 跨会话共享需显式授权；不可变 + 去重天然支持安全复用。
- 信封软删（`deletedAt`）不删字节；清理按引用计数/会话归档策略，避免悬空引用；消费者取不到时按"缺失"处理并可触发上游重生成。

### B.8 安全

- 沿用 `safeContentType`：`text/html`/`svg` 一律按 `text/plain` 回，防 loopback 同源执行脚本。
- 外部采集的素材在 `lineage.sources` 标注来源；进入产物或对外发布前，确认闸要能看到"用了外部素材"。
- 对外上传（不可逆）前强制确认（见 C.3）。

### B.9 文件中心（File Center）——具名文件层与唯一入口（已实现，2026-11-25）

B.1–B.8 解决的是「套件之间怎么交接字节」；B.9 解决的是前一段路：**字节怎么进来、怎么被找到、怎么被清掉**。
`asset-service` 只有 `sha256`，没有名字、没有目录、没有标签——所以每个套件都自己写了一份「导出到哪个目录 / 从哪个目录导入」，
这正是各自为政。文件中心把这段路收成一处。

**三层分工（谁负责什么，不重叠）**

| 层 | 承载 | 负责 | 不负责 |
|---|---|---|---|
| 具名文件 | **file-center**（`layers/l3-suites/capyclaw/file-center`，本机共享目录 + SQLite 索引） | 入库、命名、标签、目录视图、物化、作用域、GC | 不懂格式（不知道 pptx 里面是什么） |
| 逻辑产物 | ~~work-store `artifacts`（信封）~~ 已删除；逻辑身份用 `assetRef`/文件路径表达 | — | — |
| 原始字节 | asset-service / 宿主附件仓 / file-center 的 `blobs/`（仅自产） | 不可变、去重、内容寻址 | 不知道名字 |

**统一布局（全机器一份，所有会话/套件/agent 共享）**

```
$DSH_HOME/files/                    ← 根目录（可用 DSH_FILE_CENTER_DIR 或插件 config.dir 覆盖）
  blobs/<sha256>                    ← 不可变字节（唯一真源）
  library/<fileId>__<name>          ← 人类可浏览的硬链接视图（只读便利，可丢）
  tmp/<fileId>__<name>              ← 物化副本（只认路径的消费者用，按 TTL 清）
  index.sqlite                      ← 具名条目索引（node:sqlite，零第三方依赖）
```

**条目（entry）标准形状**

```jsonc
{
  "fileId": "f_m3k9x1a2b3c4d5e6",
  "name": "季度汇报.pptx",            // 人类名字，可改；不进 blob 路径
  "mime": "application/vnd...presentationml.presentation",
  "size": 1834201,
  "sha256": "9f2c…",                 // 内容地址
  "origin": "blob",                  // blob=字节在中心；attachment=只登记引用（字节在 DSH 附件仓）
  "ref": "@file/f_m3k9x1a2b3c4d5e6", // ← 交接用的规范引用
  "url": "/capyclaw/files/f_m3k9…",  // 同源展开形，直接 GET 取字节
  "scope": "work",                   // work | session | global
  "workId": "main", "sessionId": "s-123", "producer": "ppt_export_pptx",
  "tags": ["deck", "q3"],
  "createdAt": 1764000000000, "updatedAt": 1764000000000, "deletedAt": null
}
```

**引用语法（一套，同义别名只是便于手写）**

| 写法 | 含义 |
|---|---|
| `@file/<fileId>` | 具名条目（**推荐**；跨会话传递用这个） |
| `@asset/<sha256>` | 裸字节（B.1 既有约定；无名，适合一次性素材） |
| ~~`@artifact/<artifactId>`~~ | 已移除（B.3）；逻辑身份用 `@asset/<sha256>` 或本机文件路径 |
| `attachment:<hex>` | 聊天附件（GUI 里粘的图/文件）——入库时**只登记引用**，不复制字节 |
| `https://…` / 绝对路径 | 只作**入库来源**，不作交接手段 |

**唯一入口：所有字节都经 `file_put`**

`file_put` 收 `path`（本机文件）／`url`（远程，中心代下载）／`attachment`（聊天附件 id）／`base64`（含 data URL）／`ref`（中心内已有引用），
产出同一个条目形状。**套件不再自己决定「从哪读」**——写文件的地方只有这里。

**字节来源：能不复制就不复制（2026-11-27 收敛）**

条目的 `origin` 说明字节在哪：

| origin | 字节位置 | 适用 |
|---|---|---|
| `blob` | 中心 `blobs/<sha256>` | 套件自产、DSH 原生没有副本的产物（PPT 导出、截图、网页下载物） |
| `attachment` | DSH 聊天附件仓 `~/.dsh/attachments/v1/objects/<2hex>/<sha256>` | 用户上传的聊天附件——**中心只存引用** |

依据：DSH 附件仓的对象名就是内容的 sha256（本机 2740 个对象实测全部成立），所以附件 id 可直接当
`sha256` 入库；去重、`@file/<id>`、HTTP 下载、物化全部照旧，只有读字节时由 `resolveExternal` 现场定位回附件仓。

硬约束：

- ❌ 不得把聊天附件的字节再拷一份进 `blobs/`：同一份字节在宿主侧已经存在，拷贝只增加体积，
  还把两套生命周期叠在一起（宿主侧 never deleted，中心侧有 gc）。
- ✅ 只有「套件自产、DSH 原生没有副本」的产物才该真正落 `blobs/`。
- 外部引用的字节归宿主所有：`file_gc` 不统计、不删除；附件消失时读取报 `ATTACHMENT_NOT_FOUND`，不得静默返回空。
- `library/` 视图只收 `origin=blob`：硬链接共享 inode，不能把宿主附件链进可写目录（一次就地编辑就会改到宿主的字节）。
- `stats` 同时给 `blobBytes`（中心实占）与 `linked: {entries,bytes}`（只登记引用的部分），
  差额即可看出是否还有重复拷贝。

**对套件的要求（硬约束，也是这张表存在的理由）**

- ✅ 需要外部文件时：拿 `@file/<fileId>` → `file_path` 换本机路径，或直接 `GET url` 取字节。
- ✅ 产出文件时：交给 `file_put`（或由 agent 代劳），返回引用给用户/下游。
- ❌ 不得自建「导出目录/导入目录」作为对外接口；不得把绝对路径当作跨会话/跨套件的常量。
- ❌ 不得依赖某个套件的私有目录布局（那是它的内部实现，不是契约）。

**HTTP 面**（`/capyclaw/files`，给非工具消费者：套件 relay 进程、GUI 面板、外部脚本）

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/capyclaw/files?q=&tag=&scope=&workId=&limit=` | 列表 |
| POST | `/capyclaw/files` | JSON 入库（`data`/`base64`/`path`/`attachment`/`url`） |
| PUT | `/capyclaw/files?name=` | 原始字节入库（`content-type` 即 mime） |
| GET | `/capyclaw/files/<id>` | 下载（`?inline=1` 内联） |
| GET | `/capyclaw/files/<id>/meta` | 元数据 |
| PATCH | `/capyclaw/files/<id>` | 改名/标签/meta/scope |
| DELETE | `/capyclaw/files/<id>` | 软删（`?purge=1` 硬删） |
| POST | `/capyclaw/files/gc` | 清理派生物与孤儿字节 |
| GET | `/capyclaw/files/stats` | 占用统计 |

**工具面**（`file_put` / `file_list` / `file_stat` / `file_path` / `file_update` / `file_delete` / `file_gc`）
`domain` 留空 ⇒ 不受模式锁限制：任何模式、任何会话都能搬文件。这是刻意的——文件是跨套件基础设施，不属于任一业务域。

**作用域与生命周期**

- 缺省 `scope=work`：同 `workId` 下所有会话可见（这就是「一个会话存、另一个会话取」的机制，不需要额外协议）。
- `scope=session`：仅本会话；`global`：机器级共享（谨慎，需显式指定）。
- 同 `(sha256, name, scope, workId)` 重复入库幂等 → 返回既有条目（`deduped:true`）。
- 删除默认软删；`file_gc` 只回收**没有任何存活条目引用**的 blob、过期 `tmp/` 副本、超期软删条目与 `library/` 死链。
  仍被引用的字节永不删除——这是"引用计数"的落地形式，不需要额外账本。
- `origin=attachment` 的条目**不产生 blob**：回收只删条目本身，不动字节（字节归 DSH 附件仓）。

**安全**

- `blobs/` 只按 sha256 寻址、只读复制，不执行、不解析内容。
- 下载响应带 `x-file-sha256`，消费者自行校验；`content-type` 沿用条目记录，不按扩展名现场嗅探。
- 外部来源（`url`）在 `meta.sourceUrl` 留痕，进入产物或对外发布前应可见（呼应 B.8）。

**browser 上传的完整链路（两条，都成立）**

```
① 引用式：file_put(path|url|attachment) → @file/<id> → file_path → browser_upload{files:[path]}
② 直传式：browser_upload{attachments:[{id}]} 或 {documents:[{name,data(base64)}]}
          （browser 自己解析 DSH 附件对象仓 / 解码字节，不需要先入库）
```

②存在是为了"就传一次、不留档"的场景；①是标准路径，因为产物要能被别的会话找到。

---

## C. 衔接 / 编排标准：一个会话里串起来

### C.1 会话是脊柱
`意图 → 计划 → 步骤 → 产物` 全挂在一条会话上。往上翻能看到每一步、每个产物。

### C.2 步骤模型（两种模式统一表示）
每个步骤 = `能力调用 + 输入 assetRefs + 输出 assetRefs + 状态 + 可见事件`。
接口步骤与浏览器步骤**同构**，编排器一视同仁；差异只在 `controlMode` 与事件呈现。
实现：`suite-kit/orchestration` 的 `createStep({capability, controlMode, inputs, outputs, sessionId, status})`。

### C.3 交接闸（confirmation gate）+ 不可变授权 Mandate（已实现）
- `risk: high` / `confirm: true` 的能力（典型：对外发布）**执行前强制停下**等用户确认。
- 闸上展示：产物预览 + 即将执行的外部动作预览（标题/简介/分区/上传的文件）。
- 这是信任机制，也接上现有沙箱/审批哲学；不可悄悄发布。
- **Mandate 机制**（吸收自 `dsh-superagent` 的 Ticket + 不可变 Mandate，见 §G）：
  - `evaluateGate(descriptor, ctx)` 是能力执行前的唯一入口，返回 `proceed | confirm | login`；
  - 用户在闸上"接受" → `createMandate({capability, grantedBy, sessionId, scope, ttlMs})` 签发**冻结不可变**的授权；
  - `mandateCovers` 校验：能力对得上 + 同会话 + 未过期 + 产物在 `scope.artifactIds` 范围内。**换会话/过期/换产物即失效**，授权不跨会话、不无限期、不泛化到别的产物；
  - 带有效 Mandate 再评估 → `proceed`（附 mandateId 可审计）。
- **端到端落地（v0.3，历史存档）**：`conductor` 编排套件曾把闸做成完整闭环——`runStep` 先过 `evaluateGate`，`gated/login` 即停链零执行；`conductor_gate approve` 签发 Mandate 后续跑、`reject` 跳过；会话级闸 UI 展示预览 + accept/reject。当时验证：`scripts/verify/verify-conductor-loop.mjs`（真实 pptx 信封 → 登录闸 → 确认闸 → Mandate → 发布端物化字节，CONDUCTOR-LOOP PASS）。conductor 2026-11-25 退休，该脚本已删；闸/Mandate 机制仍在公共层。

### C.4 登录态交接
- browser 能力声明 `auth`（如 `bilibili:login`）。
- 未登录（或登录状态未知，安全默认）→ `evaluateGate` 返回 `login`：会话内**暂停该步**、自然提示"请先登录"，登录后**续跑**，而不是整条链崩掉。
- 登录态由 browser 的持久化 profile 承载，接口类能力不感知。

### C.5 可观测（信任来自看得见）
- 两种模式发**统一事件流**到会话视图：`createEvent({kind, sessionId, stepId, capability, payload})`，kind 词表 `progress | artifact | confirm | login | result | error`。
- 接口步骤报进度（"第 3/10 页"），浏览器步骤给实时画面。
- 用户随时能看、能喊停；不能只是聊天框。

### C.6 错误恢复 / 回退
- 接口失败或能力不足 → 按 A.2 回退浏览器兜底。
- 浏览器失败（登录失效 / 元素漂移 `STALE_SNAPSHOT` / 上传失败）→ 重快照重试；仍失败 → **暂停问用户**。
- 规则：重试有上限；不可逆动作失败不自动重发；产物缺失可触发上游重生成。

### C.7 双模呈现与嵌入握手（v0.2 新增，已实现）

**双模能力**：每个套件（含编排器）既能**独立模式**运行（完整 app），也能作为浏览器壳内的**子窗口**被更高一层 AI 编排协同。关键拆分：

1. **控制面不分模式。** 高层 AI 始终走同一套能力描述符/工具操控套件（`ppt_export_pptx` 在两种模式下是同一个接口）。模式只是**呈现层状态**，不产生第二套控制协议。
2. **呈现面有嵌入契约。** 子窗口是**同源本地地址**（workbench 是宿主进程内成员包，挂 `/capyclaw/<ns>`），iframe 自有套件不受 X-Frame-Options 限制（那只挡外站）。
3. **能力描述符声明可嵌入性**：`surface: {embeddable: true, embedPath: '/capyclaw/ppt'}`（校验器强制 embedPath 以 `/` 开头）。

**握手协议**（内核 `lib/workbench/embed.mjs` 的协议原语与校验，`EMBED_PROTOCOL_VERSION = 1`，postMessage；package.json 没有导出 `./workbench/embed` 子路径，应用侧经表面路由 `<mount>/embed.js` 拿客户端）：

| 消息 | 方向 | 内容 |
|---|---|---|
| `capyclaw:embed:init` | 父 → 子 | `mode:'embedded'` + `sessionId` + `workId` + `parentOrigin` + `embedPath` |
| `capyclaw:embed:ready` | 子 → 父 | `suite` + `embedPath`（子窗已隐藏 standalone chrome，可被编排） |
| `capyclaw:embed:event` | 子 → 父 | 转发统一事件（C.5 的 kind 词表）：产物/确认闸/登录/进度 |

- 安全：`isLocalOrigin` 只信 `http://127.0.0.1[:port]` / `http://localhost[:port]`；接收方必须核对 `event.origin`；`validateEmbedMessage(msg, {direction})` 校验方向与版本（init 只 to-child，ready/event 只 to-parent）。
- 确认闸事件经 bridge 转发到父窗会话视图 → **嵌入模式下用户依然看得见、依然要确认**，信任机制不因嵌入而削弱。
- **接线助手（v0.3 已落地；2026-12-02 下沉内核）**：`attachSurface(app, {suite, embedPath, standalone})` 现在由内核提供（`@capyclaw/foundation/workbench/surface`，工作台经 `ctx.os.workbench.attachSurfaceFace` 使用；旧 `@capyclaw/suite-kit/surface` 兼容 re-export 已于 2026-12-02 删除），一行挂好 `GET /embed.js`（浏览器侧握手客户端真源 `@capyclaw/foundation/client/embed.js`——即 `layers/l0-foundation/capyclaw-foundation/client/embed.js`，它不是 npm 导出子路径，由表面路由 `<mount>/embed.js` 下发；同一路由组还下发 `visibility.js`，`window.CapyclawEmbed`；suite-kit 已不再保留副本）与 `GET /api/surface`（呈现声明）。历史上 capyclaw / conductor 两个套件曾接线（2026-11-25 退休/剥壳）；ppt/canvas/browser 按同一助手跟进即可。

### C.8 编排器自身也受本标准约束（v0.2 新增，v0.3 已作品化）
编排器作为平级作品（总原则 7）：它的能力（计划/分派/汇总）同样用描述符声明；它发起的高风险动作同样过 C.3 闸；它被嵌入时同样走 C.7 握手。**标准没有为编排器开任何后门。**
**作品化落地（v0.3，历史存档；`ctx.workStore` 已于 2026-12-01 删除）**：conductor 的每个计划即一件作品——当年有 `ctx.workStore` 时 `ensureWork(suite:'conductor', kind:'plan')` + `writeState` 镜像 + 事件进 journal（可回溯、可归档）；无 workStore 时纯内存编排不阻塞。编排器自己也可被更上层编排器当作一个能力发现与调度。

### C.9 子代理对话：同宿主套娃（v0.3 新增，capyclaw-suite 已实现）

「更高一层的 AI 借某个套件发起子代理对话」的标准形态：**不另起进程、不另起 dsh 实例**，而是在同一宿主进程内把 DSH 的会话控制面做成一个平级套件（capyclaw-suite），套娃窗口与主窗口共用同一个宿主。

> **现状（2026-11-25 起）**：capyclaw-suite 的子代理对话宿主形态已退休，现就地剥壳为顶栏会话标签宿主（见顶部退休注记）；本节为 v0.3 历史存档，实现状态以下文 §E 为准。

1. **能力即描述符**：`capyclaw.session.open`（produces `session:subsession`）/ `send` / `list` / `transcript` / `close` / `settings.get` / `settings.set`（risk:high 强制确认）。底层经 `ctx.sessionController.create/prompt`、`ctx.sessionQuery`、`ctx.settings`（DSH 0.2.2 实测契约）；服务缺席时诚实报 `SESSION_SERVICE_UNAVAILABLE`，不假装成功。
2. **编排器按类型借用**：conductor 的 `spawn_subsession` 只 `discover({produces:'session:subsession'})`，**不认识 capyclaw 这个名字**；换任何产出该类型的套件都成立。防自我递归：发现结果排除编排器自身（它也声明委托产出该类型）。
3. **呈现=同源套娃**：capyclaw 工作台右侧 iframe 直接嵌 DSH GUI 根地址（同源，无 X-Frame-Options 问题），左侧是子会话控制面板。DSH GUI 无会话深链（实测），故「定位到哪个子会话」由控制面板负责，新建会话经 DSH 事件自动进 GUI 列表。
4. **子会话也是会话**：子会话里的 agent 同样能发现并调度套件能力——嵌套编排天然成立（总原则 7 可嵌套），每一层都受同样的闸与可见性约束。

---

## D. 参考分镜：做 PPT → 发 bilibili（逐帧标注）

> 每帧标注：用户看到什么 / 操控模式 / 交接的引用 / 确认闸。

| 帧 | 用户看到 | 模式 | 交接 / 闸 |
|---|---|---|---|
| 0 意图 | 命令栏输入"做 xxx 的 PPT，发到 bilibili" | — | 意图进会话 |
| 1 计划 | agent 列出计划：①做 PPT〔接口〕②发布〔浏览器〕 | 编排 | 按 consumes/produces 匹配能力 |
| 2 生成 | 旁边开出 PPT 子窗口（嵌入模式），看着它一页页长出来 | **接口** `ppt_*` | 进度事件流经 embed bridge 上报 |
| 3 导出+预览 | 会话落一张 PPT 预览卡 | **接口** `ppt_export_pptx` | `registerFileArtifact` → `artifactId(file/pptx)` |
| 4 登录检查 | 浏览器面板亮起，打开 bilibili | **浏览器** | `evaluateGate` 查 `auth`；未登录→暂停提示→续跑 |
| 5 填表上传 | 看着它填标题/简介、上传文件 | **浏览器** | `materializeArtifact` → `browser_upload` |
| 6 确认闸 | "标题/简介/分区如此，确认发布？" | 编排 | **强制确认**（risk:high）→ 接受签发 Mandate |
| 7 发布 | "已发布 ✓ + 链接"卡 | **浏览器** | 产出 `result:url`，落会话 |

**反向示例（素材供给）**：帧 2 前，browser 采集一张封面图 → `artifactId(image)` → `ppt_image` 凭 sha256 插入；`lineage.sources` 记录该图来自外部采集。

**出错分支**：帧 4 未登录→会话内登录后续跑；帧 5 上传失败→重试/暂停问用户；帧 6 用户取消→停在"已生成未发布"，产物保留。

**v0.3 执行者**：帧 1–7 由 conductor 套件驱动（`conductor_plan` 建计划 → `conductor_run` 逐步执行 → 闸停 → `conductor_gate` 授权续跑），计划本身当年是一件 work-store 作品（该底座已删除）；帧 2 的 PPT 子窗口即 C.7 嵌入模式。若任务需要并行支线（如「同时调研竞品」），conductor 经 `conductor_spawn_subsession` 借 capyclaw-suite 在同宿主开子会话（C.9），子会话里的 agent 同样面向描述符工作。

---

## E. 落地映射（长在哪）与实现状态

| 标准件 | 承载 | 状态（v0.3） |
|---|---|---|
| 原始资产仓库 | `asset-service`（`ctx.assets.put/get`，sha256） | ✅ 已有，未动 |
| 产物信封/清单 | ~~`work-store` artifacts 表 + `envelope.mjs`/`interop.mjs`~~ | 🗑 2026-12-01 随 work-store 一并删除（生产从未产出过信封） |
| 文件上传手 | `browser_upload`（engine.upload → Playwright `setInputFiles` / `filechooser`；契约 1.3.0，三源 files/documents/attachments） | ✅ 已实现，含真浏览器冒烟；三源单测 5 例 |
| **文件中心（具名层 + 唯一入口）** | **`@capyclaw/capyclaw-file-center`**（`$DSH_HOME/files`：`blobs/<sha256>` + `index.sqlite` + `library/` + `tmp/`；HTTP `/capyclaw/files/*`；工具 `file_put/list/stat/path/update/delete/gc`；provide `files`） | ✅ 已实现，9 测试全绿（store/refs/ingest/routes/tools） |
| 最小闭环 | ~~`scripts/verify/verify-interop-loop.mjs`~~ | 🗑 2026-12-01 随信封层删除；等价链路现在是「导出到本机文件 → 直接传路径给 browser」 |
| 统一能力描述符 | `suite-kit/capability`（校验/映射/类型匹配） | ✅ 已实现，51 真实能力验证 PASS |
| 编排闸/Mandate/事件/步骤 | `suite-kit/orchestration`（evaluateGate/createMandate/mandateCovers/createEvent/createStep） | ✅ 已实现，27 测试全绿（含 embed） |
| 双模嵌入握手 | 内核 `lib/workbench/embed.mjs`（协议原语；无 `./workbench/embed` 导出子路径）+ 内核 `@capyclaw/foundation/workbench/surface`（`attachSurface`，经 `ctx.os.workbench`）+ 内核资产 `layers/l0-foundation/capyclaw-foundation/client/embed.js`（唯一客户端真源，经表面路由 `<mount>/embed.js` 下发） | ✅ 协议/校验/接线助手已实现（历史上 capyclaw/conductor 曾接线，2026-11-25 退休/剥壳） |
| 能力注册/发现 | `tool-host` API 1.1.0（`tools.descriptors`：register/discover/unregister/catalog/listSurfaces） | ✅ 已实现，13 测试全绿；两新套件装卸即发现 |
| 表面单一真源 | portal-hud `surfaceRows` 以 `toolHost.listSurfaces()` 为唯一成员来源（manifest 仅 toolHost 缺席兜底） | ✅ 已实现，100 测试全绿（含卸载下掉/缺席回退） |
| 既有套件表面接线 | 四个桥套件（ppt / canvas 为 `document`、browser / wall 为 `service` 形态）的宿主都由 `bridge-build.mjs` 模板生成，描述符面统一由内核 `workbench@1` 适配器装配（老宿主优雅降级） | ✅ 已接线；browser 手写宿主已删（2026-12-09），一致性由 `check-workbench-conformance.mjs` 守 |
| live profile 安装 | `installSuites`（capyclaw 留 desktop bundles【已剥壳为标签宿主】；conductor 2026-11-25 移除）+ core 0.1.17 重建改链（tool-host ^0.2.0）+ 已安装 ppt/browser 宿主同步 | ✅ 完成；激活冒烟 PASS（剥壳后 0 工具 / 0 表面 / 4 条 session-tabs 端点），重启 DSH 生效 |
| 确认闸 UI / 登录续跑 UI | conductor 会话级闸 UI（步骤时间线 + accept/reject + 登录重跑 + 事件游标流） | 🗑 conductor 2026-11-25 退休（browser 既有审批/登录持久化继续承载外部站点） |
| 子代理对话（同宿主套娃） | `capyclaw-suite`（7 工具：会话 open/send/list/transcript/close + 设置 get/set） | 🗑 2026-11-25 剥壳删除；capyclaw-workbench 仅存顶栏标签真源（tab-store + session-tabs 端点 + 工作区补登记 + running 纳入） |
| 编排器作品 | `conductor-suite`（6 工具：discover/plan/run/gate/status/spawn_subsession；计划镜像 work-store） | 🗑 2026-11-25 彻底删除（源码/产物/profile 登记）；编排原语仍在 suite-kit/orchestration |
| 编排端到端 | `scripts/verify/verify-conductor-loop.mjs`（发现→pptx 信封→登录闸→确认闸→Mandate→发布物化） | 🗑 脚本随 conductor 退休删除（历史 CONDUCTOR-LOOP PASS） |

**增量路径（先闭环，后统一）——四步全部完成**：
1. ✅ **最小闭环**：envelope + 引用交接，跑通"ppt 导出 → browser 上传"。解耦成立（ppt/browser 零互 import）。
2. ✅ **统一能力描述符**：browser/ppt 现有契约零改造映射，编排器按类型链式匹配。
3. ✅ **编排闸原语**：确认闸、Mandate、登录交接判定、统一事件流、嵌入握手（契约层）。
4. ✅ **收尾四项（v0.3）**：注册发现（tool-host 描述符面）+ 会话级闸/事件 UI（conductor）+ surface 接线（attachSurface，两新套件已接）+ 编排器作品化（计划=work-store 作品）；并落地 capyclaw-suite（子代理对话/设置）与 conductor-suite（平级编排作品）两个新套件。
5. ✅ **单一真源 + 安装（v0.3.1）**：ppt/canvas/browser 描述符注册接线（模板统一注入）；portal-hud 以运行时注册表为唯一成员来源；capyclaw/conductor 安装进 desktop profile，core 重建改链到工作区构建（tool-host 0.2.0）。
6. 🔜 **后续**：portal-hud 主区把 confirm 事件渲染成会话级闸卡；编排器可换 dsh-superagent 参考实现做对照（§G）。

---

## F. 关键决策与理由（摘要）

- **面向接口、互不耦合**（总原则）：唯一耦合面是公共契约；套件零互依赖 → 独立装卸、独立演进，新增套件零改动他人。
- **编排器=平级作品**（v0.2）：调度只是另一种能力，不是特权层 → 可替换、可嵌套、可嵌入，无 god object。
- **引用交接，不传文件**：解耦、去重、可追溯；生产者消费者不见面。规范形 `@asset/<sha256>` 沿用 work-store 既有 refs 约定，不另造语法。
- **接口优先、浏览器兜底**：可靠性 + 成本；浏览器专职外部世界与视觉校验。
- **逻辑产物 vs 原始资产分离**：可编辑文档 ≠ 可上传快照；交接的是导出后的 raw asset。
- **确认闸 + 不可变 Mandate**：不可逆外部动作的信任机制；授权钉死在会话/产物/时限上，接上沙箱/审批哲学。
- **双模呈现、控制面单一**（v0.2）：独立 app 与嵌入子窗口共用同一套控制接口；模式只是呈现状态，避免两套协议漂移。
- **编排器起名 conductor、与 ppt/canvas/capyclaw 平级**（v0.3）：只是能力范围不同（调度），不是特殊层；清单里不硬依赖任何被编排套件，子会话能力运行时按 `session:subsession` 发现。
- **同宿主套娃，不另起实例**（v0.3）：子代理对话 = 同一进程内的会话控制面套件 + 同源 GUI iframe；新进程/新端口方案被否（状态分裂、登录态分裂、资源浪费）。
- **防自我递归**（v0.3）：编排器自己也声明委托产出 `session:subsession`，spawn 发现提供方时排除自身套件——否则编排器会调度自己无限套娃。
- **运行时注册表为唯一真源**（v0.3.1，用户拍板）：墙/编排器/AI 同读 `toolHost` 描述符注册表（能力面 + `listSurfaces` 表面投影）；manifest 台账只做 toolHost 缺席兜底与 lastAt/title 富化——杜绝「能力加了、表上没有」的两本账漂移。
- **provides-only provider 条目**（v0.3.1）：新套件清单声明 `@capyclaw/tool-host`/`service-host` 的 provides 能力但**不写 path**——组合校验通过，运行时服务由 core 统一提供，不重复实体化、不产生重复服务行。
- **core 改链到工作区构建**（v0.3.1）：desktop profile 的 core 从旧 drop 改指 `mirror/official/capyclaw-core`（0.1.17，tool-host ^0.2.0），组件沿目录向上解析到工作区根 node_modules——live profile 与开发代码单一来源。
- **不造浏览器引擎**：驱动真实 Chromium，创新全在 agent/契约层。

---

## G. 可选编排器参考：dsh-superagent（v0.2 新增）

[deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（2026-10-31，MIT，**研究原型**，非生产就绪）是 DeepSeek 开源的 DSH bundle：常驻 Router 分派 + 隔离 Worker 并行、Ticket + 不可变 Mandate 授权、存算分离、外部 Watchdog、web 面板、「只在人必须行动时说话」。

与本标准的关系：**它正是"编排器/更高一层 AI"的一个现成参考实现**——套件是能力提供方，它是消费方，同为 DSH bundle 天然可组合。

| 它的机制 | 本标准对应 |
|---|---|
| Ticket + 不可变 Mandate | C.3 确认闸 + `createMandate/mandateCovers`（已吸收） |
| 只在人必须行动时说话 | C.3/C.4 闸与登录暂停（事件流其余时间静默可见） |
| 存算分离 | B 资产/信封分层（work-store + asset-service） |
| 外部 Watchdog | C.6 错误恢复/重试上限 |
| web 面板 | C.5 统一事件流的呈现端 |

三条保留：
1. 它是 coding/GitHub 形状的原型，Source/Worker 接线需改造，**不是开箱即用的编排器**。
2. **套件不得耦合它**——编排器可换（总原则 7），它只是候选之一。
3. 不阻塞本标准落地；吸收其契约思想（Mandate/accept/面板），实现走自己的公共层。

**v0.3 现状（2026-11-25 更新）**：自研编排器 `conductor-suite` 曾按本标准落地（§E），Mandate/闸/事件流/作品化全部自公共层实现；**conductor 已于 2026-11-25 经用户授权彻底删除**，公共层机制原样保留——将来若换用其他编排器（如 dsh-superagent，保留为**可替换的对照实现**），各套件零改动（它们只认描述符与类型）。
