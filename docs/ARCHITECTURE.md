# 架构：dsh 插件工程

本仓库是**插件工程**，职责收敛为一条流水线：
**构建 dsh 插件 → 生成打包产物（`artifacts/{dist,publish,publish-c}` 的 zip + 仓根 `index.json` + registry）**。
npm 发布不在仓内：由 dsh 内的 `@capyclaw/version-sync` 插件（源在独立仓
`capyclaw-plugins/capyclaw-version-sync`）执行；旧的 `@capyclaw/publisher` 已退役，
源码归档在 `archive/official/capyclaw-publisher/`。
它不包含 dsh 本体，不修改 dsh 源码，不做运行时编排与部署，也不承担测试职责。

> **布局注意**：2026-12-02 起源码按**运行时层级**（`layers/l0-foundation` … `layers/l4-shell`）
> 组织，构建工具在 `tooling/`，基础组件成品在 `mirror/`，分发产物在 `artifacts/`——详见
> [repo-layout.md](repo-layout.md)。本文与旧文档里的「A 段 / B 段 / C 段 / D 段」是**构建阶段**
> 术语（业务 → 生成包壳 → 拼装 → 二次打包），与目录无关。

---

## 一、与 dsh 的边界

```
        ┌──────────────────────────────────────────────┐
        │  本仓库（插件工程）                            │
        │                                              │
        │  layers/l0..l4/     五层源码（基石→驱动→库→套件→外壳） │
        │  tooling/build/     唯一构建与拼装实现                 │
        │  tooling/tools/     打包 / 校验 / 生成工具链           │
        │  mirror/            基础组件成品（六组件 + core）      │
        │  scripts/           流水线编排与闸                     │
        └───────────────┬──────────────────────────────┘
                        │ 产出：zip 产物 / registry 清单
                        ▼
        ┌──────────────────────────────────────────────┐
        │  dsh 运行时（npm 依赖 @deepseek-ai/dsh）       │
        │  Cordis 插件树 + profile + 服务               │
        │  （@capyclaw/version-sync 在这里发布 npm 包）     │
        └──────────────────────────────────────────────┘
```

**扩展方式只有三种官方途径**，都不碰 dsh 源码：

| 途径 | 文件 | 作用 |
|---|---|---|
| bundle | `package.json` 的 `dsh.bundle.patch` → `cordis.patch.yml` | 把一个插件行插入 Cordis 配置树 |
| suite | `dsh-suite.json` + `dsh.suite` | 把多个插件与 patch 行打成一个可校验组件 |
| domain | `dsh-domain.json` | 选择若干 suite 组合成领域描述（仅校验/解析） |

---

## 二、目录职责

一个项目一个文件夹，基建单独一个文件夹：

