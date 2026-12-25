> **状态（2026-12-11）**：本文是 2026-11 的目标态文档，部分规划项与工具路径已迁出本仓——
> 生成器 / 桥构建 / 套件流水线 / zip 交付链都不再在这里；现行结构见 [ARCHITECTURE.md](ARCHITECTURE.md)
> 与 [reference/plugin-structure.md](reference/plugin-structure.md)。

# 基石层（Foundation）：把插件工程做成一台操作系统

本文定义 dsh 插件工程的**长期演化方向**。结论先行：

> foundation 是唯一提供"系统调用"的层。应用插件只声明能力、实现接口；
> 端口、进程、文件系统、协议、重试、锁、健康检查、日志，一律不碰。

本文是长期目标与迁移路线，不应作为已实现能力清单。当前接口行为以
`spec/plugin-abi.md`、`HOST-ADAPTER.md` 和可执行测试为准；`ARCHITECTURE.md` 描述工程边界。
下方规划目录和阶段不是文件已存在或功能已认证的证明。

强制规则见 [POLICY.md](POLICY.md)，接口规范见 [spec/plugin-abi.md](spec/plugin-abi.md)，
新旧规则量化对比见 [reports/foundation-benchmark.md](reports/foundation-benchmark.md)。

---

## 〇、当前落地状态（2026-11）

`npm run check:foundation` 的稳定输出：

```text
基石层准入通过：40 个插件，标准迁移 25，raw 0，driver 5，豁免 9（阶段 P0），跳过 suite 8
```

| 分类 | 数量 | 说明 |
|---|---:|---|
| 标准接口 | 25 | 已迁 ABI 的独立插件与服务驱动（明细以 `npm run check:foundation` 输出为准；2026-12-03 portal-hud 拆分后其浏览器半为标准 `client-panel@1`） |
| raw 逃生舱 | 0 | 2026-12-03 已清空：capyclaw-file-center 迁 `own-server@1` 多前缀 + `service-provider@1` + `native-tools@1`；capyclaw-workbench 迁 `own-server@1` 前缀 + `os.sessions` 状态端口。此前 browser/ppt/canvas/wall 与 mail/rsp/unkernel 已于 2026-12-02 迁 `workbench@1`，gateway 迁 `own-server@1` 多前缀 + `tool-provider@1`；publisher 已于 2026-11-30 归档移出 |
| driver 驱动层 | 5 | asset-service、editor-host、service-broker、service-host、tool-host |
| 模糊豁免 | 10 | 均带 until + reason，见 allowlist 的 grandfathered 段（2026-12-10 移除环境管理器后为 10，含框架 bundle） |

统计口径是 `layers` + `layers/l4-shell` 下带 `dsh.bundle` / `dsh.client` 的包；`-suite` 是分发清单不算插件，
`@capyclaw/foundation` 自身不计入。app 套件（ppt / canvas / browser / rsp / mail / unkernel 等）源码在独立仓
`../capyclaw-app-suites`，不在本表统计范围。

已落地的基础设施：13 个标准接口（`skill-provider` / `tool-provider` / `native-tools` / `runtime-driver` / `http-router` /
`ui-panel` / `lifecycle-hook` / `host-event` / `client-panel` / `own-server` / `service-provider` /
`workbench` / `raw`；条目数按 `abi/kinds.mjs` 的 `INTERFACE_KINDS` 实数，其中 `raw` 是逃生舱）
+ `defineDriver` 驱动入口、Host v1 适配器、能力探测、生命周期、loader 同步校验/异步就绪/逆序回收。
接口清单以 `abi/kinds.mjs` 为准，逐个签名见 [spec/plugin-abi.md](spec/plugin-abi.md)。

`ctx.os` 已暴露：version / abi / host / hostVersion / mount / report / events / log / hooks / net /
exec / workbench / proc / plugins / assets / caps。
能力侧另有 `os.web@1`（宿主网页端口 = dsh 的 `ctx.webServer`）：`own-server@1` 与 `http-router@1`
拿到它就挂到该端口的前缀下（`os.web` 是有能力才用，不是必需 accessor），拿不到才退回 `os.net`
的独立 loopback origin。**这是「基建不再自己开端口」的收口点。**
仍未暴露：`os.state` / `os.fs` / `os.config` / `os.tools` / `os.skills` / `os.ui`（v2.1 计划，不在当前
插件迁移的阻塞项内）；`tools` / `skills` 目前由 adapter 直接消费宿主服务（`ctx.toolHost`、`ctx.skills`），
没有挂到 `os` 对象上。

---

## 一、本体论：谁是内核，谁是应用

下表已按 2026-11 的实际落地状态更新；规划中的 fs/store/config 等能力仍不能被新插件假定存在。

