# 插件开发强制规则

> **所有 dsh 插件必须属于以下三层之一：应用标准接口、应用 raw 逃生舱、Host 驱动层。**
> **不接受任何“没有归类、靠口头豁免”的插件。**

本文是这条规则的唯一权威来源。规则本身是强制的，不是建议。

---

## 一、三层标准

### 1.1 应用标准接口（首选）

应用插件通过 `createPlugin` 只声明描述符，不写装配代码：

```js
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'my-plugin',
  implements: [skillProvider({ skill: './skills/my-skill' })],
}, import.meta.url)
```

可用接口：

| 接口 | 用途 |
|---|---|
| `skill-provider@1` | 注册 SKILL.md |
| `tool-provider@1` | 注册工具面（MCP / 工具面注册表） |
| `native-tools@1` | 把一组 DSH 原生工具（`ctx.tools.register`）注册进宿主；与 `tool-provider@1` 不要混用 |
| `runtime-driver@1` | 拉起长驻进程 |
| `http-router@1` | 挂 HTTP 路由 |
| `ui-panel@1` | 挂静态界面 |
| `lifecycle-hook@1` | 安装/启动/停止/升级钩子 |
| `host-event@1` | 订阅宿主事件（如 `webserver/index-inject`） |
| `client-panel@1` | 页面开机全局变量 + 可选静态面板 |
| `own-server@1` | 托管独立 loopback origin（凭据中转/代理） |
| `service-provider@1` | 向宿主 ctx 提供具名服务 |
| `workbench@1` | 工作台复合接口：声明 `id` / `mountPath` / `domain` / `setup`，工具面 / 描述符面 / 自检 / 表面握手 / 活动台账的装配由内核适配器完成 |

（共 12 个标准接口；第 13 种形状是 `raw@1` 逃生舱，见 §1.2。完整清单以
`layers/l0-foundation/capyclaw-foundation/abi/kinds.mjs` 的 `INTERFACE_KINDS` 为准。）

### 1.2 应用 raw 逃生舱（受控例外）

确实需要直接操作宿主 ctx、原生服务或自定义网络的插件，用 `raw@1`：

```js
import { createPlugin, rawPlugin } from '@capyclaw/foundation/abi'
import { apply as rawApply } from './lib/host.mjs'

export const { name, inject, apply } = createPlugin({
  name: 'my-host-coupled-plugin',
  inject: ['serviceBroker'], // 仅 raw 允许额外宿主服务
  implements: [rawPlugin(({ ctx, config }) => rawApply(ctx, config))],
}, import.meta.url)
```

规则：

1. 必须在 `meta/foundation.allowlist.json` 的 `raw` 段登记，带 `reason` 与 `until`；
2. `inject` 只允许 raw 插件声明；普通描述符不得泄漏宿主服务名；
3. raw 仍不得直接 import `@deepseek-ai/*`，宿主适配必须留在 foundation 的 Host 层；
4. raw 不计入标准接口覆盖率，但计入“已归类插件”。

### 1.3 Host 驱动层（基建插件）

`asset-service` / `editor-host` / `service-broker` / `service-host` /
`tool-host` 是 foundation 的驱动实现（5 个）。它们**使用 `defineDriver`**（同一 ABI 的驱动入口），
但**不 inject `os`**，避免出现“驱动等内核、内核等驱动”的启动环：

```js
import { defineDriver } from '@capyclaw/foundation/abi'
import { createServiceHost } from '../src/index.mjs'

export const { name, inject, apply } = defineDriver({
  name: 'service-host',
  service: 'serviceHost',
  apply(ctx, config = {}) {
    return ctx.provide('serviceHost', createServiceHost(config))
  },
})
```

规则：

1. `package.json` 必须声明 `dsh.driver.service`（提供的 ctx 服务名）与 `dsh.apiVersion`；
2. 入口必须调用 `defineDriver({ name, service, apply })`；
3. `service` 必须与入口内 `ctx.provide('<service>', ...)` 一致；
4. 必须在 `meta/foundation.allowlist.json` 的 `drivers` 段登记；
5. 驱动不得 `inject: ['os']`，也不得使用 `raw@1`；`inject` 只放它真正依赖的宿主服务。