| 目录 | 职责 |
|---|---|
| `layers/l3-suites/` | 产品套件（11 个目录）：四桥 `ppt/` `canvas/` `browser/` `wall/`（走统一流水线）+ `capyclaw/`（文件中心与标签宿主）+ 手写工作台 `mail/` `rsp/` `unkernel/` + 示例 `demo/` + 被控端代理 `rsp-agent-win/` + `ink/`（本地占位，gitignored，不入库）。桥式套件内部固定 `src/`（手写）· `build/`（本项目构建期代码）· `artifacts/`（纯生成物；因 check 闸先于构建运行而随库入库，diff 以 linguist-generated 折叠）· `assets/` |
| `tooling/build/` | 构建期基建：四桥共用流水线 `bridge-build.mjs`、桥项目清单 `bridges.mjs`、基建供应表 `supply.manifest.json`、快照同步 `sync-shared.mjs`、共享 lint；app 轨道：`apps.mjs`（扫各 app 的 `capyclaw.app.json` 汇成注册表 `APPS`，发现 / 校验 / 派生）、`lib/app-shape.mjs`（App 形状读取器：清单占用、表面入口用的标准接口、`workbench({...})` 字面量核对，闸与脚手架共用的唯一口径）、`app-scaffold.mjs`（direct app 脚手架，一步生成接入即合规的 `workbench@1` 骨架）、`check-app-standard.mjs`（App 标准闸 R1–R10，唯一实现）、`lib/workbench-probe.mjs`（把真实插件入口挂进测试内核的探针，逐面结果 routes / native / routing / http / mcp / descriptors / release）、`check-workbench-conformance.mjs`（工作台七面一致性闸，`npm run check:conformance`） |
| `layers/` | 运行时基建（13 包）：五服务驱动（foundation / tool-host / service-host / asset-service / service-broker / editor-host）+ gateway / portal / window-kit + 构建库 plugin-kit / suite-kit / host-shell / document-workbench |
| `layers/l4-shell/` | 独立插件本体（10 个在册：环境自举 `capyclaw`、GUI 底座 `caption-map` / `chat-slot` / `portal-hud` / `portal-hud-host` / `skin-clean`、标签 `session-keeper` / `session-tabs`、准基建 `plugin-drop` / `delegation-channel`；退役件源码在 `archive/official/`） |
| `archive/b-suites/` | 私有组合入口（当前无在册套件；`launch-engine-suite` / `works-suite` 已随产品线归档到 `archive/b-suites/archive/`） |
| `tooling/tools/` | plugin-generator（脚手架）、plugin-validator（校验）、plugin-release（打包/发布闸）、desktop-icon |
| `mirror/` | 公共基础组件分发镜像：六服务提供者 + `@capyclaw/core` 聚合包，从 `layers` 逐字节同步（`d:sync` / `d:check`）；对外唯一声明者是 core |
| `scripts/` | 仓库运维入口：build-all、validate-all、bump、release、gen-registry、e2e |
| `docs/` | 工程文档（guides / reference / reports） |

**约束**：项目目录里不放基建；基建目录里不放某个项目的代码。项目的 `tooling/build/` 只声明差异，
流水线实现只有 `tooling/build/bridge-build.mjs` 一份。

## 三、依赖方向

```
layers/l3-suites/<id>/  ──────────► tooling/build/（流水线）
      │                        │
      └──────────► layers/（基建）
                       ▲
tooling/tools/ ────────────────┘  └──────► layers/l3-suites/（发现插件、打包、校验）
scripts/ ──────────────► layers/ + tooling/tools/ + tooling/build/
```

**约束**：

1. `layers/` 不得依赖 `layers/l3-suites/` 或 `B/`。
2. `@capyclaw/suite-kit` 与 `@capyclaw/plugin-kit` 保持同级落位（相对路径互相引用）。
3. `tooling/tools/capyclaw-plugin-release` 以相对路径直连 `layers/l2-libraries/capyclaw-suite-kit/src/{manifest,domain}.mjs`。
4. 四桥（ppt/canvas/browser/wall）的 `layers/l3-suites/<id>/build/build-plugin.mjs` 都只声明差异配置，
   并调用 `tooling/build/bridge-build.mjs` 的 `runBridgeBuild`；桥项目不能脱离仓库独立构建。
   新套件不经 runBridgeBuild——两条接入轨道并存（现状补记 2026-12-09，以源码为准）：
   `rsp` 是「app 声明 + `workbench({...})` 入口 + suite-kit `setupSuiteWorkbenchHost`」
   （`layers/l3-suites/rsp/workbench/plugin.mjs` 只声明 `workbench@1` 描述符，
   `workbench/lib/host.mjs` 的 `setup` 调 `@capyclaw/suite-kit/host`，面装配不在 app 里）；
   `capyclaw` 仍是手写宿主，但走标准接口 `own-server@1` 的 `mounts`
   （`layers/l3-suites/capyclaw/workbench/plugin.mjs` + `lib/host.mjs`，不经 suite-kit 宿主胶水）。