操作系统之所以能统一底层，不是因为"代码多"，而是因为**边界是单向的**：
应用只能通过系统调用进入内核，内核不知道任何应用的存在。

| OS 概念 | 本项目对应物 | 现状 |
|---|---|---|
| 内核（Kernel） | `@capyclaw/foundation` | 已实现：ABI + loader + Host 适配 + `ctx.os` |
| 系统调用（Syscall） | `ctx.os.*` | 已实现 events/log/caps/skills/net/tools/proc/ui/plugins/assets；state/fs/config 未暴露 |
| 驱动（Driver） | Host v1 驱动层（6 个基建包） | `defineDriver` + `dsh.driver.service` + `drivers` 闸 |
| 用户态库（libc） | `@capyclaw/foundation/kit`（今 `plugin-kit`） | 已有 |
| ABI | `apiVersion` + `capabilities` 版本范围 | 已实现并强制（`check:foundation`） |
| init / 服务管理 | `capyclaw-service-broker` + suite profile | 已有 |
| 包管理器 | `@capyclaw/framework` 单包（`release:framework`；多包 `version-sync` 已停用） | 已有 |
| 权限 | 能力声明（requires） | `os.*` 缺失即 mount 失败 |
| 可观测 | `os.report()` / `failures` / `os.log` | 已有 |
| 事件总线 | `os.events` + `host-event@1` | 已有 |

判断标准很硬：**如果一个能力需要每个插件各自实现一遍，它就该在内核里；
如果它只服务某一类业务，它就该在应用层。** 重试策略在内核，PPT 版式在应用。

### 可移植性目标及边界

内核通过 [Host 接口](HOST-ADAPTER.md) 连接宿主；dsh 适配层隔离 Cordis 服务访问。
同一批描述符已在 memory 与 dsh 服务组合上运行，真实 dsh 另有激活测试。
但 Node 文件路径、HTTP request/response、broker spec 和 kit 的 DSH_RUNTIME_* 兼容行为仍存在，
不能仅因 import ABI/kit 就保证任意 agent、浏览器或远程宿主无改动运行。

新宿主必须通过共享行为契约和该宿主的真实运行测试；对应能力下应用代码不变才算认证。
尚未接入第二个真实 agent 系统，不将 memory 当成跨 agent 兼容证明。

---

## 二、包布局：一个包名，四个入口

```
@capyclaw/foundation
├─ ./                    kernel —— Cordis 插件，apply() 后产出 ctx.os
├─ ./abi                 契约   —— 描述符、校验、loader 与 Cordis 兼容入口
├─ ./kit                 兼容库 —— plugin-kit 重导出（含 Node/dsh 耦合）
├─ ./runtime             宿主   —— createKernel，供 dsh 之外的宿主装配插件
└─ ./service / ./files / ./workbench   端口辅助入口
```

三条硬约束：

1. 新应用优先只用 ABI；kit 为旧兼容面，不能称作纯函数库，使用前需评估平台耦合。
2. ABI 导出描述符构建器、校验、loader 和稳定错误模型，不提供应用自建内核的通道。
3. 内核实现放在 `lib/`，不向应用开放深层导入；宿主通过 runtime 导出创建并验证 Host。

`./runtime` 是唯一给宿主用的入口（独立技能服务、测试夹具）：它导出 `createKernel`，
让宿主以与 dsh 完全相同的方式装配插件。**应用插件不得 import 它**，准入闸会拒绝。

选一个包而不是两个，是因为框架成员（l0/l1/l2/l4 的包）由 `@capyclaw/framework` 内联成一个发布包、共用框架版本号，单版本号是资产而非负担。
但 `./kit` 这个子路径必须现在就留：将来第三方生态需要独立演进时，它可以原地变成 re-export，
消费方一行不改。这是唯一"现在不做、以后会疼"的点。

### 内核内部结构

> 规划态目录树，不是文件已存在的证明。当前实况见 `abi/kinds.mjs`（接口表）与 `lib/subsystems/`
> （现存 `net.mjs` / `exec.mjs` / `events.mjs` / `log.mjs` 四个文件；`fs` / `store` / `proc` / `tools` /
> `skills` / `assets` / `config` / `caps` / `state` 尚无独立文件）。`abi/` 下现有 `kinds.mjs` /
> `index.mjs` / `spec.mjs` / `schema.mjs` / `validate.mjs` / `loader.mjs` / `errors.mjs` / `version.mjs` /
> `assets.mjs` / `bridge.mjs` / `visibility.mjs` / `control-mode.mjs`；`capabilities.json`、
> `interfaces.mjs`、`abi.snapshot.json` 均不存在。
>
> 历史规划（2026-11）：

