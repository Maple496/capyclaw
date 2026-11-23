# 架构：dsh 插件工程

本仓库是**插件工程**，职责收敛为一条流水线：
**构建 dsh 插件 → 生成打包产物（`A|B|C/dist` 的 zip + 仓根 `index.json` + registry）**。
npm 发布不在仓内：由 dsh 内的 `@capyclaw/publisher` 插件（源在本仓
`B/official/capyclaw-publisher/`）执行。
它不包含 dsh 本体，不修改 dsh 源码，不做运行时编排与部署，也不承担测试职责。

> **命名注意**：仓库目录按**分发形态**分三组——`A/`（套件 + 其构建代码）、`B/`（独立插件）、
> `C/`（公共组件 + 打包工具）。本文与旧文档里的「A 段 / B 段 / C 段 / D 段」指的是**构建阶段**
> （业务 → 生成包壳 → 拼装 → 二次打包），两者不是一回事。

---

## 一、与 dsh 的边界

```
        ┌──────────────────────────────────────────────┐
        │  本仓库（插件工程）                            │
        │                                              │
        │  A/projects/  套件工程（业务 + 构建产物）        │
        │  A/build/     A 类流水线（构建 + 拼装）          │
        │  B/official/  独立插件（含 publisher 发布器）    │
        │  C/packages/  公共组件                         │
        │  C/tools/     打包工具链                        │
        │  scripts/     流水线编排与闸                    │
        └───────────────┬──────────────────────────────┘
                        │ 产出：zip 产物 / registry 清单
                        ▼
        ┌──────────────────────────────────────────────┐
        │  dsh 运行时（npm 依赖 @deepseek-ai/dsh）       │
        │  Cordis 插件树 + profile + 服务               │
        │  （@capyclaw/publisher 在这里发布 npm 包）     │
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
| `A/projects/` | 产品项目（9 个）：四桥 `ppt/` `canvas/` `browser/` `wall/`（走统一流水线）+ 新套件 `capyclaw/` `conductor/` `rsp/`（手写宿主）+ `ink/`（占位）+ `rsp-agent-win/`（被控端代理）。桥项目内部固定 `src/`（手写）· `build/`（本项目构建期代码）· `artifacts/`（纯生成物）· `assets/` |
| `A/build/` | 构建期基建：四桥共用流水线 `bridge-build.mjs`、项目清单 `bridges.mjs`、基建供应表 `supply.manifest.json`、快照同步 `sync-shared.mjs`、共享 lint |
| `C/packages/` | 运行时基建（15 包）：六服务驱动（foundation / tool-host / service-host / asset-service / service-broker / editor-host）+ work-store（作品目录 `os.works`，可选 standalone）+ gateway / portal / window-kit / skills-service + 构建库 plugin-kit / suite-kit / host-shell / document-workbench |
| `B/official/` | 独立插件本体（23 个：产品插件 + publisher + 准基建 launch-engine / launchpad / plugin-sync / plugin-drop / session-keeper 等） |
| `B/suites/` | 独立套件：launch-engine-suite、works-suite（声明 work-store 提供者） |
| `C/tools/` | plugin-generator（脚手架）、plugin-validator（校验）、plugin-release（打包/发布闸）、desktop-icon |
| `D/` | 公共基础组件分发镜像：六服务提供者 + `@capyclaw/core` 聚合包，从 `C/packages` 逐字节同步（`d:sync` / `d:check`）；对外唯一声明者是 core |
| `scripts/` | 仓库运维入口：build-all、validate-all、bump、release、gen-registry、e2e |
| `docs/` | 工程文档（guides / reference / reports） |

**约束**：项目目录里不放基建；基建目录里不放某个项目的代码。项目的 `A/build/` 只声明差异，
流水线实现只有 `A/build/bridge-build.mjs` 一份。

## 三、依赖方向

```
A/projects/<id>/  ──────────► A/build/（流水线）
      │                        │
      └──────────► C/packages/（基建）
                       ▲
