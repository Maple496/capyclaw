# Browser 运行时性能优化 — 基准结果（RESULTS）

日期：2026-11-25（node 模式 before/after）· 2026-11-26（真实 Chromium 端到端补测）· 项目：`layers/l3-suites/browser`（@capyclaw/browser-bridge 0.1.24）
基准 harness：[`bench/bench.mjs`](bench.mjs) · 数据：[`metrics_before.json`](metrics_before.json) / [`metrics_after.json`](metrics_after.json)（node 模式）/ [`metrics_real.json`](metrics_real.json)（**real 模式端到端**）

## 0. 结果速览（node 侧热路径，p50，单位 ms）

| 指标 | before | after | 变化 |
| --- | --- | --- | --- |
| snapshot_latency（takeSnapshot） | 0.7752 | 0.4204 | **−45.8%** |
| click_roundtrip | 0.6052 | 0.3944 | **−34.8%** |
| fill_roundtrip | 0.5846 | 0.3645 | **−37.6%** |
| status | 0.3177 | 0.2475 | **−22.1%** |
| tabs_list | 0.3372 | 0.0063 | **−98.1%** |
| resolveRef_lookup | 0.000042 | 0.000042 | 0%（已 O(1)，无余量） |
| screenshotBuffer | 0.0087 | 0.0096 | +10%（模拟缓冲，噪声级） |
| output_serialize | 0.0043 | 0.0054 | +26%（绝对差 0.0011ms，噪声级） |
| snapshot_bytes | 27450 B | 27451 B | +1 B（≈0%，结构不变） |
| output_bytes | 2332 B | 2332 B | 0% |

## 0.1 真实 Chromium 端到端（2026-11-26 补测，`meta.mode="real"`）

上一轮会话因沙箱禁止 spawn Chromium，只有 node 模式（历史边界见 §1）；本轮沙箱放开后真起无头 Chromium 完成端到端测量。

数据：[`metrics_real.json`](metrics_real.json) — 5 次独立运行 × 每场景 24 样本 = **120 个原始样本/场景**，全部落盘（`metrics.<name>.samples` 为合并样本，`metrics.<name>.runs[i].samples` 为每次运行的 24 个样本）。倍数基线是**当天同 harness 实跑的 3 次 node 模式**（`bench/node_run1..3.json`，72 样本/场景），不是跨天的旧记录。

| 场景 | real p50 | p95 | max | n | 当天 node p50 | **当天倍数** | 上轮记录 node p50 | 记录倍数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| snapshot_latency | **9.6143** | 12.4458 | 13.898 | 120 | 0.4212 | **22.83×** | 0.4204 | 22.87× |
| click_roundtrip | **25.1362** | 43.3414 | 45.605 | 120 | 0.4335 | **57.98×** | 0.3944 | 63.73× |
| fill_roundtrip | **16.8598** | 22.9235 | 32.0091 | 120 | 0.3668 | **45.96×** | 0.3645 | 46.25× |
| resolveRef_lookup | **0.000044** | 0.00006 | 0.000073 | 120 | 0.000042 | **1.05×** | 0.000042 | 1.05× |
| status | **0.1979** | 0.2433 | 0.3521 | 120 | 0.1948 | **1.02×** | 0.2475 | 0.80× |
| tabs_list | **0.0038** | 0.0083 | 0.0335 | 120 | 0.0043 | **0.88×** | 0.0063 | 0.60× |
| output_serialize | **0.0049** | 0.0075 | 0.0214 | 120 | 0.0045 | **1.09×** | 0.0054 | 0.91× |
| screenshotBuffer | 38.3071 | 64.5895 | 68.1808 | 120 | (0.0093 模拟缓冲) | 不可比 | (0.0096) | 不可比 |
| upload_roundtrip | 5.9562 | 9.5432 | 10.8439 | 120 | — | real-only | — | — |

补充量级：`snapshot_bytes` real = 30485 B / 28882 字符 / 715 元素（node 假 payload 27451 B / 24595 字符，不可比）；`output_bytes` = 2338 B。

**怎么读这组数字**

