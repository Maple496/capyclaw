# browser-suite 稳定性测试与资源回收优化报告

日期：2026-11-19 · 范围：`layers/l3-suites/browser`（@capyclaw/browser-bridge / 产物 @capyclaw/browser-suite）+ 宿主侧稳定性基建（service-broker 监督器/启动器）

## 1. 目标

对 browser-suite 的工作稳定性做大量测试，对资源回收机制做合理性优化。方法：先全量审计生命周期/回收路径 → 基线测试 → 修复缺陷 → 新增压力/竞态/故障注入/泄漏测试 → 全量回归 + 构建校验。

## 2. 架构与回收路径（审计对象）

- 每会话一个 Playwright 引擎（会话隔离），懒创建 + 懒启动（首次 navigate 才拉浏览器）。
- 回收只释放浏览器进程，保留引擎对象 / profile / 标签日志（journal）/ 登录态（vault），恢复时按日志重建标签。
- 回收触发器：空闲巡检（`session-engines.reap`，默认 30min 空闲）、LRU 上限（默认 6 个运行中引擎）、停服 `closeAll`、孤儿进程清扫（`orphans.reapOrphanBrowsers`）。
- 礼貌调度器（`governor`）：跨引擎共享的主机间隔/并发槽/指数退避/动作限速。

## 3. 审计发现与修复（10 项）

### A. 资源泄漏（3 项）

| # | 问题 | 修复 |
|---|------|------|
| 1 | 截图只写不清理，长会话磁盘无界增长（`engine.mjs` screenshot） | 新增 `pruneScreenshots()`：每次落盘后按 mtime 只保留最近 `maxScreenshotFiles`（默认 200）张 `shot-*.png`，best-effort 吞错；0=关闭清理 |
| 2 | governor 主机表 `shared.hosts` Map 每主机一条永不删，跨引擎无界增长 | 新增 `pruneHosts()`：`hostTtlMs`（默认 600000）到期且无退避（level=0）的条目删除；在 acquireNav 与 snapshot 时触发；未来预订的 lastStart 不会误删；0=不修剪 |
| 3 | 标签 close 回调不清 `mouseAt`，每开/关一页留一条鼠标坐标 | `registerPage` 的 close 回调补 `mouseAt.delete(id)` |

### B. 无超时兜底 → 挂死（2 项）

| # | 问题 | 修复 |
|---|------|------|
| 4 | `launch()` 无超时：浏览器半启动卡死会永久挂住动作队列 | `launchAttempt()` 包 `withTimeout`（`launchTimeoutMs` 默认 60000）；**迟到成功的上下文自动 close**，不留占着 profile 的幽灵浏览器；超时视同 profile 锁错误，pass0 且 reapOrphans 时强制清扫占用者后重试；stealth 的真实 UA 探测也加 8s 超时 |
| 5 | `shutdown()` 的 `ctx.close()` / `saveVault()` 无超时：卡死的浏览器会挂住整个回收/停服 | `closeAttempt()` 包 `withTimeout`（`shutdownTimeoutMs` 默认 15000）；saveVault 同超时且吞错不阻塞；关闭超时 → 强制清扫 profile 占用进程兜底，并**主动清空每标签状态**（closeInput/detach UA 会话/tabs/refRegistries/snapshotChars/mouseAt），因为强杀时 close 事件不会来 |

### C. 回收竞态（4 项）