5. 应用插件从 `@capyclaw/foundation/abi` 用 `createPlugin`；基建驱动也用同一 ABI 的
   `defineDriver`，但不得 `inject: ['os']`——驱动提供 `ctx.os` 依赖的服务，启动顺序不能倒挂。

## 四、统一构建链路

四桥（PPT / Canvas / Browser / Wall）共用唯一流水线 `tooling/build/bridge-build.mjs` 的
`runBridgeBuild()`；各自的 `layers/l3-suites/<id>/build/build-plugin.mjs` 只声明技能包、MCP 源拷贝、
基建供应子集、包外壳、编辑器选项与 sanity 清单（端口不在其中：embedded 形态挂宿主路由，
独立开发态由 OS 分配）。根 `npm run build` / `npm run check` 并行调度四桥，
单项目仍可独立运行。新套件（capyclaw/rsp）不经此流水线（形态见第三节约束 4）。

### 四段契约（A → B → C → D）

```text
A 业务代码（唯一手写处）
   layers/l3-suites/<id>/src/**            业务实现：工具/能力/core/skills/UI + 业务钩子（relay 的业务装配）
   layers/l3-suites/<id>/build/build-plugin.mjs   声明：端口、包外壳、套件、skill 表
   layers/l3-suites/<id>/README*.md、LICENSE.agpl、THIRD_PARTY_NOTICES.md   静态资产
        │  B 提供框架：包外壳（package.json / plugin.mjs / cordis.patch.yml）+ 运行时骨架
        │  （server/workbench-framework.mjs：注入 packageDir 的薄壳，import 自 @capyclaw/suite-kit/workbench，实现住 suite-kit；源码树里没有这个文件）
        ▼
B 打包（产物零手写，白名单闸强制）
   layers/l3-suites/<id>/artifacts/plugin/<pkg>/   10 / 6 / 5 个包的完整源码树
        │  每个外壳文件都由 render* 函数生成；版本来自 contract.mjs / suiteVersion
        ▼
C 拼装（tooling/build/assemble-app.mjs，唯一实现）
   artifacts/suites/<bridge>/package/           自包含 suite 包：成员与依赖进包内 node_modules，
                                           dsh-suite.json 的 path 改写为 ./node_modules/<包名>
        │  services.json 的 ${PACKAGE_DIR}/node_modules/... 因此真实可解析
        ▼
D 二次打包（tooling/tools/capyclaw-plugin-release）
   artifacts/{dist,publish,publish-c}/<name>-<version>.zip         每个 zip 解压后都能独立校验 / 加载 / 起服务；
                                           A 套件（成员已内嵌）/ B 独立插件 / C 供拼装的组件
```

### A 段只写业务：B 提供框架

`@capyclaw/suite-kit/src/workbench.mjs`（`@capyclaw/suite-kit/workbench`）是运行时框架的
**唯一实现**。每个产物包里的 `server/workbench-framework.mjs`（`artifacts/` 下，如
`artifacts/plugin/<workbench>/server/workbench-framework.mjs`，源码树里没有）是构建
（`tooling/build/bridge-build.mjs`）生成的薄壳：它用 `import.meta.url` 算出自己所在包根并注入
`packageDir`，其余全部转出。「工作台面」的装配（工具 / 描述符 / 自检 / 表面握手 / 台账 / 释放）
已下沉内核：唯一实现在 `layers/l0-foundation/capyclaw-foundation/lib/workbench/faces.mjs`
（导出名 `@capyclaw/foundation/workbench`），suite-kit 不再持有一份。

> 2026-11-30 之前这里写的是「构建时拷进每个包」——那份 339 行实现确实被原样拷成 8 份
> 副本，改一处要同步 8 处。现在实现只有一份，薄壳只表达「我是哪个包」。

框架负责所有基础设施：服务宿主选择与降级、端口复用、
单实例锁、优雅关闭、请求超时、MCP Streamable HTTP 装配、/assets 兜底、`bridge.json`
发现文件、独立运行入口（`node server/relay.mjs --port --dir`）。