---

## 二、禁止事项

| 禁止 | 原因 |
|---|---|
| 不使用 foundation、自己写 `inject` + `apply` 且不登记 raw | 绕过分类，装配逻辑无法统一演进 |
| 自己 `http.createServer()` / `server.listen()` | 端口归内核；确需自有 origin 时走 raw 并登记 |
| 自己 `child_process.spawn()` 拉长驻进程 | 进程生命周期归内核，绕开即丢重启与就绪等待 |
| 普通应用插件声明额外 `inject` | 会把 dsh 服务名泄漏进应用 ABI |
| import `@capyclaw/foundation/lib/*` | 内核内部实现不是 ABI，随时会变 |
| 应用插件 import `@deepseek-ai/*` | 应用只能认识 ABI；认识 dsh 就失去可移植性 |
| 把 foundation 源码副本打进插件产物 | `ctx.os` 是进程级单例；副本会造成状态分裂与版本碎片 |
| 新增 raw 插件但不登记 | 逃生舱必须有成本 |

### 允许的 import 面

```
@capyclaw/foundation/abi   ← 描述符、错误码、版本工具
@capyclaw/foundation/kit   ← 兼容纯函数基建
```

`./lib/*` 不对应用开放。

---

## 三、执行方式

| 闸 | 命令 | 失败条件 |
|---|---|---|
| 基石层准入 | `npm run check:foundation` | 未归类；raw 未登记；raw 到期；driver 元数据/入口/服务声明不符；普通应用访问 ctx；import 内部实现；vendoring；本地路径依赖 |
| 迁移入口测试 | `npm run test:migration` | 标准/raw 入口无法挂载，或丢失原 inject |
| 构建一致性 | `npm run check` 内的 `build --check` | 生成产物与源码漂移 |
| 导出面 | `npm run check:exports` | 导出目标不存在或越界 |
| 生命周期/适配器 | `npm run test:foundation` | 内核、loader、适配器回归 |
| e2e | `npm run test:e2e` | 任一层失败 |

`npm run check` 已包含基石层准入。CI 红即不得合并、不得发布。

**阶段推进**：`scripts/checks/check-foundation-only.mjs` 的 `CURRENT_PHASE` 前移后，
所有 `until` 早于当前阶段的 raw/driver 条目会自动变红，不依赖人记得清理。

---

## 四、当前状态（2026-11，审查整改后）

分类与计数以 `npm run check:foundation` 的**实时输出为准**。扫描范围是本仓
layers + layers/l4-shell + archive/b-suites（app 套件已迁到独立仓 `../capyclaw-app-suites`，不在此统计）；
mirror/official 是 layers 的逐字节镜像，由 `npm run d:check` 校验，不在此重复统计。
整改后的稳定输出（**样例，2026-11 整改当时的历史快照；现状见下方表格与 `npm run check:foundation` 实时输出**）：

```text
42 个插件，标准迁移 27，raw 0，driver 5，豁免 10（阶段 P0），跳过 suite 8
```

| 分类 | 数量 | 成员 |
|---|---:|---|
| 标准接口 | 26 | 11 个套件 skill 包（`createPlugin`+`skillProvider`）+ 已迁 ABI 的独立插件 + 三个桥套件工作台（browser/ppt/canvas，`workbench@1`）+ 三个直连套件宿主（mail/rsp/unkernel，`workbench@1`）+ 网关（gateway，`own-server@1` 多前缀 + `tool-provider@1`）+ 文件中心（file-center，`own-server@1`+`service-provider@1`+`native-tools@1`）+ 顶栏标签宿主（capyclaw-workbench，`own-server@1`+`os.sessions`）（明细以 `npm run check:foundation` 为准） |
| raw 逃生舱 | 0 | 2026-12-03 已清空：capyclaw-file-center 迁 `own-server@1` 多前缀 + `service-provider@1` + `native-tools@1`；capyclaw-workbench 迁 `own-server@1` 前缀 + `os.sessions` 状态端口（publisher 已归档移出；gateway 已于 2026-12-02 迁出；browser/ppt/canvas 与直连 mail/rsp/unkernel 均已迁 `workbench@1`；wall 套件已于 2026-12-11 退役） |
| driver 驱动层 | 5 | asset-service、editor-host、service-broker、service-host、tool-host |
| 登记豁免 | 10 | 见 allowlist 的 grandfathered 段（均带 until + reason；2026-12-10 移除环境管理器 capyclaw 后为 10，含框架 bundle） |

