# 插件组合标准（plugin-composition v1）

> 状态：2026-12-03 起草，作为 P5 收敛的目标基线。
> 取代：`meta/foundation.allowlist.json` 里逐包写 reason 的豁免机制。
> 适用范围：`layers/**` 所有带 `dsh` 字段的包，以及检查器。套件模板（`app-scaffold.mjs` / `bridge-build.mjs`）
> 已随 app 套件迁到 `../capyclaw-app-suites/tooling/build/`。

## 0. 一句话规则

**插件 = `package.json` 里声明它实现哪些接口（`dsh.interfaces`）；`plugin.mjs` 只做 `createPlugin({ requires, implements })`；接口数组就是装配清单，同一插件的多个接口共享模块级状态；宿主能力只经 `ctx.os.*`。没有按包名的特例。**

## 1. 三层模型

| 层 | 是什么 | 谁定义 | 谁实现 |
| --- | --- | --- | --- |
| 宿主能力 | `ctx.os.*` 端口（exec / files / sessions / power…） | `capyclaw-foundation` 的 Host v1 契约 | `lib/host/dsh.mjs`（dsh 适配层） |
| 接口（ABI kind） | 插件「是什么」的形状，每个 kind 有 schema + 适配器 | `abi/kinds.mjs` | `lib/adapters/*.mjs` |
| 插件声明 | `package.json` 的 `dsh.interfaces` / `dsh.kind` | 插件作者 | 规划中的检查器 `check-plugin-standard` 只读声明（尚未落地，见第 4 节） |

> 不变量：运行时 `plugin.mjs` 的 `implements` 与 `package.json` 的 `dsh.interfaces` 必须一致；不一致就是检查器红。

## 2. 声明格式

标准插件（有 ABI 入口）：

```json
{
  "main": "./plugin.mjs",
  "dsh": {
    "member": true,
    "category": "service",
    "platform": "both",
    "interfaces": ["own-server@1", "service-provider@1", "native-tools@1"],
    "requires": {
      "capabilities": {
        "os.web": "^1.0.0",
        "os.native-tools": "^1.0.0",
        "host.http": "^1.0.0"
      }
    }
  }
}
```

非 ABI 包（不写 `plugin.mjs` 接口，但也不能是「无法归类」）：

```json
{ "dsh": { "kind": "client-bundle" } }
```

- `kind` 四选一：`bundle`（cordis 组合包，如 capyclaw 大包）、`client-bundle`（纯页面插件，宿主半只为 Loader entry）、`asset`（静态资产包）、`library`（库，无 dsh 入口）。
- `bundle` 可同时声明 `interfaces: []` 并指向它自己的 `cordis.patch.yml`。
- `dsh.kind` 与 `dsh.interfaces` 同时存在时，`kind` 只能是 `bundle`，且 interfaces 只描述 bundle 自身宿主半（如有）。

## 3. 接口表

| kind | 能力（requires） | 用途 | 适配器行为 |
| --- | --- | --- | --- |
| `skill-provider@1` | `os.skills` | 注册 SKILL.md 目录 | `os.skills.registerProvider` |
| `tool-provider@1` | `os.tools` | 注册 MCP/工具面注册表（`{ TOOLS, TOOL_IMPL }`） | `toolHost.register(registry,{namespace})` |
| `native-tools@1` | `os.native-tools` | 注册 DSH 原生工具（`ctx.tools.register`），如 `file_*` | 逐个 `tools.register(tool)`，返回 disposer |
| `http-router@1` | `os.net` | 挂一组 HTTP 路由到共享宿主 | 前缀冲突由内核检测 |
| `own-server@1` | `os.web` | 挂到宿主网页端口的前缀（可多前缀 `mounts`） | `webServer.register({kind:'prefix',path,handler})` |
| `ui-panel@1` | `os.web` | 静态资源目录 → 挂载点 | 缓存头/404 由内核处理 |
| `asset-pack@1` | `os.web` | 静态资产包（只声明目录，不挂 UI 面板） | 由消费方通过 `os.assets` 取用 |
| `client-panel@1` | 无（页面注入） | 页面开机全局变量 / 静态目录 / prepare 钩子 | webserver/index-inject |
| `lifecycle-hook@1` | 无 | 安装/启动/停止/升级四个时点 | 时序与幂等由内核保证 |
| `host-event@1` | 无 | 订阅宿主生命周期/界面注入事件 | 在插件自己的 ctx 上注册/注销 |
| `service-provider@1` | 无 | 向宿主提供具名服务（同步工厂） | `ctx.provide(name, api)` |
| `policy-hook@1` | `os.policy`（新增） | 工具守卫 + 系统提示段落（如 delegation-channel） | `tools.guard(fn)` + `systemPrompt.section({name,order,text})` |
| `standalone-server@1` | `os.proc`（新增） | 自监听端口的服务（如 rsp-agent-win:8765） | 端口分配/健康/回收由内核负责 |
| `workbench@1` | `os.workbench` | 工作台多面装配（工具面/描述符面/自检/握手/台账） | 装配细节由内核统一完成 |
| `raw@1` | — | **逃生舱，只减不增**：P5 前必须清零 | 自定义 apply；需逐行批准 |

### 3.1 组合规则（同一插件内多接口）

```js
const state = { store: null }   // 模块级共享

export const { name, inject, apply } = createPlugin({
  name: 'capyclaw-file-center',
  requires: ['os.web@^1', 'os.native-tools@^1', 'os.files@^1'],
  implements: [
    serviceProvider({ service: 'fileCenter', provide: ({ os, config }) => { state.store = openStore(config); return api(state) } }),
    ownServer({ id: 'capyclaw-files', mounts: [{ path: '/capyclaw/files', handler: (req, res) => route(state, req, res) }] }),
    nativeTools({ provide: ({ os }) => buildTools(state) }),
  ],
}, import.meta.url)
```

