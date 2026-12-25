# 工作区规则（用户制定，AI 必须遵守）

## 仓库定位与 npm 同步范围（2026-12-11 用户制定，最高优先级）

用户要求原话：**「这个项目只做一件事情，就是更新框架代码，然后打包成框架插件，然后同步到 npm 上」**；
**「以后这个项目同步到 npm 上只做一件事情，就是更新 capyclaw 的框架，其余的 npm 后续都需要陆续全部放弃关注」**；
**「app suite 后续也不会放到这个项目上开发，我会把这些 app suite 放到别的项目里面，独立于这个框架项目」**。

- **唯一对外发布**：维护框架代码 → `npm run assemble:framework` 拼装 `@capyclaw/framework`
  → `npm run release:framework -- --publish --confirm` 同步到 npm。npm 之外没有别的发布对象。
  （zip 交付链、`artifacts/dist`、根 `index.json` 等离线分发产物已于 2026-12-11 退役并移出仓库；
  本仓不再保留它们，也不得拿来当「多发一个包」的旁路。）
- **npm 上只维护一个包**：`@capyclaw/framework`。`@capyclaw/*` 的基建库 / 桥 / skill / workbench /
  工具链**都不再同步到 npm**；历史已发布版本留在 registry，不再发新版，按需要逐步 deprecate。
- **不得新增多包发布路径**：不加「多发一个包」的脚本 / 清单 / CI 步骤；`meta/npm-table.md` 与 README
  的 npm 表只列框架包（由 `check:npm-table` 从框架单一来源生成）。确需恢复多包发布，必须用户在当前
  对话明确授权。
- **app suite 不在本仓演进**：browser / ppt / canvas / rsp / mail / unkernel / demo 等后续迁到独立项目；
  迁移完成前，本仓对它们的改动只限维持现状，不新开 app、不把它们当作发布对象。
- **内置 app 的唯一例外：应用商店（2026-12-17 用户在当前对话明确授权）**：用户要求「framework 把
  应用商店作为内置插件的一部分」。`@capyclaw/app-store-workbench` + `@capyclaw/app-store-skill-store-guide`
  已从 `../capyclaw-app-suites/layers/l3-suites/app-store` 搬进 `layers/l4-shell/capyclaw-app-store-{workbench,skill-guide}`，
  列入 `dsh.framework.members`，随 `@capyclaw/framework` 一起发布；行带 `config.idleDefault:true`（主区空态选择器）。
  这不是「新开 app」，也不放宽上一条：其它 app 仍不在本仓，商店是唯一内置的 app。独立套件
  `@capyclaw/app-store-suite` 随之退役，不得再与本框架同装（同 id 两处声明）。
- 判据：凡出现「同步 npm / 发版」的请求，默认只指框架包；指向别的包时先说明它已不在范围内并请用户确认。
- **app suite 源码位置（2026-12-11 起）**：套件源码已迁到同级独立仓 `../capyclaw-app-suites`
  （其内路径仍是 `layers/l3-suites/...`）。本文件下文凡是写 `../capyclaw-app-suites/layers/l3-suites/...`
  的路径都指该仓；本仓不再有 `layers/l3-suites`。
- **本仓只有框架材料（2026-12-11 用户要求「保持绝对纯净、单一职责」）**：`research/`、`mirror/`、
  `archive/`、`evolution/`、根级散落快照与临时产物都已移到仓外存档 `../capyclaw-attic/`
  （2026-12-24 收口：`@capyclaw/core` 已并入框架拼装并移除；`host-shell`、`plugin-drop` 等无消费者件同步清理。）
  不得再把非框架材料、其它项目的镜像/归档/研究快照放进本仓（应用商店两包是上一条授权的内置成员，不在此列）。

## 桌面 GUI 任务路由规则（2026-11-26 用户提出）

- **GUI 级动作走 RSP**：用户说「打开我的电脑 / 某个盘 / 某个程序 / 某个窗口、双击图标、点按钮、看屏幕、
  远程桌面」→ 直接用 `rsp_*`。先 `rsp_status` 判断是否本机自控（`target.baseUrl` 为 127.0.0.1/localhost）
  且已连接，是就直接 `rsp_screen`，不要向用户要令牌。**不要先用 shell 起 GUI。**
