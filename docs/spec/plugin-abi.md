# 插件 ABI 规范（v1）

本文是 `@capyclaw/foundation/abi` 的**规范性**文档：定义「插件是什么」、加载器如何装配、
版本如何演进。实现位于 `layers/l0-foundation/capyclaw-foundation/abi/`，方向性说明见
[docs/FOUNDATION.md](../FOUNDATION.md)。

> 一句话：**应用插件只声明实现了哪些接口；装配、生命周期、注册、健康检查由内核完成。**

---

## 一、设计原则

| # | 原则 | 落点 |
|---|---|---|
| 1 | **形状归 ABI** | 应用插件不写 `inject` / `apply` / provider，只产出描述符 |
| 2 | **加载期失败** | schema、版本、能力、唯一性都在 mount 前检查，不留半个插件 |
| 3 | **接口可版本化** | 主版本写在 kind 后缀（`skill-provider@1`），破坏性变更走新 kind |
| 4 | **内核只认接口** | 内核代码里不出现任何业务名词；业务只存在于描述符参数 |
| 5 | **逃生舱显式** | 多面工作台用 `workbench@1`（标准复合接口）；确实无法归类的插件才用 `raw@1`，且必须登记豁免 |

---

## 二、一个插件的完整形态

```js
// <pkg>/plugin.mjs —— 唯一的入口文件
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'canvas',
  requires: ['canvas.runtime@^1'],
  provides: ['canvas.skills@1.0.0'],
  implements: [
    skillProvider({
      skill: './skills/canvas',
      contract: './contract/canvas-contract.json',
      note: (version, skillName) => `契约：Canvas Workbench ${version}`,
    }),
  ],
}, import.meta.url)
```

- `createPlugin` 返回 `{ name, inject, apply, spec }`，与 dsh 现有的
  `name` / `inject` / `apply` 约定一致，因此不需要改 dsh。
- 默认 `inject` 是 `['os']`；只有 `raw@1` 插件可以声明额外宿主服务
  （`inject: ['serviceBroker']`），普通描述符会被 `E_PLUGIN_SHAPE` 拒绝。
- `apply(ctx, config)` 只做两件事：把描述符交给 `ctx.os.mount`，把返回的
  dispose 交给 dsh。形状错误（schema / 能力 / 唯一性）在 `apply` 内同步抛出。
- **能力就绪等待（2026-12-02）**：`requires` 里的能力由宿主服务现查，而 dsh 的服务
  （如 `webServer`）可能晚于插件行就绪。`createPlugin` 在 mount 前对缺失能力做有界
  等待（250ms 粒度，最多 8s），超时才交给 loader 抛标准 `E_CAP_MISSING`；等待期间
  `apply` 返回 `Promise<disposer>`（dsh 的 Cordis 支持异步 apply）。因此声明了
  `requires` 的插件不要求在「被激活的那一瞬」能力已存在。
- 第二个参数 `import.meta.url` 是相对路径的解析基准；缺失时报 `E_BASE_URL_MISSING`。
- 应用插件只允许 import `@capyclaw/foundation/abi` 与 `@capyclaw/foundation/kit`；
  `@capyclaw/foundation/runtime` 是宿主入口（`createKernel`），应用插件不得使用。
- `abi` 入口还导出 `createLoader`，但那是**宿主/测试侧**装配 API（内核与一致性测试用）；
  应用插件只用 `createPlugin` + 接口 builders，不直接调用 `createLoader`。

**应用插件不得导出 `apply` 以外的装配代码**，也不得 import 内核内部包（`lib/` 不在 exports 里）。

---

## 三、插件描述符

```js
{
  kind: 'plugin',
  name: 'canvas',              // kebab-case，全局唯一
  apiVersion: 1,               // 必须等于内核 ABI 主版本
  description?: string,
  requires: ['canvas.runtime@^1'],   // name@range
  provides: ['canvas.skills@1.0.0'], // name@version
  implements: [ /* 至少一个接口描述符 */ ],
}
```

