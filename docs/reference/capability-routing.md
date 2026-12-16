# 能力路由规范（CAPABILITY-ROUTING）

**规范性文档。** 一句话：**每个提供工具面的领域，必须声明一张路由卡**——它告诉模型
「这个领域管什么、用户会怎么说、从哪个工具起步、什么不属于它」。没有卡，模型只能靠
工具描述猜领域，于是常见结果是绕道 shell 或别的领域工具。

## 1. 为什么需要它

2026-11-26 的事故：用户说「打开我的电脑 然后再打开 c 盘」，会话未锁定工作模式
（GUI 主区停在工作台选择卡），工具面是全领域混合的。`rsp` 早已连上本机，但模型先走了
`pwsh` + `explorer.exe`，又因为 `explorer.exe` 单实例 handoff 的退出码 1、沙箱进程表看不到
shell 进程，误判成「窗口被清理」，绕了 14 次工具调用才转 RSP。

根因不是某个工具描述写得不好，是**结构缺口**：

- `createModeGate` 的 systemPrompt section 在**未锁定**时返回 `''` —— 新会话没有任何
  「本机装了哪些领域」的提示（`mode-gate-awareness.test.mjs` 原本把这条当断言）。
- 单个工具的描述再怎么补，也只是「点」，模型无法从一堆点里看出「面」。

所以规范要求：领域自己在注册工具面时交出这张卡，`tool-host` 汇总成一张**跨套件**的
路由表，进未锁定会话的系统提示。

## 2. 路由卡的结构

```js
export const ROUTING = {
  title: 'RSP 屏幕操控',                       // 显示名（可省）
  whenToUse: '屏幕上的动作——打开某个盘/程序/窗口、点图标、看屏幕',  // 必填，写人话
  triggers: ['打开我的电脑', '打开C盘', '远程桌面'],   // 用户真实说法，越具体越好
  entryTools: ['rsp_status', 'rsp_screen'],     // 该领域的入口工具，按使用顺序
  notFor: ['读写文件内容', '构建/测试/脚本批处理'],    // 明确排除项，防串台
  skill: 'remote-screen',                       // 先加载的技能（可省）
  order: 10,                                    // 排序权重，小在前（默认 500）
}
```

规则：

- **`whenToUse` 必填**。缺它 ⇒ 卡片不采纳，`tool-host` 只警告一次。
- 文案写给**模型**看，不是产品介绍：用用户会说的词（「打开我的电脑」），不用内部名词
  （「RSP 控制端」「MCP 工具面」）。
- `entryTools` 必须是真实存在的工具名——它是「第一步该调什么」的答案。
- `notFor` 写**别的领域更像**的场景。它不是免责声明，是防串台的分界线。
- 一张卡一个领域；同一领域重复声明以最后一次为准（幂等）。

## 3. 接线（三种写法，选其一）

### 3.1 共享 tool-host 的套件（推荐，如 rsp）

```js
import { createRspCapabilities, ROUTING } from './tools.mjs'

const registry = toolHost.createRegistry(capabilities, { domain: 'rsp', routing: ROUTING })
```

`createRegistry` 把卡放进 `registry.ROUTING`；`registerWithDsh` 在注册工具面前自动
`modeGate.declareRouting(domain, card)`。套件不需要额外调用。

**`domain` 必须等于套件 slug**（`rsp` 套件写 `rsp`、`mail` 写 `mail`、`unkernel` 写 `unkernel`）。
会话模式锁的 kind 由**认领方**给出——空态选择器（现为应用商店）经 `POST /__portal_hud__/claim` 按 surfaces 行的 slug 认领，
`mode_status` 也只能锁「已知 kind」（= 各套件注册的 domain）；而 `modeGate` 判工具可见性用的是
`domain === lock`。domain 一旦和 slug 不同名，被锁进该领域的会话就**一个工具都看不到**，
只能靠 HTTP/子代理绕（事故见 §6 最后一条）。

### 3.2 自带 registry 副本的套件（ppt / canvas / browser）

这些套件的 relay 现场 `tools.createRegistry(...)` 建实例，因此由 relay 把卡挂上去：

```js
const registry = tools.createRegistry(tools.CAPABILITIES, { enabled: ctx.capabilities, toolHost: ctx.toolHost })
if (tools.ROUTING) registry.ROUTING = tools.ROUTING
```

卡本身定义在 `src/mcp/tools/index.mjs`，并加进 `src/mcp/tools.mjs` 的 re-export 列表
（兼容入口要让 `./tools.mjs` 能取到 `ROUTING`）。

