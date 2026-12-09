# @capyclaw/suite-kit（DSH 组合标准件）

把“多个插件 + 一组 patch 行 + 健康检查 + 安装脚本”收成一个可校验、可组合、可诊断的标准件。

## 一个 suite 的最小结构

```text
my-suite/
├─ package.json          # dsh.bundle.patch -> cordis.patch.yml, dsh.suite -> dsh-suite.json
├─ dsh-suite.json        # 唯一真源：packages / rows / checks
├─ cordis.patch.yml      # 由 rows 生成，不手写
└─ lib/index.mjs         # 可选：组合包自身的空实现
```

`dsh-suite.json`：

```json
{
  "name": "my-suite",
  "version": "1.0.0",
  "title": "我的组合",
  "packages": {
    "my-plugin": {
      "role": "runtime",
      "version": "^1.0.0",
      "path": "./plugins/my-plugin",
      "provides": { "tools": ["my_*"], "ports": ["<port>"] }
    }
  },
  "rows": [
    { "id": "my-host", "name": "my-plugin" }
  ],
  "checks": [
    { "id": "health", "type": "http", "url": "http://127.0.0.1:<port>/healthz", "expectStatus": 200 }
  ]
}
```

## 两种组合粒度

### Suite（组件集合）

一个 suite 描述一组插件包和 patch 行。适合“一个产品/一个套件”。

suite 可以用 `components` 引用其他 suite，而不是复制它们的 layers/rows：

```json
{
  "name": "my-suite",
  "components": ["../../l1-drivers/capyclaw-service-host", "../../l1-drivers/capyclaw-tool-host"],
  "packages": { "my-plugin": { "role": "runtime", "version": "^1.0.0", "path": "../my-plugin" } },
  "rows": [{ "id": "my-host", "name": "my-plugin" }]
}
```

`loadSuiteManifest()` 会展开组件，并把组件行排在功能插件行之前，保证 `ctx.*`
在功能插件 `apply()` 时已经就绪。`stageDomain` 会把展开后的 manifest 写入 staged
组件，目录统一为 `components/<packageName>`。

### Domain（领域包 / 启动单位）

一个 domain 只选择某个工作领域需要的 suite，并生成独立 profile：

```text
domain.json
  components: [../ppt-suite, ../canvas-suite]
  baseBundles: [dsh-base, dsh-web-app]
  profile: { name: domain-ppt, port: 3080 }
```

启动时只加载 base + web-app + 选中的 suite；未选中的插件、skill、MCP 不注册。`stage` 只复制选中组件，形成一个可带走的领域包。

## CLI

```bash
dsh-suite validate ./my-suite
dsh-suite compose ./ppt-suite ./canvas-suite --out ./composed   # 已展开的清单之间组合；不含「底座按名声明」的展开
dsh-suite install ./ppt-suite ./canvas-suite --profile web
dsh-suite doctor --profile web --dsh-bin /path/to/dsh

# direct app（dsh-suite.json 里写了 base: [...]）的组合走仓库工具：底座展开 + composeSuites 一条命令
node tooling/build/compose-suite.mjs layers/l3-suites/<id>        # 校验并重写 cordis.patch.yml
node tooling/build/compose-suite.mjs layers/l3-suites/<id> --check
# 新增 app 没有第二套模板：统一用仓库脚手架（docs/APP-STANDARD.md）
node tooling/build/app-scaffold.mjs --id demo --title "演示工作台"

dsh-domain validate ./my-domain
dsh-domain resolve ./my-domain
dsh-domain install ./my-domain --profile domain-my --dsh-home ~/.dsh
dsh-domain stage ./my-domain --out ./dist/my-domain

# 直接启动需要处理 dsh 的登录 token；桌面/本地推荐走 auth-proxy 零登录
dsh-domain launch ./my-domain --auth-proxy /path/to/auth-proxy.mjs --port 3090 --proxy-port 3091

# 推荐：每个 DSH 进程一个 runtime（独立端口/目录/namespace）
dsh-runtime create --name my-runtime --domain ./my-domain
dsh-runtime start <runtimeId>
dsh-runtime list
dsh-runtime works <runtimeId>
dsh-runtime declare <runtimeId> main --files "state.json,journal.jsonl,checkpoints/**" --no-new
dsh-runtime stop <runtimeId>
```

