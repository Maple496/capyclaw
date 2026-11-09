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
| `tool-provider@1` | 注册工具面 |
| `runtime-driver@1` | 拉起长驻进程 |
| `http-router@1` | 挂 HTTP 路由 |
| `ui-panel@1` | 挂静态界面 |
| `lifecycle-hook@1` | 安装/启动/停止/升级钩子 |
| `host-event@1` | 订阅宿主事件（如 `webserver/index-inject`） |
| `client-panel@1` | 页面开机全局变量 + 可选静态面板 |
| `own-server@1` | 托管独立 loopback origin（凭据中转/代理） |
| `service-provider@1` | 向宿主 ctx 提供具名服务 |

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

`asset-service` / `editor-host` / `service-broker` / `service-host` / `state-service` /
`tool-host` 是 foundation 的驱动实现。它们**使用 `defineDriver`**（同一 ABI 的驱动入口），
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

## 四、当前状态（2026-11）

`npm run check:foundation` 的稳定输出：

```text
33 个插件，标准迁移 27，raw 0，driver 6，豁免 0（阶段 P0），跳过 suite 4
```

| 分类 | 数量 | 插件 |
|---|---:|---|
| 标准接口 | 27 | 15 个 bridge skill + publisher + ddr0-client + port-sidebar + launchpad + launch-engine + plugin-sync + scrapling + llm-tempkey + 3 个 workbench + windows-control |
| raw 逃生舱 | 0 | 当前没有插件需要 raw；能力保留给未来受控例外 |
| driver 驱动层 | 6 | asset-service、editor-host、service-broker、service-host、state-service、tool-host |
| 模糊豁免 | 0 | `grandfathered` 必须保持为空 |

raw 逃生舱本身保留（登记、reason、until 规则不变），但当前清单为空。
`workbench` 的 relay 入口已迁到 `runtime-driver`，`llm-tempkey` 用 `own-server`，
`scrapling` 用 `service-provider + runtime-driver + client-panel`；suite 的
`services.json` 生产路径保持不变。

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