**双模并存**：workbench 有两种承载形态，共享同一 `createWorkbench({...})` 业务内核——

- **embedded（DSH profile 默认）**：`server/embedded-host.mjs` 作为宿主进程内插件，入口
  `plugin.mjs` 以标准插件声明 `workbench@1`（browser/ppt/canvas/wall 四个桥套件工作台，
  2026-12-02 起；同日 mail、rsp、unkernel 三个直连套件也迁入；capyclaw 一个直连套件
  因自举约束按 `grandfathered` 登记在 `meta/foundation.allowlist.json`——它必须在当前
  profile 的 `@capyclaw/core`/foundation 缺席或损坏时仍能激活，只能 inject 宿主 `tools`；
  迁 `raw@1` 需要 foundation 先加载，迁标准插件会强制 `inject: ['os']`，两者都会让自举工具
  依赖它要修的内核，破坏“坏环境自我修复”），`inject: ['os']` 后拿内核门面——挂 `/capyclaw/<ns>`
  路由、工具经 `registerWithDsh` 注册进 `ctx.tools`，无独立端口、无 relay 子进程。
- **standalone（独立开发态）**：`node server/relay.mjs --port --dir` 起独立进程，由
  产物里的 `server/workbench-framework.mjs` 薄壳（转出 suite-kit 实现）提供端口复用 / 单实例锁 / MCP 装配；`src/server/relay.mjs` 保留业务装配钩子。

**宿主「面」装配也只有一个实现（2026-12-02 起）**：embedded 形态下每个工作台都要装配
同一组面——工具面（`registerWithDsh` 规范路径 + 老宿主 `modeGate` 降级）、能力描述符面、
`__host__` 自检端点、表面握手（`/embed.js` + `/visibility.js` + `/api/surface`）、活动台账、释放栈。
这六件事收敛在内核端口 `ctx.os.workbench`，唯一实现是
`layers/l0-foundation/capyclaw-foundation/lib/workbench/faces.mjs`（应用只依赖 ABI，不 import L2 库）。
`workbench@1` 复合接口（`foundation/lib/adapters/workbench.mjs`）直接调用该端口完成装配，
所以桥套件与 browser 的 `server/embedded-host.mjs` 都只写业务启动、不再出现面装配循环：

- 四个桥套件（ppt / canvas / browser / wall）的 `server/embedded-host.mjs` 都由
  `tooling/build/bridge-build.mjs` 生成，只导出 `setup` / `activate`，面装配由 `workbench@1`
  适配器完成。模板有两种宿主形态（`build-plugin.mjs` 的 `host.layout`）：`'document'`
  （缺省；ppt / canvas，装配文档内核）与 `'service'`（browser / wall：只起 relay 并交回工具面，
  wall 用 `hasTools: false` 生成空注册表）。browser / wall 原先手写的
  `src/server/embedded-host.mjs`、`src/server/activate-log.mjs` 已删除——配了 `host` 还留手写
  宿主会在构建期报错；诊断日志截断统一用 `trimLogTail`（整行截，不留半行）。
  模板只剩 `workbench@1` 一种形态（2026-12-09：raw@1 宿主模板已删除），
  `build-plugin.mjs` 必须写 `workbenchAbi: 'workbench'`，缺失或其它值在写盘前报错；
- 工具语义表不在模板里：各套件 `build/tool-semantics.mjs` 导出，经 `host.toolSemantics`
  交给模板，形状不合法构建期报错（详见 `docs/APP-STANDARD.md` §5.3）；
- 入口模板没有 raw 回退：`renderWorkbenchEntry` 只在 `isWorkbenchAbi(cfg.workbenchAbi)` 为真时
  渲染 `createPlugin + workbench({...})`，而 `runBridgeBuild` 在任何写盘之前先跑
  `assertWorkbenchAbi`，缺失或其它值直接抛错（函数体里残留的 raw@1 模板字符串因此走不到）；
  内核缺席（standalone / 单测）时 `workbench@1` 适配器报 `os.workbench` 能力缺失，
  standalone 直接走 `server/relay.mjs`；