## Runtime（统一中间层的启动单位）

`@capyclaw/suite-kit` 是统一中间层：它同时负责“打包哪些插件、分配哪些端口、
创建哪个 runtime、这个 runtime 声明需要哪些工具/能力、工作范围多大、
文件归属和生命周期”。

每个 runtime 获得：

- `harness` 端口：浏览器访问 DSH 的入口；
- `dsh` 端口：auth-proxy 后面的 DSH 上游端口；
- `content` 端口：作品/编辑器的显示端口；
- 独立 `DSH_HOME`、profile、workspace、日志、临时目录、auth-proxy 锁；
- 独立 Content Store namespace token。

启动声明写在 `dsh-domain.json` 的 `runtime` 段：

```json
{
  "runtime": {
    "driver": "node",
    "workId": "main",
    "bindings": [
      {
        "row": "ppt-workbench-host",
        "config": {
          "port": "${ports.content}",
          "hostDir": "${paths.contentState}",
          "strictPort": true,
          "workId": "${workId}"
        }
      }
    ],
    "env": {
      "PPT_BRIDGE_HOME": "${paths.contentState}"
    },
    "model": {
      "id": "llm-deepseek",
      "plugin": "@deepseek-ai/dsh-llm-deepseek-api-key",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "baseURL": "https://api.deepseek.com/anthropic"
    },
    "requires": {
      "tools": ["ppt_*"],
      "capabilities": ["ppt.runtime@^2.2.0"],
      "services": ["ppt-workbench"]
    },
    "scope": {
      "sessions": { "path": ".dsh/sessions", "isolated": true },
      "files": [
        { "id": "workspace", "kind": "workspace", "path": "workspace", "patterns": ["**"] },
        { "id": "ppt", "kind": "content", "path": "content/ppt", "patterns": ["state.json", "journal.jsonl", "checkpoints/**"] }
      ],
      "workspace": {
        "workId": "main",
        "files": ["state.json", "journal.jsonl", "checkpoints/**"],
        "allowNew": false
      },
      "network": { "bind": ["127.0.0.1"], "outbound": "none" }
    },
    "ports": {
      "harness": { "preferred": 3080, "range": 100 },
      "content": { "preferred": "<port>", "range": 100 }
    }
  }
}
```

`dsh-runtime create` 在分配端口之前先校验 `requires`；`scope.workspace`
会变成该 work 的 `manifest.json.declaration`，后续写入由中间层校验。
`scope.sessions` 和 `scope.files` 会解析成 `runtime.json.paths` /
`runtime.json.storage` 里的绝对路径：会话记录落在该 runtime 的
`DSH_HOME/sessions`，修改文件落在声明的 files 根目录内。
`bindings` 按 row/package 注入端口、目录、workId 等模板值，通用层不认具体插件名。
`env` 可按 runtime 注入插件兼容环境变量。`model` 会生成 runtime 自己的 `DSH_HOME/cordis.patch.yml` 模型通道，
避免把用户的全局模型配置带进 runtime；`workspaceController` 会把
DSH 默认 workspace 固定到该 runtime 的 workspace 根目录下。
`declare` 命令可以在运行时调整声明：

```bash
dsh-runtime works <runtimeId>
dsh-runtime declare <runtimeId> main --files "state.json,journal.jsonl,checkpoints/**" --no-new
```

同一个 runtime 内的多个会话共享同一个 work（例如 `main`）；不同 runtime 即使
使用相同 `workId` 也互相隔离。

所有落盘文件都在同一个 `DSH_STORE_ROOT`（默认 `~/.dsh-store`）：

```text
<storeRoot>/
├─ objects/<aa>/<sha256>                  # 纯对象仓库（不关心文件关系）
├─ workspaces/<runtimeId>/<workId>/manifest.json  # 中间层：文件关系/版本/归属
├─ catalog/works.json                     # 供 UI / 生命周期管理读取的作品目录
├─ namespaces/<runtimeId>.json            # token 哈希 / TTL
├─ runtimes/<runtimeId>/                  # DSH_HOME、workspace、日志、锁、runtime.json
└─ registry.json                          # 端口租约
```

`objects/` 只负责存字节；`workspaces/` 和 `catalog/` 是中间层，负责“哪些文件属于同一个作品、谁能修改、版本和生命周期”。`catalog/works.json` 是展示索引，采用最终一致性刷新，不作为热路径事务日志。