| # | 问题 | 修复 |
|---|------|------|
| 6 | `reap()` 无重入守卫：巡检周期短于挂起耗时时并发重入 | `reaping` 标志守卫（try/finally） |
| 7 | 空闲判定用扫描时的陈旧 `lastActivity`，suspend 排队期间来的新动作会被误杀 | 双重防线：reap 挂起前重读 fresh status（running/watching/lastActivity 复检）；`suspend({ifIdleMs})` 入队后在动作队列内**再复检一次**（刚活动过→`skipped:'active'`，有人看帧→`skipped:'watching'`）。LRU/停服不传 ifIdleMs=强制挂起 |
| 8 | `closeAll()` 清缓存后 await 挂起期间，HTTP 仍在收请求（框架先 beforeStop 后关端口），新请求会再创建引擎→停服窗口泄漏 | drain 循环（最多 5 轮）：每轮快照→清缓存→await 全部挂起，窗口期新建的引擎下一轮也收掉；并发 closeAll 共享同一 Promise；**保留 closeAll 后可重建语义**（既有测试依赖） |
| 9 | governor `acquireNav` 检查并发槽与 +1 之间有 await：并发可超 maxNav、同主机可同时发 | 重写为**原子预订**模型：过并发闸后立即 `inflight+=1`（无 await 间隙）；`start=max(now, lastStart+gap+jitter, backoffUntil)` 并预订 `lastStart=start`，同主机并发请求自动排队；等待期间退避被 reportNav 推后会复检 |

### D. API 崩溃点（1 项）

| # | 问题 | 修复 |
|---|------|------|
| 10 | `/api/live`（SSE）与 `/api/screenshot` 的 `resolveEngine(req)` 在 try/catch 外：引擎创建失败→未处理拒绝 | 包 try/catch→`sendEngineError`（启动失败 503/其余 400）；`/api/live` 补 `res.on('error', stop)`，写失败也退订停 screencast |

### 附加修复（宿主侧测试基建）

- `scripts/test/fixtures/flaky-workbench.mjs` hang 模式：原来只靠未决的顶层 await 撑进程，Node v25 在事件循环清空时以 code 13 退出（Detected unsettled top-level await），"永远不就绪"的病态服务变成"启动即崩"，broker-boot B4 测不到有限等待本身。补一个真实 `setInterval` 撑住事件循环。修复后 B4 通过。

## 4. 新增配置项（全部支持 0=禁用对应机制）

| 配置键 | 环境变量 | 默认 | 作用 |
|--------|----------|------|------|
| `launchTimeoutMs` | `DSH_BROWSER_LAUNCH_TIMEOUT_MS` | 60000 | 单次浏览器启动超时；超时清扫重试+关迟到上下文 |
| `shutdownTimeoutMs` | `DSH_BROWSER_SHUTDOWN_TIMEOUT_MS` | 15000 | ctx.close/登录态保存超时；超时强杀兜底 |
| `maxScreenshotFiles` | `DSH_BROWSER_MAX_SCREENSHOT_FILES` | 200 | 截图保留张数上限 |
| `hostTtlMs` | `DSH_BROWSER_HOST_TTL_MS` | 600000 | governor 主机表条目 TTL |

既有回收参数不变：`idleTimeoutMs=1800000`、`maxRunningEngines=6`、`reapIntervalMs=30000`、`maxRestoreTabs=8`、`reapOrphans=true`。

## 5. 测试矩阵与结果

### browser-suite 单元/集成测试：23 个文件，205 个测试，全部通过

基线 19 文件 156 测试（修复前后各跑一遍，均全绿）+ 稳定性新增 3 文件 33 测试 + 点击精度新增 1 文件 16 测试：