- **有真实浏览器参与的三条路径 22.8–58.0× 慢于 node 模式**，量级来自真实渲染 + CDP 往返。snapshot 9.61ms / 715 元素 ≈ **13.4µs/元素**。
- **动作往返可分解**（都与 observe 强相关，因为每次动作后引擎都 `observe()` 回一次新快照）：
  - fill 16.86 ≈ observe 9.61 + 填值/settle(0) ≈ 7.25ms → **snapshot 占 fill 成本 57%**
  - click 25.14 ≈ observe 9.61 + settle 等一帧 ≈ 15.5ms + 派发 ≈ 0 → **snapshot 占 38%**；夹具点击会改 `#status-line` → MutationObserver 触发 → settle 等一帧（60Hz 一帧 16.7ms，实测均值 ≈15.5ms），这是 click 比 fill 贵的主因。
  - 因此 §3-A 的「快照全局编号直通」优化直接传导到端到端动作成本，而不只是 node 侧数字。
- **node 侧路径倍数 0.88–1.09×**（status / tabs_list / output_serialize / resolveRef）：这些不走 CDP，有没有真实浏览器几乎无差别 —— 属于噪声区间，同时是 harness parity 的 sanity check（说明两模式除浏览器外口径一致）。

**不可比项（不发布倍数，JSON 里 `comparable=false`、`ratio=null`）**

- `screenshotBuffer`：node 模式是 fakePlaywright 的模拟缓冲（≈0.009ms，**从未真正截图**），real 模式才是真实 `page.screenshot({fullPage:false})`（1280×800）= 38.31ms。两者不是同一件事，倍数无意义。
- `snapshot_bytes` / `output_bytes`：不是计时指标（真实快照文本 vs 假 payload；输出 JSON 字节数），只作量级参考。
- `upload_roundtrip`：real-only —— heavy 夹具没有 `<input type=file>`，node 模式无对应场景，故无倍数。

**upload 口径（不是"测不了"，而是口径要说清）**

单独用 `bench/www/upload.html`（唯一控件 `<input type=file aria-label="bench file">`），经 `engine.upload({ ref, documents: [{name, mimeType, data: base64}] })` → `locator.setInputFiles` 注入内存字节。**不弹出、也不经过系统文件选择器**，所以能真实计时（p50 5.96ms），但含义是「引擎 upload 内部路径 + CDP 注入」的成本；**不包含**人工在 OS 文件对话框里选文件的时间（那一段无法也不应自动化计时）。每次 upload 前重新快照取 ref（upload 结尾 observe 会重编号并替换 ref 注册表，复用旧 ref 会 STALE_SNAPSHOT），该步在计时窗口外。

**测量条件（非独占空闲机，如实记录）**

- CPU LoadPercentage 13–31%，空闲物理内存 2.3–2.7 GB，另有约 0.2–2.4 核后台占用（explorer / ffmpeg / 宿主）；逐次负载与墙钟见 `meta.machineLoad`。
- 运行间 p50 漂移：snapshot 9.15–10.42、click 24.28–26.99、fill 16.23–17.98、screenshot 36.96–42.06、upload 5.51–6.94；用 120 样本合并压低单次噪声。
- **失败/重试：5 次 real 全量 + 3 次 node 基线，0 失败、0 重试**（`metrics_real.json` 的 `meta.retries` / `meta.failures` 均为 0，每场景 `retries/failures` 也是 0）。
- 总耗时：real 每次墙钟 4.43–4.63 s（boot 0.29–0.32 s + 测量 3.74–3.94 s + env 探针 0.14–0.24 s），5 次合计 **22.6 s**；node 基线每次 0.18 s。
- 环境：node v25.2.1 / playwright 1.64.1 / Chromium 156.0.8078.4（`HeadlessChrome/156.0.8078.4` UA 实测确认）/ Windows 10 19045 x64 / i5-12400F（6C12T）/ 16 GB。

## 1. 测量方法与环境边界（必读）

**harness 双模式**（同一份 `bench.mjs`，before/after 用同一 harness、同一夹具、n=24、warmup=3，取 p50/p95/min/max/mean）：

