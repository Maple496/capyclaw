# @capyclaw/publisher — npm 发布器

把 capyclaw 插件工程的 npm 发布流水线搬进 dsh：插件工程仓库只负责**生产**（构建 → `dist/` 打包件），
发布动作由本插件在 dsh 内以原生工具执行。发布逻辑逐条移植自仓库原 `scripts/publish-to-npm.mjs`
（闸门、依赖顺序、同版本漂移、发布后 shasum 复核），行为保持对齐。

> 本目录是构建产物。源码在 `B/projects/capyclaw-publisher/`：
> `npm run build` 生成到这里，`npm run check` 防漂移，`node B/scripts/build-all.mjs` 一次构建全部 B 段工程。

## 工具

| 工具 | kind | 说明 |
|---|---|---|
| `publisher_whoami` | read | npm 凭据预检（宿主 `npm whoami` / `NODE_AUTH_TOKEN`） |
| `publisher_preview` | read | 全量 dry-run：发现集 → 发布闸/pack 闸 → 已发布与漂移 → 顺序闸，逐包结果 + 汇总 |
| `publisher_execute` | control | 真发布（不可撤销）。**必须显式 `confirm: true`**；支持 `only` / `tag` / `skipTests` |
| `publisher_capabilities` | read | 契约探针（contractVersion 1.x） |

## 拖拽发布（插件页 UI）

插件页多一个「拖拽发布」标签页：把打好的插件包（`.zip` / `.tgz` / `.tar.gz`）拖进去即可。

1. **拖入** → 宿主把包解到本机 staging（`%LOCALAPPDATA%\capyclaw-publisher\drop`），读 `package.json`，
   `npm view` 比对 registry 上的版本，跑发布闸与密钥扫描；这一步**不碰** registry。
2. **版本规划**：npm 上没有 → 按包内版本首发；包内版本比 npm 新 → 直接发；否则自动 `patch + 1`
   （同版本重发会被 npm 拒绝）。
3. **确认** → `npm publish`，回读 registry 复核；勾「发布并更新本机」时再把 `name@version`
   交给插件页自带的安装器。

HTTP 面（同源，仅接受本机页面）：

| 路由 | 方法 | 用途 |
|---|---|---|
| `/publisher-drop/health` | GET | 探活 + npm 身份 + 最近发布记录 |
| `/publisher-drop/prepare` | POST | 上传压缩包 → 解包 → 版本规划 + 预检结果（返回一次性 `token`） |
| `/publisher-drop/publish` | POST | 对 `token` 真发布（不可撤销） |
| `/publisher-drop/discard` | POST | 放弃一次预检并回收 staging |

浏览器拿不到本机路径：发布只认 `token`，`publish` 只对 staging 目录执行，避免把任意目录交给 `npm publish`。

### 稳定性约定

- **npm 调用全部异步**：`spawn` 代替 `spawnSync`，发布进行中健康检查仍在个位数毫秒返回（实测 max 6ms），
  不会把宿主事件循环钉住。
- **`publish` 支持 `dryRun: true`**：跑 `npm publish --dry-run` 后立刻返回，不写 registry、不回收 staging，
  UI 上就是「先预演一遍」按钮。
- **registry 查询有 15s 缓存**：一次拖拽会问两次 npm（预检 + 发布前重跑闸门），命中缓存后只打一次网络；
  发布前后各失效一次，保证看到的是最新版本。
- **回读失败不再谎报失败**：`npm publish` 退出码 0 即视为已被 registry 接收；之后再回读 10 次（约 15s）
  仍查不到时返回 `verified: false` + 提示，而不是把成功说成失败。
- **staging 不堆垃圾**：每次上传一个带随机后缀的目录；`discard` / 发布成功 / 卸载时回收整棵目录；
  内存里最多同时留 16 份预检；超过 2 小时的残骸（含崩溃、重启留下的）在下一次 `health` / `prepare` 时清掉。
- **常见失败有可执行提示**：版本已存在 → 提示改版本或重拖自动 +1；需要 2FA → 提示 OTP；
  未登录 → 提示 `npm login` / `NODE_AUTH_TOKEN`。
- **请求层兜底**：每个 handler 都包了 try/catch（异常回 500 JSON，不会让请求挂着）；坏 JSON、空包、
  超过 32MB、压缩包损坏都返回结构化错误码，客户端逐条映射成本地文案。
