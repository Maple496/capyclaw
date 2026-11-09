# 插件分发机制

本仓库产出的分发物有三种：**npm 包**（主渠道，由 dsh 内 `@capyclaw/publisher` 插件发布）、
**zip 产物**（`A/dist`、`B/dist`、`C/dist`）、**registry 清单**（`meta/capyclaw-registry.json`）。
安装发生在用户的 dsh 环境（`~/.dsh/profiles/<name>/package.json`），本仓库不负责安装动作本身。

> 历史上的 `C/tools/install-plugins.mjs`（本地 link/批量安装）与 `dshd` 启动器
> 已随运行编排代码移出仓库（见 `../dsh-archive/`）。

## 分发物

| 产物 | 生成命令 | 用途 |
|---|---|---|
| npm 包 | dsh 内 `publisher_execute`（见 [PUBLISHING.md](PUBLISHING.md)） | 用户 `dsh plugin add @capyclaw/xxx` 安装 |
| zip 产物 | `npm run release-all` → `<A\|B\|C>/dist/<name>-<version>.zip` | 离线分发 / 私有镜像（按消费形态分三类，见下） |
| 索引 | `npm run release-index` → `index.json` | zip 目录索引（schema 1，条目带 `class`） |
| 整源包 | `npm run release-source` → `dist/source/dsh-plugin-source-*.zip` | 按 plugin-source/1 标准的整源交付 |

`npm run release` 会一次跑完 zip → 索引 → 整源包 → 源标准校验，三条产物始终同一代。

## 三类分发物：A / B / C

代码与产物放在同一个大目录里：`release-all` 按消费形态把 zip 写进 `<类>/dist`，
仓库根的 `index.json` 用 `file` 指向 `A/dist/xxx.zip` 这样的路径，并带 `class` 字段：

| 类 | 目录 | 是什么 | 谁装 | 判定 |
|---|---|---|---|---|
| **A 套件类** | `A/dist/` | 组合包：成员与依赖已内嵌，必须走完 build → assemble → 打包 才能产出 | 终端用户，装一个即得全套 | 自己带 suite 清单且清单里有成员 |
| **B 独立类** | `B/dist/` | 单插件：解压即装、独立运行，不依赖任何套件 | 终端用户按需选装 | 既不是套件、也不被任何套件组合 |
| **C 组件类** | `C/dist/` | 零件：被套件清单引用，供 A 类流水线拼装；单独装没有意义 | **不装**，只给流水线当输入 | 被任一 suite 清单列为成员 |

当前对应关系：A = ppt-suite / canvas-suite / browser-suite；B = launchpad / port-sidebar /
scrapling / windows-control / ddr0-client / llm-tempkey / plugin-sync / launch-engine /
publisher；C = 各 workbench、skill、foundation、service-host / tool-host /
asset-service / editor-host、service-broker。

实现见 `C/tools/capyclaw-plugin-release/lib/classes.mjs`（类别定义）与
`lib/surface.mjs`（判定）。成员清单取 `A/artifacts/suites/<bridge>/package/dsh-suite.json`
与源码树 `dsh-suite.json` 的并集（前者含 build 期注入的公共插件）。

- 单包发布也按类别落盘：`release <包名>` 自动写进 `<类>/dist`，不会平铺；
- 旧布局（`dist/plugins` 或 `dist/A|B|C`）会在下次 `release --all` 时自动迁入 `<类>/dist`，
  旧拼装产物 `dist/suites` 迁到 `A/artifacts/suites`（只搬不删，无法归类的留在原目录并提示）；
- 未来新增流水线类型：在 `classes.mjs` 的 `CLASS_DEFS` 加一条、在 `surface.mjs` 的
  分类判据加一条即可——打包 / 索引 / 整源包 / 各道闸都按 `CLASS_IDS` 迭代。

## 输出位置约定（源根 = 仓库根）

产物按「谁消费」放在各组里，跨类的东西留在仓库根：

```
A/                                   # 套件类：代码 + 产物
├── projects/  build/                #   源码与流水线代码
├── dist/<name>-<version>.zip        #   套件 zip（gitignored）
└── artifacts/suites/<bridge>/package/  # 拼装中间产物（成员+依赖入包，自包含）

B/                                   # 独立类
├── official/  suites/               #   源码
└── dist/<name>-<version>.zip        #   独立插件 zip（gitignored）

C/                                   # 组件类
├── packages/  tools/                #   组件源码与打包工具
└── dist/<name>-<version>.zip        #   组件 zip（gitignored）

index.json                           # 源索引：file 指向 A/dist/...、B/dist/...、C/dist/...
dist/                                # 只放跨类产物
├── source/dsh-plugin-source-*.zip   #   整源包（index.json + 三类 dist；默认保留最新 1 份）
├── verification/<run-id>/           #   交付验证证据与日志（默认保留最新 3 次）
└── runtime/<bridge>/                #   测试/bench 运行时状态（可随时删除）
```