- `--mode=real`：真实无头 Chromium（根 node_modules 的 playwright 1.64.1）+ 本地静态夹具 `bench/www/`（`gen-fixtures.mjs` 生成：150 行大表格每行 checkbox+textbox+button+link，加表单/60 按钮/标题/图片，共 **715 元素 / 706 交互**，≥500 达标）。测真实渲染下的快照/动作往返/截图。上一轮会话沙箱禁止 spawn 浏览器，**2026-11-26 沙箱放开后已在本机跑通，端到端结果见 §0.1**。
- `--mode=node`：注入假 playwright，驱动**真实 `createBrowserEngine` 的全部 node 侧代码路径**（takeSnapshot 的解析/编号/注册/文本改写、resolveRef、status、tabsAction、输出序列化）。页内 `page.evaluate(pageSnapshotFunction)` 用与夹具同规模（715 条）的逼真预构建 payload 代替；浏览器渲染与 CDP 传输不计；fake page 无 mouse，click/fill 走 locator 路径；screenshotBuffer 为模拟缓冲。**本次 before/after 数字均来自该模式的真实运行**（`meta.mode="node"` 已写入两份 JSON）。

**沙箱边界（2026-11-25 实证，2026-11-26 已解除）**：
- 上一轮会话（历史记录）：`chromium.launch({headless:true})` → `browserType.launch: spawn EPERM`（Playwright 用 pipe stdio，被沙箱禁止；`chromiumSandbox:false` 无效）。
- 上一轮会话（历史记录）：手动 spawn `chrome-headless-shell.exe`（stdio:'ignore'）+ `--remote-debugging-port` → 进程退出 `FATAL:mojo\public\cpp\platform\platform_channel.cc:112] Check failed: . : 拒绝访问。 (0x5)`（full chrome `--headless=new` 同样 Mojo FATAL）。node 自建默认 DACL 命名管道成功，但 Chrome Mojo 管道的自定义安全描述符被受限 token 拒绝；无 Chrome flag 可改。
- 本轮（2026-11-26）：沙箱放开后上述两条限制均不再出现，`--mode=real` 直接起 Chromium 成功（`bench/smoke-real.mjs` 最小链路 + 5 次全量）。§1 原先「真实 Chromium 端到端本会话测不了」的结论**作废**，仅保留为历史记录；真实数字见 §0.1。

## 2. before/after 全量（p50 / p95，ms）

| 指标 | before p50 | after p50 | Δp50 | before p95 | after p95 | Δp95 |
| --- | --- | --- | --- | --- | --- | --- |
| snapshot_latency | 0.7752 | 0.4204 | −45.8% | 1.0359 | 0.7091 | −31.5% |
| click_roundtrip | 0.6052 | 0.3944 | −34.8% | 1.0132 | 0.6486 | −36.0% |
| fill_roundtrip | 0.5846 | 0.3645 | −37.6% | 1.9654 | 0.6931 | −64.7% |
| resolveRef_lookup | 0.000042 | 0.000042 | 0% | 0.000047 | 0.000046 | ≈0% |
| screenshotBuffer | 0.0087 | 0.0096 | +10.3%* | 0.0140 | 0.0155 | +10.7%* |
| status | 0.3177 | 0.2475 | −22.1% | 0.4481 | 0.3653 | −18.5% |
| tabs_list | 0.3372 | 0.0063 | −98.1% | 0.5430 | 0.0164 | −97.0% |
| output_serialize | 0.0043 | 0.0054 | +25.6%* | 0.0062 | 0.0096 | +54.8%* |

\* 绝对值 <0.01ms 的模拟/序列化路径，前后差异为运行噪声，无实现改动（见 §4）。
click/fill 的测量方式：每次先做一次未计时快照拿新 ref，再对动作本身计时；动作内部会 `observe()` 回一次新快照（engine.mjs click→observe、fill→observe），因此快照优化（A）直接传导到动作往返。

## 3. 已实施优化（4 项，全部有实测余量）