- 接口按 `implements` 顺序 compile，dispose 逆序（先摘路由/工具，再关服务/存储）。
- 接口之间**只通过模块级状态或宿主服务**通信，不互相 import 适配器。
- 需要宿主服务时写 `requires` 能力，不写 `inject`；`inject` 只允许 raw@1 使用。

## 4. 检查器规则（规划中的 `scripts/checks/check-plugin-standard.mjs`）

> **现状补记 2026-12-09**：`scripts/checks/check-plugin-standard.mjs` 是规划中的检查器，尚未落地
> （该路径不存在）；它并未取代 `check-foundation-only.mjs`，当前闸仍是
> `npm run check:foundation`（`package.json` → `scripts/checks/check-foundation-only.mjs`）。
> 下列规则与第 103 行的删除计划均为目标设计，不是现状。

对 `layers/**` 每个包按声明分类检查：

1. 有 `dsh.interfaces` ⇒ 标准插件：`main` 存在且 import `@capyclaw/foundation/abi`；`implements` 的 kind 集合 == 声明集合；接口在 `INTERFACE_KINDS` 内；源码不直接访问 `ctx.tools/ctx.webServer/...`（只能拿接口回调参数）；不 import 装配内部实现。
2. `dsh.kind` ∈ {bundle, client-bundle, asset, library} ⇒ 按类别检查：`bundle` 必须存在 `cordis.patch.yml`；`client-bundle` 必须有 client 入口；`asset`/`library` 不得有 `plugin.mjs` 入口。
3. 既无 `interfaces` 也无 `kind` ⇒ 红（不允许「无法归类」）。
4. `raw@1` ⇒ 红（P5 后）；过渡期需在 allowlist 单独批准，且不得与其他接口混用。

`check-foundation-only.mjs` 的 raw/driver/grandfathered 三套分支随之删除；`meta/foundation.allowlist.json` 在 P5 前清空并删除。

## 5. 迁移映射（现有特例 → 标准接口）

| 插件 | 现状 | 目标 |
| --- | --- | --- |
| `@capyclaw/capyclaw-file-center` | ~~raw@1 + inject webServer~~ ✅ 已迁（2026-12-03） | `own-server`(/capyclaw/files) + `service-provider`(fileCenter) + `native-tools`(file_*) |
| `@capyclaw/capyclaw-workbench` | ~~raw@1 + inject webServer~~ ✅ 已迁（2026-12-03） | `own-server`(4 条 session-tabs 路由) + `os.sessions` 状态端口 |
| `@capyclaw/portal-hud` / `@capyclaw/portal-hud-host` | ~~grandfathered（一包四职）~~ ✅ 已拆（2026-12-03） | 客户端包只声明 `client-panel@1`（标准）；宿主半拆到独立包 `@capyclaw/portal-hud-host`（2 条 HTTP 路由：state/claim；空态选择器不内置，由 `idleDefault` 套件提供），由 `portal-hud` 的 cordis patch 一并插入，中间只有 HTTP |
| `@capyclaw/session-keeper` 等空壳 | grandfathered（空 apply 只为 Loader entry） | `dsh.kind: "client-bundle"`；若需宿主半则 `client-panel` |
| `@capyclaw/delegation-channel` | grandfathered | `policy-hook@1` |
| `@local/rsp-agent-win` | grandfathered | `standalone-server@1` |
| `@capyclaw/ppt-editor` | grandfathered | `asset-pack@1` |
| `capyclaw` 大包 | 无声明（唯一 foundation 红） | `dsh.kind: "bundle"` + `interfaces: []` |

## 6. 批次与验收

| 批次 | 内容 | 验收 |
| --- | --- | --- |
| B0 | 本标准 + `native-tools@1` + `os.sessions` 状态端口 | ✅ 已完成（commit `6d8375e`；foundation 224/0） |
| B1 | file-center 迁移（`own-server` + `service-provider` + `native-tools`，allowlist 摘除 raw） | ✅ 已完成（file-center 22/0；`check:foundation` 只剩 capyclaw 外部红；`check:assemble`/`component-versions`/`check:ports` 绿） |
| B2 | workbench 迁移（`own-server@1` 前缀 + `os.sessions` 状态端口，allowlist 摘除 raw） | ✅ 已完成（workbench 62/0；`check:foundation` 只剩 capyclaw 外部红；`assemble` 8/8、`check:assemble`/`component-versions`/`contracts`/`exports`/`ports`/`child-process` 绿） |
| B3 | portal-hud 拆分 | ✅ 已完成（2026-12-03）：拆成 `@capyclaw/portal-hud`（客户端包，`client-panel@1`）+ `@capyclaw/portal-hud-host`（宿主半，`dsh.member`、grandfathered）；旧包测试 132/0、`check:foundation` 只剩 capyclaw 外部红 |
| B4 | delegation-channel / skin-clean / caption-map | 契约测试 |
| B5 | rsp-agent-win / ppt-editor / capyclaw bundle；删除 allowlist | 全量 e2e + 宿主重启冒烟 |

每批固定顺序：改 ABI/接口 → 单测 → `npm run check` → `npm run assemble:framework` + `check:assemble:framework` → app 仓 e2e（`../capyclaw-app-suites`）→ 需肉眼确认的由用户重启宿主查看。

## 7. 反例（明确不做）

- 不为某个插件写专属分支（`if (pkg === '...')`）。
- 不把宿主服务名写进业务代码；需要新能力就加 `ctx.os.*` 端口 + `requires` 声明。
- 不用 `inject` 绕过能力声明（raw@1 除外，且只减不增）。
- 不在 `package.json` 之外维护第二份接口清单（第二份真源 = 事故形状）。