- **打开网站 ≠ 桌面 GUI**：用户说「打开我的 bilibili / 某个网站 / 网页 / 在线服务」→ 那是 browser 领域
  （`browser_status` → `browser_navigate` → `browser_snapshot`），不是 RSP。`rsp_status` 显示
  `connected:true` 只说明常驻连接连上了本机——**自控是「进入 RSP 之后默认连哪台」，不是「什么时候该进
  RSP」**。事故记录（2026-11-27）：session-633bdda9「帮我打开我的 bilibili」被判成 GUI 动作、走了 RSP
  抓屏，用户手动中断；根因之一是 browser 的路由卡没声明（已修，见 `../capyclaw-app-suites/layers/l3-suites/browser/test/routing.test.mjs`）。
- **非 GUI 走 shell/文件工具**：读文件内容、批处理、构建、测试、查进程。
- **禁止用「退出码 / 进程表」判断 GUI 成败**：`explorer.exe` 是单实例，已有 Explorer 在跑时新进程把请求
  handoff 给 shell 进程后立刻退出，**退出码 1 是正常**，且沙箱进程视图看不到它；而沙箱 shell 起的独立 GUI
  子进程（如 `notepad.exe`）在调用结束时被回收。「窗口开没开」只能用 `rsp_screen` 抓帧看。
- 事故记录（2026-11-26）：「打开我的电脑然后再打开 c 盘」时会话未钉工作台（全领域工具面），AI 先走 pwsh，
  因退出码 1 + `Get-Process explorer` 为空误判「窗口被清理」，绕了 14 次工具调用才转 RSP 完成。
- 部署：改 `../capyclaw-app-suites/layers/l3-suites/rsp/skill`（技能摘要/正文）或
  `../capyclaw-app-suites/layers/l3-suites/rsp/workbench`（MCP instructions）后，
  到 `../capyclaw-app-suites` 执行 `npm run assemble:rsp`（产物在其 `artifacts/suites/rsp/package`），
  **重启宿主**后新会话生效；自检 `npm --prefix ../capyclaw-app-suites run check:assemble:rsp`。
  本仓的 `artifacts/suites` 已移除——套件的构建与产物都在 app 仓。

## 能力路由规范（2026-11-26 用户提出）

用户要求原话（m00233 / m00239）：**「形成某种规范，让大家都能第一时间发现自己的工具」**、
**「然后也能更准确选择工具」**。这是**结构约束**，不是又一层补丁：

- **每个提供工具面的领域必须声明一张路由卡**（`ROUTING`），规范见
  [docs/reference/capability-routing.md](docs/reference/capability-routing.md)。卡里写：领域管什么
  （`whenToUse`，用人话、用用户会说的词）、用户真实说法（`triggers`）、入口工具（`entryTools`）、
  明确不适用项（`notFor`）、先加载的技能（`skill`）、排序（`order`）。
- **路由表只有一个来源**：`layers/l1-drivers/capyclaw-tool-host/src/mode-gate.mjs` 的 `routings`，
  与工具面同一个进程、同一个 `toolHost` 单例。未锁定会话的系统提示里渲染成「【能力路由表】」；
  锁定后让位给锁定感知文本。**不得在客户端/套件里另建一份领域清单**（第二份真源 = 事故形状）。
- **接线三种写法**（选其一）：共享 tool-host 的套件 `createRegistry(caps, { domain, routing })`；
  自带 registry 的套件在 relay 里 `registry.ROUTING = tools.ROUTING`；旧桥/脚本
  `toolHost.declareRouting(domain, card)`。
- **不许用「再补一段工具描述」代替路由卡**：工具描述解决「这个工具怎么用」，路由卡解决
  「该不该用这个领域」。也不许写万能领域（`whenToUse: '任何任务'`）。
- **验证**：`npm run test:tool-host`（`test/routing.test.mjs` 是契约测试）→ 重新拼装
  （桥式 `build:ppt|build:canvas|build:browser` + `assemble`；直拼 `assemble:rsp`，内嵌的
  tool-host 副本必须一起刷新）→ `check:assemble` / `check:assemble:rsp` → **重启宿主**。