规则：

1. `name` 重复挂载 → `E_DUP_PLUGIN`。
2. `apiVersion` 不等于内核主版本 → `E_ABI_MISMATCH`（不做兼容降级）。
3. `requires` / `provides` 必须写成 `name@range`，能力名形如 `os.net`、`browser.runtime`。
4. 描述符在 `definePlugin` 时冻结；不允许运行期修改。
5. `implements` 至少一项；同一 kind 可重复（例如一个包提供两个 skill）。

---

## 四、标准接口与逃生舱

每个接口 = 一种插件形状。应用只填参数，行为由适配器实现。

### 4.1 `skill-provider@1`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `skill` | string | ✓ | SKILL.md 所在目录（相对插件入口） |
| `contract` | string | | 契约快照 JSON，用于生成契约注记 |
| `name` | kebab-case | | provider 名，默认 `dsh-<插件名>` |
| `rank` | number 0–1000 | | 排序权重，默认 600 |
| `note` | function | | `(contractVersion, skillName) => string` |

适配器职责：解析 frontmatter、校验目录名与 `name` 一致、注册 `ctx.skills.registerProvider`、
释放时反注册。**这是 15 个 skill 包当前各自复制的那份 `provider.mjs` 的唯一替代品。**

### 4.2 `tool-provider@1`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `namespace` | kebab-case | | 工具命名空间；`prefixNamespace:false` 时可省略（工具名已自带前缀，注册时不再套命名空间） |
| `prefixNamespace` | boolean | | 默认 `true`；工具名已自带前缀时设为 `false` |
| `provide` | function | ✓ | `() => ({ TOOLS, TOOL_IMPL })`，由入口静态 import 工具模块 |
| `instructions` | string | | 注入模型的工具说明 |
| `capabilities` | object | | 自报能力 |

### 4.2b `native-tools@1`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `provide` | function | ✓ | `() => [tool, ...]` 或 `() => ({ tools: [...] })`；每项是 DSH 原生工具定义（`ctx.tools.register` 形状） |
| `start` / `stop` | function | | 可选生命周期钩子，拿到已注册的工具列表 |

用途：注册 DSH 原生工具（`file_put` 这类进程内工具）。与 `tool-provider@1` 的区别：后者面向工具面/MCP 注册表（`{ TOOLS, TOOL_IMPL }`）。
宿主能力：`os.native-tools`（探测条件 `ctx.tools.register`）。适配器负责注册与逆序反注册；中途失败会回收已注册项。

### 4.3 `runtime-driver@1`（唯一性接口）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | kebab-case | ✓ | 全局唯一，冲突报 `E_DUP_INTERFACE` |
| `entry` | string | ✓ | 长驻进程入口 |
| `args` / `port` / `portArg` / `dir` / `env` | | | 启动参数；`port` 可为 number/string 或 `({config}) => number` |
| `when` | function | | `({spec, config}) => boolean`；false 时跳过启动，不要求 broker |
| `health` | object | | `{ path, expect?, timeoutMs? }`；当前 broker 只消费 `path` |
| `restart` | object | | `{ max, backoffMs }`；当前由 broker 的 keepAlive 策略接管 |

### 4.4 `http-router@1`

`{ mount: '/plugins/x', routes: (app) => void, host?: 'shared' | 'own' }`。
前缀冲突由内核检测，应用不自己 `listen`。

### 4.5 `ui-panel@1`

`{ mount: '/', root: './ui', index?, cache? }`。缓存头与 404 兜底由内核处理。

### 4.6 `lifecycle-hook@1`

`{ onInstall?, onStart?, onStop?, onUpgrade? }`，至少一个。

- `onStart({ plugin, config, log, os, signal })` 在本插件接口编译成功后执行；卸载会中止 signal，并等待已进入的启动结算。
- `onStop({ plugin, config, log, os })` 只在该 lifecycle 接口进入过 start 后执行；返回 Promise 时等待完成，失败进入清理结果，不阻断其他资源回收。
- `onInstall` / `onUpgrade` 目前仅登记到 os.hooks，仓内尚无自动执行它们的安装/升级消费者；不能声称这些钩子已落地。