- 业务差异只留在数据（工具注册表、描述符语义、标题、台账 id），不再有第二份装配循环。

> 2026-12-02 之前模板里有约 180 行面装配代码、browser 手写宿主又有一份等价副本：工具注册
> 两条路径、描述符循环、`__host__`、握手、台账、disposer 各一份，改一处要同步两处（browser
> 曾因此漏挂 `/embed.js`）。现在「怎么装配」只有 `foundation/lib/workbench/faces.mjs` 一份。

**工作台插件形状也收敛成标准接口（同日）**：ABI 新增复合接口 `workbench@1`
（`foundation/abi/kinds.mjs`），应用只声明 `id` / `mountPath` / `domain` / `setup`，
`foundation/lib/adapters/workbench.mjs` 负责把上面六个面装配起来。browser 是首个样板：
入口 `plugin.mjs` 由 `tooling/build/bridge-build.mjs` 以 `workbenchAbi: 'workbench'` 生成
`createPlugin + workbench({...})`，`server/embedded-host.mjs` 只剩业务 `setup`（起 relay、
返回 `{ registry, url, editorUrl, ... }`），不再拿原生 `ctx`、不再 import 装配库。
同日 ppt / canvas / wall 三个生成模板按同一开关迁移完成，allowlist 的 raw 段
共删掉四条工作台（`browser`/`ppt`/`canvas`/`wall`，10→6）。

mail 随后成为首个**直连套件**样板（同日）：它的宿主不再自装工具/描述符/自检/表面，
`lib/host.mjs` 只导出 `setup`，用 `@capyclaw/suite-kit/host` 的
`setupSuiteWorkbenchHost({ host, os, log }, config, spec)` 拉起 Himalaya 业务运行时
（与 capyclaw/rsp 共用的「宿主包模式」：服务断言、前缀 probe、listen 兜底、台账、
逆序释放），面装配交给 `workbench@1` 适配器；描述符面与旧 raw 完全等价——`setup` 返回
`publishDescriptors({ baseUrl })`，适配器只负责调用与注销，conductor 发现的字段形状不变
（`contract/capabilities.json` 仍是唯一来源）。allowlist 的 raw 段因此再加一条删除
（10→6→5）。

rsp 紧接 mail 迁出（同日）：同样只留 `setup` + 宿主包模式，但它的「会话模式守卫 +
常驻连接启动」必须在工具面注册之后执行，因此 `workbench@1` 的 setup 返回值新增
`afterFaces()`（适配器在工具面/描述符面之后、自检与表面握手之前调用，承接
旧宿主胶水（已删除）的 afterTools 语义）。allowlist 再删一条（10→6→5→4）。

unkernel 同日最后一个迁出：同样只留 `setup` + 宿主包模式，差异只有两处——数据目录解析
改读窄宿主包的 `profileContext.dir`（不再逐个探测宿主服务），沙箱 pool 的释放登记在
`afterFaces()` 上（工具面就位之后才能关）。allowlist 再删一条（10→6→5→4→3），raw 工作台
只剩 capyclaw 一个（自管标签真源 + 4 条 session-tabs exact 路由，待单独设计迁移），
raw 段总数 2：capyclaw + capyclaw-file-center（gateway 已于 2026-12-02 迁出：两条顶层前缀走
`own-server@1` 的 `mounts`，`gateway_*` 工具面走 `tool-provider@1`）。

`relay.mjs` 并未删除——早期文档「workbench 已无 relay 子进程」只描述了 embedded 一面，此处补全。

套件层的 `src/server/relay.mjs` 因此只剩业务决策（`createWorkbench({...})` 的钩子）：