消费方把**源地址指向仓库根**（或解压后的整源包根）即可：根上有 `index.json`，
zip 在 `A/dist`、`B/dist`、`C/dist`。

`npm run check:outputs`（已并入 `npm run check` / `npm run release`）会拦截散落产物，
并校验新鲜度：`index.json` 与最新整源包不得早于最新插件 zip。

> `A/artifacts/suites/<bridge>/package/` 是**拼装产物**：suite 的成员包与依赖都在包内
> `node_modules/`，`dsh-suite.json` 的 path 已改写为 `./node_modules/<包名>`，
> 且 `package.json` 的 `bundledDependencies` 已写成完整依赖闭包。
> `npm run release-all` 对 suite 一律从这里打包，因此 `A/dist/<suite>.zip`
> 解压后 `dsh-suite validate` / `install` 直接可用（zip 内自带全部成员）。

## 自包含口径（唯一形态）

**所有分发件都必须自包含**：装完即用，运行时不得回 npm registry 或任何外部源解析依赖。
这条约束对两条通道一视同仁——npm 包与 zip 的内容必须一致。

为什么需要专门处理：`npm pack` / `npm publish` 会**静默剥离 `node_modules`**，
只有 `package.json` 里 `bundledDependencies` 列出的依赖才会进 tarball。
若只把依赖拷进目录而不声明，zip 是自包含的、npm 装出来却是瘦包，
用户换台机器 `npm install` 时就得回头去 registry 逐个拉取（2.4.x 的实际故障）。

实现集中在 `@capyclaw/plugin-kit/packaging/self-contained`（唯一真源）：

| 函数 | 职责 |
|---|---|
| `computeDependencyClosure` | 从根 `dependencies` 求**可达传递闭包** |
| `makeSelfContained` | 实体化闭包到 `<staging>/node_modules/` 并写 `bundledDependencies`（幂等） |
| `selfContainedErrors` | 闸门：断言包内实体与 `bundledDependencies` 一致 |

三条实测约束（决定实现口径）：

1. `bundledDependencies` **覆盖** `files` 白名单：列出的包一定进 tarball；
2. 未列出的 `node_modules` 目录被**剥离**；
3. 必须同时满足「在 `bundledDependencies` 里」且「在依赖图可达」两个条件，否则 npm 丢弃。
   故闭包口径 = 可达 ∩ 有实体（孤立的包不会被带入）。

`dependencies` 与 `files` 都不需要改：前者保证依赖图可达，后者对 bundled 另有通道。

衔接点：

- `A/build/assemble-suite.mjs`（C 段）：拼装完调用 `makeSelfContained`；
- `C/tools/capyclaw-plugin-release`（发布 zip）：`beforeZip` 里调用同一个函数，薄包一并补齐；
- `@capyclaw/publisher`（发布 npm）：suite 从 `A/artifacts/suites/<bridge>/package` 发布，
  其它包在临时 staging 里自包含后再 `npm publish`；找不到拼装产物直接报错，不静默降级。

闸门：`npm run check:selfcontained` 对每个分发件跑**真实 `npm pack --dry-run`**，
断言直接依赖与传递闭包全部在 tarball 内。已并入 `npm run check` 与 `npm run release`。

本地回收（默认 dry-run，`--yes` 才删）：`npm run clean` 打印计划，
`npm run clean:apply` 执行；细节见 [plugin-packaging.md](guides/plugin-packaging.md#5-本地产物回收)。

> 各项目的 `artifacts/plugin/` 不在 `dist/` 下：它是构建产物 / npm 包源（提交进仓），
> suite 清单用相对路径直接引用；分发时才由 `release-all` 打包进 `A/dist/`。

## Registry（meta/capyclaw-registry.json）

- 由 `npm run gen-registry` 从实际可发布集合生成（数据源是 plugin-release 的
  `discoverPlugins()`，即过得了发布闸的包），**不要手改**。
- `npm run check-registry` 校验 registry 与当前仓库状态一致。
- 字段：`name` / `version` / `path` 与 `directory`（仓内相对路径）/
  `category` / `platform` / `dsh` 引擎范围 / `bundle` / `client` / `suite` 标记。

```json
{
  "version": 1,
  "plugins": [
    {
      "name": "@capyclaw/launchpad",
      "version": "1.1.0",
      "path": "./B/official/capyclaw-launchpad",
      "directory": "B/official/capyclaw-launchpad",
      "category": "tool",
      "platform": "both"
    }
  ]
}
```

## 用户侧安装（dsh 原生方式）

```bash
# 安装单个插件到 profile
dsh plugin --profile web add @capyclaw/launchpad

# 或直接编辑 ~/.dsh/profiles/web/package.json 的 dependencies，
# 然后在 profile 目录执行包管理器安装
```

suite 组合包（如 `@capyclaw/ppt-suite`）会把成员插件一起声明进依赖，
安装 suite 即安装全套。