```
layers/l0-foundation/capyclaw-foundation/
├─ package.json
├─ lib/
│  ├─ host.mjs               Cordis 入口：装配、能力校验、错误边界
│  ├─ kernel.mjs             ctx.os 组装与代理
│  ├─ workbench/             ctx.os.workbench：工作台「面」装配唯一实现
│  │  ├─ faces.mjs           工具/描述符/自检/握手/台账/释放（应用只声明数据）
│  │  ├─ surface.mjs         /embed.js + /visibility.js + /api/surface 表面握手（经 `<mount>/embed.js`、`<mount>/visibility.js` 下发 client/ 下的内核资产）
│  │  └─ embed.mjs           embed 协议常量与校验
│  └─ subsystems/
│     ├─ fs.mjs              委托 workspace/manager.mjs
│     ├─ store.mjs           委托 blob-store / journal-store
│     ├─ net.mjs             委托 service-host + mcp-http
│     ├─ proc.mjs            委托 service-broker
│     ├─ tools.mjs           委托 tool-host
│     ├─ skills.mjs          委托 skills service
│     ├─ assets.mjs          委托 asset-service
│     ├─ state.mjs           取消：journal/checkpoint 归 document-workbench
│     ├─ events.mjs          新增
│     ├─ log.mjs             新增
│     ├─ config.mjs          合并两份 tuning
│     └─ caps.mjs            新增：能力声明与校验
├─ kit/                      ← 由 plugin-kit 迁入
└─ abi/
   ├─ capabilities.json      能力名 → 版本 → 提供方
   ├─ interfaces.mjs         接口定义与 `implements` 校验
   └─ abi.snapshot.json      供 CI 比对的 ABI 快照
```

**子系统只做委托，不做实现。** 现有六个服务包不重构、不合并，它们成为内核背后的
"驱动实现"。这保证 P1 阶段可以零行为变更上线，也让 `composition.lock.json` 的
sha256 机制继续有效。

---

## 三、ABI：`ctx.os` 的系统调用面（v1 草案）

应用插件 `inject = ['os']`，只拿一个依赖边。子系统按命名空间收拢。
**下表是目标形态**：标 ✅ 的已实现（`lib/kernel.mjs`），标 ⏳ 的是规划，插件不能假定其存在。

```js
ctx.os.net     // ✅ 协议：route() / mcp() / fetch() / sharedHost()
ctx.os.web     // ✅ 宿主网页端口只读入口：origin()（展示用完整地址；注册路由仍走 own-server/http-router）
ctx.os.proc    // ✅ 长驻进程：start() / stop() / list()（门面，实现在 service-broker）
ctx.os.exec    // ✅ 一次性命令：spawn() / execFile()（超时/杀进程/输出采集，实现在内核）
ctx.os.workbench // ✅ 工作台面装配：工具/描述符/自检/握手/台账/释放（实现在内核，宿主服务现查）
ctx.os.assets  // ✅ 资源：put / get / url
ctx.os.sessions // ✅ 会话/工作区状态（可选）：listSessions / agentStatus / listWorkspaces / attachSession
ctx.os.profile // ✅ profile 目录（只读，可选）：dir()（桌面宿主 env 无 DSH_PROFILE）
ctx.os.surfaces // ✅ 已挂载工作台描述符（只读投影，可选）：list()（注册/卸载仍走 tool-host）
ctx.os.events  // ✅ 事件：on / once / emit
ctx.os.log     // ✅ 日志：child({ plugin }) → { debug, info, warn, error }
ctx.os.caps    // ✅ 能力：list() / has() / version() / report()
ctx.os.plugins // ✅ 宿主插件控制面：listBundles / listPlugins / setBundleEnabled / setPluginEnabled
ctx.os.hooks   // ✅ 生命周期钩子登记
ctx.os.fs      // ⏳ 工作区文件：read / write / list / tmp / atomic
ctx.os.store   // ⏳ 持久化：blob.put / blob.get / journal.append / journal.read
ctx.os.tools   // ⏳ 工具：define() / registry() / report()
ctx.os.native-tools // ✅ DSH 原生工具面：register(tool)（native-tools@1 的宿主能力；file_* 这类进程内工具）
ctx.os.skills  // ⏳ 技能：provide(provider)
ctx.os.state   // ⏳ 状态：get / set / scope
ctx.os.config  // ⏳ 配置：get(key, fallback)
```

### 签名约定