`runtime.driver` 预留 `node`（L1 逻辑隔离）、`jobobject`、`docker`、`wsl`；
需要真正的文件/网络强隔离时接 L2/L3 driver。

## 组合规则

- `components`：先展开组件 suite 的 layers/rows/checks，再合并本 suite；组件行优先。
- `packages`：同名包版本/role 必须一致；`provides` 合并去重。
- 能力（capability）：`provides.capabilities` 声明“我提供什么”，`requires.capabilities` 声明“我需要什么”；组合时解析 provider，缺失或不兼容会报错。
  - 例如 `dsh-ppt-skills` 只依赖 `ppt.runtime@^2`，不依赖某个具体 workbench 包，因此可以替换实现。
- `rows`：同 id 同 name/config 自动去重；不同则报冲突（除非 `allowOverride`）。
- 端口：同一个端口被不同包声明 → 冲突。
- 工具名：精确重名 → 冲突；多个通配工具面 → 告警。
- `checks`：同 id 去重；不同则冲突。

## 安装规则

- profile 里只把 suite 包作为 `link:` 依赖；子包通过 junction 放进 `node_modules`，不进入 profile 的 `dependencies`。
- `dsh.profile.bundles` 只列 suite 名；suite patch 负责插入子包的行。
- 重复安装时按 `dshSuiteKit.managedPackages` 清理旧链接，避免残留。
- `doctor` 会检查：suite manifest、子包存在性、HTTP 健康、MCP contract major、组合后 row id 重复。

## 从 domain 构建 bundle

`scripts/build-bundle.mjs` 直接使用本包的 `resolveDomain` / `stageDomain`：

```bash
node scripts/build-bundle.mjs \
  --domain layers/l3-suites/canvas/domains/canvas \
  --out builds/ppt --target portable
```

生成的 bundle 内含 `domain/`（组件 + kit + domain.json）、`setup.mjs` 和启动脚本。
`setup.mjs` 调用 `installDomain({ runPnpm: false })`，在 bundle 自带的
`DSH_HOME` 下建立 profile 和组件链接，不依赖 pnpm，也不写用户主目录。

## 双重身份：构建期库 + 运行时库（P2-12 决策记录）

这个包同时是**构建期库**（suite/domain 清单 validate/compose/profile）与**运行时库**
（orchestration 闸/Mandate/事件/步骤）。两类模块同包共存，
但依赖方向严格单向：**运行时模块绝不 import 构建期模块**。

### 构建期模块（清单校验 / 组合 / 安装，构建与安装期执行）

| 子路径 | 模块 | 职责 |
| --- | --- | --- |
| `@capyclaw/suite-kit/manifest` | `src/manifest.mjs` | suite/domain 清单读取与静态校验（`loadSuiteManifest`） |
| `@capyclaw/suite-kit/compose` | `src/compose.mjs` | 套件组合、冲突检测、`renderCordisPatch`、`composeToDir` |
| `@capyclaw/suite-kit/profile` | `src/profile.mjs` | profile 生成/安装（`installSuites`）、`doctor` 诊断 |
| `@capyclaw/suite-kit/domain` | `src/domain.mjs` | 领域解析（`resolveDomain`）与 staging（`stageDomain`） |
| `@capyclaw/suite-kit/artifacts` | `src/artifacts.mjs` | 版本化 artifact store：打包/回滚 |
| 仅根入口导出 | `src/activation-registry.mjs` | 安装期编译 launch-engine 激活注册表（无独立子路径） |
| `dsh-suite` / `dsh-domain` | `bin/` | CLI 入口 |
| `@capyclaw/suite-kit/schema` / `./domain-schema` | 两个 JSON Schema | 清单 schema |

构建期内部依赖：`profile → compose / manifest / artifacts / activation-registry`，
`compose → manifest`，`domain → compose / manifest`。

### 运行时模块（宿主无关的协议原语，被套件工作台在运行时 import）