| 新增文件 | 测试数 | 覆盖 |
|----------|--------|------|
| `test/governor-stress.test.mjs` | 9 | 并发压力 inflight 峰值=maxNav（泵放行模式）；同主机并发排队的确定性签名（sleeps=[gap,gap,gap,gap]、lastStart=t0+(N-1)·gap）；TTL 修剪 40 主机→0；退避主机不被误删；hostTtlMs:0 不修剪；500 主机 churn 表峰值≤40；releaseNav 幂等；30 并发异常 inflight 归零；退避等待≥4000 |
| `test/session-reap-stress.test.mjs` | 11 | reap 重入守卫；空闲复检（新动作/被观看→跳过）；ifIdleMs 透传；closeAll drain 窗口期新建引擎也挂起；并发 closeAll 同 Promise；closeAll 后重建；20 会话 LRU 收敛到 5；被观看的最旧引擎不挂起；创建失败不缓存可重试；3 轮会话 churn 后 closeAll 无残留 |
| `test/engine-reclaim.test.mjs` | 13 | 截图保留 3 张/0 关闭/40 张压力任意时刻≤5；启动超时不挂死+迟到上下文全关；启动超时+profile 占用→强清重试成功；关闭超时→强杀占用者+标签状态清空；登录态保存超时不挂住回收；suspend 复检 active/watching 跳过、真空闲挂起、不传 ifIdleMs 强制；8 轮挂起/恢复循环恢复数被 maxRestoreTabs 封顶不累积；12 标签开关 churn 无残留 |
| `test/click-precision.test.mjs` | 16 | 整数落点（与 Blink 派发一致、比例区间、轨迹终点=按下点）；部分可见元素点可见部分不滚动不回落；完全出视口先滚动再点；按下前复验（移位改点/遮挡回落/断连回落）；ref 多匹配 STALE_SNAPSHOT；滚动后等布局稳定（≥2 轮 80ms 收敛再按）；fast 批量零等待 vs normal 逐点节奏+dwell+真实按住；minClickHoldMs 下限；humanize 关闭基线；mouseAt 连续性；moveDelays/moveDurationMs 纯函数性质。probe 源码用 vm 跑在假 DOM 上（测真实源码非复制品），CDP 事件与等待记入同一 timeline 断言节奏 |

测试全部注入假 Playwright/假进程面/假时钟，不拉真浏览器，可在 CI 无头环境跑。
经验：真实 Windows 计时器粒度粗（~15ms），逐间隔断言不可靠→governor 压力测试用注入假时钟断言确定性签名。

### 宿主侧稳定性套件（browser-suite 的运行底座）：28 个测试通过

| 文件 | 结果 | 覆盖 |
|------|------|------|
| `scripts/test/stability.test.mjs` | 16/16 | 慢启动/启动即崩/监听后退出/并发 up 去重/注册表漂移收编/跨进程 broker 重启接管/死收据不卡死/端口占用策略/套件升级替换/expect.version 脱钩/keepAlive 守护/日志轮转/doctor |
| `scripts/test/supervisor.test.mjs` | 5/5 | 健康端点 500 自愈重启；工具列表为空自愈；健康服务不误杀；自愈隔离不波及邻居；进程被杀 2s 级复活 |
| `scripts/test/broker-boot.test.mjs` | 4/4 | awaitBootMs 有界（含修复后的 hang 夹具）；非阻塞激活；失败降级不抛错 |
| `scripts/test/doctor.test.mjs` | 3/3 | 诊断报告 |

### 构建与打包校验

- `npm run build:browser` ✓（17 工具/5 包）；`npm run check:browser` ✓（所有包全部最新，无未登记文件）；产物中已确认包含全部修复代码。
- `npm --prefix layers/l3-suites/browser run suite:compose` ✓（browser 套件 services.json 为空是设计使然：浏览器工作台是宿主内嵌工作台，不是独立 broker 服务）。

### 已知无关失败（预先存在，非本次改动引入）

- `scripts/test/packaged-suite.test.mjs`：断言 **ppt** 套件制品声明 ppt-workbench 服务，但工作区里 `artifacts/suites/ppt/package/services.json` 是陈旧的部分制品（只有 dsh-skills）。与 browser 无关；重建 ppt 制品（`build:ppt` + `compose:suites`）即可恢复，超出本次范围未动。

### 沙箱边界说明

- `node --test` 运行器用 piped stdio spawn 子进程，在本沙箱报 `spawn EPERM`（文档化边界）→ 所有测试改为逐文件进程内 `node test/x.test.mjs` 运行，结果等价。
- supervisor/stability 需要 `taskkill` 停服务做自愈重启，沙箱拒绝（`spawnSync taskkill EPERM`）→ 经批准在完整权限下复跑，5/5 与 16/16 全绿，证明自愈逻辑本身正确（调试运行可见完整链路：深探 HTTP 500→计数 1/2→2/2→触发重启）。

## 6. 剩余风险与建议