### A. 快照全局编号直通（省 remap + 全文本 regex 改写）— snapshot −45.8%
- 原实现：页内 `pageSnapshotFunction` 从 e1 起编号，node 侧 `takeSnapshot` 再建 remap Map 逐条改写成全局 ref，并对整份快照文本跑 `replace(/\[ref=(e\d+)\]/g, …)`（715 元素 ≈27KB 文本）。
- 现实现：`takeSnapshot` 把 `startRef = nextRefId` 传给页内函数，页内直接按全局编号产出文本与 entries（回传 `refBase` 自证）；node 侧校验 `raw.refBase === startRef` 后直接注册，**零 remap、零全文改写**。编号语义与原来完全一致（e{startRef+1}…单调全局）。
- 兼容：假页/旧 payload 无 `refBase` ⇒ 自动走原 remap 路径（engine-wall 等假页测试全绿证明）。
- 文件：`src/mcp/engine.mjs`（pageSnapshotFunction、takeSnapshot）。

### C. status 的保险箱摘要单次读盘 — status −22.1%
- 原实现：`vaultSummary()` 先 readFileSync+JSON.parse 一次，再调 `readVault()` 第二次 readFileSync+parse+map，只为数 cookie 个数。
- 现实现：只读/parse 一次，用同一个纯函数 `toSettableCookie` 过滤计数（与 readVault 完全同口径）；null 条件、返回形状 `{cookies,savedAt}` 不变。
- 文件：`src/mcp/login-vault.mjs:76`。login-vault.test.mjs 6/6 绿。

### D. tabs list/close/resume 不再调全量 status — tabs_list −98.1%
- 原实现：`tabsAction('list')` 只取 `.tabs`，却调 `engine.status()`，白付保险箱磁盘读、gov.stats、existsSync 等整份 status 成本（before 0.3372ms ≈ status 0.3177ms，实测证实）。
- 现实现：抽出 `tabListSnapshot()` helper（与原 status 内联逻辑逐字一致），status 与 tabsAction 的 list/close、resume 共用；list/close/resume 只建 tab 列表。输出形状不变。
- 文件：`src/mcp/engine.mjs`（tabListSnapshot、status、tabsAction、resume）。

### item3. ENGINE_METHODS 单一真源 + parity 测试（接口演进，端口面完全不变）
- 原实现：`ports.mjs` 手工镜像 18 个引擎方法名（与引擎实现两处维护，已发生漂移——见 §6 upload 缺口）。
- 现实现：`engine.mjs` 导出冻结 `ENGINE_PORT_METHODS` 作为端口面唯一真源；`ports.mjs` import 之，删除本地镜像。新增 `test/ports-parity.test.mjs`（6 例）：冻结/无重复、端口面==冻结快照（钉死表面不变）、端口键==清单、注入假 playwright 建真引擎验证每方法存在、转发（实例/解析器两形态）、未绑定→ENGINE_UNBOUND。**后续补修**：交回后发现 `upload` 缺口（§6），清单 18→19 项并把冻结快照同步，parity 增至 7 例。
- **为何不做 Object.keys(engine) 全量派生**：引擎公开 API 另含宿主直用方法（upload/input/setHeadless/suspend/resume/watchFrames），全量派生会扩大端口面，违反任务「端口面完全不变」条件；故采用「引擎模块内冻结契约 + parity 测试钉死」的单一真源方案。
- 文件：`src/mcp/engine.mjs`、`src/mcp/tools/kernel/ports.mjs`、`test/ports-parity.test.mjs`（新增）。

## 4. 实测无余量 / 无法量化的候选（如实记录，未改）

| 候选 | 实测 | 结论 |
| --- | --- | --- |
| ref registry 数据结构 | resolveRef p50=0.000042ms（1000 次查找均值） | 已是 Map O(1)，无余量，不改 |
| 输出投影裁剪 / JSON 序列化 | output_serialize p50=0.0043ms，output_bytes=2332B | 无余量；美化输出是既有工具输出形状，不改 |
| 动作后 settle 等待策略 | node 模式下 MutationObserver evaluate 为 noop；2026-11-26 real 模式实测：click ≈ observe 9.61ms + settle 等一帧 ≈15.5ms（§0.1） | 有实测依据了（占 click 成本 62%），但改 settle 语义会影响动作后快照时机，本轮只测不改 src/；候选方案见 §8 item2 |
| 不必要的重复快照（observe 二次快照） | 仅 interactive<3 的页面触发；夹具 706 交互不触发 | 行为由 engine-wall 测试钉死，不改 |
| screenshotBuffer | p50≈0.009ms（模拟缓冲） | 实现已是 ensureTab+page.screenshot 直通，无 node 侧余量 |