### 4.7 `host-event@1`

`{ event: string, handler: function }`。适配器在插件自己的 Cordis ctx 上
`ctx.on(event, handler)`，dispose 时注销。用于 `webserver/index-inject` 等宿主事件；
应用源码仍然不直接接触 `ctx`。

### 4.8 `client-panel@1`

传递页面开机全局变量，可选挂一个静态面板。至少需要 `prepare` / `bootGlobals` / `root` 之一：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `mount` | `/...` | | 静态面板前缀；提供 `root` 时必填 |
| `root` | string | | 静态目录（相对插件入口） |
| `index` | string | | 默认 `index.html` |
| `prepare` | function | | `start` 阶段执行，可异步；结果作为 `state` 传给 `bootGlobals` |
| `bootGlobals` | function | | `({ spec, config, log, os, state }) => Record<string, unknown>`，必须同步 |

适配器在 `webserver/index-inject` 事件里把返回值逐项 push 为
`{ kind: 'global', name, value }`；dispose 时注销事件与静态挂载。

### 4.9 `service-provider@1`（唯一性接口）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `service` | string | ✓ | 注册到宿主 ctx 的服务名 |
| `when` | function | | `({spec, config, log, os}) => boolean`；false 时不注册服务 |
| `provide` | function | ✓ | `({ spec, config, log, os }) => service`，必须同步；返回 Promise 会 `E_PLUGIN_SHAPE` |
| `start` | function | | `start({ service, spec, config, log, os })`，可异步 |
| `stop` | function | | 在撤销服务前调用，可异步 |

同一个 `service` 只能被一个插件提供（`E_DUP_INTERFACE`）。服务对象的生命周期
绑定到插件自己的 ctx，卸载时先 stop 再撤销 provide。

### 4.10 `own-server@1`（唯一性接口）

托管一个 HTTP 面。**宿主有网页端口时（`os.web@1`，dsh 即 `ctx.webServer`），该面挂到
该端口的路径前缀下，不新起端口**；只有拿不到网页端口的宿主才退回 service-host 的独立
loopback origin（凭据中转等必须独立 origin 的场景）：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | kebab | ✓ | 全局唯一 |
| `handler` | function | 二选一 | 单挂载：`(req, res, {spec, config, log, os, url, mount, embedded})` |
| `mounts` | `{path, handler}[]` | 二选一 | 多前缀：每条前缀一条 handler，**只支持嵌入宿主网页端口**（不新起 origin）；`handler(req, res, {...})` 收到完整 `req.url` |
| `mount` | `/...` | | 单挂载前缀，默认 `/plugins/<id>`；仅在挂到网页端口时生效 |
| `port` | number/string/function | | 独立 origin 才有意义：固定端口、`"auto"` 或 `({config}) => number`；内嵌时被忽略 |
| `host` | string | | 默认 127.0.0.1，仅独立 origin 有效 |
| `start` / `stop` | function | | 挂载后/关闭前钩子，可异步；多前缀时拿 `{mounts, webServer, embedded:true}` |

`handler` 与 `mounts` 恰好给一个（两个都给或多前缀 `path` 重复都是 `E_SCHEMA`）。
监听、端口锁、健康检查、关闭全部归 service-host；应用不自己 listen。
钩子拿到的单挂载 `info` 带 `mode: 'embedded' | 'standalone'`，内嵌时 `url` 是
`http://127.0.0.1:<宿主端口><mount>`；多前缀时 `info.mode` 为 `embedded-multi`，
卸载顺序是「先 stop、再按注册逆序逐个注销前缀」。样板：`@capyclaw/gateway`
（2026-12-02 从 raw@1 迁出：`/s` 只读面 + `/__gateway__` 控制面 + `tool-provider@1` 工具面）。

### 4.11 `workbench@1`（工作台复合接口）