1. **真实浏览器 soak**：第三轮已补（见 §9）——真实 Chromium + 本地受控站点 9 场景 ×20 次 ×2 档全过。剩余建议：数小时级长 soak 与真实公网站点（风控买账与否无法在本地站验证）。
2. **ppt 陈旧制品**：重建后 packaged-suite 即可恢复绿。
3. **governor 主机表 TTL** 默认 10min：极端多主机场景（>数千主机/10min）仍会有界增长到该窗口内的主机数，属预期；如需更紧可调 `DSH_BROWSER_HOST_TTL_MS`。
4. **closeAll drain 上限 5 轮**：停服窗口持续高并发创建会话的极端情况下第 5 轮后仍可能有残留（随后进程退出由 OS 兜底）；正常停服流量下 1-2 轮即收敛。

## 7. 第二轮：点击坐标精度与反爬自然度（2026-11-19 追加）

需求：评估是否需要固定/一致参数让点击坐标更准、更不易触发行为风控。结论：**一致参数大部分已有**（固定视口 1280×800、screen 1920×1080、locale zh-CN、宿主时区、真实内核 UA + UA-CH 单一真源、stealth 补丁），**随机性刻意保留熵种子**（`mulberry32(Date.now() ^ pid<<8)`，每引擎不同）——固定种子会让所有会话重复同一条鼠标轨迹，本身就是指纹。本轮补的是审计发现的 6 个空档：

| # | 空档 | 修复 |
|---|------|------|
| 1 | 落点 `Math.round` 恒整数：统计机器特征，且取整偏移薄目标 | 第二轮曾改亚像素两位小数；**第三轮真实浏览器实测推翻**：Blink 在命中判定与事件派发前就把小数坐标取整（clientX/Y 恒整数），小数无精度收益且取整方向与页内 elementFromPoint 不一致会让校验说谎 → 回整数落点，并改「可见交集取点」（见 §9） |
| 2 | probe 取点与真正按下之间隔着反应停顿+轨迹移动，懒加载/动画/平滑滚动可移位 | `pointerClick` 增加 `verify` 回调：按下前用同一相对落点复验——移位改点新坐标；遮挡/消失返回 ok:false 回落 locator.click |
| 3 | `scrollIntoViewIfNeeded` 后立刻取点可能抓到平滑滚动中途 | 稳定循环：连续两次取点差≤0.5px 才按（有界，最多 3 轮×80ms） |
| 4 | fast 档轨迹同毫秒批量送达=N 个 mousemove 时间戳全相同的显著机器特征 | normal/careful 档按最小急动度逐点 pacing（`moveDelays`/`moveDurationMs`，Fitts 味道：距离越远越慢）；fast 档保持批量（速度优先的取舍） |
| 5 | fast 档按住 1–4ms 等于帧内按下松开 | 新参数 `minClickHoldMs`（默认 0=档位默认；风控敏感站点设 60–120） |
| 6 | normal/careful 到达目标后无停留直接按 | 新档位字段 `dwellMs`（normal 30–90 / careful 60–160），人眼确认落点再按 |

拖拽的接近路径（dragBetween approach）同样接入逐点 pacing。

新增配置：`minClickHoldMs` / `DSH_BROWSER_MIN_CLICK_HOLD_MS`（默认 0，允许 0）。档位经 `DSH_BROWSER_HUMANIZE_PROFILE` 选择（fast/normal/careful/off）。

**推荐配置（行为风控敏感站点）**：`DSH_BROWSER_HUMANIZE_PROFILE=normal` + `DSH_BROWSER_MIN_CLICK_HOLD_MS=80`。代价是每次点击多 ~300–700ms 拟人节奏；fast 档仍保持原有速度。

验证：新增 `test/click-precision.test.mjs` 16 测试全绿；全量 23 文件 205 测试全绿；build:browser/check:browser 通过，产物已含全部改动。

## 8. 改动文件清单（本次会话）