- **手写 embedded-host 的套件要显式声明卡**：`ppt` / `canvas` 走 `build:plugin` 生成的模板
  （内部调 `toolHost.registerWithDsh(..., { domain })`，卡自动声明）；`browser` 是手写 embedded-host，
  必须在注册工具面时自己调 `modeGate.declareRouting('browser', registry.ROUTING)`。漏了这步的表现是
  **整行静默消失**（不报错、不 warn），模型只能靠工具描述猜领域——2026-11-27 那次误路由就是这么来的。
  契约测试：`../capyclaw-app-suites/layers/l3-suites/browser/test/routing.test.mjs`；rsp 卡的排除项：`../capyclaw-app-suites/layers/l3-suites/rsp/workbench/test/routing.test.mjs`。
- 现状：rsp / browser / ppt / canvas 四张卡已就位。内置空态展示墙 `wall` 已退役（独立 `wall-suite`
  2026-12-11 退役，框架内置墙 2026-12-16 删除；主区空态选择器由应用商店 `app-store-workbench`
  以 `config.idleDefault:true` 承担——2026-12-17 起它是框架内置成员，不再需要另装套件）；
  `file_*` 是直接 `ctx.tools.register` 的**跨领域基础设施**（文件入库；`capyclaw_*` 环境管理器已于
  2026-12-10 随宿主删除，不再存在），
  不经领域路由、也不会被模式锁过滤，不需要卡。判据：走 `tool-host` 领域（会被收纳/过滤）⇒ 必须有卡。
  缺卡的领域运行时会 warn 一次，不阻断注册；补齐同样走上面三条路径之一。

## 表面可见性接线规则（2026-12-11 用户提出）

用户要求原话：**「所有 app suite 的地位应该是一样的，不要有什么特殊对待」**、**「每个 app 应该互相
不影响，可以随时替换」**、**「框架等于操作系统，套件等于 app」**。所以可见性订阅器只有一条接线路径，
不允许任何套件「特殊情况特殊处理」（那种特殊很快会变成漂移：内联副本、自带拷贝各写一份协议）。

- **唯一实现**：`layers/l0-foundation/capyclaw-foundation/client/visibility.js`（字节真源）。
  内核呈现面把它发在 `<mountPath>/visibility.js`（`attachSurfaceFace` 注册精确路由），
  任何 app 的渲染面都能直接 `<script src="visibility.js">` 拿到同一份字节。
- **表面只做两件事**：① `index.html` 里先加载 `<script src="visibility.js"></script>`；
  ② 在页面脚本里 `window.CapyclawVisibility.attach({ suspendRender, resumeRender, rehydrate, onVisibility })`
  实现自己的「停/起渲染面」。协议校验、ack、幂等、pagehide/bfcache、`dispose` 全部由内核客户端负责，
  表面不得重复实现。
- **UI 目录不得自带 `visibility.js`**：静态路由优先于内核正本，自带一份就等于制造第二份协议副本
  （mail 曾自带并已漂移，2026-12-11 删除；browser/rsp 曾内联订阅器，同日删除）。
- **闸**：`npm run check:visibility` 断言「加载 visibility.js + attach 钩子 + 不得自带副本」，
  漂移直接 exit 1；负例验证方式：给任一 app 的 ui/ 放一份 `visibility.js`（应报错）。
- 已有形态参考：`demo` / `unkernel` / `mail`（app.js 里 attach）、`browser` / `rsp`（index.html 内联
  脚本里 attach），七类 app 全部同一形态；`ppt` / `canvas` 的 UI 在构建期注入，包内没有 `ui/`，
  闸按跳过处理（其编辑器运行时走 `@capyclaw/document-workbench/client` 的订阅器）。
- 契约测试：`../capyclaw-app-suites/layers/l3-suites/browser/test/ui-visibility.test.mjs` 与
  `../capyclaw-app-suites/layers/l3-suites/rsp/workbench/test/ui-visibility.test.mjs` 现在都先加载真客户端字节再加载 UI，
  测的是「UI + 真客户端」整条路径；协议只存在一份，删掉了所有 parity 断言。

## 顶栏会话标签规则（最高优先级，用户亲自制定）

适用范围：`layers/l4-shell/capyclaw-session-keeper`、`layers/l4-shell/capyclaw-session-tabs`、
`layers/l4-shell/capyclaw-workbench`（宿主标签真源）及任何会向顶栏添加标签的代码。

