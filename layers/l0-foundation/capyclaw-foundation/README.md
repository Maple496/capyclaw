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

## 八个入口

| 入口 | 内容 | 谁用 |
|---|---|---|
| `.` | Cordis 插件，产出 `ctx.os` | dsh profile |
| `./abi` | 描述符构建器、加载器、错误码、版本工具 | 应用插件 |
| `./kit` | plugin-kit 兼容导出，包含 Node/dsh 耦合，非纯函数库 | 兼容调用方 |
| `./runtime` | `createKernel` 等宿主 API | dsh 之外的宿主（独立技能服务、测试夹具） |
| `./service` | `getService(ctx, name)`：跨 Cordis 隔离分支解析服务 | 所有插件（唯一解析器） |
| `./files` | `materializeRef` / `materializeRefs`：`@file/<id>` → 本机路径 | 所有要把引用换成本机路径的消费者（唯一适配器） |
| `./workbench` | `lib/workbench/faces.mjs`：`ctx.os.workbench` 工作台端口的唯一实现（`attachCapabilityFace` / `attachHostProbe` / `attachSurfaceFace` 等） | 套件工作台宿主 |
| `./workbench/surface` | `lib/workbench/surface.mjs`：`attachSurface(app, { suite, embedPath, standalone })`，给 service-host app 挂表面握手三条路由 | 内核表面装配；业务 app 不直接自挂（见下「表面路由」） |

## 表面路由

工作台表面握手固定有三条路由，由内核统一挂载（`ctx.os.workbench.attachSurfaceFace` → `./workbench/surface` 的 `attachSurface`），业务 app 不自挂：

| 路由（`<mount>` = 工作台挂载前缀） | 内容 |
|---|---|
| `GET <mount>/embed.js` | 嵌入握手客户端，字节唯一真源 `foundation/client/embed.js` |
| `GET <mount>/visibility.js` | 表面可见性订阅器，字节唯一真源 `foundation/client/visibility.js`，加载后暴露 `window.CapyclawVisibility` |
| `GET <mount>/api/surface` | 呈现面自描述：`suite` / `standalone` / `embeddable` / `embedPath` / `protocolVersion` / `surfaceLifecycleVersion` |

`attachSurface` 在应用 setup 之后注册，应用自带的同名静态文件先注册先命中、不被覆盖。

## 协同通道（唯一通道）

跨插件协同只有三条腿，且三条都归基础设施管——应用只消费，不自己实现：

| 腿 | 基础设施提供 | 应用怎么用 |
|---|---|---|
| 能力探测 | `os.caps`：`detectDshCapabilities` 按 ctx 里实际的服务宣告 | `os.caps.has('os.files')` 判断能否直接吃 `@file/<id>` |
| 产物交接 | `os.files`（file-center）：字节只以 `@file/<id>` 引用传递 | 交 `@file/<id>`，不交路径、不自建落盘目录 |
| 引用换路径 | `materializeRef` / `materializeRefs`（`@capyclaw/foundation/files`） | 下游只吃本机路径时调它，不自己 `startsWith('@file/')` 再物化 |
| 服务解析 | `getService`（`@capyclaw/foundation/service`） | 直接 import，不再写 `ctx.reflect.get ?? ctx[name]` |

三条硬规矩：

1. **解析只有一份。** 自行复制的 `ctx.reflect.get ?? ctx[name]` 不认识隔离分支：服务在别的隔离层
   `provide` 时两路皆空，于是出现「服务明明活着、消费者却报缺席」（mail 的 `fileCenter:false` 即此症）。
   `test/single-channel.test.mjs` 会扫全仓，长出第二份实现即失败。
2. **字节只走 `@file/<id>`。** file-center 缺席时消费者降级为「只接受本机路径」，不得自己另立目录标准；
   「能不能交接」由 `os.files` 是否 advertise 表达，不靠试错探测。
3. **能力只由基础设施宣告。** 应用用 `os.caps.has(...)` 判断降级；在套件里硬编码宿主服务名或自行
   advertise 能力，都算越界——那是 Host 适配器（`lib/host/dsh.mjs`）的职责。
4. **引用换路径只有一份。** 下游（SMTP 客户端、编辑器导入、上传控件）大多只认本机路径，于是
   每个套件都会顺手写一句「看到 `@file/` 就物化一下」。2026-11-27 普查时这份逻辑在 mail 与 unkernel
   里已经各写了一遍，并且立刻漂移：一个只认 `@file/`、另一个还认 `@asset/`；一个报 `bad_input`、
   另一个报 `file_center_missing`。现在命中只做两件事：调 `./files` 的适配器，再把自己的错误码
   翻译回去（各套件对外错误词汇本来就不统一，那部分仍归各自拥有）。`scripts/checks/check-duplicate-helpers.mjs`
   的 `ref-to-path` 规则盯着第四次复制。

## 状态

- 包清单当前为 `0.1.29`；0.1.6 修的是「关掉插件再启用撞 E_DUP_PLUGIN」（disposer 未登记 + 失败
  记录占名），详见下面的「生命周期」。
- 分层：应用插件 → ABI → 内核 → Host 适配器 → 本地 Node.js agent 运行时。
  dsh 服务访问位于 Host 适配层；memory 只是参考实现，不证明第二个真实 agent 兼容。
  HTTP/资源/进程仍有本地 Node 协议约束，详见 `docs/HOST-ADAPTER.md`。
- ABI v1，标准接口：`skill-provider@1` / `tool-provider@1` / `native-tools@1` / `http-router@1` /
  `ui-panel@1` / `lifecycle-hook@1` / `host-event@1` / `client-panel@1` / `service-provider@1` /
  `own-server@1` / `workbench@1` + 可执行 `raw@1`；基建插件使用 `defineDriver` 驱动入口。
- 能力表按 `ctx` 实际服务探测（见 `lib/kernel.mjs` 的 `detectCapabilities`），不做空头承诺。
- 可选状态端口 `os.sessions`（0.1.28）：把 dsh 的 `sessionQuery`/`sessions`、`agents`、`workspaceRegistry`
  归一化成会话列表 / 运行判活 / 工作区与归属补登记，供顶栏标签真源这类宿主形态插件消费；
  宿主没接对应服务就不宣告能力（应用用 `requires` 门控），不泄漏 `sessionController`/`settings`。
  另有可选读口 `sessionTitles(ids)`：按点名 id 读 `sessionTitle` / 持久化 `title` 投影，供顶栏首屏直接显示标题。
- 原生工具接口 `native-tools@1`（0.1.29）：把 DSH 的 `ctx.tools.register` 工具（file_center 的
  `file_*` 这类进程内工具）声明成标准接口，宿主能力 `os.native-tools`；与面向 MCP 工具面的
  `tool-provider@1` 是两件事，不要混用。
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