| 子路径 | 模块 | 职责 | 现有消费者（grep 实证） |
| --- | --- | --- | --- |
| `@capyclaw/suite-kit/capability` | `src/capability.mjs` | 能力描述符词表/校验/匹配/发现（纯函数，无内部依赖） | capyclaw/rsp/conductor 工作台 `lib/host.mjs` |
| `@capyclaw/suite-kit/orchestration` | `src/orchestration.mjs` | 确认闸 `evaluateGate`、Mandate、事件、步骤原语（仅依赖 `node:crypto`） | conductor 工作台 `lib/engine.mjs`、`lib/plan-store.mjs` |
| `@capyclaw/suite-kit/host` | `src/host.mjs` | 套件宿主业务启动器 `setupSuiteWorkbenchHost`（宿主包模式：服务断言/前缀占用 graceful bail/listen/台账/释放，**不装面**，生产唯一入口）；另导出 `safeGet`/`resolveWorkStore`/`resolveFiles` 三个纯查询 helper。2026-12-02 删除旧 ctx 版 `mountSuiteWorkbench`（迁 workbench@1 后生产零消费者） | mail / rsp / unkernel 工作台 `lib/host.mjs`；capyclaw 工作台用 `safeGet` |
| `@capyclaw/suite-kit/mcp` | `src/mcp.mjs` | **工作台 MCP 端点装配唯一实现**：`createWorkbenchMcp({toolHost,registry,name,version,instructions})` 走 tool-host 原生 registry 形态（活引用），`attachMcpRoute(app,handler,{path,guard})` 负责挂载；`guardRegistry(registry, guard)` 返回 registry 的守卫视图（`TOOLS` 原数组活引用、`TOOL_IMPL` 经 Proxy 在**调用**那一刻跑 guard，其余键透传），与 `ctx.toolHost.createMcpHandler` 组成统一装配（`src/workbench.mjs` 的 `assembleMcpHandler`：宿主 toolHost 有 `createMcpHandler` 就走它，缺席时降级到 plugin-kit 的 `service/mcp-http`，同义降级不是第二套语义）。业务只提供 registry 与说明文案（guard 的错误码映射留业务侧）。模块零依赖 | mail / rsp / unkernel 工作台 `lib/workbench.mjs`；`workbench` 骨架（契约守卫） |
| `@capyclaw/suite-kit/workbench-faces` | `src/workbench-faces.mjs` | **兼容 re-export**：实现已下沉到内核端口 `ctx.os.workbench`（唯一实现 `@capyclaw/foundation/workbench`，2026-12-02）。旧消费者继续工作，新代码请用 `ctx.os.workbench`，不要再新增对 L2 的依赖 | 迁移前的 ppt / canvas / wall 生成宿主、browser 手写宿主（现改走端口，仅内核缺席时动态回退到此）。现状：browser 的 `server/embedded-host.mjs` 也已由 `tooling/build/bridge-build.mjs` 的 `service` 形态模板生成，与 ppt / canvas / wall 同属「生成宿主」，仓内不再有手写 embedded-host；新代码一律走 `ctx.os.workbench` |
| `@capyclaw/suite-kit/workbench` | `src/workbench.mjs` | 工作台 relay 骨架（HTTP/MCP 锁/发现/静态/独立入口）。2026-11-30 从 `tooling/build/framework/` 收进本包：之前它被构建脚本原样拷进 8 个工作台包，改一次要同步 8 处；现在各包的 `server/workbench-framework.mjs` 只是注入 `packageDir` 的薄壳 | ppt / canvas / browser / wall 工作台（经生成的薄壳） |

### 依赖方向与使用约定

- 运行时模块（capability/orchestration/host/workbench/workbench-faces/mcp）
  绝不 import 构建期模块；运行时内部依赖只有 `workbench-faces → @capyclaw/foundation`
  （L0 契约底座；套件侧只剩 workbench-faces 兼容 re-export，实现住在内核），以及
  `workbench → @capyclaw/service-host`（承载层）与
  `@capyclaw/plugin-kit/service/mcp-http`（MCP 装配）。`mcp` 模块零依赖（只调用宿主注入的
  `toolHost.createMcpHandler/buildInstructions`），与 `host` 的宿主包模式配套使用。
  嵌入握手协议原语与浏览器侧客户端同样只在内核有一份
  （`@capyclaw/foundation/workbench/embed`、`@capyclaw/foundation/client/embed.js`），由 surface 端点分发；
  suite-kit 的 `embed`/`surface` 兼容副本已随 2026-12-02 清理删除（零消费者）。
