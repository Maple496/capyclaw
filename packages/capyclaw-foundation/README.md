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

- 包清单当前为 `0.1.4`；本轮生命周期/契约加固仅在本地源码与 tarball 验证，未发布。
  清单版本相同不代表 npm 内容相同，不能用已发布包替代本地源码验收。后续发布前须 bump。
- 分层：应用插件 → ABI → 内核 → Host 适配器 → 本地 Node.js agent 运行时。
  dsh 服务访问位于 Host 适配层；memory 只是参考实现，不证明第二个真实 agent 兼容。
  HTTP/资源/进程仍有本地 Node 协议约束，详见 `docs/HOST-ADAPTER.md`。
- ABI v1，六个标准接口 + `host-event@1` + `client-panel@1` + `service-provider@1` +
  `own-server@1` + 可执行 `raw@1`；基建插件使用 `defineDriver` 驱动入口。
- 能力表按 `ctx` 实际服务探测（见 `lib/kernel.mjs` 的 `detectCapabilities`），不做空头承诺。
- 当前仓库：27 个插件走标准接口，`raw@1` 当前为空，6 个基建插件走
  `defineDriver` 驱动层；`foundation.allowlist.json` 的模糊豁免为 0。
  详见 `docs/POLICY.md` 与 `docs/spec/plugin-abi.md`。

设计规范见 `docs/spec/plugin-abi.md`，强制规则见 `docs/POLICY.md`。