一个工作台插件通常要同时装配「工具面 + 能力描述符 + 自检 + 表面握手 + 活动台账」。
`workbench@1` 让应用只声明工作台身份与一段业务启动代码，多面装配由内核适配器完成
（实现：`layers/l0-foundation/capyclaw-foundation/lib/adapters/workbench.mjs`；面装配唯一实现在
`lib/workbench/faces.mjs`，经 `ctx.os.workbench` 暴露）：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | kebab | ✓ | 全局唯一（`uniqueBy: 'id'`） |
| `mountPath` | `/...` | ✓ | 工作台 HTTP 面前缀，必须在宿主网页端口下（嵌入式是唯一生产形态） |
| `domain` | kebab | ✓ | 工具路由域；适配器用它调用 `toolHost.registerWithDsh(..., { domain })` |
| `title` | string | | 默认展示名 |
| `suite` | string | | 能力描述符的套件名，默认取 `domain` |
| `controlMode` | `'interface'` \| `'browser'` | ✓ 显式 | 能力描述符的控制面。**词表只有这两个值，单一真源 `layers/l0-foundation/capyclaw-foundation/abi/control-mode.mjs`**（`CONTROL_MODES`，tool-host 入口与 suite-kit 只转出）。必须显式写出：准入闸 R9 缺失即报；词表外的值 builder（`abi.workbench()`）直接 `E_SCHEMA`，绕过 builder 的坏 impl 在挂载期由适配器报 `E_PLUGIN_SHAPE`。适配器的有效值是 `app.controlMode \|\| impl.controlMode \|\| 'interface'`，所以 `setup` 返回值里不要再写它（只在入口 `workbench({ … })` 声明一处）。2026-12-08 事故：canvas/ppt 的桥入口被模板写成 `controlMode:'canvas'/'ppt'`，描述符注册表逐条拒收 22 + 32 条、只 warn |
| `setup` | function | ✓ | `({ config, host, os, log }) => Promise<workbench>`；**拿不到原生 ctx** |

`setup` 的返回值（workbench 对象）契约（2026-12-08 起适配器按字段校验，不合法一律 `E_PLUGIN_SHAPE`，
报错写清字段、期望、实际，并在抛之前先 `dispose()` 已拉起的业务运行时）：

| 字段 | 类型 | 必填 | 适配器怎么用 |
|---|---|---|---|
| `registry` | `{ TOOLS: Tool[], TOOL_IMPL: Record<string, fn> }` | ✓ | `attachToolFace` 装配工具面（`TOOLS` 必须是数组、`TOOL_IMPL` 必须是非数组对象） |
| `url` / `editorUrl` / `mountPath` / `domain` / `suite` / `title` | string | | 页面地址与有效身份；`mountPath` 以 `/` 开头才覆盖入口值 |
| `semanticsFor` / `surfaceFor` | function | | 装配能力描述符与表面握手 |
| `selfCheck` | `() => object` | | 返回值合并进 `GET <mountPath>/__host__` |
| `hostInfo` | `() => object` | | 业务字段并入 `__host__`（不覆盖面字段） |
| `activity` | `{ id, url, title, kind? }` 或返回它的 function | | 活动台账 |
| `surface` | plain object `{ suite?, mountPath? }` | | 覆盖描述符套件名 / 表面握手路径 |
| `publishDescriptors` | `({ baseUrl }) => { registered, names }` 同步或异步 | | **自定义描述符面**（有它就不再按工具逐个注册）：保留各套件 `contract/capabilities.json` 原形状；`registered` 是条数、`names` 由适配器统一注销 |
| `afterFaces` | `() => Promise` | | 工具面/描述符面就位之后、自检与表面握手之前调用（rsp 守卫/常驻启动、unkernel pool）；抛错 = 挂载失败并释放面与运行时 |
| `dispose` | `() => Promise` | | 卸载时调用，「先释放面、再 dispose」且幂等 |