- 根入口 `export *` 同时导出两类模块：构建脚本 import 根入口会连带拉入运行时件
  （均为纯函数、无副作用，不会触发安装逻辑）；**运行时消费者应优先走子路径**，
  避免把构建期代码拉进运行时依赖图。

### 为什么暂不拆包（决策记录）

拆成 `suite-kit-build` / `suite-kit-runtime` 两个包会破坏既有项目的 import 面
（架构审查 M7/P2-12 统计涉及 9 个项目；本轮 grep 实证至少包括 layers/l3-suites 的
capyclaw/rsp/conductor 工作台、tooling/build 构建脚本、archive/official/capyclaw-offline-ddr0（已归档）、
tooling/tools/capyclaw-plugin-generator），所有消费者都要同步改 import 与依赖声明。
而两类模块已按子路径隔离、依赖方向单向，实际耦合成本低。**收益不抵成本，暂不拆包**，
改为以本节 + package.json description + 主入口头注释显式文档化双重身份。
将来若确需拆包，应先把所有消费者迁到子路径 import，再做物理拆分。

## 设计边界

- 这个包不是 DSH 运行时插件，不会出现在 agent 工具面里；但它有**双重身份**——
  构建期库 + 运行时库（运行时协议原语被套件工作台 import），见上节「双重身份」。
- 组合层不替子包做业务；它只负责“谁和谁一起跑、怎么验证、冲突在哪”。
- 运行时通信用 Cordis service / MCP / HTTP；suite-kit 不创建跨进程总线。

## 热重载与挂载的已知边界（2026-11-27 实测）

四条互相独立、都真实踩到过：

1. **服务迟到不能再当场 bail。** `toolHost` / `serviceHost` 由 `@capyclaw/core` 提供，
   而套件 apply 可能跑在它们就绪之前（toggle 任一 bundle 会触发整个 profile 重挂载）。
   旧实现检查一次就 `bail-missing-services` 并返回 noop、永不重试，后果是**工作台从
   路由表里消失**（`GET /capyclaw/mail/__host__` 变 404，而文件中心等由 core 提供的
   服务照旧健康）。现在改为有界等待（默认 24 次 × 250ms，`spec.awaitServices` 可覆盖
   且可注入 `schedule` 便于确定性测试），等待耗尽才落回原来的 bail 分支——台账里行动
   作名仍是 `bail-missing-services`，行为与旧版一致，只是多了补挂载窗口。
2. **连续快速 toggle 可能留下僵尸插件记录。** DSH ABI loader 用插件名做唯一键，遇到
   同名且状态不是 `disposed` / `failed` 的记录会直接 `E_DUP_PLUGIN`（本包不参与这个
   判定，是 foundation ABI 的行为）。若在一次重挂载还没走完时又 toggle 别的 bundle，
   旧记录可能停在那里占着名字，之后每次重挂载都会在 warnings 里报
   `[E_DUP_PLUGIN] 插件 xxx 已挂载`，且该工作台的路由 404（挂载在 apply 阶段就失败了）。
   恢复办法只有一条：**把出问题的那个 bundle 自己 toggle 一次**（false → true），
   让它的记录走完整的 dispose → mount，不要靠 toggle 别的 bundle 去“顺带修好”。
3. **测试不许写真实台账。** 每次挂载都会往 `profile/plugin-data/capyclaw/plugin-log.jsonl`
   追加记录，路径取 `profileContext.dir || process.env.DSH_PROFILE_DIR`。宿主的 shell
   里带着 `DSH_PROFILE_DIR`，所以单测必须自己把它指到临时目录（做法见
   `test/host.test.mjs` 顶部的 `ledgerSandbox`），否则 `demo-workbench` 这类假件的
   `factory boom` 会混进用户真实台账，排障时很难分辨真假。
4. **前缀被占即 bail。** `src/workbench.mjs` 骨架在挂载前先占一下挂载前缀再立即释放
    （`probeMountPrefix`），`register` 抛错说明前缀已被别的插件占用：此时**不挂载**，回收已建资源，
    台账写 `action: 'bail-prefix-taken'`（`code: 'prefix-taken'`，带 `mountPath`），并抛出带
    `error.code = 'prefix-taken'` 的错误（本条目不挂载，不影响其它插件）。不选择悄悄降级挂载，
    是因为那会让本套件路由全部 404 而 healthz 照样绿。