### 3.3 不走 registry 的旧桥 / 脚本

```js
toolHost.declareRouting('my-domain', ROUTING)   // 直通 modeGate
```

`toolHost.routingList()` 可读回当前已声明的卡（排查用）。

## 4. 运行时行为

- 未锁定会话：路由表进入系统提示的 `capyclaw:session-mode-lock` section。
- 已锁定会话：路由表**让位**给锁定感知文本。感知文本只写事实：领域名、`whenToUse`、
  **卡里的 `entryTools` 与 `skill` 真名**、`notFor`；没声明卡的领域则明说「以当前工具列表为准」。
  它**不再**按 `${kind}_*` 拼工具前缀或技能名——那是在系统提示里编名字（事故见 §6）。
- 一张卡都没有时返回空串，section 自动消失（零开销）。
- 领域注册了工具却没声明卡片 ⇒ `console.warn` 一次（进程级），**不阻断注册**。
  规范靠契约测试与评审守，不靠运行时炸掉。

## 5. 验证清单

改完一个领域的路由卡：

1. `npm run test:tool-host` —— `test/routing.test.mjs` 是规范契约测试，钉死不变量：
   未锁定有表、锁定态让位、`registry.ROUTING` 自动接线、缺卡只警告一次、多套件汇成一张表。
2. 重新拼装：套件在独立仓 `../capyclaw-app-suites` 里构建——桥式套件 `npm --prefix ../capyclaw-app-suites run build:ppt` /
   `build:canvas` / `build:browser` → `npm --prefix ../capyclaw-app-suites run assemble`；直拼套件
   `npm --prefix ../capyclaw-app-suites run assemble:rsp`。**内嵌在套件包里的 tool-host 副本必须一起刷新**
   直拼套件 `npm run assemble:rsp`。**内嵌在套件包里的 tool-host 副本必须一起刷新**
   （`npm run assemble` 会从 `layers` 重新 vendor），否则运行时还是旧代码。
3. `npm --prefix ../capyclaw-app-suites run check:assemble` / `check:assemble:rsp` 确认产物最新。

本仓侧的验证只有一条：`npm run test:tool-host`（路由表本身在 `layers/l1-drivers/capyclaw-tool-host`）。
4. **重启宿主**，新开会话看系统提示里是否出现该领域的路由卡行。

## 6. 不要这样做

- **不要用「再补一段工具描述」代替路由卡**。工具描述解决「这个工具怎么用」，
  路由卡解决「该不该用这个领域」。两者的读者场景不同。
- **不要在客户端/套件里另建一份领域清单**。路由表只有一个来源：`modeGate` 的 `routings`，
  与工具面同一个进程、同一个 `toolHost` 单例。第二份清单就是第二个真源。
- **不要把 `order` 当优先级抢位**。它只影响列表排序，不影响模型选择；`whenToUse` 与
  `triggers` 写得准才有用。
- **不要写「万能领域」**（`whenToUse: '任何任务'`）。那等于没有路由信息，还会盖掉别的领域。
- **不要让工具 `domain` 与套件 slug 不同名**（2026-11-30 事故，session-bd22f09f）：`unkernel`
  套件曾注册成 `{ domain: 'linux' }`，空态选择器按 slug 把会话锁成 `unkernel` ⇒ `'linux' !== 'unkernel'`
  ⇒ 工具面被清空，模型只能试不存在的技能名、翻源码、最后写 HTTP 硬调。同一次事故里锁的提示文案
  还在拼 `${kind}_*`，把模型又往死路推了一步——名字必须从卡里取，不能拼。
  回归测试：`test/mode-gate-awareness.test.mjs`（文案取卡上真名）、
  `../capyclaw-app-suites/layers/l3-suites/unkernel/workbench/test/workbench.test.mjs`（`status.domain === 'unkernel'`）。

## 7. 现状（2026-11-30）