- 能力描述符面：没有 `publishDescriptors` 时适配器用 `registry` 调 `attachCapabilityFace` 逐工具注册
  （`controlMode: tool.controlMode || 有效 controlMode`）；注册失败只记进 `__host__.descriptors.errors`
  并 warn，**所以 `__host__.ok` 才是一眼判定**（见下）。
- `selfCheck()` / `hostInfo()` 的返回值合并进 `GET <mountPath>/__host__` 的自检快照；载荷顶层新增
  `controlMode`（有效值）与 `ok`（`tools.errors` 与 `descriptors.errors` 都为空才 `true`，只加不改）；
- 适配器在 `<mountPath>/__host__` 挂自检、在 `<mountPath>/embed.js`、`<mountPath>/visibility.js` 与
  `<mountPath>/api/surface` 挂表面协议（来自 `lib/workbench/surface.mjs`；`visibility.js` 是表面
  可见性协议脚本 `window.CapyclawVisibility`，2026-12-09 起）；工作台自己不得再占这三条路径；
- 适配器用 `activity` 记活动台账；
- `dispose()` 在工作台卸载时调用，适配器保证「先释放面、再调 dispose」且幂等。
- 真实内核挂载探针：`node tooling/build/check-workbench-conformance.mjs` 把每个工作台的真实入口经本适配器
  挂进测试内核并打印 `__host__`（工具数 / 描述符数 / errors / ok），任一不 ok 退出码 1。
- **宿主 webServer 就绪等待（2026-12-02）**：适配器在 `start()` 开头对注入的
  `getService(ctx, 'webServer')` 做有界轮询（250ms 粒度，最多 8s），再读窄宿主服务包。
  原因：dsh 的 `webServer` 是 Cordis `Service`，晚于 bundle 行就绪；旧 raw 入口靠
  `inject: ['webServer']` 被 Cordis 延迟，标准 `workbench@1` 不再暴露宿主服务名，
  于是把「等网页端口就绪」收回内核适配器。超时仍缺失才报 `E_CAP_MISSING`。
  2026-12-04 前桌面宿主因此出现「工作台全部 404、主区面板空白」，见
  `docs/PLUGIN-BOUNDARIES.md` 第 13 条。

约束：`workbench@1` 与 `raw@1` 互斥（`exclusive` 语义同 raw 的独占）；应用不得再
import 装配库（`@capyclaw/suite-kit/workbench-faces` 仅保留兼容导出），只依赖
`ctx.os.workbench` 端口。样板：`../capyclaw-app-suites/layers/l3-suites/browser`（2026-12-02 迁移）；同日 ppt/canvas/wall
三个生成模板也按同一开关迁到 `workbench@1`；wall 套件已于 2026-12-11 退役，现有三个桥套件工作台都是标准插件。
首个**直连套件**样板是 `../capyclaw-app-suites/layers/l3-suites/mail/workbench`（同日）：`lib/host.mjs` 只导出 `setup`，
内部用 suite-kit 宿主包模式拉起 Himalaya 运行时，描述符面通过 setup 返回的
`publishDescriptors({ baseUrl })` 保持 `contract/capabilities.json` 原形状。rsp 同日接续迁出；
它的「会话模式守卫 + 常驻连接启动」必须在工具面注册之后执行，因此 setup 返回值新增可选
`afterFaces()`：适配器在工具面/描述符面就位之后、自检与表面握手之前调用（旧 `mountSuiteWorkbench`
的 afterTools 语义）。unkernel 同日也按同一模式迁出（数据目录解析读窄宿主包的 `profileContext`，
沙箱 pool 释放挂在 `afterFaces()` 上）；capyclaw 待其自管标签真源与 4 条 session-tabs exact 路由
单独设计后再迁。

### 4.12 `raw@1`（逃生舱）