要点：

- **raw@1 已清零**（2026-12-03）：capyclaw-workbench 迁 `own-server@1` 前缀 + `os.sessions` 状态端口
  （4 条 session-tabs 路由 + workStore 标签真源 + workspace/running reconciler 由同一模块级 host 共享，
  宿主服务经状态端口归一化）；capyclaw-file-center 迁 `own-server@1` 多前缀 + `service-provider@1` + `native-tools@1`。
  组合规则见 `docs/plugin-composition-standard.md`。
  browser/ppt/canvas 三个桥套件工作台已于 2026-12-02 迁 `workbench@1`（多面装配由内核适配器完成；wall 套件已于 2026-12-11 退役）；
  同日 mail/rsp/unkernel 三个直连套件也按同一模式迁出（`setup` + suite-kit 宿主包模式，
  描述符面经 `publishDescriptors` 保持原形状，rsp/unkernel 的「工具面就位后」动作走 `afterFaces()`）；
  **gateway 同日迁出 raw**：两条顶层前缀（`/s` 与 `/__gateway__`）由 `own-server@1` 的 `mounts`
  声明、`gateway_*` 工具面走 `tool-provider@1`，不再需要原生 context。
- **workbench 双模并存**：宿主进程内嵌入口（`plugin.mjs`，标准 `workbench@1`）+ relay 独立入口
  （`server/relay.mjs`，独立分发用）。旧文档「relay 已迁 runtime-driver」的说法作废——
  `runtime-driver@1` 当前生产零使用。
- **grandfathered 是登记豁免，不是模糊放行**：每条带 `until`+`reason`，阶段推进到 `until`
  自动变红，目标 P5 前清空；当前允许如实登记（不再要求「必须为空」）。
- raw 逃生舱规则保留（登记/reason/until）；当前 raw 段为空（0 条），`check:foundation` 不再有 raw 豁免。
  `own-server` / `runtime-driver` 的历史样板件（`llm-tempkey` 用 `own-server`，`scrapling` 用
  `service-provider + runtime-driver + client-panel`）也已归档，示例保留在 `archive/official/`；
  suite 的 `services.json` 生产路径不变。

---

## 五、新插件开发流程

```bash
npm run create-plugin -- <name>     # 脚手架直接产出 foundation 形状
npm run test:foundation             # 内核/适配器测试
npm run test:migration              # 入口挂载测试
npm run check                       # 含基石层准入
```

脚手架若产出旧形状，视为脚手架缺陷，按 P1 优先级修。

---

## 六、为什么这条规则必须硬

1. **形状只能定义一次**：15 个 skill 包曾复制同一份 `provider.mjs`（sha256 相同，
   共 1305 行），任何行为修正都要改 15 处。
2. **失败必须发生在加载期**：绕过内核的插件在 `apply` 成功后才暴露问题，
   用户看到的是“装了但没反应”。
3. **能力必须可审计**：`ctx.os.report()` 能回答“这个插件用了什么、提供了什么”，
   前提是插件真的经过内核或被显式登记为 raw。
4. **回收必须可控**：端口与进程只有内核持有，卸载才不会泄漏。

规则的代价是：foundation 的发布就是全仓的发布。这个代价由
[docs/FOUNDATION.md](FOUNDATION.md) 第十节的版本与回归策略承担。