## 5. 测试与构建验证（真实运行）

- **改前基线**：逐文件运行 32 个测试文件，TOTAL **tests=252 pass=249 fail=3**（[`test-baseline.txt`](test-baseline.txt)）。
- **改后**：TOTAL **tests=258 pass=255 fail=3**（[`test-after.txt`](test-after.txt)）。+6 例为新增 ports-parity，全部通过；**失败集合与基线完全相同**。
- 唯一失败 = `optimizations.test.mjs` 的 优化1/3/6（需真实浏览器导航；沙箱 spawn EPERM ⇒ 环境性失败，改前改后一致，非代码回归）。其余 31 个文件全绿（含 engine 19/19、click-precision 16/16、output 11/11、login-vault 6/6、relay 6/6 等）。
- `npm test`（node --test）需逐文件 spawn 子进程（pipe stdio），沙箱下 EPERM；故用等价的逐文件直跑（`node test/x.test.mjs`，同一份测试代码）计数。node v25 直跑输出 spec reporter（`ℹ tests N`）。
- **artifacts 重建**：`npm run build:plugin` 成功（18 工具 / 5 包）；`npm run check:plugin` **EXIT=0**（所有包全部最新，无未登记文件）。重建后复跑 artifacts 依赖测试：relay 6/6、ui-offline 4/4、headless-default 6/6、optimizations 2/5（同 3 个环境性失败）；artifacts 端口面探针=19 方法（含 upload），与 src 一致。
- 未跑根级 build/check/assemble（当时）；未动 dist/verification 与已安装 profile 运行副本；未重启宿主。
- **交回后补修（2026-11-25 晚，lead 授权「遇到 bug 就修复」）**：① `upload` 补进 `ENGINE_PORT_METHODS` + `EXPECTED_SURFACE` 同步 + 新增回归「browser_upload 端口可达且转发参数」，parity **7/7**；② 修 `optimizations.test.mjs` 模块级设 `DSH_BROWSER_HEADLESS` 不还原导致的同进程污染（headless-policy 默认用例改为显式 `env:{}`，optimizations 用 `test.after` 还原）。修完整套 **259 例 / 256 过 / 3 失败**（失败仍为 optimizations 1/3/6，环境性）；`build:plugin` + `check:plugin` 复跑仍 EXIT=0；随后 `npm run assemble` 全量拼装 EXIT=0、`check:assemble` EXIT=0。

## 6. 交回后补修：upload 缺口（已修复）

**browser_upload 经 MCP/relay 路径原必失败**：`ports.mjs` 的端口方法表（原 18 项）不含 `upload`，而 `browser_upload` handler（tools/capabilities interaction.mjs）调 `ctx.engine.upload` ⇒ `TypeError: ctx.engine.upload is not a function`。引擎本身实现了 upload（宿主 API 直用路径正常），漏的只是端口转发面。

**修复（2026-11-25 晚，用户授权「遇到 bug 就修复」）**：`engine.mjs` 的 `ENGINE_PORT_METHODS` 加 `'upload'`（19 项，注释标明必须在内 + 修复日期）；`test/ports-parity.test.mjs` 的 `EXPECTED_SURFACE` 同步，并新增回归用例「browser_upload 端口可达且转发参数」；parity 7/7 全绿。扩的是引擎端口面（内部接口），工具名/schema 未变。

## 7. 改动文件清单

源码（均在 layers/l3-suites/browser 内）：
- `src/mcp/engine.mjs` — A（startRef/refBase + takeSnapshot 直通）、D（tabListSnapshot）、item3（ENGINE_PORT_METHODS 导出）
- `src/mcp/login-vault.mjs` — C（vaultSummary 单读）
- `src/mcp/tools/kernel/ports.mjs` — item3（import 单一真源，删本地镜像）
- `test/ports-parity.test.mjs` — 新增（6 例 parity）