| 领域 | 卡位置 | order | 入口工具 |
| --- | --- | --- | --- |
| rsp | `../capyclaw-app-suites/layers/l3-suites/rsp/workbench/lib/tools.mjs` | 10 | rsp_status → rsp_screen |
| browser | `../capyclaw-app-suites/layers/l3-suites/browser/src/mcp/tools/index.mjs` | 20 | browser_status → browser_navigate → browser_snapshot |
| ppt | `../capyclaw-app-suites/layers/l3-suites/ppt/src/mcp/tools/index.mjs` | 30 | ppt_capabilities → ppt_outline → ppt_write |
| canvas | `../capyclaw-app-suites/layers/l3-suites/canvas/src/mcp/tools/index.mjs` | 40 | canvas_capabilities → canvas_read → canvas_write_document |
| unkernel | `../capyclaw-app-suites/layers/l3-suites/unkernel/workbench/lib/tools.mjs` | 50 | linux_term_exec |
| demo | `../capyclaw-app-suites/layers/l3-suites/demo/workbench/lib/routing.mjs` | 500 | demo_text_stats |

不在表里的领域，分两种：

- **没有工具面**：内置空态展示墙 `wall` 已整套退役（独立 `wall-suite` 2026-12-11 退役，框架内置墙 2026-12-16 删除；空态选择器现由应用商店套件的 `idleDefault` 行承担）。不适用本规范，无需卡。
- **有工具面但不走领域路由**：文件中心（`file_*`，`layers/l4-shell/capyclaw-file-center/lib/host.mjs`）直接
  `ctx.tools.register(...)`，不经 `tool-host` 的 `createRegistry` / `registerWithDsh`，
  因此没有领域归属、也不会被模式锁过滤。它属于**跨领域基础设施**（文件入库），
  任何领域都要用，不该被路由表挡掉——这类工具**不需要**卡。
  **但如果哪天把它改成走领域注册，就必须同时补卡**，否则运行时只看得到 warn，模型看不到它们。

判据一句话：**工具面走 `tool-host` 领域（会被模式锁过滤/收纳）⇒ 必须有卡；
走原始 `ctx.tools` 且对所有领域开放 ⇒ 不进路由表。**

## 8. 锁定后收窄工具面（2026-12-01 用户要求）

锁不只是「让别的领域工具执行时被拒」，而是**从工具面上拿走**：锁定会话的 `tools` 被
DSH 原生的 `tools.restrict({ allow })` 收窄成「本领域工具 + 跨领域地基」，模型看不到
`write` / `edit` / `pwsh` / `office_*`，也就不会尝试它们。执行期的 `when` 与 `guard`
保留——它们是兜底，不是主手段。

- **唯一实现**：`layers/l1-drivers/capyclaw-tool-host/src/mode-gate.mjs` 的 `syncAgentSurface()`。
  名单由 `allowListFor(kind, knownNames)` 算：`SUBSTRATE_TOOLS`（地基，只有一份）∪
  `domainByTool` 里同领域的工具，再与 `tools.definitions()` 的**真实注册名**求交
  （`restrict` 遇到未知名字会抛错；某些部署没有 `office_*`）。
- **生效时机**（都走 DSH 原生的 agent 生命周期，不新增闸）：
  `agent/created`（新会话/恢复会话）、`agent/status === 'running'`（新回合）、
  `mode_lock` 成功之后（立即）、`declareTools()` 之后（迟到的领域工具补进名单）、
  以及 `guard` 的兜底探锁（会话在本回合中途才被套件认领时）。
- **作用域**：`restrict` 必须从 `agent.ctx` 调用（否则会屏蔽所有 agent）；每个 agent 的
  scope 由 `createScope` 独立创建、**不继承父 agent 的限制**，所以子代理按自己的锁算自己的面：
  父锁 ppt 不会让「派去 browser 的子代理」只剩 ppt。
- **地基刻意不含** `write` / `edit` / `pwsh`：pwsh 能写文件、跑脚本、起浏览器，留着等于没封。
  代价是锁定会话不能跑构建/测试、不能改源码——这类工程活**开未加锁的会话**做，或派子代理。
- **安全阀**：名单算成空（底座形状不符 / 一个工具都没注册）时**不收窄**并 warn 一次。
  空 `allow` 会把会话砖化成「一个工具都没有」，比放行危险得多。
- **未锁定的会话一行代码都不走**：不调 `restrict`，工具面与以前逐字节一致。
- 契约测试：`layers/l1-drivers/capyclaw-tool-host/test/mode-gate-surface.test.mjs`
  （名单构成、幂等、砖化防护、钩子幂等、guard 兜底、子代理各算各的）。

**给未来改代码的人**：要加「所有领域都能用的工具」，加到 `SUBSTRATE_TOOLS` 一处即可，
`when` / `guard` / `restrict` / 感知文本都从它取；**不要**在套件里另写一份「我还能用什么」，
也不要为了让某个套件能调某个工具而往地基里塞领域工具。