| 钩子 | A 段回答的业务问题 |
|---|---|
| `createStore` / `createAssetStore` | 数据存哪、对象仓库怎么建 |
| `routes(ctx)` | 对外暴露哪些端点（MCP / 编辑器 / 导入 / 导出 / 桥） |
| `tools(ctx)` | 装载哪些能力，工具调用前的业务闸（契约 major 拒绝） |
| `health` / `metrics` | 这个服务的健康语义是什么（deck/words/tabs…） |
| `instructions` | 模型看到的服务说明 |
| `onListening` | 监听后要做什么（设 URL 环境变量、崩溃恢复重放） |
| `beforeStop` | 停服前回收什么（浏览器引擎） |

```
npm run build
  → scripts/build-all.mjs（并行调度，cwd = layers/l3-suites/<id>）
      ├─ layers/l3-suites/ppt/build/build-plugin.mjs     ─┐
      ├─ layers/l3-suites/canvas/build/build-plugin.mjs   ├─ runBridgeBuild(config)
      └─ layers/l3-suites/browser/build/build-plugin.mjs ─┘
          0. 公共插件快照 syncSharedDir（src/mcp/shared 与包内 server/shared/）
          1. 生成工具契约快照与 capabilities.json
          1.8 生成 workbench 包外壳（package.json / plugin.mjs / cordis.patch.yml）
          2. host.mjs → embedded-host.mjs 转出
          3. 手写服务端源码 + 业务静态目录 + 基建拼接（INFRA_KIT_FILES）
          4. 按配置可选打包编辑器 / 拷贝运行时资产
          5. 生成单 skill 包、工具契约参考
          5.5 生成 suite 包外壳（dsh-suite.json / package.json / services.json / lib/index.js）
          6. 组合锁 composition.lock.json + suite patch
          7. 完整性 sanity（版本一致性、依赖范围、foundation 行）
          8. 产物白名单闸：出现构建不产出的文件即失败
  → 各项目 artifacts/plugin/ 可安装包产物（npm 包源，保持提交进仓）
```

> `artifacts/plugin/` 是**构建产物 / npm 包源**，不是分发目录。分发产物按消费形态落各组、
> 代码与产物同处一个大目录：
> `artifacts/dist`（套件 zip）、`artifacts/suites`（拼装包）、`artifacts/publish`（独立插件）、`artifacts/publish-c`（组件）；
> 跨类的东西在仓根：`index.json`（源索引）、`dist/source`（整源包）、`dist/verification`（交付证据）、
> `dist/runtime`（测试/bench 运行时）。

**B 段零手写**由 `findStrayFiles()` 强制：构建记录本次产出的全部路径，产物目录里出现
其它文件即报错（运行时状态 `data/`、`.relay-instance.lock` 例外）。想加文件，必须给它一个生成来源。

**C 段存在的理由**：B 段的 suite 清单用仓库相对路径引用兄弟目录（`../capyclaw-ppt-workbench`），
离开仓库就断；而 `services.json` 又按 npm 语义寻址（`${PACKAGE_DIR}/node_modules/...`）。
C 段把两种约定统一成「包内 node_modules」：成员、成员依赖、基建包全部进包，
`dsh-suite.json` 的 path 改写为 `./node_modules/<包名>`，并写 `assemble.json` 标记为自包含包。

**C 段的新鲜度**：`assemble.json` 里的 `sourceHash` 是「suite 外壳 + 全部成员包」的内容指纹。
`npm run check:assemble` 重算并与记录值比对；`release-all` 在打包 suite 前也做同样校验，
过期直接拒绝（避免出现「装得上、能起，但成员是上一代」的包）。

**D 段运行闸**（`scripts/verify/verify-standalone.mjs`）对最新版本逐个 zip：
解压 → suite 走 `dsh-suite validate` + 成员在包内 + `services.json` 路径可解析；
普通包 `import(main)` 校验 `name/apply`；服务型包真起进程探 `/healthz`。

