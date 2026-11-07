# 架构：dsh 插件工程

本仓库是**插件工程**，职责收敛为一条流水线：
**构建 dsh 插件 → 生成打包产物（dist/ zip + index + registry）**。
npm 发布不在仓内：由 dsh 内的 `@capyclaw/publisher` 插件（源在本仓
`extensions/official/capyclaw-publisher/`）执行。
它不包含 dsh 本体，不修改 dsh 源码，不做运行时编排与部署，也不承担测试职责。

---

## 一、与 dsh 的边界

```
        ┌──────────────────────────────────────────────┐
        │  本仓库（插件工程）                            │
        │                                              │
        │  packages/  构建库与基建插件                   │
        │  tools/     插件工具链                        │
        │  extensions/ 插件本体（含 publisher 发布器）   │
        │  scripts/   流水线脚本                        │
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
| `projects/` | 产品项目：`ppt/` `canvas/` `browser/`。每个项目内部固定 `src/`（手写）· `build/`（本项目构建期代码）· `artifacts/`（纯生成物）· `assets/` |
| `build/` | 构建期基建：三项目共用流水线 `bridge-build.mjs`、项目清单 `bridges.mjs`、基建供应表 `supply.manifest.json`、快照同步 `sync-shared.mjs`、共享 lint |
| `packages/` | 运行时基建：公共插件（service-host / tool-host / state-service / asset-service / editor-host / skills-service）、plugin-kit、suite-kit、foundation、broker、host-shell、document-workbench |
| `extensions/` | 官方插件本体（`official/`，9 个产品插件 + publisher） |
| `tools/` | plugin-generator（脚手架）、plugin-validator（校验）、plugin-release（打包/发布闸） |
| `scripts/` | 仓库运维入口：build-all、validate-all、bump、release、gen-registry、e2e |
| `docs/` | 工程文档（guides / reference） |

**约束**：项目目录里不放基建；基建目录里不放某个项目的代码。项目的 `build/` 只声明差异，
流水线实现只有 `build/bridge-build.mjs` 一份。

## 三、依赖方向

```
projects/<id>/  ──────────► build/（流水线）
      │                        │
      └──────────► packages/（基建）
                       ▲