| 约定 | 理由 |
|---|---|
| 除 `config.get` / `state.get` 外全部返回 Promise | 内核未来可能换后端，同步签名锁死实现 |
| 失败抛 `OsError { code, syscall, detail }` | 应用按 `code` 分支，不解析文案 |
| `code` 是稳定枚举：`E_CAP_MISSING` `E_PATH_ESCAPE` `E_PORT_CONFLICT` `E_PROC_DEAD` `E_ABI_MISMATCH` | 可被测试断言 |
| 所有调用带 `traceId` | 日志与 MCP 调用链可关联 |

### 典型调用

```js
// 注册一条 HTTP 路由（不再自己 listen）
ctx.os.net.route({ method: 'POST', path: '/api/render', handler: async (req) => {...} })

// 拉起一个长驻子进程（不再自己 spawn + 重试 + 健康检查）
// 端口不写死：交给 broker 分配，真实端口从 discovery 读回
const relay = await ctx.os.proc.start({
  id: 'browser-relay',
  cmd: process.execPath, args: ['server/relay.mjs'],
  ports: { main: 'auto' },
  health: { type: 'http', path: '/healthz', timeoutMs: 3000 },
  restart: { max: 3, backoffMs: 500 },
})

// 跑一次性命令（不再自己 spawn + 计时 + 杀进程 + 收输出）
const r = await ctx.os.exec.execFile(process.execPath, ['scripts/check.mjs'], {
  cwd, timeoutMs: 30_000, // 超时 SIGKILL；stdout/stderr 有上限，超了截断并标记
})
if (r.code !== 0 || r.timedOut) throw new Error(`check failed: ${r.stderr}`)

// 挂 MCP 壳（不再自己拼 JSON-RPC）
ctx.os.net.mcp({ name: 'browser', tools: ['browser_*'], mount: '/mcp' })
```

---

## 四、应用插件模型：只声明，不管理

### package.json

```json
{
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "requires": {
      "capabilities": { "os.net": "^1", "os.tools": "^1" },
      "interfaces": { "runtime-driver": "^1" }
    },
    "provides": {
      "capabilities": { "browser.tools": "1.0.0" },
      "interfaces": { "skill-provider": "^1" }
    }
  }
}
```

### 入口

应用插件不写装配代码，只导出 `createPlugin` 生成的 `name / inject / apply`（详见第五节）。
真实样板（`capyclaw-ddr0-client`，已移出本仓，存档于 `../capyclaw-attic/`）：

```js
// browser-workbench/plugin.mjs
import { createPlugin, toolProvider, uiPanel } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'browser-workbench',
  requires: ['os.net@^1'],
  implements: [
    toolProvider({ namespace: 'browser', tools: './server/tools.mjs' }),
    uiPanel({ root: './ui', mount: '/' }),
  ],
}, import.meta.url)
```

确实需要手写装配的极少数插件，用 `rawPlugin(apply)` 走同一条 loader，
并在 `meta/foundation.allowlist.json` 的 `raw` 段登记（当前条目与数量以 `npm run check:foundation` 输出为准）。
但「一次 apply 装配多个面」的工作台不再属于这一类：用复合接口 `workbench@1`
（`workbench({ id, mountPath, domain, setup })`）表达，装配由内核适配器完成，
样板见 `../capyclaw-app-suites/layers/l3-suites/browser`（2026-12-02 从 raw 迁出；套件源码现已在该独立仓）。

### 应用插件禁止清单

| 禁止 | 原因 | 检测方式 |
|---|---|---|
| `server.listen()` / `http.createServer()` | 端口归内核 | 静态扫描 |
| `child_process.spawn`（一次性命令） | 超时 / 杀进程 / 输出采集归内核，应用只关心结果 | `check:child-process` 静态闸 |
| `child_process.spawn`（长驻服务） | 生命周期归内核（重启/就绪/端口分配） | `check:child-process` 静态闸 |
| 直接 `fs.writeFile` 到 workspace 外 | 越界 | 路径前缀断言 |
| `import '@capyclaw/service-host'` 等内部包 | 绕过 ABI | import 白名单闸 |
| 静态 import 工作台面装配实现（`@capyclaw/suite-kit/workbench-faces`、`@capyclaw/foundation/workbench`） | 装配唯一入口是 `workbench@1` 适配器（内部走 `ctx.os.workbench`）；应用静态 import 等于重开第二条装配路径 | `check:foundation` 静态闸（2026-12-02 新增；suite-kit 侧只剩 `workbench-faces` 兼容 shim，`surface`/`embed` 副本已删除） |
| 自己实现重试 / 锁 / 健康检查 / 日志格式 | 重复实现 | review + lint |
| 自己声明 `inject`、手写 `apply`、自带 provider 实现 | 插件形状归 ABI 独占 | CI 扫描：入口必须由 `createPlugin` 生成 |