基建来源分两类并在构建期注入：公共插件快照由 `tooling/build/sync-shared.mjs` 的 `PUBLIC_SHARED`
清单管理；plugin-kit 文件由 `tooling/build/bridge-build.mjs` 的 `INFRA_KIT_FILES` 供应表管理，
每个项目通过 `kitInfra` 选择所需子集。新增项目只需提供配置，不复制流水线实现。

## 五、打包与发布

| 环节 | 命令 | 产物 |
|---|---|---|
| 版本 | `node scripts/release/bump.mjs <pkg> <level> [--write]` / `--sync-refs` | 只改 A 段版本源（contract.mjs / SKILL_PACKAGES / suiteVersion），产物由构建重新生成 |
| 构建 | `npm run build` / `npm run check` | `layers/l3-suites/<id>/artifacts/plugin/` |
| 拼装 | `npm run assemble` | `artifacts/suites/<bridge>/package/`（自包含 suite 包） |
| 打包 | `npm run release`（内含 assemble → release-all / index / source / verify / **verify:standalone**） | `artifacts/{dist,publish,publish-c}/*.zip`、`index.json`、`dist/source/*.zip` |
| 闸 | `validate-all`（结构）、`verify-source`（zip 源标准）、`verify:standalone`（解压可运行）、`check-outputs`（位置 + 新鲜度）、`check-registry`（清单一致，e2e L1 常态跑） | — |
| 发布 | dsh 内 `@capyclaw/version-sync` 插件（`versionsync_scan` → `versionsync_publish`） | npm |

发布集合 = `discoverPlugins()` 过闸结果 = `meta/capyclaw-registry.json`（`gen-registry` 生成），
外加支撑库清单（`scripts/lib/publish-set.mjs`，plugin-kit / suite-kit / document-workbench /
host-shell / portal）——支撑库在 registry 外，由 dsh 内 `@capyclaw/version-sync` 插件显式清单发布。
suite 包一律从 C 段拼装产物打包（zip 内自带成员），不再从源码目录直接打包。

## 六、插件间通信的通道

插件之间不通过进程内对象互联，而是：

| 通道 | 机制 |
|---|---|
| 代码复用 | 应用插件 `import '@capyclaw/foundation/abi'`；驱动/构建代码复用 `@capyclaw/plugin-kit` |
| ctx 服务注入 | 标准接口由 foundation 适配器持有；raw 插件可声明额外 `inject`；驱动层 `ctx.provide` |
| 依赖声明 | suite 组合（`dsh-suite.json` → composition.lock.json） |

## 七、性能约定（历史实测）

| 约定 | 依据 |
|---|---|
| 热路径不反复读 `ctx.x`，在 `apply()` 顶部取局部变量 | 单次 `ctx.x` 约 6.9~8.7 µs（历史基准） |
| 服务启动的身份校验保持异步 | 同步 `spawnSync` 会阻塞事件循环（Windows 单次约 900 ms） |

## 八、双轨契约面（MCP 线 / UI 线）

每个套件按「**一个共享内核 + 两条契约面**」演进——不是两个独立产品，更不是两份数据模型：

> 呈现层的接口（UI 线的编辑器成员 + 宿主 GUI 外壳的 layout/skin）目前只有本文这一节的意图，
> 没有可声明、可校验的契约；收敛方案见 [reference/renderer-abi-draft.md](reference/renderer-abi-draft.md)（v0.1，待评审）。

- **MCP 线**（给 agent）：只关心接口 / schema 是否稳定、能否高效操控数据。载体是 headless 的
  `<id>-workbench` 运行时包；验收闸 `npm run gate:mcp`。
- **UI 线**（给人）：只关心呈现与刷新数据。载体是**可选**的 `<id>-editor` 纯静态资产包
  （无 cordis 行 / 不占端口 / 不注册工具）；验收闸 `npm run gate:ui`。

### 分与不分