tools/ ────────────────┘  └──────► projects/（发现插件、打包、校验）
scripts/ ──────────────► packages/ + tools/ + build/
```

**约束**：

1. `packages/` 不得依赖 `projects/` 或 `extensions/`。
2. `@capyclaw/suite-kit` 与 `@capyclaw/plugin-kit` 保持同级落位（相对路径互相引用）。
3. `tools/capyclaw-plugin-release` 以相对路径直连 `packages/capyclaw-suite-kit/src/{manifest,domain}.mjs`。
4. 三个项目的 `build/build-plugin.mjs` 都只声明差异配置，并调用 `build/bridge-build.mjs`
   的 `runBridgeBuild`；项目不能脱离仓库独立构建。
5. 应用插件从 `@capyclaw/foundation/abi` 用 `createPlugin`；基建驱动也用同一 ABI 的
   `defineDriver`，但不得 `inject: ['os']`——驱动提供 `ctx.os` 依赖的服务，启动顺序不能倒挂。

## 四、统一构建链路

三个项目（PPT / Canvas / Browser）共用唯一流水线 `build/bridge-build.mjs` 的
`runBridgeBuild()`；各自的 `build/build-plugin.mjs` 只声明技能包、MCP 源拷贝、基建供应子集、
端口与包外壳、编辑器选项与 sanity 清单。根 `npm run build` / `npm run check` 并行调度三个项目，
单项目仍可独立运行。

### 四段契约（A → B → C → D）

```text
A 业务代码（唯一手写处）
   projects/<id>/src/**            业务实现：工具/能力/core/skills/UI + 业务钩子（relay 的业务装配）
   projects/<id>/build/build-plugin.mjs   声明：端口、包外壳、套件、skill 表
   projects/<id>/README*.md、LICENSE.agpl、THIRD_PARTY_NOTICES.md   静态资产
        │  B 提供框架：包外壳（package.json / plugin.mjs / cordis.patch.yml）+ 运行时骨架
        │  （server/workbench-framework.mjs：HTTP/MCP/锁/发现/独立入口）
        ▼
B 打包（产物零手写，白名单闸强制）
   projects/<id>/artifacts/plugin/<pkg>/   10 / 6 / 5 个包的完整源码树
        │  每个外壳文件都由 render* 函数生成；版本来自 contract.mjs / suiteVersion
        ▼
C 拼装（build/assemble-suite.mjs）
   dist/suites/<bridge>/package/           自包含 suite 包：成员与依赖进包内 node_modules，
                                           dsh-suite.json 的 path 改写为 ./node_modules/<包名>
        │  services.json 的 ${PACKAGE_DIR}/node_modules/... 因此真实可解析
        ▼
D 二次打包（tools/capyclaw-plugin-release）
   dist/plugins/<name>-<version>.zip       每个 zip 解压后都能独立校验 / 加载 / 起服务
```

### A 段只写业务：B 提供框架

`build/framework/workbench-framework.mjs` 是 B 段的运行时框架，构建时拷进每个包的
`server/workbench-framework.mjs`。它负责所有基础设施：服务宿主选择与降级、端口复用、
单实例锁、优雅关闭、请求超时、MCP Streamable HTTP 装配、/assets 兜底、`bridge.json`
发现文件、独立运行入口（`node server/relay.mjs --port --dir`）。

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
  → scripts/build-all.mjs（并行调度，cwd = projects/<id>）
      ├─ projects/ppt/build/build-plugin.mjs     ─┐
      ├─ projects/canvas/build/build-plugin.mjs   ├─ runBridgeBuild(config)
      └─ projects/browser/build/build-plugin.mjs ─┘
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

> `artifacts/plugin/` 是**构建产物 / npm 包源**，不是分发目录。所有对外分发产物统一落在仓根 `dist/`：
> `plugins/`（zip）、`index.json`、`source/`（整源包）、`suites/`（C 段拼装包）、
> `runtime/`（测试/bench 运行时）、`verification/`（交付证据）。

**B 段零手写**由 `findStrayFiles()` 强制：构建记录本次产出的全部路径，产物目录里出现
其它文件即报错（运行时状态 `data/`、`.relay-instance.lock` 例外）。想加文件，必须给它一个生成来源。

**C 段存在的理由**：B 段的 suite 清单用仓库相对路径引用兄弟目录（`../capyclaw-ppt-workbench`），
离开仓库就断；而 `services.json` 又按 npm 语义寻址（`${PACKAGE_DIR}/node_modules/...`）。
C 段把两种约定统一成「包内 node_modules」：成员、成员依赖、基建包全部进包，
`dsh-suite.json` 的 path 改写为 `./node_modules/<包名>`，并写 `assemble.json` 标记为自包含包。

**C 段的新鲜度**：`assemble.json` 里的 `sourceHash` 是「suite 外壳 + 全部成员包」的内容指纹。
`npm run check:assemble` 重算并与记录值比对；`release-all` 在打包 suite 前也做同样校验，
过期直接拒绝（避免出现「装得上、能起，但成员是上一代」的包）。

**D 段运行闸**（`scripts/verify-standalone.mjs`）对最新版本逐个 zip：
解压 → suite 走 `dsh-suite validate` + 成员在包内 + `services.json` 路径可解析；
普通包 `import(main)` 校验 `name/apply`；服务型包真起进程探 `/healthz`。

基建来源分两类并在构建期注入：公共插件快照由 `build/sync-shared.mjs` 的 `PUBLIC_SHARED`
清单管理；plugin-kit 文件由 `build/bridge-build.mjs` 的 `INFRA_KIT_FILES` 供应表管理，
每个项目通过 `kitInfra` 选择所需子集。新增项目只需提供配置，不复制流水线实现。

## 五、打包与发布

| 环节 | 命令 | 产物 |
|---|---|---|
| 版本 | `node scripts/bump.mjs <pkg> <level> [--write]` / `--sync-refs` | 只改 A 段版本源（contract.mjs / SKILL_PACKAGES / suiteVersion），产物由构建重新生成 |
| 构建 | `npm run build` / `npm run check` | `projects/<id>/artifacts/plugin/` |
| 拼装 | `npm run assemble` | `dist/suites/<bridge>/package/`（自包含 suite 包） |
| 打包 | `npm run release`（内含 assemble → release-all / index / source / verify / **verify:standalone**） | `dist/plugins/*.zip`、`dist/index.json`、`dist/source/*.zip` |
| 闸 | `validate-all`（结构）、`verify-source`（zip 源标准）、`verify:standalone`（解压可运行）、`check-outputs`（位置 + 新鲜度）、`check-parity`（与 publisher 的发现集/发布闸等价）、`check-registry`（清单一致，e2e L1 常态跑） | — |
| 发布 | dsh 内 `@capyclaw/publisher` 插件（`publisher_preview` → `publisher_execute`） | npm |

发布集合 = `discoverPlugins()` 过闸结果 = `capyclaw-registry.json`（`gen-registry` 生成），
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