用户要求（2026-11-25 原话）：**「用最简的规则，而不是每次都加新的补丁，导致整个管理越来越乱」**。
所以规则是**两条结构约束**，不是散落的检查点：

### 规则一：标签集合只有一份，只有宿主进程能写

- 真源 = `layers/l4-shell/capyclaw-workbench/lib/tab-store.mjs`，持久化在宿主 `work_meta`
  的 `session-tabs:v1`（`@capyclaw/plugin-kit/store/session-state` 的共享会话状态文件）。
- 客户端（keeper / tabs / 任何窗口）只拿只读投影 `GET /capyclaw/session-tabs/state`。
- **客户端不得持有任何标签集合存储**：不得 localStorage/sessionStorage 落盘、不得跨窗口合并、
  不得 baseline/storage 事件跟随。多窗口互相覆盖因此在结构上不可能发生。

### 规则二：只有三个动作能改集合，来源白名单受控

- 动作：`admit(id, source)` / `close(id)` / `move(id, toIndex)`
  （`POST /capyclaw/session-tabs/{admit,close,move}`，非法来源 ⇒ 400）。
- 来源白名单（`tab-store.mjs` 的 `TAB_SOURCES`）——前三个客户端可用，第四个宿主内部专用：
  1. `user-open` —— 人为点开。**侧栏点击会话行（含 Enter/Space）即默认固定**
     （2026-11-25 用户规则：点出来的话题不用再点📌）；点击已有标签也走此来源。
     session-tabs 用 document 委托监听会话树行 `data-row-key="session:<id>"` 翻译显式手势。
  2. `user-create` —— 人为创建（标签栏「+」）；
  3. `agent` —— AI 派发专用来源（保留在白名单）。原路径为宿主
     `session-port.createSession` 成功后直接 `tabStore.admit(id,'agent')`；该端口已于 b7c389d
     作为「无消费者」删除（capyclaw_open_session / conductor_spawn_subsession 2026-11-25 退休）。
     将来恢复派发必须由宿主直达 `tabStore.admit(id,'agent')`，不得新增客户端中转。
  4. `running` —— **宿主内部专用**（2026-11-25 用户规则，见规则三）。只由宿主
     `running-tabs.mjs` reconciler 写入；HTTP admit 端点**拒绝客户端提交 running**。
- 📌「固定当前会话」按钮**已删除**（2026-11-25 用户要求）：侧栏点开即固定，无需再点。
- 客户端唯一写法是把显式意图转交宿主（`keeper.manage/unmanage/move` → POST）。
  **心跳只判活，绝不纳入；不得推断用户手势（侧栏固定靠行 DOM 的显式点击，不是 activeId
  推断）；不得包装宿主 startSession。**

### 规则三：正在运行的会话一定要出现在顶栏（2026-11-25 用户新增）

- 宿主 `layers/l4-shell/capyclaw-workbench/lib/running-tabs.mjs` reconciler 每 5s 扫描：
  live、非子代理、**真实 running**（`ctx.agents.get(id)?.status === 'running'`，AgentStatus
  只有 `idle`/`running`）的会话 ⇒ `tabStore.admit(id,'running')`（幂等）。
  冷会话（`record.live===false`）/子代理（`origin==='subagent'`）排除。
  **判活不得用 `getSnapshot()`**：宿主 Session 没有这个方法（那是 renderer 的投影 API），
  2026-11-26 曾因此判活恒 false、activity 恒空，规则三静默失效一整天。
- 这是**宿主-only** 的纳入，不是客户端自动添加：没有客户端轮询通道，HTTP 拒客户端 running。
- 与 2026-11-24 移除的 `host`/session-watch 事故**不同**：那次是「凡 live 就纳入」且经客户端
  队列中转；本次按真实 running 判定、宿主直写真源、且是用户当前对话明确授权的新规则。
- 停止后不再 running ⇒ reconciler 不再纳入；标签本身只人为关（关闭运行中标签先 cancel 再 close，
  停止后不会被重新纳入）。