| 维度 | 归属 | 说明 |
|---|---|---|
| 文档模型 / schema 所有权 | **共享内核** | 唯一真源在 `@capyclaw/document-workbench/model`（语义 ID + manifest + locate/planEdit/applyPlan）；两线不得各持一份 |
| 布局与审计真相 | **共享内核** | agent 的「眼睛」优先确定性 `inspect`（数字）而非像素截图 |
| 并发协议（租约 / epoch / journal） | **共享内核** | 只有一套：TTL 10s / 心跳 3s / epoch fencing / pending 120s / EDITOR_OFFLINE 快速失败 |
| 版本节奏 | **分** | editor 独立 semver，与 workbench 解除锁步；兼容只认契约 major |
| 验收闸 | **分** | 两闸互不阻塞、各自独立退出码 |
| 演进自由 | **分** | UI 可独立改呈现、MCP 可独立改工具面，互不牵制 |

### 包角色与版本

- `<id>-workbench`：`role:'runtime'`，headless 即可写稿 / 体检 / 导出，不依赖编辑器在线。
- `<id>-editor`：`role:'ui'`，`requires` 只声明 `capabilities{<ns>.runtime:'^<contractVersion>'}`，
  **不写 workbench 包版本**；`provides{<ns>.editor:<contractVersion>}`。
- 运行时解析（`layers/l3-suites/ppt/src/server/editor-assets.mjs`）两道闸：资产齐全 + 契约 major 一致；
  不过 → warn 并降级 headless（找不到 editor 包不 warn，headless 合法）。
- 版本政策（`layers/l3-suites/ppt/README.suite.md`）：workbench 契约不兼容 → contract major+1 且
  workbench + 8 skill major 同步；editor 只须契约快照 major 跟上，包版本独立
  （`node scripts/release/bump.mjs @capyclaw/ppt-editor --set`）。

### 两条验收闸

| 闸 | 不变量 | 关键断言 |
|---|---|---|
| `gate:mcp` | headless 可用 / 契约稳定 / 工具语义正确 | healthz.contractsOk、tools/list 数量、editor 路由 404、headless 深流程（写稿→体检→导出全走 MCP）、**契约基线 diff**、各项目 npm test |
| `gate:ui` | 桥一致性 / 租约回归 / 渲染保真 | check-bridge-conformance --offline、document-workbench npm test、各 bridge UI 回归（ppt 离线渲染 / canvas 编辑器离线秒失败 / browser 仪表盘壳 + 冷引擎诚实快速失败） |

**契约基线 diff**（`scripts/gates/contract-surface.mjs` + `scripts/gates/contract-baseline/<id>.json`）：
契约快照由构建每次从 registry 重新生成，「自己对自己」永远一致；要抓**同 major 内**的工具改名 /
参数 / 文案漂移，须对一份已提交基线对账。基线剥离 `packageVersion` / `contractVersion`（纯版本 bump
不算漂移）。有意的契约变更评审后跑 `npm run contract:baseline` 更新基线并提交——基线文件的 git diff
就是评审材料。契约 major 变更须附迁移说明是流程约束（非机械闸）。

### UI 纯投影

人类输入翻译成与 agent **相同的 ops**、走**同一条 journal**：命令写经 `pushCommands` → 服务端
`runBatch`（与 agent 同路径），UI 不再本地直改后镜像回推。（画布直接操纵的 op 翻译为二期；
当前仍是 change → 防抖 → pushState 全量镜像。）

### 当前进度

只有 ppt 声明 `editorPackage` 拆包（`layers/l3-suites/ppt/build/build-plugin.mjs:161`）；canvas / browser
分阶段推进。闸靠「产物里有无 editor 包」判定，不写死 ppt。browser 非文档桥（`model:null`），
其 UI 线语义 = 仪表盘壳保真 + 冷引擎诚实快速失败（`layers/l3-suites/browser/test/ui-offline.test.mjs`）。