最后一条是关键。**重复实现不是靠自觉避免的，是靠"内核里已经有，且用起来更省事"挤掉的。**
所以 `ctx.os.exec`（一次性命令）与 `ctx.os.proc`（长驻服务）必须比手写 `spawn + retry + healthz` 明显更短。

---

## 五、接口即插件定义（Interface-as-Plugin）

### 5.1 现状：每个插件都在重新定义"插件是什么"

2026-11 快照的实证：

- 15 个 skill 包的 `lib/provider.mjs` **sha256 完全相同**，每份 87 行，合计 1305 行纯重复。
- 18 个包的 `lib/index.mjs` 都是 23 行，其中 15 行是同一段样板，差异只有 7 个常量。
- 每个包还各自手写 `cordis.patch.yml`、`package.json` 的 `dsh` 块、contract note 字符串。

这不是"插件多"，而是**"插件"这个形状从来没有被定义过**，所以每个包只好把形状抄一遍。

### 5.2 目标：插件只声明"做什么"，形状由 ABI 定义

```js
// 插件的全部代码：plugin.mjs
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'canvas',
  requires: ['canvas.runtime@^1.0.0'],
  implements: [
    skillProvider({ skill: './skills/canvas', contract: './contract/canvas-contract.json' }),
  ],
}, import.meta.url)
```

`skillProvider(...)` 返回的是**描述符（descriptor）**，不是 Cordis 插件：

```js
{ kind: 'skill-provider@1', skill: './skills/canvas', ... }
```

`createPlugin` 在加载时把描述符编译成真正的插件：`inject`、`apply`、provider 对象、frontmatter 校验、
contract note、patch 行，全部按接口生成。**应用插件不再手写 `apply`——入口里的 `apply`
是 `createPlugin` 生成的，作者只填描述符。**

### 5.3 13 个接口 = 13 种插件形状（含 `raw` 逃生舱；`native-tools` 见 `abi/kinds.mjs`，下表未单列）

接口清单以 `layers/l0-foundation/capyclaw-foundation/abi/kinds.mjs` 为准，逐个签名见
[spec/plugin-abi.md](spec/plugin-abi.md) 第四节。

| 接口 | 构建器 | 应用要写的 | 内核负责的 |
|---|---|---|---|
| skill-provider | `skillProvider(spec)` | SKILL.md 路径 | provider、frontmatter 校验、契约注记 |
| tool-provider | `toolProvider(spec)` | 工具 DSL + 实现 | 注册表、参数校验、MCP 壳、能力报告 |
| native-tools | `nativeTools(spec)` | `provide` 返回 DSH 原生工具定义数组 | 经 `ctx.tools.register` 注册进宿主（与 tool-provider 的 MCP 工具面不要混用） |
| runtime-driver | `runtimeDriver(spec)` | start / health / stop | 进程拉起、重启、端口分配、就绪等待 |
| http-router | `httpRouter(spec)` | 路由表 | 挂载共享宿主、前缀冲突检测 |
| ui-panel | `uiPanel(spec)` | 静态根目录 | 挂载点、缓存头、404 兜底 |
| lifecycle-hook | `lifecycleHook(spec)` | 四个钩子实现 | 安装/启动/停止/升级的时序与幂等 |
| host-event | `hostEvent(spec)` | 事件名 + handler | 宿主事件总线对接 |
| client-panel | `clientPanel(spec)` | client 侧渲染入口 | 注入宿主 shell |
| own-server | `ownServer(spec)` | 自有 server 装配 | 生命周期与端口回收 |
| service-provider | `serviceProvider(spec)` | ctx 服务实现 | `ctx.provide` 与依赖排序 |
| workbench | `workbench(spec)` | 工作台 id/mountPath/domain + `setup` 业务启动 | 工具面、能力描述符、`__host__` 自检、表面握手、活动台账的装配与释放 |
| raw（逃生舱） | `rawPlugin(apply)` | `apply` 函数 | 原样挂载，必须登记 allowlist |

多个接口可以组合，一个包就是一组描述符：

```js
export const { name, inject, apply } = createPlugin({
  name: 'browser-workbench',
  requires: ['os.net@^1'],
  implements: [
    toolProvider({ ... }),
    httpRouter({ ... }),
    lifecycleHook({ ... }),
  ],
}, import.meta.url)
```

### 5.4 为什么这是"围绕基础插件开发"的最终形态

- 插件作者**没有机会**忘记 `inject`、忘记能力声明、忘记健康检查——这些不再是他写的东西。
- 内核**第一次拥有统一入口**：所有插件在同一个 loader 里实例化，日志、trace、超时、错误边界只写一次。
- 新增一种插件形态 = 在 ABI 加一个构建器，存量插件一行不改。
- 形状要变 = 改 ABI 一处 + 全量重生，而不是改每个成员的包。