C/tools/ ────────────────┘  └──────► A/projects/（发现插件、打包、校验）
scripts/ ──────────────► C/packages/ + C/tools/ + A/build/
```

**约束**：

1. `C/packages/` 不得依赖 `A/projects/` 或 `B/`。
2. `@capyclaw/suite-kit` 与 `@capyclaw/plugin-kit` 保持同级落位（相对路径互相引用）。
3. `C/tools/capyclaw-plugin-release` 以相对路径直连 `C/packages/capyclaw-suite-kit/src/{manifest,domain}.mjs`。
4. 四桥（ppt/canvas/browser/wall）的 `A/projects/<id>/build/build-plugin.mjs` 都只声明差异配置，
   并调用 `A/build/bridge-build.mjs` 的 `runBridgeBuild`；桥项目不能脱离仓库独立构建。
   新套件（capyclaw/conductor/rsp）是手写宿主（`workbench/plugin.mjs` + `lib/host.mjs`），不经
   runBridgeBuild——两条接入轨道并存，公共胶水正向 suite-kit 收敛（整改 P1-9）。
5. 应用插件从 `@capyclaw/foundation/abi` 用 `createPlugin`；基建驱动也用同一 ABI 的
   `defineDriver`，但不得 `inject: ['os']`——驱动提供 `ctx.os` 依赖的服务，启动顺序不能倒挂。

## 四、统一构建链路

四桥（PPT / Canvas / Browser / Wall）共用唯一流水线 `A/build/bridge-build.mjs` 的
`runBridgeBuild()`；各自的 `A/projects/<id>/build/build-plugin.mjs` 只声明技能包、MCP 源拷贝、
基建供应子集、包外壳、编辑器选项与 sanity 清单（端口不在其中：embedded 形态挂宿主路由，
独立开发态由 OS 分配）。根 `npm run build` / `npm run check` 并行调度四桥，
单项目仍可独立运行。新套件（capyclaw/conductor/rsp）走手写宿主轨道，不经此流水线。

### 四段契约（A → B → C → D）

```text
A 业务代码（唯一手写处）
   A/projects/<id>/src/**            业务实现：工具/能力/core/skills/UI + 业务钩子（relay 的业务装配）
   A/projects/<id>/build/build-plugin.mjs   声明：端口、包外壳、套件、skill 表
   A/projects/<id>/README*.md、LICENSE.agpl、THIRD_PARTY_NOTICES.md   静态资产
        │  B 提供框架：包外壳（package.json / plugin.mjs / cordis.patch.yml）+ 运行时骨架
        │  （server/workbench-framework.mjs：HTTP/MCP/锁/发现/独立入口）
        ▼
B 打包（产物零手写，白名单闸强制）
   A/projects/<id>/artifacts/plugin/<pkg>/   10 / 6 / 5 个包的完整源码树
        │  每个外壳文件都由 render* 函数生成；版本来自 contract.mjs / suiteVersion
        ▼
C 拼装（A/build/assemble-suite.mjs）
   A/artifacts/suites/<bridge>/package/           自包含 suite 包：成员与依赖进包内 node_modules，
                                           dsh-suite.json 的 path 改写为 ./node_modules/<包名>
        │  services.json 的 ${PACKAGE_DIR}/node_modules/... 因此真实可解析
        ▼
D 二次打包（C/tools/capyclaw-plugin-release）
   A|B|C/dist/<name>-<version>.zip         每个 zip 解压后都能独立校验 / 加载 / 起服务；
                                           A 套件（成员已内嵌）/ B 独立插件 / C 供拼装的组件
```

### A 段只写业务：B 提供框架

`A/build/framework/workbench-framework.mjs` 是 B 段的运行时框架，构建时拷进每个包的
`server/workbench-framework.mjs`。它负责所有基础设施：服务宿主选择与降级、端口复用、
单实例锁、优雅关闭、请求超时、MCP Streamable HTTP 装配、/assets 兜底、`bridge.json`
发现文件、独立运行入口（`node server/relay.mjs --port --dir`）。

**双模并存**：workbench 有两种承载形态，共享同一 `createWorkbench({...})` 业务内核——

- **embedded（DSH profile 默认）**：`server/embedded-host.mjs` 作为宿主进程内插件，入口
  `plugin.mjs` 经 `createPlugin + rawPlugin`（raw@1，登记于基石准入闸）拿原生 ctx，
  `inject: ['webServer']` 挂 `/capyclaw/<ns>` 路由、工具经 `registerWithDsh` 注册进 `ctx.tools`，
  无独立端口、无 relay 子进程。
- **standalone（独立开发态）**：`node server/relay.mjs --port --dir` 起独立进程，由
  workbench-framework 提供端口复用 / 单实例锁 / MCP 装配；`src/server/relay.mjs` 保留业务装配钩子。

`relay.mjs` 并未删除——早期文档「workbench 已无 relay 子进程」只描述了 embedded 一面，此处补全。

A 段的 `src/server/relay.mjs` 因此只剩业务决策（`createWorkbench({...})` 的钩子）：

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
  → scripts/build-all.mjs（并行调度，cwd = A/projects/<id>）
      ├─ A/projects/ppt/build/build-plugin.mjs     ─┐
      ├─ A/projects/canvas/build/build-plugin.mjs   ├─ runBridgeBuild(config)
      └─ A/projects/browser/build/build-plugin.mjs ─┘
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
> `A/dist`（套件 zip）、`A/artifacts/suites`（拼装包）、`B/dist`（独立插件）、`C/dist`（组件）；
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

基建来源分两类并在构建期注入：公共插件快照由 `A/build/sync-shared.mjs` 的 `PUBLIC_SHARED`
清单管理；plugin-kit 文件由 `A/build/bridge-build.mjs` 的 `INFRA_KIT_FILES` 供应表管理，
每个项目通过 `kitInfra` 选择所需子集。新增项目只需提供配置，不复制流水线实现。

## 五、打包与发布

| 环节 | 命令 | 产物 |
|---|---|---|
| 版本 | `node scripts/release/bump.mjs <pkg> <level> [--write]` / `--sync-refs` | 只改 A 段版本源（contract.mjs / SKILL_PACKAGES / suiteVersion），产物由构建重新生成 |
| 构建 | `npm run build` / `npm run check` | `A/projects/<id>/artifacts/plugin/` |
| 拼装 | `npm run assemble` | `A/artifacts/suites/<bridge>/package/`（自包含 suite 包） |
| 打包 | `npm run release`（内含 assemble → release-all / index / source / verify / **verify:standalone**） | `A|B|C/dist/*.zip`、`index.json`、`dist/source/*.zip` |
| 闸 | `validate-all`（结构）、`verify-source`（zip 源标准）、`verify:standalone`（解压可运行）、`check-outputs`（位置 + 新鲜度）、`check-parity`（与 publisher 的发现集/发布闸等价）、`check-registry`（清单一致，e2e L1 常态跑） | — |
| 发布 | dsh 内 `@capyclaw/publisher` 插件（`publisher_preview` → `publisher_execute`） | npm |

发布集合 = `discoverPlugins()` 过闸结果 = `meta/capyclaw-registry.json`（`gen-registry` 生成），
外加支撑库清单（`scripts/lib/publish-set.mjs`，plugin-kit / document-workbench /
host-shell / skills-service）——支撑库在 registry 外，由 publisher 插件显式清单发布。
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
- 运行时解析（`A/projects/ppt/src/server/editor-assets.mjs`）两道闸：资产齐全 + 契约 major 一致；
  不过 → warn 并降级 headless（找不到 editor 包不 warn，headless 合法）。
- 版本政策（`A/projects/ppt/README.suite.md`）：workbench 契约不兼容 → contract major+1 且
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

只有 ppt 声明 `editorPackage` 拆包（`A/projects/ppt/build/build-plugin.mjs:161`）；canvas / browser
分阶段推进。闸靠「产物里有无 editor 包」判定，不写死 ppt。browser 非文档桥（`model:null`），
其 UI 线语义 = 仪表盘壳保真 + 冷引擎诚实快速失败（`A/projects/browser/test/ui-offline.test.mjs`）。
