# scripts/ — 仓库运维入口

只放**编排与闸**，不放业务代码。当前顶层入口：

| 文件 | 作用 | npm 入口 |
|---|---|---|
| `bootstrap.mjs` | 干净环境重建（安装 → 浏览器依赖 → 冒烟） | `npm run bootstrap` |
| `verify/consumer-contract.mjs` | 跨仓消费者契约回归（拼装 → exports 静态对账 → 消费者重链 → 消费者测试） | `npm run verify:consumer -- --app-repo <套件仓>` |
| `verify/test-all-report.mjs` | 逐段跑 `test:all` 并落日志 | `npm run test:all:report` |

## 子目录

```
checks/    静态与交付闸：check-*（导出/patch/基石层/分层/仓界/自包含/组件版本/隐私/重复实现等）
           与 check-layers.test.mjs
release/   框架发布：release-framework（装配→门禁→打包→验证→发布）、bump（版本）、
           gen-registry / gen-npm-table（清单生成）、deprecate-legacy（历史包退役）
verify/    测试汇总报告（test-all-report）与跨仓消费者契约验证（consumer-contract）
sandbox/   隔离环境验证（真实 dsh 激活、框架验收）
test/      scripts 自身的单元测试（含服务编排稳定性、broker、doctor、资源闭合等）
perf/      客户端成本基准：client-boot-cost（每个 client/*.js 的解析 + 注册启动成本）、
           client-poll-cost（portal-hud 空闲轮询的单拍耗时）
lib/       共享库（publish-set、visibility 等）
```

`scripts/test/*.test.mjs` 必须被 `test:all`（或其引用的 `test:scripts` / `test:stability` /
`test:build`）点名，`check:test-manifest` 会拦截漏跑；`layers/**` 下带 `scripts.test` 的包同理。

## 进程闸（`checks/check-child-process.mjs`）

应用/套件不自己 spawn 子进程：长驻服务交给 `service-broker`，一次性 CLI 走 `os.exec`
（`layers/l0-foundation/capyclaw-foundation/lib/subsystems/exec.mjs`，超时/输出采集/杀进程/截断一处管）。
闸分两档——`ALLOWED` 是**进程边界所有者**（`os.exec` 端口实现、宿主壳、broker、profile 安装、
桌面弹窗等），条目必须仍在 spawn 否则判红（豁免过期 = 闸变松）；`DEBT` 是应用层
残存的直接 spawn，只告警并写明迁移目标，迁移完成后删条目。
新代码出现未登记的直接 spawn = 判红。理由：进程边界必须是显式的，否则「谁在起进程、
谁负责超时和回收」会散落到各套件里。

## 运行态漂移闸（`checks/check-runtime-drift.mjs`）

**它回答一个问题**：profile 此刻加载的那份代码，还是不是你确认过的那一份？

```bash
npm run drift:record          # 把当前运行态录成基线（加载面脏则拒绝）
npm run drift:record:dirty    # 明知工作区未提交也录（会在基线里留提醒）
npm run check:drift           # 核对；不一致退出码 1
npm run drift:install-hooks   # 把 git 钩子装上（core.hooksPath=.githooks）
npm run verify:runtime        # check:profile + check:drift
```

基线是 `<profile>/.runtime-lock.json`：链接目标、版本、所在仓库 HEAD，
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
- 所有脚本从自身位置推算仓库根时按目录深度写 `'..'`（`checks/`、`release/`、`verify/`、
  `perf/`、`sandbox/`、`test/`、`lib/` 都是两层，用 `'..', '..'`）；
- 脚本里引用其他脚本用相对导入，不写死仓库绝对路径；
- 片头注释、命令示例与 `package.json` 的 scripts 必须同步：CI 只调用存在的脚本，门禁扫的是当前的产物路径。
