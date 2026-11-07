# Host v1：宿主适配契约

目标是把应用插件与 agent 宿主隔离：应用实现 foundation ABI，foundation 适配 dsh。
这是受测试约束的兼容性目标，不是“通过内存测试即可保证所有宿主正常工作”的承诺。

## 支持范围

当前支持**本地 Node.js 宿主**。应用描述符是包含函数的 JavaScript 模块，并非可远程传输的 JSON。
资源路径、HTTP handler 的 Node request/response、进程命令仍有 Node/本地服务语义。
浏览器、非 Node、远程宿主尚未认证，接入时需新增适配或演进 ABI，不能声称零成本兼容。

```
应用描述符 → ABI / loader → foundation adapters → Host v1 → dsh 服务
```

`createPlugin()` 保留 Cordis 兼容的 name/inject/apply 导出；其他宿主可通过 runtime 入口创建
kernel 并挂载 `definePlugin()` 结果。未来的宿主中立包入口仍需单独规范，现有应用未被迁移至新形状。

## 可执行的 Host 契约

宿主使用 `createKernel(null, config, { host })`；dsh 使用默认 `createDshHost(ctx)`。
`@capyclaw/foundation/runtime` 导出 `assertHostContract`、`createDshHost`、`createMemoryHost`。

```js
{
  kind: 'dsh', version: '1.0.0',
  capabilities: () => ({ 'os.skills': '1.0.0' }),
  log: () => loggerOrNull,
  skills: () => ({ registerProvider(factory) { return dispose } }),
  tools: () => ({ register(registry, options) { return dispose } }),
  http: () => ({ createApp(options) {}, createSharedHost(options) {} }),
  proc: () => ({ start(serviceSpec, options) {}, stop(id) {} }),
  ui: () => ({ createEditorHost(options) {} }),
  plugins: () => ({ listBundles() {}, listPlugins() {}, setBundleEnabled(name, enabled) {}, setPluginEnabled(entryId, enabled) {} }),
  assets: () => ({ put(value, contentType) {}, get(id) {} }),
}
```

所有 accessor 同步、无资源副作用；不支持的服务返回 null/undefined。
构造内核及读取新能力快照时都执行 Host 校验：版本必须是完整的 `1.x.y`，
声明能力必须对应完整方法集合。UI 需要 HTTP；proc 必须同时有 start/stop；
plugins 需要 listBundles/listPlugins/setBundleEnabled/setPluginEnabled；
assets 需要 put/get；dsh 的 tools 必须同时具备 toolHost.registerWithDsh 和原生 tools.register。

宿主能力可晚到，下一次 mount 重新查询。能力在运行期间消失会体现在报告中，
但当前不实现自动卸载依赖者；这是显式边界。

## 行为契约

| 操作 | 契约 |
|---|---|
| 技能 | registerProvider 接受工厂，provider.list/get 能读取正文；反注册移除该提供者 |
| 工具 | register 接受 TOOLS/TOOL_IMPL 注册表，namespace 行为一致；反注册后不可再调用 |
| HTTP | child.dispatch 在挂载边界剥离前缀一次；子路由使用相对路径 |
| UI | editor child basePath 为空，外部 mount 前缀由共享宿主管理 |
| 进程 | start 返回就绪结果；stop 可返回 Promise，结束时子进程已回收 |
| 插件控制面 | listBundles/listPlugins 返回宿主实际状态；setBundleEnabled/setPluginEnabled 的 application 字段原样透传 |
| 资产 | put 返回 `{ id, url }`；get 返回 `{ data, contentType }` 或宿主等价结构 |
| 清理 | disposer 可同步或异步；幂等，逆序等待，错误可观测；不是“调用 stop 就算退出” |

工具 registry、service-app 和 broker spec 仍复用现有 CapyClaw 协议，不等同于任意 agent 的原生 API。
dsh 适配器负责把原生工具服务解析后交给 tool-host，不能让内部再次读取未 inject 的 Cordis ctx。

## 一致性测试矩阵

共享测试在 `test/helpers/host-behavior.mjs`，接受 Host 工厂和探测辅助方法。
`test/host-conformance.test.mjs` 对两种实现执行同一批描述符：

- memory Host：参考实现，只证明登记/调用/生命周期语义，不模拟真实网络与进程。
- dsh 适配组合：真实 service-host / tool-host / editor-host 源码、进程内原生工具注册表、
  受控 broker fixture 和真实子进程；验证真实 HTTP/UI 请求、工具执行、技能 get、异步退出。

组合测试不是完整 dsh。`test/network-lifecycle.test.mjs` 另覆盖监听失败、监听与关闭竞态、
静态嵌套文件、404、端口释放、纯 skill 不启动 HTTP 等行为。

完整 dsh 还须独立验证真实 Cordis 组合、注入与激活；只 import 包并检查 apply/name 不能称作激活。
真实宿主测试应对实际工具调用、HTTP 内容和资源回收断言，不以模型口头宣称成功代替。

## 版本和能力治理

- ABI v1 不改标准插件的既有入口与字段；新行为结果使用增量 API。
- `handle.ready` 仅表示启动阶段已结算；`result()` 返回成功/失败，`waitUntilReady()` 才是成功屏障。
- Host v1 校验结构和版本；破坏性协议变更须新 Host/ABI 主版本，不悄悄改变现有语义。
- os.* 是内核保留命名空间。应用不能声明覆盖；同名应用能力允许同精确版本多个提供者，
  不同版本冲突拒绝挂载；卸载只删除自己的登记。
- 未启动成功的插件不发布能力。跨插件需求的缺失与版本不兼容在 unresolved 区分报告，
  发行组合期仍由 suite-kit 做硬校验。

## kit 兼容面

`foundation/kit` 当前重导出 plugin-kit，其中存在 Node HTTP/文件系统与 DSH_RUNTIME_* 相关实现。
这是旧兼容面，**不是宿主中立纯函数库**，不可把“只 import ABI+kit”当作可移植性证明。
新应用优先依赖 ABI；使用 kit 需评估平台耦合。此次不删除旧导出以免破坏调用方。

## 接入另一个 agent 的认证流程

1. 实现 Host v1，在创建 kernel 时通过 assertHostContract。
2. 复用共享行为测试，不允许只检查资源登记次数。
3. 在该真实 agent 运行时验证工具调用、UI/HTTP、进程和卸载。
4. 记录宿主、Node、ABI 和依赖版本以及未覆盖能力；未提供能力须明确失败。
5. 应用描述符不改动才可宣称对应能力兼容；memory Host 不是第二个真实 agent 的证明。

本轮只做本地代码与 tarball 验证，不自动发布 npm，不改现有 desktop/web profile，不提交 Git。