### 5.5 强制与逃生舱

- 加载器只接受 `kind` 在白名单内的描述符；描述符形状不对 → `E_PLUGIN_SHAPE`。
- 入口只允许导出 `createPlugin` 生成的 `name/inject/apply`：由 CI 静态扫描把关
  （loader 只看得到描述符，看不到模块导出，所以这条闸必须在构建侧）。
- 构建器只从 `@capyclaw/foundation/abi` 导出；import 白名单之外拿不到。
- 极少数确实需要非常规行为的插件用 `rawPlugin(apply)`：仍走 loader，但必须在
  `meta/foundation.allowlist.json` 的 `raw` 段登记并 review，且不计入"接口覆盖率"。
- 描述符在加载时按接口 schema 校验，签名记入 `abi.snapshot.json`：新增放行，删除或改签名失败。

### 5.6 迁移前的包结构（2026-11 快照，供对照）

| 类型 | 数量 | 迁移成本 |
|---|---|---|
| skill 包 | 15 | 机械：生成 6 行 `plugin.mjs`，删除 `lib/index.mjs` 与 `lib/provider.mjs` |
| workbench | 3 | 手写 driver 描述符，把现有 start / health / stop 收进接口 |
| suite | 3 | patch 行由描述符派生，`cordis.patch.yml` 不再手写 |
| 其余 official 插件 | 8 | 按接口归类；无对应接口者用 `rawPlugin` 并登记 |

skill 包一项当年就有 1305 行逐字节重复。这条迁移已完成：现在 15 个 skill 包
（ppt 8 / canvas 4 / browser 3）的 `plugin.mjs` 全由 app 仓的 `tooling/build/bridge-build.mjs` 生成
（`createPlugin` + `skillProvider`），源码里已经没有手写的 `lib/index.mjs` / `lib/provider.mjs`。

---

## 六、三条不可协商的规则

1. **依赖单向**：应用 → foundation → kit。foundation 不得 import 任何 `B/`。
2. **能力先于代码**：未在 `requires.capabilities` 声明的子系统，`ctx.os` 上是**不可见**的
   （用 Proxy 实现，访问即抛 `E_CAP_MISSING`），而不是返回 undefined 后静默失败。
3. **ABI 只增不改**：破坏性变更 = 新能力名或新接口 major，旧版至少并存一个大版本。
   不做"原地改语义"，不做"悄悄加参数"。

第 2 条是整个设计的关键：它把"依赖"从**约定**变成**运行时事实**。
插件打包时漏声明、上线后才发现，这类问题会变成启动即失败。

---

## 七、现状映射：哪些已有，哪些要造

| 组件 | 现状 | 目标动作 |
|---|---|---|
| `plugin-kit`（39 个导出） | 纯库，已被四桥拼接 | 迁入 `foundation/kit`，加导出白名单 |
| `service-host`（`createServiceApi` 1.0.0） | 有 app/sharedHost/health/lock | 成为 `os.net` 驱动，不动源码 |
| `tool-host`（`defineTool`/`createRegistry`） | 工具 DSL + MCP 壳 | 成为 `os.tools` 驱动，不动源码 |
| `state-service`（journal/checkpoint） | 2026-11-15 退役：引擎并入 document-workbench，包已删除 | 不再设 `os.state` 驱动 |
| `asset-service` | 已 1.0.0 | 成为 `os.assets` 驱动 |
| `editor-host` | 已 1.0.0 | 成为 `os.fs` + `os.net` 的专用驱动 |
| `service-broker`（control/engine/recovery） | 进程管理已成型 | 成为 `os.proc`（长驻服务）；一次性命令的 `os.exec` 已在内核落地（2026-12-02），broker 不再兼做通用 spawn 门面 |
| 两张供应表（`INFRA_KIT_FILES` + `PUBLIC_SHARED`） | 分散在两个 build 脚本 | 合并为 `supply.manifest.json` |
| `tuning.mjs` 两份 | 靠 `copyFlattened` 改写路径 | 合并为一份，键加命名空间 |
| `--check` 漂移检查 | 已有，只覆盖生成产物 | 扩到 ABI 快照与依赖方向 |

---

## 八、迁移路线

每期都有**机器闸**（可失败的检查），没有闸的一期不算完成。

### P0 收敛（无行为变更）

- 合并两张供应表 → `supply.manifest.json`，两个 build 脚本都读它。
- 合并 `tuning` 双份，删除 `copyFlattened` 的路径改写特例。
- 新增两条 CI 闸：`layers/` 的 import 图不含 `B/`；`B/` 的 import
  只命中 foundation 白名单。