`{ apply: function }`。只能单独使用，且必须在 `meta/foundation.allowlist.json` 的
`raw` 段登记，带 `reason` 与 `until`。2026-12-03 起仓库里 **0 个 raw 插件**（capyclaw-workbench 与 capyclaw-file-center 已迁标准接口组合）：
1 个套件宿主 workbench（`capyclaw`，自管标签真源 + 4 条 session-tabs exact 路由）
与 `@capyclaw/capyclaw-file-center`（共享 store + HTTP + 工具面 + 服务）。browser/ppt/canvas
三个桥套件工作台已于 2026-12-02 迁到 `workbench@1`；同日 `mail`、`rsp`、`unkernel` 三个直连套件
也按 `workbench@1` 迁出（描述符面经 `publishDescriptors` 保持原形状；rsp/unkernel 另用
`afterFaces()` 承载工具面就位后的守卫/常驻启动与 pool 释放），三个桥 + 三个直连套件都不再是 raw；
`@capyclaw/gateway` 同日迁出（两条顶层前缀走 `own-server@1` 的 `mounts`、`gateway_*` 工具面
走 `tool-provider@1`），只剩 capyclaw 套件宿主与 file-center 两条。

- `apply({ ctx, spec, config, log, baseUrl, os })` 拿到插件自己的 Cordis ctx 与内核门面；
- 返回值可以是 disposer、`{ start, dispose }` 或 Promise（Promise 结果按同规则归一）；
- raw 插件可以声明额外 `inject`（例如 `['serviceBroker']`），这是保留原宿主依赖的唯一方式；
- raw 不计入接口覆盖率，但计入“已归类插件”；不得直接 import `@deepseek-ai/*`。

### 4.13 `defineDriver`（驱动层入口）

基建插件不使用 `createPlugin`，而是 `defineDriver({ name, service, inject?, apply })`。
它返回普通 Cordis 形状 `{ name, inject, apply, driver }`，**不 inject `os`**，
因此驱动可以在 foundation 之前/之后独立激活：

```js
import { defineDriver } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = defineDriver({
  name: 'service-host',
  service: 'serviceHost',
  apply(ctx, config = {}) {
    return ctx.provide('serviceHost', createServiceHost(config))
  },
})
```

规则：`service` 必须与 `ctx.provide(service, ...)` 一致；`dsh.driver.service` 必须登记；
`drivers` 闸校验入口、元数据与 allowlist。

---

## 五、加载器语义

`ctx.os.mount(spec, config?, { baseUrl, ctx, os })` 同步校验并编译，返回可观测 handle。
`ctx` 是插件自己的 Cordis ctx，`os` 是内核门面；只有 `host-event@1` / `client-panel@1` /
`service-provider@1` / `raw@1` 适配器使用 ctx，普通接口仍然只通过 Host 访问宿主资源。

| 阶段 | 行为 | 失败语义 |
|---|---|---|
| validate | 形状、版本、宿主能力、唯一 ID、能力版本冲突 | 同步抛出，不编译 |
| compile | 逐接口同步获取注册资源 | 同步抛出；逆序清理已返回实例，异步清理期间保留归属 |
| start | 顺序调用 start({ signal }) | 失败记录并回滚，不发布能力 |
| ready | 全部启动成功 | 发布能力；无 start 的同步插件编译完成即可就绪 |
| dispose | 取消剩余启动，等待在途启动，再逆序回收 | 返回同一 Promise；失败保留记录/所有权，不能假装回收成功 |

状态：starting / ready / failed / disposing / disposed。
`handle.ready` 为兼容保留的“启动结算”Promise，**成功 resolve 不代表插件正常运行**。
`await handle.waitUntilReady()` 成功才表示就绪；失败会抛结构化错误。
`await handle.result()` 返回 `{ ok, status, error, cleanupErrors }`，便于健康检查。

```js
const handle = os.mount(spec, config, { baseUrl })
await handle.waitUntilReady()
const outcome = await handle.dispose()
if (!outcome.ok) { /* 资源回收失败，必须处理 */ }
```

dispose 幂等；纯同步 disposer 的副作用立即执行；异步回收必须 await。
内核关闭后拒绝新挂载。启动中卸载不会提前释放唯一 ID；不支持取消的宿主 start 必须先结算，
若永久挂起则卸载也不会伪报成功，需要宿主超时与运维干预。
跨插件要求仍在组合期做硬校验，运行报告区分 missing / incompatible。

