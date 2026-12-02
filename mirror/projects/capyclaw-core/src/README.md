# @capyclaw/core

CapyClaw 公共基建的**唯一声明点**。它几乎不含逻辑，价值在 `cordis.patch.yml`：

```yaml
- insert:
    - id: capyclaw-foundation   # 提供 ctx.os（内核）
    - id: tool-host             # 提供 toolHost
    - id: service-host          # 提供 serviceHost
    - id: asset-service         # 提供 assets
    - id: service-broker        # 提供 serviceBroker / skills（discover: suites）
    - id: editor-host           # 提供 editorHost
    - id: capyclaw-core         # 本包自己（诊断用）
```

## 为什么要有这个包

这些行都是**服务提供者**（`ctx.provide`），Loader 按 id 只挂一个实例。问题不在运行期，而在管理期：

`@deepseek-ai/dsh-plugin-manager` 的 `removeBundle(name)` 会先停用该 bundle 并重载，然后检查它声明过的行里有没有**仍以活动 fiber 挂着**的——有就抛 `bundle-in-use` 拒绝卸载。于是只要两个 bundle 声明了同一行，卸载任一方都会失败；而且失败前它已经被 `selectBundle` 从 `dsh.profile.bundles` 里删掉了（`change()` 不回滚），实际效果是「报错 + 被静默停用」。

以前每个插件都在自己的 patch 里复制 foundation / tool-host 等公共行，所以：

- 6 个包声明 `capyclaw-foundation`，5 个声明 `service-host`……卸载任何一个都互相挡；
- 想卸 browser-suite，得先停用 publisher、skin-clean 等一长串。

收敛成 core 唯一声明后，公共行只有一个 owner，feature 包只声明自己那一行，**卸载 feature 不再触发校验**。

## 依赖关系

```
@capyclaw/core  →  foundation / tool-host / service-host / asset-service / service-broker / editor-host
       ↑
skin-clean · skin-aurora · publisher · scrapling · windows-control ·
browser-suite · canvas-suite · ppt-suite · *-workbench · ddr0-client · launch-engine ·
plugin-sync · port-sidebar · launchpad
```

依赖方**不再声明**公共行。代价是：单独装一个 feature 而不装 core，会在 `createPlugin()` 处明确报错
`ctx.os 不可用：请先安装并启用 @capyclaw/foundation`——这是有意的显式失败，而不是静默降级。

## 运行时

`index.js` 提供 `capyclawCore` 服务，用于诊断：

```js
ctx.capyclawCore.rows()    // [{ id, service, mounted }]
ctx.capyclawCore.missing() // 没挂上的行 id
```

若有行没挂上（patch 被手改、或某个 provider 加载失败），apply 时会打一条 warn。

## 开发

```bash
cd mirror/projects/capyclaw-core
npm run build     # 生成 mirror/official/capyclaw-core
npm test          # 校验清单 / patch / 运行时服务
npm run check     # 防漂移 + 测试
```