**闸**：`npm run check` 全绿；两条新闸各有一个故意失败用例证明它真的会失败。

### P1 门面（无行为变更）

- 新建 `@capyclaw/foundation`，`ctx.os` 全部委托现有六个服务包。
- 存量插件不动；新插件一律 `ctx.os`。
- `capyclaw-plugin-generator` 脚手架（已随 app 套件迁到 `../capyclaw-app-suites/tooling/tools/`）改为描述符形状——新插件从第一天起就是对的。
- 选一个 bridge（建议 browser）整体改走 `ctx.os` 作为样板。

**闸**：browser 全量 `e2e-all` 通过，插件目录内 `listen`/`spawn` 计数为 0，
且脚手架生成的示例插件能通过 `npm run validate-plugin`。

### P2 运行时内核

- `events` / `log` / `caps` / `state` 落地；能力 Proxy 生效。
- 未声明能力的访问 → 启动即 `E_CAP_MISSING`。

**闸**：新增一个"故意不声明能力"的负向用例，必须启动失败。

### P3 接口即插件定义（skill 包已完成；宿主耦合插件走 raw）

- 11 个描述符构建器 + `createPlugin` + loader + 接口 schema 校验 + 冲突检测。
- 加载器拒绝导出 `apply` 的应用插件（`E_PLUGIN_SHAPE`）。
- 15 个 skill 包机械迁移：删 `lib/index.mjs` 与 `lib/provider.mjs`，换成 6 行 `plugin.mjs`。
- app 仓的 `bridge-build` 模板改为产出描述符，`cordis.patch.yml` 由 loader 派生。

**闸**：21 个 bridge 生成包全量重生，`composition.lock.json` 与 `gen-registry --check` 一致；
15 个 skill 包的 `lib/` 目录下只剩 `plugin.mjs`；`grep -r "export function apply" B/` 为空（豁免项除外）。

### P4 去 vendoring（部分完成：foundation 已作为 npm 依赖；relay 仍保留冷启动快照）

- foundation 成为真正的 npm 依赖，`server/shared/` 只保留 relay 冷启动所需的引导快照。
- 修一个 bug 的发布面从 21 个 bridge 包收回到 1 个 foundation 包。

**闸**：单桥独立安装 + 冷启动通过；产物体积与包数量有量化对比。

### P5 对外开放

- 拆出 `./kit` 为独立包版本线，第三方只依赖 foundation。
- 发布一份第三方示例插件，走完所有闸。

**闸**：示例插件在无仓内源码的情况下通过 `npm run validate-plugin` 与 e2e（e2e 在 app 仓）。

---

## 九、不变量（可直接写成测试）

1. foundation 的 import 图中不含 `B/`。
2. 每个应用插件的 `requires.capabilities` 与其代码中 `ctx.os.*` 的实际调用一致（静态扫描）。
3. 全仓 `B/**` 中 `listen(` / `createServer(` / `child_process` 的命中数为 0。
4. 所有 `fs` 写入路径在 workspace 前缀之内。
5. `abi.snapshot.json` 未发生非增量变化（新增允许，删除/改签名失败）。
6. 每个 `provides.capabilities` 都有对应接口实现，无空声明。
7. 加载一个纯 skill 插件后，新增监听端口数为 0、新增子进程数为 0（惰性装配）。
8. `B/**` 的 import 只命中白名单；豁免项必须能在 `meta/foundation.allowlist.json` 找到且未过期。
9. 应用插件入口不导出裸 `apply`，只导出 `createPlugin` 生成的 `name/inject/apply`（`rawPlugin` 豁免除外）。
10. 每个描述符的 `kind` 都能在 `abi/kinds.mjs` 找到对应 schema（`abi/interfaces.mjs` 已不存在）。

第 2 条是最容易被绕过的一条，也是最有价值的一条——它把"声明"和"实际"钉在一起。

---

## 十、如何让"必须围绕它"成为事实

目标是：**不是规定必须用，而是不用的路走不通。** 这一节是该政策的具体实现方式。

### 10.1 三种力度

| 力度 | 形式 | 能撑多久 |
|---|---|---|
| 约定 | 文档写"请使用 `ctx.os`" | 到第一个赶工期的人为止 |
| 闸 | CI 静态扫描 + 负向用例 | 到第一个"临时例外"为止 |
| 结构 | 资源只在核心里，绕开就拿不到 | 长期 |

只有第三种是持久资产。前两种仍然要做，但作用只是补上第三种覆盖不到的缝隙。

### 10.2 资源唯一持有者