---

## 六、能力模型

能力分两类，校验时机不同：

| 类别 | 例子 | 校验时机 | 失败后果 |
|---|---|---|---|
| 内核能力 `os.*` | `os.skills` | mount 时 | `E_CAP_MISSING`，同步失败 |
| 跨插件能力 | `browser.runtime` | 套件组合期（suite-kit） | 构建期失败；运行时只进 `report().unresolved` |

这样划分是因为加载顺序不可控：A 依赖 B 的能力时，B 可能还没 apply。
把跨插件依赖放到组合期校验，比在运行期做拓扑排序更可靠，也和现有
`compose.mjs` 的能力版本校验天然衔接。

**能力表是探测出来的，不是写死的**：内核按 `ctx` 里实际存在的 dsh 服务决定承诺哪些能力。
没有 `ctx.skills` 就不承诺 `os.skills`，依赖它的插件在 mount 阶段明确失败。

| 能力 | 探测条件 | 提供方 |
|---|---|---|
| `os.events` / `os.log` / `os.caps` | 恒有 | 内核自身 |
| `os.skills` | `ctx.skills.registerProvider` | dsh skills 服务 |
| `os.net` | `ctx.serviceHost.createSharedHost` + `createApp` | service-host |
| `os.web` | `ctx.webServer.register` | 宿主网页端口（dsh web），有它就别再起端口 |
| `os.web.origin()` | 恒有（内核 `lib/kernel.mjs` 现查 `host.web().getOrigin`；拿不到就返回空串） | 内核自身（只读展示用，注册路由仍走 own-server/http-router） |
| `os.tools` | `ctx.toolHost.registerWithDsh` | tool-host |
| `os.native-tools` | `ctx.tools.register` | dsh 原生工具服务（`native-tools@1` 的宿主能力，与 `os.tools` 的 MCP 工具面分开） |
| `os.proc` | `ctx.serviceBroker.start/stop` | service-broker |
| `os.exec` | 恒有（内核自带 `lib/subsystems/exec.mjs`，不依赖宿主服务） | 内核自身 |
| `os.workbench` | 恒有（内核自带 `lib/workbench/faces.mjs`；宿主服务经 `host.workbench()` 现查，缺席时该面静默降级） | 内核自身 |
| `os.ui` | `ctx.editorHost.createEditorHost` | editor-host |
| `os.plugins` | `ctx.pluginManager.listBundles/listPlugins/setBundleEnabled/setPluginEnabled` | dsh 原生 pluginManager |
| `os.assets` | `ctx.assets.put/get` | asset-service |
| `os.sessions` | `ctx.sessionQuery.listSessions` 或 `ctx.sessions.list`（至少能列出会话；agentStatus/listWorkspaces/attachSession 按服务存在性降级为 undefined/空数组/false） | dsh 会话服务（可选；只暴露归一化纯数据，不泄漏 sessionController/settings） |
| `os.profile` | `ctx.profileContext.dir`（字段或 getter；只读目录字符串） | dsh profile 上下文（可选；不转发其余字段） |
| `os.surfaces` | `ctx.toolHost.listSurfaces` | tool-host（可选；只读描述符投影，注册/卸载仍归 tool-host） |

`os.state` / `os.fs` / `os.config` 在适配器落地前不会出现在能力表里。

---

## 七、版本与兼容

- 主版本进 kind：`skill-provider@1`。新增破坏性语义 = `@2`，旧版至少并存一个大版本。
- 插件声明 `apiVersion`；内核只接受等于自身主版本的插件。
- 描述符 schema 严格（未知字段即失败），所以**加字段必须同时升次版本并放宽 schema**，
  不能悄悄加。
- 能力范围支持 `^` / `~` / `>=` / `x` / 精确版本，规则见 `abi/version.mjs`。

---

