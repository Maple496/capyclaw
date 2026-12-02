# D 集：公共基础组件

D 只放**大家共用的基础组件**：六个服务提供者（`@capyclaw/foundation`、`tool-host`、
`service-host`、`asset-service`、`service-broker`、`editor-host`）加一个把它们收敛成
单一声明者的聚合包 `@capyclaw/core`。功能/业务插件（皮肤、套件、publisher、ddr0 等）
留在 A、B 各自的家里，只把 patch 里的公共行删掉——不再进 D。

```
mirror/
├─ projects/
│  └─ capyclaw-core/         源码工程（唯一有 build/test 的包）
├─ official/                 7 个成品目录（可分发件 = 目录本身）
│  ├─ capyclaw-core/         patch 里 7 行：6 行基建 + capyclaw-core
│  ├─ capyclaw-foundation/   ┐
│  ├─ capyclaw-tool-host/    │
│  ├─ capyclaw-service-host/ │ 六个组件：从 layers 同步来的成品，
│  ├─ capyclaw-asset-service/│ 每个 patch 只声明自己那一行
│  ├─ capyclaw-service-broker/│
│  └─ capyclaw-editor-host/  ┘
├─ dist/                     7 个 zip（core 内部已实体化六个组件的依赖）
├─ index.json                索引（schema 1，class 全部为 "D"）
└─ scripts/
   ├─ sync-components.mjs    从 layers 同步六个组件到 official/
   ├─ strip-infra.mjs        从任意 cordis.patch.yml 删公共行（带 --check）
   ├─ verify.mjs             交付自检（唯一性 + 跨包重复 + validator）
   ├─ release.mjs            打 zip + 重建 index.json
   └─ check.mjs              跑 projects/* 的 check + 交付自检
```

## 为什么要收敛

DSH 的 `plugin-manager` 卸载 bundle 时有一道守卫：停用并重载之后，只要这个 bundle
**声明过的任意一行**仍以活动 fiber 挂着（说明别的已启用 bundle 也声明了同一行），就抛
`bundle-in-use`——而且此时它已经被静默停用、不会回滚。而 bundle manifest 只有
`dsh.bundle.patch` 与 `platforms`，**没有 bundle 级依赖字段**，所以"我不声明、靠别人提供"
在只装一个 feature 的场景下必然缺服务。

结论：公共提供者只能有一个声明者，其余包只声明自己那一行。

| 行 id | 提供方 | 提供的服务 |
|---|---|---|
| `capyclaw-foundation` | `@capyclaw/foundation` | `os`（内核） |
| `tool-host` | `@capyclaw/tool-host` | `toolHost` |
| `service-host` | `@capyclaw/service-host` | `serviceHost` |
| `asset-service` | `@capyclaw/asset-service` | `assets` |
| `service-broker` | `@capyclaw/service-broker` | `serviceBroker`、`skillsHttp`（可选，默认不启用） |
| `editor-host` | `@capyclaw/editor-host` | `editorHost` |

`@capyclaw/core` 唯一声明这 6 行 + 它自己，并在 `apply()` 里
`ctx.provide('capyclawCore', service)`，可用 `rows()` / `missing()` 自查哪些基建没挂上。

**硬前提**：装任何 CapyClaw 功能插件，同一 profile 都必须启用 `@capyclaw/core`。
缺了它，`createPlugin()` 会在第一次 `apply` 抛 `E_KERNEL_MISSING`（提示里直接点名 core）。

> **work-store 不在 core 六件内**：作品目录 / 不可变版本 / checkpoint 是**可选持久化层**
> （`ctx.workStore`，ABI 能力面 `os.works`），由需要它的 profile 显式启用 standalone
> （由组合入口声明其提供者行，如已归档的 works-suite）。缺席时套件降级为内存态（`os.caps.has('os.works')` 可探测），
> 这是设计内的良性降级，不是故障。必需字节仓 asset-service 才在 core 内。

## 谁声明什么

- `@capyclaw/core`：7 行（上表 6 行 + `capyclaw-core`），`dist` 里的 core zip 已把六个
  组件实体化进 `node_modules/@capyclaw/*`，装这一个包 = 基建齐了。