- **规则三扩展（2026-11-25 用户再授权）**：父会话【本身空闲但有运行中子代理】也按运行中管理。
  宿主 reconciler 把运行中子代理（`origin==='subagent'` 且真实 running）沿 `header.parentSession`
  上卷到最近非子代理祖先；祖先自身 running 或上卷子代理数>0 ⇒ `admit(祖先,'running')`。
  子代理本身仍不占顶栏。reconciler 另产**只读 activity 投影** `{id:{running,subagents:[childIds]}}`
  （仅活跃条目），经 `host.mjs` state 端点附加下发（`{...tabStore.list(), activity, running}`）；
  其中 `running` 是 reconciler 自检 `{ready,agentsReady,scanned,active,at}`——`agentsReady:false`
  表示宿主 `agents` 服务没解析出来、判活恒 false，必须让它可见，不要静默。客户端据此
  在标签标题前画「运行中子代理数量徽标」、关闭时弹「停止并关闭」确认并先 cancel 各子代理。
  activity / running 都是只读元数据，**不是第二份标签真源**（ids/rev 仍唯一）；纳入仍宿主-only。

### 关闭 / 留存规则（2026-11-23 用户补充，不变）

标签只能人为关闭；重启/升级/刷新不丢标签（真源在宿主数据库）；运行中的会话一旦是标签就常驻；
关闭运行中标签必须先确认（在 session-tabs）。投影里已消失的会话显示 `missing`，也不自动移除。

### 会话独立性规则（2026-11-23 用户补充，2026-11-25 收敛为一道）

新会话不得继承旧会话状态（模式锁/草稿等）。保留：关闭仍空白（blank 且非 running）的会话时
顺手 `archiveSession`，宿主空白复用捡不到它；**有历史的会话绝不归档**。
已去掉「包装宿主 startSession 纠正复用」那道推断闸（Ctrl+N 保持宿主原生行为，且不进顶栏）。

### 部署规则（2026-11-25 事故教训，必须遵守）

标签功能横跨两半，**两半的部署方式不同，改完必须分别确认**：

| 半边 | 源码 | profile 实际加载 | 生效方式 |
| --- | --- | --- | --- |
| 客户端 | `layers/l4-shell/capyclaw-session-keeper`、`capyclaw-session-tabs` | 符号链接直指向源码目录 | 刷新 GUI 即生效 |
| 宿主 | `layers/l4-shell/capyclaw-workbench` | **拼装产物** `artifacts/framework/package/node_modules/@capyclaw/capyclaw-workbench` | 先 `npm run assemble:framework`，再**重启宿主** |

- 只改源码不拼装 ⇒ 宿主仍跑旧代码，客户端新请求全 404，**顶栏会整个空掉、连「+」都加不进标签**。
  这正是 2026-11-25 傍晚那次「什么都没有」的原因（不是规则删多了）。
- 自检命令：`npm run check:assemble:framework`（漂移检查）；
  或直接探 `GET http://127.0.0.1:<GUI端口>/capyclaw/session-tabs/state`，
  返回 200 `{ids,rev}` 才算宿主半就位；404 = 没拼装或没重启。
- 宿主缺席时 keeper 置 `state.hostReady=false`，session-tabs 显示
  「⚠ 宿主标签服务未就绪，请重启宿主」。**不得为了「看起来正常」在客户端兜底造标签**——
  那会重新引入第二份真源。缺席要看得见，不要静默。

## 变更管制（防复发条款）

- 以上规则是**用户规则**，不是实现细节。任何 AI 会话**不得**以「修漏洞」「统一管理」
  「体验优化」等理由新增标签来源、恢复自动纳入、放宽白名单，或在客户端另存一份标签集合。
- **2026-11-25 用户授权变更（当前对话明确提出，非 AI 擅自）**：① 侧栏点出来的话题默认固定
  （user-open，不用再点📌）；② 删除📌按钮；③ 正在运行的会话一定要出现在顶栏（宿主-only
  `running` 来源，规则三）；④ 规则三扩展：父有运行中子代理也按 running 管理 + 标题前子代理数量
  徽标 + 关闭确认（宿主上卷 + 只读 activity 投影，见规则三）。已同步更新规则、实现与契约测试。
  `running` 宿主内部专用、客户端不可提交，不属于「放宽白名单 / 客户端自动纳入」。
- `test/rule-contract.cjs`（session-keeper）是规则契约测试，用源码结构钉死上述不变量。
  **如果你的改动使它失败，禁止修改该测试来迁就改动——停下，向用户说明并请求明确授权。**
  只有用户在当前对话中明确要求修改规则时，才可同步更新规则、实现与契约测试。