## 八、错误码

| code | 触发点 | 典型原因 |
|---|---|---|
| `E_PLUGIN_SHAPE` | define/mount | 缺 name、implements 为空、能力写法错误、raw 混用 |
| `E_ABI_MISMATCH` | define/mount | `apiVersion` 与内核不符 |
| `E_KIND_UNKNOWN` | define/mount | 描述符 kind 不在接口表 |
| `E_SCHEMA` | define/mount | 字段缺失、类型错误、未知字段 |
| `E_CAP_MISSING` | mount | `os.*` 能力未提供或版本不满足 |
| `E_DUP_INTERFACE` | mount | 唯一性接口被重复实现 |
| `E_DUP_PLUGIN` | mount | 同名插件重复挂载 |
| `E_KIND_UNAVAILABLE` | mount | 接口已定义但内核无适配器 |
| `E_KERNEL_MISSING` | apply | 插件入口没有拿到 `ctx.os`（foundation 未启用） |
| `E_CAP_RESERVED` | mount | 应用试图提供宿主保留能力 |
| `E_CAP_CONFLICT` | mount | 同一能力版本冲突 |
| `E_ADAPTER_THREW` | compile/start/dispose | 适配器内部异常（含 cause） |
| `E_BASE_URL_MISSING` | createPlugin/适配器 | 没传 `import.meta.url` |
| `E_KERNEL_MISSING` | apply | 没装 foundation，`ctx.os` 不存在 |

应用按 `code` 分支，不解析 message。

---

## 九、可观测

`ctx.os.report()`：

```js
{
  kernel: { version, abi, uptimeMs },
  abiVersion: 1,
  plugins: [{ name, interfaces, requires, provides }],
  capabilities: { 'os.skills': '1.0.0', 'canvas.skills': '1.0.0' },
  unresolved: [{ plugin, capability, range }],
  failures: [{ code, message, detail }],
}
```

健康检查应该断言 `failures.length === 0` 与业务关心的 `unresolved` 为空。

---

## 十、现有插件的适配映射

| 类型 | 数量 | 迁移方式 |
|---|---|---|
| skill 包 | 15 | 用 `skillProvider` 替换 `lib/index.mjs` + `lib/provider.mjs`，约 6 行 |
| workbench | 3 | `tool-provider` + `runtime-driver` + `ui-panel`；适配器随 P1 |
| suite | 3 | **不是插件**：只是分发清单（`dsh-suite.json`），不产出描述符 |
| official 插件 | 8 | 按接口归类；`raw@1` 已清零（2026-12-03，见 `docs/POLICY.md` 与 foundation `README.md`），新增 raw 须登记 allowlist（`reason` + `until`）并过 `check:foundation`，不走「默认用 raw」 |

迁移闸（可直接入 CI）：

1. 应用插件入口不手写 `apply`：`B/` 目录已不存在，改查 `layers/l4-shell/*/index.js`（壳插件入口）、`../capyclaw-app-suites/layers/l3-suites/*/workbench/plugin.mjs`、`layers/l1-drivers/capyclaw-gateway/plugin.mjs` 里没有裸 `export function apply`（入口的 `apply` 只能由 `createPlugin` 解构导出；`raw@1` 豁免除外，现为 0 条）。
2. 每个包的 `requires` 与其代码中访问的 `ctx.os.*` 一致。
3. 15 个 skill 包的 `lib/` 下只剩 `plugin.mjs`。
4. `ctx.os.report().failures` 为空。

---

## 十一、刻意不做的事

| 不做 | 原因 |
|---|---|
| 运行期插件拓扑排序 | 加载顺序不可控；跨插件依赖交给组合期 |
| 描述符 DSL / 配置文件 | 描述符就是代码，schema 严格但语言不做大 |
| 自动降级兼容 | 版本不一致直接失败，避免"能跑但行为不同" |
| 在核心里放业务判断 | 内核只认识接口与版本号 |
| 把 suite 做成插件 | 套件是分发单位，不是运行单位 |