- 六个组件包：各自只有自己那一行（单独装它们时用得上）。
- A/B 里的功能包：**只有自己那一行**，彼此不共用任何行。
- workbench（ppt / canvas / browser / wall 四桥 + capyclaw / conductor / rsp 新套件）是**成员包**：
  `dsh.member: true`、不带 `cordis.patch.yml`，只随套件分发。入口 `plugin.mjs` 经
  `createPlugin + rawPlugin`（raw@1，登记于基石准入闸）拿原生 ctx，`inject: ['webServer']`，
  编辑器与桥挂在 `/capyclaw/<ns>`，工具经 `registerWithDsh` 注册进 `ctx.tools`。
  **双模并存**：embedded（DSH profile 默认，宿主进程内、无独立端口）+ standalone
  （`node server/relay.mjs` 独立开发态，relay.mjs 保留）；早期「已无 relay 子进程」只说了
  embedded 一面。套件的 patch 只声明 `<ns>-workbench` 一行 + 各 skill 行；`service-broker`
  行由 core 唯一声明（`config.discover: "suites"` 时替套件拉起仍是独立进程的服务）。
  技能的标准路径是 skill 包经 `skillProvider@1` 进程内注册进 DSH 原生 SkillRegistry，
  **不**经 broker 子进程；skills-service 的 HTTP 聚合是可选 standalone（默认不启用）。
  历史上套件与 workbench 各声明一次，两包同装时互相锁死卸载（`bundle-in-use`），所以把这个重复彻底删掉了。

## 命令

```bash
node mirror/scripts/sync.mjs                # 一条命令：同步组件 → 重建 core → 自检 → 出 zip → 索引
node mirror/scripts/sync.mjs --check        # 只自检，不写盘（提交前 / CI 用）
# 等价的分步入口：
node mirror/scripts/sync-components.mjs     # layers → mirror/official（改了组件源码后跑）
cd mirror/projects/capyclaw-core && npm run check   # 构建 + 防漂移 + 测试
node mirror/scripts/verify.mjs              # 唯一性 + 与 C 逐字节一致 + core 依赖版本 + validator
node mirror/scripts/release.mjs             # 全部打包 + 重建 mirror/index.json
node mirror/scripts/release.mjs --only capyclaw-core
```

`verify.mjs` 有两条硬校验值得知道：D 里的组件文件必须与 `layers` 对应文件
**逐字节相同**（防止 D 发出去的 core 带着旧组件），core 的 `dependencies` 必须正好是
D 里各组件的当前版本（`^<version>`）。

D 根目录也有等价入口：`cd D && npm run check | verify | release`。

`release.mjs` 复用 `tooling/tools/capyclaw-plugin-release` 的打包实现（发布闸、manifest 自检、
依赖实体化），只把输出根指到 mirror/，所以 zip 结构与 B 一致：根目录即包目录。

## 迁移脚本

- `strip-infra.mjs` 是日常工具：改完任何功能包的 patch 后可用 `--check` 验它没再长回公共行。
- 早先的 `refactor.mjs`（把 16 个包整体复制进 D）与 `compose-suites.mjs` 已删除——那是
  与「D 只放基础组件」口径冲突的第一版，勿再恢复。

## 与 A / B / C 的关系

- A（四桥 + 新套件 + workbench）与 B（皮肤、publisher、ddr0 等）：原地重构，只删 patch 公共行，
  构建脚本的断言从「必须含 foundation 行」改成「只能有自己那一行」。
- C：六个组件的源码与发布家。D 的 `official/` 是它们的同步副本（字节一致，`sync-components.mjs`
  负责），所以两处都能装；对外的唯一声明者仍是 D 的 core。
- 第三方包（如 `dsh-guizang-design`）不在范围内。

## profile 现状

桌面端 profile 用 `@capyclaw/core` + 需要的套件 + B 的 publisher / skin-*：套件按需加，
本机当前只启用了 `@capyclaw/ppt-suite`（canvas / browser 未启用）。装套件时把它 link 到
`artifacts/suites/<ns>/package` 或解包后的 `dsh-drop-plugins/...` 均可。重建 zip 后
需要重新解包并重指，脚本见 `dist/runtime/switch-profile-v2.mjs`。

隔离验收（不改本机 profile）：新建临时 `DSH_HOME`，用 `dsh --profile <新名>
--from-default-profile web --dump-config` 生成壳，再把 core 与套件 link 进 profile，
`dsh --profile <新名> --no-open --port <空闲端口>` 起服务后逐个访问
`/capyclaw/<ns>/__host__`（应报 `mode: embedded`、`errors: []`）。