源码：
- `layers/l3-suites/browser/src/mcp/engine.mjs`（超时兜底/截图保留/suspend 复检/mouseAt 清理/状态兜底清空；第二轮：按下前复验/滚动稳定循环/逐点 pacing/minClickHoldMs/dwell；第三轮：observe 交互控件门控/可见交集整数落点/快照 interactive 计数）
- `layers/l3-suites/browser/src/mcp/human.mjs`（第二轮：档位 pacedMoves/moveMs/dwellMs 字段 + moveDurationMs/moveDelays 导出）
- `layers/l3-suites/browser/src/mcp/governor.mjs`（原子预订/hostTtl 修剪）
- `layers/l3-suites/browser/src/server/session-engines.mjs`（reap 守卫+复检/closeAll drain）
- `layers/l3-suites/browser/src/server/routes/api.mjs`（SSE/截图路由异常兜底）

测试：
- 新增 `layers/l3-suites/browser/test/governor-stress.test.mjs`、`test/session-reap-stress.test.mjs`、`test/engine-reclaim.test.mjs`、`test/click-precision.test.mjs`
- 修复 `scripts/test/fixtures/flaky-workbench.mjs`（hang 模式保活）

实战基准（第三轮，真实 Chromium + 本地受控站点）：
- 新增 `layers/l3-suites/browser/bench/real-soak.mjs`（9 场景 soak：页内事件记录器采集站点视角的坐标/时序/命中）、`bench/diag-soak.mjs`、`bench/diag2-soak.mjs`（根因诊断）
- 数据：`bench/soak-fast-before.json`（修前）、`bench/soak-fast.json`/`bench/soak-normal.json`（修后）、`bench/engine-before-soakfix.json`/`bench/engine-after-soakfix.json`（引擎延迟对比）

产物：`artifacts/plugin/*` 由 build:browser 同步；`artifacts/suites/browser` 由 suite:compose 生成。

## 9. 第三轮：真实浏览器实战 soak（数据驱动优化，2026-11-19 追加）

需求：安排一轮真实实战测试，从实战中发现问题，再按实战数据优化。

**方法**：`bench/real-soak.mjs` —— 真实 Chromium（headless）+ 本地受控站点，页内事件记录器在捕获阶段采集站点真正看到的东西（mousemove/mousedown/mouseup/click 的 timeStamp/clientX/clientY/isTrusted + 目标 onclick 命中时的 rect）。9 场景 ×20 次 ×fast/normal 两档：静态按钮、2px 薄目标、点击中途布局移位、点击中途弹遮挡、视口外平滑滚动、持续正弦移动目标、250ms 延迟渲染 SPA、标签/截图 churn、挂起/恢复。诊断脚本 `bench/diag-soak.mjs`、`bench/diag2-soak.mjs`。

### 实战发现的问题与修复（4 个引擎/bench 真问题 + 1 个测量工具 bug）

| # | 实战现象 | 根因（诊断证实） | 修复 | 修后数据 |
|---|----------|------------------|------|----------|
| 1 | SPA 空壳页 250ms 后注入的按钮没被拍到，navigate 23–463ms 就返回 | observe 把 heading 计入"已渲染元素"（首帧快照只有 `- heading "SPA"`，elements=1），`elements>0 && complete` 提前返回 | 快照函数新增 **interactive 控件计数**（CONTROL_ROLES：button/link/textbox/…）；observe 改按控件数门控：controls≥3 早退；complete 且（controls>0 或正文≥200 字符）早退（内容页/文章/鉴权墙不等待）；空壳等 DOM 变更/网络静默（≤1500ms） | spa 场景 1/1 命中；/article navigate 1001→978ms 无回归 |
| 2 | 第二轮的亚像素落点实测全是整数坐标 | **Blink 在命中判定与事件派发前就把小数坐标取整**：对照实验 dispatch(100.37, 41.6) 落在 2px 薄目标外（41.6→42），而页内 elementFromPoint 用浮点判定会认为命中——校验与真实命中不一致 | 撤销亚像素，回整数落点（与站点感知一致）；注释改为实测结论 | 薄目标 20/20 命中，inRect 全对 |
| 3 | 持续移动目标每次点击 ~2s（anim 场景 20 次 39.5s） | inViewport 要求 rect **完整**在视口内：anim 按钮约 40% 周期部分出界 → 回落 locator.click 等 stability（正弦目标只在波峰取整位置短暂稳定）| **可见交集取点**：落点取 rect∩viewport 内的比例点，部分可见元素直接点可见部分，不再回落 | anim 39.5s→8.1s（fast 20/20 命中） |
| 4 | normal 档首跑"9 个问题"：trusted 事件全送达但 onclick 几乎不触发 | **测量工具 bug**：onclick 在松开时触发，normal 真实按住 79–124ms，分析器用 50ms 窗口配对 mousedown↔click → 真实命中被误判脱靶（fast hold~9ms 所以没暴露） | 分析器改顺序消费配对（每个 mousedown 配下一个未用的 click 记录）；原始样本写入 JSON 供复查 | normal 复跑 0 问题 |
| 5 | suspend 恢复后点击"未命中"（首轮 fast） | bench bug：记录器经 evaluate 注入，resume 恢复出新 document 后丢失 | resume 后重新注入记录器再点 | 恢复后点击命中，tabs=1 |