- **前后端版本错位也不误操作**：`health` 里带 `features`，客户端只有在宿主声明 `dry-run` 时才显示
  「先预演一遍」。刷新了浏览器但没重启 DSH 时，界面会自动隐藏预演按钮——旧宿主会把预演当成真发布。

## 测试

```bash
node --test "test/*.test.mjs"     # 95 个用例，约 5.5s
```

| 文件 | 覆盖 |
|---|---|
| `drop.test.mjs` | 版本解析/比较/patch+1、版本规划三态、压缩包结构识别、路径穿越 |
| `impl.test.mjs` | 发布闸、pack 闸、顺序闸、密钥扫描、root 解析 |
| `publish.test.mjs` | 回读重试、dry-run、npm 各类失败（403/版本已存在/2FA/未登录）的映射 |
| `routes.test.mjs` | 四条路由的完整交互、`busy` 单飞锁、发布中 health 秒回、staging 回收 |
| `archive-fuzz.test.mjs` | 随机字节/截断/垃圾尾部/伪造 size 的模糊测试，穿越条目与条目数上限 |
| `cache.test.mjs` | registry 缓存与失效、超过 32MB、只拖不发时的 16 份上限、磁盘残骸回收 |
| `client.test.mjs` / `client-flow.test.mjs` | 模块契约、中英词典一致、拖拽→预检→发布→装回本机的整条链路（迷你 React 渲染） |
| `plugin.test.mjs` | 入口接线：`raw@1`、4 条精确路由、工具面注册、卸载回收 |

测试把 `LOCALAPPDATA` 指到临时沙箱（`PUBLISHER_TEST_KEEP_STORE=1` 可保留现场），不会污染真实 staging。

## foundation ABI

本包入口是 `plugin.mjs`：`createPlugin` + **`rawPlugin`**（`raw@1` 逃生舱，登记在
`meta/foundation.allowlist.json` 的 `raw` 段）。原因：拖拽发布要挂在与 GUI 同源的
`ctx.webServer` 上，而且要同时提供工具面；`raw@1` 规定不能与 `tool-provider@1` 混用，
所以工具面在 `apply` 里经 `toolHost.registerWithDsh` 注册——与适配器同一条路径，
命名空间不加前缀（工具名已自带 `publisher_`）。

`own-server@1` / `http-router@1` 现在也能挂同源前缀（foundation 的 `os.web@1`：
宿主有 `ctx.webServer` 就注册前缀，不再另起 origin），所以新插件优先用标准接口；
本包保留 `raw@1` 是因为它需要在同一个 `apply` 里同时管工具面与 HTTP 面的生命周期。

## 使用

1. 安装：`dsh plugin add @capyclaw/publisher`（本包需在 npm 上；首次引导见仓库 docs/PUBLISHING.md）
2. 在 dsh 里对 AI 说「预演发布」→ `publisher_whoami` + `publisher_preview({ root })`
3. 核对批次后「执行发布」→ `publisher_execute({ root, confirm: true })`

## 配置

| 项 | 工具参数 / 环境变量 | 默认 |
|---|---|---|
| 工作区路径 | `root` 参数 / `DSH_PUBLISHER_ROOT` | 无（必填其一） |
| 支撑库清单 | `DSH_PUBLISHER_LIBS`（JSON 数组，相对 root） | 内置 4 项（plugin-kit / document-workbench / host-shell / skills-service） |
| 运行时 | — | 不再监听端口；工具经 foundation `tool-provider` 注册到 dsh 原生工具面 |

发布凭据沿用宿主环境（dsh 运行用户的 npm 登录态），本插件不经手 token。

## 行为要点（与原流水线对齐）

- 发现集 = 支撑库（显式清单）+ `discoverPlugins()`（过发布闸的插件），先库后插件。
- 同版本漂移闸：本地 `npm pack` sha1 ≠ registry `dist.shasum` 时拒绝（npm 禁止同版本重发）。
- 顺序闸：待发包的 `@capyclaw/*` 依赖闭包必须 registry 可解析或同批发布，否则拦截。
- 发布后复核：registry 收到的 tarball 与本地 pack 逐字节比对。
- 额外 pack 闸：`npm pack --dry-run` 断言 package.json / main / patch 文件必在包内。