基准设施（新增）：
- `bench/bench.mjs` — 持久 harness（real/node 双模式，≥20 样本 p50/p95；**2026-11-26 增强**：原始样本落盘 samples、失败重试计数、env 探针 chrome 版本/UA、real-only `upload_roundtrip` 场景）
- `bench/gen-fixtures.mjs`、`bench/www/index.html`、`bench/www/simple.html` — 静态夹具（715 元素）
- `bench/www/upload.html` — upload 专用页（唯一控件 `<input type=file aria-label="bench file">`，2026-11-26 新增）
- `bench/metrics_before.json`、`bench/metrics_after.json` — node 模式真实运行数据
- `bench/real_run1..5.json`、`bench/node_run1..3.json` — real / 当天 node 基线原始运行数据（各含 24 样本）
- `bench/aggregate-real.mjs` — 聚合脚本（5 次 real 合并 + 当天 node 基线对比 + 不可比项标注 → `metrics_real.json`，2026-11-26 新增）
- `bench/_env_load.json`、`bench/_node_load.json` — 每次运行的 CPU 负载/空闲内存/墙钟观测（聚合脚本读取前者写入 `meta.machineLoad`）
- `bench/smoke-real.mjs` — 最小链路 smoke（launch → navigate → snapshot → click/fill → status，2026-11-26 新增）
- `bench/metrics_real.json` — **real 模式端到端数据**（120 样本/场景 + 环境 + 负载 + 时长）
- `bench/test-baseline.txt`、`bench/test-after.txt` — 测试证据

构建产物（由 `npm run build:plugin` 从 src 再生，非手写）：
- `artifacts/plugin/capyclaw-browser-workbench/server/{engine,login-vault}.mjs`、`server/tools/kernel/ports.mjs` 等

## 8. 未做项与原因

1. **真实浏览器端到端基准**：**已完成**（2026-11-26，§0.1）。原沙箱硬边界已解除，`--mode=real` 可随时复跑；harness 已补充原始样本落盘、当天 node 基线、upload 场景与不可比项标注。
2. **settle 等待策略优化**：**现在有实测依据但本轮不动 src/**。§0.1 分解显示 click_roundtrip 25.14ms ≈ observe 9.61 + settle 等一帧 ≈15.5 + 派发≈0；夹具点击改文本触发 MutationObserver 后 settle 等一帧才返回。若要优化，候选是「纯文本/textContent 变化的 mutation 不等整帧，改为 microtask/一次 rAF 短等 + 幂等校验」，但这会改变动作后快照时机的语义、需契约测试与真实回归支撑，本轮只负责测量，未改引擎。
3. **ENGINE_METHODS 全量自动派生**：会改端口面（§3 item3），改用冻结契约+parity 的单一真源。
4. **upload 端口缺口**：已在交回后修复（§6），不属于未做项。
5. **ref registry / 输出裁剪 / 重复快照**：实测无余量或行为被测试钉死（§4）。

## 9. 复现

```pwsh
# workdir = layers/l3-suites/browser
node bench/gen-fixtures.mjs                      # 生成夹具（已生成）
node bench/bench.mjs --mode=node --out=bench/metrics_before.json   # 改前
# …实施优化…
node bench/bench.mjs --mode=node --out=bench/metrics_after.json    # 改后

# 真实 Chromium 端到端（2026-11-26 实测流程；需可 spawn Chromium 的环境）
node bench/smoke-real.mjs                                          # 先跑最小链路 smoke
for ($i=1; $i -le 5; $i++) { node bench/bench.mjs --mode=real --n=24 --warmup=3 --out=bench/real_run$i.json }
for ($i=1; $i -le 3; $i++) { node bench/bench.mjs --mode=node --n=24 --warmup=3 --out=bench/node_run$i.json }   # 当天公平基线
node bench/aggregate-real.mjs                                      # → bench/metrics_real.json（含原始样本）

npm run build:plugin ; npm run check:plugin
# 测试（沙箱内逐文件直跑；常规环境 npm test）
```