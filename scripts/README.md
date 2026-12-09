# scripts/ — 仓库运维入口

只放**编排与闸**，不放业务代码。三个顶层入口：

| 文件 | 作用 | npm 入口 |
|---|---|---|
| `bootstrap.mjs` | 干净环境重建（安装 → 构建 → 冒烟） | `npm run bootstrap` |
| `build-all.mjs` | 并行构建四个 bridge（ppt/canvas/browser/wall，调 `tooling/build`） | `npm run build` |
| `e2e-all.mjs` | 八层 e2e 入口（L1–L8） | `npm run test:e2e` / `npm run verify:delivery` |

## 子目录

```
checks/        静态与交付闸：check-*（导出/patch/基石层/输出位置/自包含/registry 一致性）、
               validate-all-plugins（全部插件结构校验）
release/       发布编排：release（全链）、clean（dist 回收）、bump（版本）、
               gen-registry / gen-npm-table（清单生成）
verify/        verify-delivery（交付证据全链）、verify-standalone（每个 zip 解压可运行）
e2e/           L1–L8 各层实现 + harness（L1 套件清单按 tooling/build 的新装配管线
               expandBasePackages + composeSuites 校验，不再调旧 suite:compose CLI）
sandbox/       隔离环境验证（真实 dsh 激活、安装契约）
test/          scripts 自身的单元测试（workbench-conformance.test.mjs：每个 app 的真实工作台入口
               经内核挂载后逐面自检——路由 / 原生工具 / 路由卡 / HTTP / MCP / 描述符 / 释放 七面，
               与 npm run check:conformance 共用同一探针 tooling/build/lib/workbench-probe.mjs；
               已接进 npm run test:build）
gates/        MCP / UI 两条契约线的验收闸（gate:mcp、gate:ui）与契约基线（contract-baseline/<id>.json）；
               contract-surface.mjs 做契约面投影与基线 diff，npm run contract:baseline 重新生成基线
perf/         客户端成本基准：client-boot-cost（每个 client/*.js 的解析 + 注册启动成本）、
               client-poll-cost（portal-hud 空闲轮询的单拍耗时）
lib/           共享库（publish-set、visibility 等）
bench/         性能基准
```

`npm run check` 链里与工作台相关的两道闸实现在 `tooling/build/`，不在 `scripts/checks/`：
`check:apps`（`tooling/build/check-app-standard.mjs`，App 标准十条规则）与
`check:conformance`（`tooling/build/check-workbench-conformance.mjs`，上面的七面自检）。

## 进程闸（`checks/check-child-process.mjs`）

应用/套件不自己 spawn 子进程：长驻服务交给 `service-broker`，一次性 CLI 走 `os.exec`
（`layers/l0-foundation/capyclaw-foundation/lib/subsystems/exec.mjs`，超时/输出采集/杀进程/截断一处管）。
闸分两档——`ALLOWED` 是**进程边界所有者**（`os.exec` 端口实现、宿主壳、broker、profile 安装、
桌面弹窗、RSP 被控端），条目必须仍在 spawn 否则判红（豁免过期 = 闸变松）；`DEBT` 是应用层
残存的直接 spawn，只告警并写明迁移目标，迁移完成后删条目（2026-12-02 P2 迁移后已清空）。
新代码出现未登记的直接 spawn = 判红。理由：进程边界必须是显式的，否则「谁在起进程、
谁负责超时和回收」会散落到各套件里。

## D 集镜像闸（`mirror/scripts/sync-components.mjs --check`）

`npm run d:check` 现在是一条**纯读路径**：不写 `mirror/official`，只逐字节比对六个基础组件
与 `layers` 是否一致，再校验 core 聚合包。旧实现 check 也先跑同步（写盘）再自检，
等于自己把要检查的东西修好——闸形同虚设。CI 已单独跑这条闸。

## 运行态漂移闸（`checks/check-runtime-drift.mjs`）

**它回答一个问题**：profile 此刻加载的那份代码，还是不是你确认过的那一份？

profile 里的插件大多是 `link:` 指向本仓库（或 `artifacts/suites/*/package` 构建产物）。
好处是改完即生效，坏处是**没有任何东西记得住「本来应该是哪一份」**：
一次 `git checkout`、一次 `pnpm install`、一次重装插件，就能把运行中的界面换成另一个
版本，而且不报错。这条闸就是那个「记得住」的东西。

```bash
npm run drift:record          # 把当前运行态录成基线（加载面脏则拒绝）
npm run drift:record:dirty    # 明知工作区未提交也录（会在基线里留提醒）
npm run check:drift           # 核对；不一致退出码 1
npm run drift:install-hooks   # 把 git 钩子装上（core.hooksPath=.githooks）
npm run verify:runtime        # check:profile + check:drift
```

基线是 `<profile>/.runtime-lock.json`：34 个 bundle 的链接目标、版本、所在仓库 HEAD，
以及每个 bundle **加载面**的逐文件 sha256。

三个刻意的取舍：

- **只算加载面**。`test/ bench/ docs/ examples/` 与非代码扩展不参与指纹——改个测试就让
  基线失效的闸，三天内会被所有人无视。同理，JSON 里的 `assembledAt` 之类装配留痕不算
  内容变化，否则每次重建都误报。
- **录制有立场**。加载面有未提交文件时 `--record` 直接拒绝：那种基线录下来，等于把
  「只存在于这台机器」的东西认证成权威版本。要强行录得显式加 `--allow-dirty`，
  且此后每次检查都会提醒那批文件仍未被提交。
- **钩子只报不拦**。`.githooks/post-*` 在 commit / checkout / merge / rewrite 之后跑一次，
  不一致就出声，但永远 `exit 0`。它不阻断操作，只保证你不会在不知情的情况下把
  运行中的代码换掉。

## 约定

- 新增闸放 `checks/`，新增发布步骤放 `release/`，别放顶层；
- 顶层只允许「用户会直接敲」的入口脚本；
- 所有脚本从自身位置推算仓库根时要按目录深度写 `'..'`（`checks/`、`release/`、`verify/`、`gates/`、
  `perf/`、`e2e/`、`sandbox/`、`test/`、`lib/` 都是两层，用 `'..', '..'`）；
- 脚本里引用其他脚本用相对导入，不写死仓库绝对路径。