| 资源 | 持有者 | 绕开的后果（自动发生，不是事后追责） |
|---|---|---|
| 端口 | `os.net` 共享宿主 | suite 的 `checks` 指向共享端口，e2e 直接红 |
| 长驻子进程 | `os.proc`（broker） | 不进 discovery、不被重启、不被健康检查，升级即丢 |
| 一次性子进程 | `os.exec`（内核） | 超时/杀进程/输出采集由内核统一，应用不得直接 `spawn` |
| 工作台面装配 | `os.workbench`（内核） | 工具/描述符/自检/握手/台账各写一份时，注册路径与收据会分叉 |
| 工作区文件 | `os.fs` | 前缀断言失败 |
| HTTP / MCP 协议 | `os.net` | `*-contract` 类检查失败 |
| 配置与调优 | `os.config` | 与其他插件读到不同的值，行为分叉 |

“绕开的后果”必须是自动发生的。一旦后果需要人工发现，它就已经不是内核了。

### 10.3 惰性装配：不惰性就会被绕过

这是最容易失败的一处。如果一个只注册 `SKILL.md` 的插件，装完 foundation 就拉起了 broker、
占了端口、起了 HTTP server，那么作者下次赶工期时一定会把依赖删掉。

规则：**子系统在第一次被访问时初始化，未被访问不产生任何副作用。**

```js
// lib/kernel.mjs —— 每个子系统都是惰性 getter
const lazy = (init) => { let p; return () => (p ??= init()) }
```

验收标准：纯 skill 插件的引入成本必须是"多一个 import"，而不是"多一个进程"。
加载一个 skill 包后，新增监听端口数 = 0，新增子进程数 = 0。

### 10.4 可安装 ≠ 可依赖

六个服务包必须**可安装**（作为 foundation 的依赖被 npm 拉取），
但应用插件**不该直接 import**。两件事用不同机制表达：

- 可安装：留在 `dependencies` 与 registry 中，发布管线照常处理。
- 可依赖：import 白名单只允许 `@capyclaw/foundation/kit` 与 `@capyclaw/foundation/abi`。

白名单是显式列表而不是黑名单。新增依赖要改文件、要 review——这个摩擦是故意设计的。

### 10.5 默认路径即正确路径

`../capyclaw-app-suites/tooling/tools/capyclaw-plugin-generator` 的脚手架必须直接生成 foundation 结构：
入口 `inject = ['os']`、package.json 带 `requires.capabilities`、不带 `server.listen` 样板。

如果脚手架的默认产物是旧写法，那么十年后也不会有人用新写法。
**模板是优先级最高的文档**，高于所有 guides。

### 10.6 存量插件的豁免与迁移

29 个应用插件不可能一次迁完。用显式豁免表，而不是心照不宣的"暂时先这样"：

```json
// meta/foundation.allowlist.json
{
  "grandfathered": {
    "capyclaw-browser-workbench": { "until": "P3", "reason": "随 P3 迁 driver 描述符" }
  }
}
```

规则：豁免必须落在文件里、必须绑定到期阶段、过期即检查失败。
心照不宣的例外会永久化，写进文件的例外会被清掉。

### 10.7 逃生舱：注册驱动，不是 fork 内核

总会遇到 foundation 尚未覆盖的需求。只开一条路：

- ✅ **注册驱动**：实现 `runtime-driver` / `http-router` 等接口，内核负责装配与生命周期。
- ❌ **绕过内核**：自己 listen、自己 spawn、自己读配置。

必须让第一条路**明显更省事**：文档给出 driver 骨架，注册即生效，不改 foundation 源码。
否则第二次遇到缺口时，就会有人复制一份 foundation 出来——那才是真正的失败。

### 10.8 这笔账单必须付

所有插件都依赖同一个包，意味着**它的发布就是全仓的发布**。必须同时具备：

- `abi.snapshot.json` 增量校验：新增放行，删除或改签名失败。
- 每次 foundation 发版跑全量 29 包回归，不抽样。
- 破坏性变更走新能力名，旧能力至少并存一个大版本。

这是"所有插件围绕它开发"的代价。只收好处、不付代价的方案不存在。

---

## 十一、反模式：什么不许进 foundation

| 不许进 | 该去哪 |
|---|---|
| SKILL.md 文案、提示词、工具说明模板 | skill 包 |
| 业务工作流（PPT 版式、网页任务模板） | workbench |
| UI 组件与样式 | workbench `ui/` |
| 具体引擎依赖（`playwright`） | driver 实现的 `dependencies` |
| 一次性配置、客户特定参数 | 插件 `config` |
| 接口的**某一个**实现 | driver 层，绝不作为默认值塞进内核 |

判断口诀：**内核里出现 if (某个业务) 就是错的。** 内核只认识接口和版本号。
