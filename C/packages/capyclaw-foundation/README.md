# @capyclaw/foundation

dsh 插件基石层：接口 ABI、插件加载器与内核服务 `ctx.os`。

应用插件不再写 `inject` / `apply` / provider 装配，只声明「我实现了哪个接口」：

```js
import { createPlugin, skillProvider } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'canvas',
  requires: ['canvas.runtime@^1'],
  implements: [skillProvider({ skill: './skills/canvas' })],
}, import.meta.url)
```

## 四个入口

| 入口 | 内容 | 谁用 |
|---|---|---|
| `.` | Cordis 插件，产出 `ctx.os` | dsh profile |
| `./abi` | 描述符构建器、加载器、错误码、版本工具 | 应用插件 |
| `./kit` | plugin-kit 兼容导出，包含 Node/dsh 耦合，非纯函数库 | 兼容调用方 |
| `./runtime` | `createKernel` 等宿主 API | dsh 之外的宿主（独立技能服务、测试夹具） |

## 状态

- 包清单当前为 `0.1.6`；0.1.6 修的是「关掉插件再启用撞 E_DUP_PLUGIN」（disposer 未登记 + 失败
  记录占名），详见下面的「生命周期」。
- 分层：应用插件 → ABI → 内核 → Host 适配器 → 本地 Node.js agent 运行时。
  dsh 服务访问位于 Host 适配层；memory 只是参考实现，不证明第二个真实 agent 兼容。
  HTTP/资源/进程仍有本地 Node 协议约束，详见 `docs/HOST-ADAPTER.md`。
- ABI v1，六个标准接口 + `host-event@1` + `client-panel@1` + `service-provider@1` +
  `own-server@1` + 可执行 `raw@1`；基建插件使用 `defineDriver` 驱动入口。
- 能力表按 `ctx` 实际服务探测（见 `lib/kernel.mjs` 的 `detectCapabilities`），不做空头承诺。
- 当前仓库：27 个插件走标准接口，`raw@1` 当前为空，6 个基建插件走
  `defineDriver` 驱动层；`meta/foundation.allowlist.json` 的模糊豁免为 0。
  详见 `docs/POLICY.md` 与 `docs/spec/plugin-abi.md`。

设计规范见 `docs/spec/plugin-abi.md`，强制规则见 `docs/POLICY.md`。

## 生命周期（0.1.6 起）

`createPlugin().apply` 会把 `os.mount()` 的 disposer 通过 `ctx.effect(() => () => dispose())`
登记到本次激活的 ctx 上——**不能只靠 apply 的返回值**：Cordis 只认 `ctx.effect` 回调返回的
disposer，返回值不可靠。漏登记时，关掉插件后内核里的记录不会摘除，再次启用就会撞
`E_DUP_PLUGIN: 插件 xxx 已挂载`。

加载器侧另有两条兜底：`mount()` 遇到 `disposed` / `failed` 的旧记录会先摘掉并尽力回收；
`start` 失败清理完成后立即让出插件名。两者共同保证「关掉 → 再启用」可重复无数次。