- **2026-12-03 用户授权更新（当前对话确认）**：`session-port.mjs` 已在 b7c389d 作为
  「无消费者的会话创建端口」删除（capyclaw_open_session / conductor_spawn_subsession 于
  2026-11-25 退休），`rule-contract.cjs` 里钉该实现的断言随之失效。用户授权把契约更新到现状：
  白名单不变（`agent` 仍保留，供宿主侧派发直达真源），只删除/改写已不存在的实现形状断言
  （session-port、`getSnapshot()` 判活、host 路由字面量）。**不是**放宽白名单或恢复客户端纳入。
- **2026-12-11 用户授权更新（当前对话确认）**：app suite 迁到 `../capyclaw-app-suites` 后，
  `test/rule-contract.cjs` 里的 `workbenchDir` 由 `layers/l3-suites/capyclaw/workbench`
  改为宿主真源 `layers/l4-shell/capyclaw-workbench`。**只改路径，65 条断言一条未动**，
  仍钉死白名单/宿主-only running/关闭确认/不推断手势等规则。
- 修改标签相关代码前，先读 `layers/l4-shell/capyclaw-session-keeper/README.md` 的规则节。
- 工作区成员补登记（workspace-attach）只整理侧栏归属、**不加标签**，与本规则无关，保留。
- **事故记录（三次复发，同一个形状）**：
  1. 心跳自动纳入 running/mainView 会话 ⇒ 2026-11-23 规则先行重构移除；
  2. 2026-11-23 夜另一会话把「所有会话遵循同一套管理规则」误读为「所有运行中会话都要成为
     标签」，新增第四来源 `host`（session-watch 每 5s 纳入每个 live 会话）⇒ 2026-11-24 整条移除。
     教训：「统一管理」≠「自动纳入」；
  3. 2026-11-25 多窗口各持一份 ids、全量覆盖同一 localStorage 键 ⇒ 关掉的标签被别窗写回复活。
     当时用「读-合并-写 + storage 跟随」修，仍是补丁；同日按用户要求**把真源收敛到宿主**，
     客户端合并/手势/包装整段删除。
  **共同形状：存在第二份真源或第二个入口。** 排查任何「标签又冒出来 / 关不掉」时，先问这两件事，
  而不是再加一层拦截。
  注：2026-11-25 新增的 `running` 来源（规则三）是用户明确授权的新规则，与第 2 条 `host` 事故
  本质不同（宿主-only、按真实 running 判定、无客户端通道）——不得当作「复发」移除，也不得借它
  恢复「凡 live 就纳入」。

## 框架 ↔ app 套件解耦（2026-12-24 新增，与既有规则并行）

- **依赖方向只有一条**：app 套件仓 → 已拼装框架产物。框架仓的源码 / 脚本 / 配置不得出现套件仓
  目录名或路径（`../capyclaw-app-suites`），不得探测兄弟目录 / 祖先目录；`npm run check:decoupling`
  是静态闸（已并入 `npm run check`），同时禁止 `capyclaw.app.json`、`layers/l3-suites`、
  `artifacts/suites` 以及 `.gitignore` / `.gitattributes` 的套件时代残留回流。
- **跨仓回归入口**（消费者路径必须显式给，不内置默认值）：
  `npm run verify:consumer -- --app-repo ../capyclaw-app-suites`
  = 拼装框架产物 → 静态核对消费者每个 `@capyclaw/*` import 能否在产物 `exports` 中解析 →
  调消费者 `link:framework`（`CAPYCLAW_FRAMEWORK_PACKAGE` 指向本仓产物）→ 跑消费者 `npm test`。
  选项：`--skip-build`、`--consumer-script <name>`（可重复）、`--skip-tests`、`--no-link`。
  改了导出面 / ABI / `visibility.js` / tool-host / suite-kit 后跑它。
- **内置应用商店不探测套件仓**：app 清单根只来自 `config.manifestRoots` 或环境变量
  `CAPYCLAW_APP_MANIFEST_ROOTS`（`path.delimiter` 分隔）；每个根下按 `<appId>/capyclaw.app.json`
  或 `<appId>/package/capyclaw.app.json` 查找；读不到 → 按安装时快照工作。
- 契约与验证细节：[docs/reference/app-consumer-contract.md](docs/reference/app-consumer-contract.md)。