教训：**测量工具本身也要用真实时序校验**——50ms 配对窗口在 fast 档下"全绿"，换到真实按住时长的 normal 档就系统性误报。

### 修后 soak 结果（两档均 0 问题）

| 场景 | fast | normal |
|------|------|--------|
| static / thin（各 20 次） | 20/20，inRect 全对 | 20/20，inRect 全对 |
| shift 移位（10）/ overlay 遮挡（8）/ smooth 平滑滚动（10） | 全命中 | 全命中（overlay 8/8 全走 locator 回落：复验发现遮挡不盲按，等遮罩退场——设计行为） |
| anim 移动目标（20） | 20/20，8.2s | 19/20，16.9s（1 次真脱靶：verify 与按下之间目标仍在动，可重试） |
| spa 延迟渲染 | 1/1 | 1/1 |
| churn（10 开关标签 + 12 截图） | tabs=1，截图=8（上限生效） | 同 |
| suspend/resume ×2 | ~110ms 挂起 / ~0.8–1.1s 恢复，恢复后点击命中 | 同 |

**站点视角的时序对照（normal 档 static 实测样本）**：20 个 mousemove 时间戳全不同（唯一率 1.0），间隔 2.5–62.2ms（中位 31.6），到达后停留 116.6ms 再按，按住 93.5ms 松开——与真人节奏一致；fast 档 moves~2、同帧批量（速度优先的取舍，时间戳唯一率 0.8–0.95）。所有事件 isTrusted=true。

### 引擎延迟对比（bench-engine.mjs，改前→改后 p50）

| 动作 | 改前 | 改后 | 说明 |
|------|------|------|------|
| 冷启动 | 538ms | 537ms | 持平 |
| navigate /article（内容页） | 1001ms | 978ms | 正文≥200 字符早退，无回归 |
| navigate /simple | 1110ms | 1137ms | governor 主机间隔主导，噪声范围内 |
| navigate /spa（空壳） | 1290ms | 1229ms | 现在**正确等到控件渲染**（修前虽快但快照缺按钮） |
| navigate /blank（0 元素） | 1092ms | 1265ms | 空壳等待是正确性代价（n=2，±抖动） |
| snapshot（simple/list/heavy） | 0.9–8.3ms | 1–7.4ms | 持平（interactive 计数 O(1)） |
| click ref | 34.5ms | 33.4ms | 持平 |

结论：observe 门控改动没有给内容页/常规页带来延迟回归；只有凭空壳页多等渲染（这是修 bug 的应付成本）。导航延迟的大头仍是 governor 礼貌间隔（900ms+抖动），属设计取舍。

### 实战后的使用建议

- 风控敏感站点：`DSH_BROWSER_HUMANIZE_PROFILE=normal`（+`DSH_BROWSER_MIN_CLICK_HOLD_MS=80` 可选）。实测代价 ~400–700ms/点击，换来站点视角完全人类化的时序。
- 速度优先：fast 档保持原速，坐标/命中正确性与 normal 一致。
- 持续动画的目标偶尔脱靶是物理事实（按下瞬间目标已移动），调用方按快照重试即可；不要为它加长等待。
