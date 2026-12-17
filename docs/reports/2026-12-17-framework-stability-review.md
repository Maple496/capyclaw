# 框架稳定性 / 性能 / 单一真源与单一职责审查报告

日期：2026-12-17
范围：`layers/l0-foundation`、`layers/l1-drivers`、`layers/l2-libraries`、`layers/l4-shell`、`tooling/`、`scripts/`、`meta/`、`.github/workflows/`。
方式：六个方向并行只读源码深审 + lead 逐条回读核实；实际运行 `test:all:report`、`test:stability`、`test:scripts`、`check`。审查阶段未改动任何源码。

## 一、总体结论

**架构设计与治理意识是好的，但离「足够稳定、足够高性能」还有明显距离。**

| 维度 | 评价 | 依据 |
|---|---|---|
| 分层与职责设计 | 较好 | L0–L4 分层清晰；标签真源、文件中心、可见性协议等已有明确的单一入口与契约测试 |
| 运行时稳定性 | **不足（需先修 P0/P1）** | 进程误杀风险、长连接 120s 截断、宿主主线程同步锁/全量写盘、并发竞态（加载器唯一接口重挂、注册表锁、原子写兜底）、资源无界增长 |
| 性能 | **不足** | 每次写工具调用触发跨进程锁 + fsync + 全量 JSON 写；每次未锁定会话工具判定都读盘解析整份 session-state；portal 台账每次工具调用全量读写；file-center 128MB 内存缓冲 + 同步哈希；客户端存在多个全量 DOM 观察器与永久轮询 |
| 单一真源 | **部分破坏** | 12 个构建成员 vs 21 个闭包包未全量校验；多个 artifact 闸仍扫已不存在的 `artifacts/suites`；技能解析器两份且已分叉；chat-slot 内嵌 window-kit 副本；6 处服务解析/2 处面板判定/2 处台账格式；CI 引用 8 个已删除脚本 |
| 单一职责 | **部分破坏** | `service-broker/lib/engine.mjs`（~1200 行）承担规格/拉起/归属/健康/守护/持久化；L0 中出现 profile 目录扫描与套件包名硬编码；客户端多个包各带一套 DOM 探测与调度 |

实测基线（Windows，Node v25.2.1，npm 11.6.2）：

- `npm run test:all:report`：**22/22 通过**。
- `npm run test:stability`：45 项，**38 通过 / 0 失败 / 7 skipped**（`scripts/test/framework-resources.test.mjs` 指向已不存在的 `artifacts/suites/ppt/...`）。
- `npm run test:scripts`：**55 通过**。
- `npm run check`：全链通过（但见 P0-4：多道闸存在绿色盲区）。
- **CI 当前必然失败**：workflow 调用的 8 个 npm 脚本已不存在。

> 说明：单测全绿并不等于足够稳定。以下问题大多不在现有测试覆盖范围内。

---

## 二、P0 / P1 发现（按风险排序）

### P0-1 进程管理可能误杀无关进程或产生双实例

- `layers/l2-libraries/capyclaw-host-shell/src/start-safe.mjs:21,38-57,71-94`：写死检查并强杀 `[3080, 3081]`，`netstat` 用子串匹配端口后直接 `taskkill /F` / `SIGKILL`，没有任何身份校验；而 `auth-proxy.mjs:46-47` 的端口可由 `DSH_UP_PORT`/`DSH_PROXY_PORT` 覆盖——覆盖后既不检查真实端口，又可能误杀占用默认端口的无关程序。
- `layers/l2-libraries/capyclaw-host-shell/src/single-instance.mjs:8-34`：`existsSync` → `writeFileSync` 的 TOCTOU 锁，且仅凭 PID 存活判断，PID 复用会永久拒绝启动；`auth-proxy.mjs:170,292` 先 spawn dsh 再拿锁。
- `layers/l2-libraries/capyclaw-host-shell/src/process-manager.mjs:14-20,39-58` 与 `layers/l2-libraries/capyclaw-portal/lib/portal-darwin.mjs:122-155`：同样仅凭 PID 信号/强杀，未校验进程身份（broker 已有 `processIdentityAsync` 可复用）。
- 修复：端口从同一环境变量真源推导；杀进程前校验身份；复用 `service-host` 已加固的锁实现（`openSync('wx')` + token + 健康探测），先拿锁再 spawn。

### P0-2 auth-proxy 会在 120 秒截断任何长响应/流式响应

- `layers/l2-libraries/capyclaw-host-shell/src/auth-proxy.mjs:119-129,214,231,243`：每个上游请求挂 `AbortSignal.timeout(120000)`，该信号在 `ur.pipe(res)` 流式期间持续生效。长回合、SSE/HTTP 流、大文件下载都会在中途被“socket hang up”。
- 同文件 `:250`：`res.on('close')` 无条件 `up.destroy()`，正常响应结束也会触发（Node ≥16 close 在完成后触发），导致上游 keep-alive 连接每次都被拆掉，无连接复用。
- 同文件 `:260-283`：WebSocket 隧道没有 `close/end` 互相关闭，也没有空闲超时，客户端异常断开可留下上游半开连接。
- 同文件 `:133-135,188-195`：stdout token 捕获与脱敏按 chunk 正则匹配，token 跨 chunk 时捕获失败或泄漏片段。
- 修复：连接/响应头/空闲超时分离，响应头到达后改用空闲计时；正常结束时不要销毁上游；WS 双向关闭 + 超时；stdout 用行缓冲。

### P0-3 宿主主线程上的同步写盘/文件锁位于高频热路径

- **每次写工具调用都写会话状态**：`layers/l0-foundation/capyclaw-plugin-kit/src/store/session-mode.mjs:169-194` 给每个写工具套守卫；`session-state.mjs:84-94,129-152` 的 `claimSessionMode` 即使会话已是同种类也会走 `mutate` → `withFileLock` + `fsyncSync` + `readFileSync` + `JSON.parse(JSON.stringify(state))` + 原子重写整份 JSON。
- **文件锁是同步忙等**：`layers/l0-foundation/capyclaw-plugin-kit/src/util/fs-lock.mjs:73-83`（`Atomics.wait`，默认超时 10s），锁争用时整个宿主事件循环冻结。
- **未锁定会话的每次工具判定都整文件读盘**：`layers/l1-drivers/capyclaw-tool-host/src/mode-gate.mjs:139-161` 只缓存非空锁；`null` 不缓存，于是 `when`/`guard` 对每个领域工具、每一步都要 `getSessionMode` → `readFileSync` + `JSON.parse` 整份 `session-state.json`。
- **portal 台账每次工具调用全量同步读写**：`layers/l2-libraries/capyclaw-portal/lib/ledger.mjs:116-121,139-178` 在热路径做 `readFileSync` + `JSON.parse` + 排序 + `writeFileSync` + `renameSync`（由 `foundation/lib/workbench/faces.mjs:307-308` 与 `service-broker/lib/engine.mjs:768-769` 调用）。
- **workbench HTTP 写路径在请求处理里用同步锁，且未捕获 rejection**：`layers/l4-shell/capyclaw-workbench/lib/host.mjs:138-144` 的 `.then` 没有拒绝分支、`handle` 无 try/catch；`tab-store.mjs:51-61,77-81` 的 `getMeta/setMeta` 走同步锁，超时或写失败会让请求悬挂、客户端永久等待。
- 修复：会话模式判定加进程内缓存（含空值，带失效/版本号），同种类 claim 不落盘；把锁和写盘改为异步/排队；台账改内存计数 + 防抖/追加写；HTTP 路径禁止同步锁，并包住所有异常返回 500。

### P0-4 构建/发布/CI 的“绿色闸”存在结构性盲区

- **CI 必红**：`.github/workflows/ci.yml:41-74` 调用 `assemble`、`release-all`、`verify:delivery`、`check:assemble`、`d:check`、`verify:standalone`、`test:e2e`、`verify:install` 共 8 个已在 `package.json` 删除的脚本；workflow 仍描述已迁出的 suite 流水线。
- **拼装新鲜度只看 12 个成员，不看 21 个依赖闭包**：`layers/l0-foundation/capyclaw-framework/package.json` 的 `dsh.framework.members` 为 12 项，而 `artifacts/framework/package/node_modules/@capyclaw` 实际有 21 个包（`tool-host`、`foundation`、`plugin-kit`、`service-host`、`asset-service`、`editor-host`、`service-broker`、`portal`、`portal-hud-host` 不在 hash 内）。`tooling/build/assemble-framework.mjs:145-163` 的 `sourceHash` 因此漏掉这 9 个包的源码变化；`--check`（`:253-268`）也只比对成员存在性，不校验闭包内容。
- **多道闸扫的是已不存在的目录却报绿**：
  - `scripts/checks/check-component-versions.mjs:48-67` 只扫 `artifacts/suites`，该目录已随套件迁出 → 输出“25 个源组件、产物与声明一致”，实际零产物被检查；框架产物里 vendored 的组件无人校验。
  - `tooling/build/check-image-admission.mjs`、`scripts/checks/check-duplicate-helpers.mjs:183-185` 同样指向 `artifacts/suites`。
- **发布前不做全量检查**：`scripts/release/release-framework.mjs:88-124` 只做 assemble → `--check` → pack → self-contained → 真机验证，不跑 `npm run check`、不查工作区干净、不查 lockfile。
- **其他真源漂移**：`check-layers.mjs:41-42` 硬编码禁止根而不读 `meta/architecture.json`；`check-foundation-only.mjs:37` 硬编码 `CURRENT_PHASE='P0'`；`meta/capyclaw-registry.json`（25 个包）与“npm 只发布 framework”的规则并存；`tooling/tools/capyclaw-plugin-validator/lib/index.mjs:40-50` 版本表硬编码且已过期；`package.json` 里 `@capyclaw/framework` 依赖仍钉 `0.1.0` 而工作区是 `0.1.11`。
- **测试覆盖缺口**：`test:all` 不含 `test:stability`；`scripts/test/runtime-drift.test.mjs` 不在 `test:scripts`；`caption-map`、`plugin-drop`、`skin-clean` 带测试目录但没有 `scripts.test`，从未被统一执行；`scripts/test/framework-resources.test.mjs:19` 指向已不存在的套件产物，6 项全跳过。
- 修复：把 workflow 收敛到当前框架流水线并补 `permissions`；`sourceHash` 覆盖完整闭包；artifact 闸改扫 `artifacts/framework/package/node_modules/@capyclaw` 且找不到产物必须红；release 前置 `npm run check` + 干净树 + lockfile 校验；把所有“有测试的包/脚本”纳入 test:all 与 CI，skipped 在 CI 里视为失败。

### P0-5 文件中心：SSRF/任意文件读取 + 大请求同步处理 + 无自动 GC

- `layers/l4-shell/capyclaw-file-center/src/routes.mjs:117-137` 接受任意 `body.path` 与 `body.url`；`src/ingest.mjs:82-96,142-170` 对 `path` 直接 `path.resolve` 后读取（无根目录/白名单），对 `url` 直接 `fetch(..., { redirect: 'follow' })`（无内网/回环/元数据地址拦截）。任何能触达本地 `/capyclaw/files` 的调用方都可读宿主可读文件或做 SSRF，并再经 `/files/<id>` 下载。
- `routes.mjs:19,21-39,139-151`：默认 JSON 上限 128MB，`bodyBuffer` 全量进内存后再 JSON/base64 解码再同步 `sha256`/写盘；`src/store.mjs:205-223,277-287` 也用 `readFileSync`/`writeFileSync`。并发大上传可 OOM 或卡死主线程，且无请求体超时。
- `src/store.mjs:565-613`、`lib/host.mjs:49-57,88-90`：GC 只有手动 HTTP/工具入口，从不定时执行；`tmp` 物化副本和软删 blob 会无限增长。
- `store.mjs:358-371` 的 `put` 去重是 check-then-insert 且表无唯一索引，并发可产生重复条目；`store.mjs:205-208,433,478-492` 只按大小复用/校验 blob，同长度损坏字节会被信任；`copyEntryBytes` 直接写目标，并发/崩溃可留半截文件。
- `routes.mjs:156-159`：GC 请求体解析失败被 `.catch(() => ({}))` 吞掉，反而按默认参数执行 GC。
- 修复：`path`/`url` 改为显式配置才允许并限制来源；流式落盘+哈希；合理限制大小并加超时；启动即跑 + 周期 unref GC（带单飞）；加唯一索引与 sha 校验、临时文件+rename 原子物化。

---

### P1（稳定/性能/真源，按类归并）

**生命周期与并发**

1. `layers/l0-foundation/capyclaw-foundation/abi/loader.mjs:168-171,197-203,85-113`：唯一接口（`workbench@1`、`own-server@1`、`service-provider@1`、`runtime-driver@1`）的占用要等旧实例异步 cleanup 完成才释放；`displacing` 重挂时新 `mount` 仍会撞 `uniques.has(key)` 抛 `E_DUP_INTERFACE`，快速 toggle/热重载仍可能失败。
2. `layers/l0-foundation/capyclaw-foundation/abi/spec.mjs:244-257`：`waitForCapabilities` 的 `setTimeout` 链最长 8s，未 `unref`、不可取消；插件/内核卸载后仍会继续挂载。
3. `layers/l0-foundation/capyclaw-foundation/lib/subsystems/net.mjs:105-144`：`sharedHost` 在 listen 前就缓存，listen 失败后 `listening` 永久是 rejected promise，且不会重置/重建，此后所有 HTTP 插件挂载都失败直到重启内核。
4. `layers/l0-foundation/capyclaw-plugin-kit/src/util/fs-lock.mjs:120-128`：`writeJsonAtomic` 在 Windows rename 失败时先 `rmSync(file)` 再 rename，第二次失败会丢失唯一副本；读侧 `readJson` 把任何读/解析错误（含暂时缺失）都当 fallback。
5. `layers/l0-foundation/capyclaw-plugin-kit/src/store/journal-store.mjs:15-31,56-67`：固定 `<file>.tmp`、无锁；损坏 JSON 被静默当空文档，下次保存会覆盖证据。
6. `layers/l1-drivers/capyclaw-service-broker/lib/discovery.mjs:88-101`：锁文件 `open('wx')` 后分两步 `writeFile`；竞争者在文件刚创建未写入时读到空内容 → 判定 stale → `unlink` 抢锁，两边同时进入读改写；`finally` 无条件 unlink，不校验 token 归属。
7. `layers/l1-drivers/capyclaw-service-broker/lib/engine.mjs:427-443,791-802,811`：配置变更且无法证明归属时只返回一次 `staleConfig` 警告，`_adopt` 却写入新 specHash，下次 up 静默复用旧进程；`processIdentityAsync` 瞬时失败会把 owned 进程降级为 borrowed 并删收据，之后既停不掉也不自愈。
8. `engine.mjs:974-980,1078,1119-1137`：gurad 扫描持 `_sweeping` 直到所有重启完成（单个 up 默认等 20s），一个慢重启会拖住全部服务的存活检查；`engine.mjs:1215-1233` 的 `shutdown` 不等在途 `_upLocks`，可能在 stopAll 后留下孤儿进程。
9. `engine.mjs:536,700,740,886`：Windows 下 `spawnSync('taskkill', ...)` 最长 10s 阻塞事件循环；`shutdown` 逐个串行执行。`engine.mjs:204-218` 日志轮转只在 spawn 时检查，长驻服务的日志可无限增长。
10. `layers/l0-foundation/capyclaw-plugin-kit/src/editor/shadow.mjs:134-163,171-208`：launch 在多个 `await`（Chromium 启动、30s goto）之间不检查 `disposed`/占位是否已被移除，dispose 后可能留下无人引用的 Chromium 进程。
11. `layers/l2-libraries/capyclaw-suite-kit/src/workbench.mjs:340-352`：`closeCreatedResources`（assetStore/store/app 关闭）只在 listen 前失败路径调用；正常 `stop()` 与 listen 后异常路径只调 `beforeStop` + `info.stop()`，store/assetStore 泄漏。
12. `layers/l2-libraries/capyclaw-suite-kit/src/manifest.mjs:97-109`：`seen` 在兄弟递归间共享且不删除，菱形依赖（A→B、A→C、B/C 共享 D）会被误报为循环引用；无深度上限。
13. `layers/l2-libraries/capyclaw-suite-kit/src/manifest.mjs:23-42`：`versionSatisfies` 的 caret/tilde 对 0.x 语义错误（`^0.2.0` 接受 `0.5.0`），而整个生态都是 0.x；预发布版本解析为 NaN。

**功能/性能**

14. `layers/l1-drivers/capyclaw-tool-host/src/index.mjs:467-472`：`createToolHost` 只把 `config.getWorkStore` 传给 `createModeGate`，丢掉 `config.catalog`；`mode-gate.mjs:316-323` 的 `catalogActive` 还要求 `setDeferSupport`，而全仓无调用者 → 文档宣称的按需工具目录/`tool_search` 静默失效。
15. `mode-gate.mjs:276-288`：延迟刷新用单个全局 boolean，同一 tick 内第二个 domain 的 `declareTools` 直接被跳过，锁定领域看不到新工具。
16. `layers/l1-drivers/capyclaw-gateway/lib/index.mjs:294,309,355-360`：每个产物/静态资源请求都 `readStore()`（同步读 + 解析整份 `gateway.json`）；写路径（`:406,425,456,484`）无锁读改写。
17. `layers/l1-drivers/capyclaw-service-host/src/index.mjs:303-334`：静态缓存覆盖已有 key 时未扣减旧字节数（`evict(data.length)` 只按新尺寸驱逐，随后 `cacheBytes += data.length`），字节计数单调上涨，超过上限后每次命中都先清空缓存，等于缓存永久失效。
18. `layers/l1-drivers/capyclaw-editor-host/src/index.mjs:35-50`：静态缓存只限 64 个条目，无字节上限，每个条目同时持原文与 `gzipSync` 结果；首次命中在请求路径同步 `statSync/readFileSync/gzipSync`。
19. `layers/l1-drivers/capyclaw-asset-service/src/index.mjs:114-125`：`metaCache` 无上限；`has()` 走完整 `get()`（读全量并哈希）。
20. `layers/l4-shell/capyclaw-portal-hud-host/index.js:316-377`：`/state` 每请求在命中缓存**之前**先 `readLedger()` 两次、`readRegistration()`（同步读 profile `package.json` 与所有 bundle 的 `dsh-suite.json`）；内容探测是逐行串行 await，无单飞去重，多窗口轮询会放大。
21. `layers/l4-shell/capyclaw-workbench/lib/running-tabs.mjs:140-161`：`listSessions()` 抛错时 `activity` 保留上一拍旧值，`/state` 仍下发，客户端继续显示过期运行徽标/关闭确认。
22. `layers/l4-shell/capyclaw-workbench/lib/workspace-attach.mjs:73-103,114-147`：两个 reconciler 每 5s 各扫一遍全部会话；workspace 补登记对每个未匹配会话再调 `registry.list()`，整体 O(会话×工作区)；`handled` 仅内存且无上限，宿主重启后用户手动移出的会话会被重新挂回。
23. `layers/l4-shell/capyclaw-workbench/lib/tab-store.mjs:26,49,56-61,70-83`：超过 500 个标签时静默丢弃最早的（违反“标签只能人为关闭”），且 `rev` 仅内存、不持久化；每次 `list()` 全量解析状态文件，读不在锁内、写是锁内 RMW，跨进程可丢更新。
24. `layers/l4-shell/capyclaw-session-keeper/client/client.js:270-291,317-331`：`pullState` 的 fetch 无 `AbortSignal`/超时，`pollBusy` 只在链尾复位；一次挂起会永久停止标签同步。`unmanage` 不等待 `post('close')` 结果就归档空白会话。

**客户端性能与资源泄漏**

25. 四个包各自对 `document.body` 子树挂 `MutationObserver` 且回调做 DOM/布局工作：
    - `layers/l4-shell/capyclaw-portal-hud/client/client.js:1466-1491`（观察者 + 500ms 轮询双跑；回调里做服务查找 + `querySelector`）。
    - `layers/l4-shell/capyclaw-chat-slot/client/client.js:1154-1164`（每次 mutation 先 `KIT.conversationRoot()` 全量扫描）。
    - `layers/l4-shell/capyclaw-caption-map/client/client.js:1441-1446,1575-1576`（第二个观察者完全无防抖，回调同步 pass，多轮 `getBoundingClientRect` 读后写导致强制同步布局）。
    - 流式输出期间每来一个 DOM commit 都放大成多次全页探测。
26. `portal-hud/client/client.js:2274-2287`：700ms 无限 `setTimeout` reconciler 做 `stageRegion()`（多次 `getBoundingClientRect`/`getComputedStyle`/`querySelectorAll`），即使 React 已接管舞台也在测量（早退判断在测量之后），且不判断页面不可见。
27. `layers/l4-shell/capyclaw-session-tabs/client/client.js:842-849`：永久 500ms `ANCHOR_POLL_MS` 轮询，找不到挂载点时每拍走 `findPanelHost()` 祖先遍历 + `getBoundingClientRect/getComputedStyle`。
28. `chat-slot/client/client.js:1066,1169-1172`：`resizeObserver.observe(box.el)` 每次 `place()` 都观察新列节点，旧节点从不 `unobserve`，React 换列后旧节点（及其子树）被观察者保留。
29. `chat-slot/client/client.js:44-380`：内嵌了一份 `KIT_FALLBACK`（window-kit 的 largestVisible/mainPanel/sidebarPanel/conversationAnchor 等实现），且已与 window-kit 分叉（sidebarPanel 回退层级不同）；外部模块正常时走一份、缺失时走另一份。
30. 服务/面板判定重复：`portal-hud:1409-1428,1521-1540`（同文件两套 service 解析）、`chat-slot:771-783,785-794,1214`（`reflect.get('layout.panelInfo')` 带点路径与其它处逐段解析语义不同，可能永远拿不到服务）、`session-tabs:650-663`、`session-keeper:74-90`、`plugin-drop:274-283` 各写一份；`globalPanelActive` 在 portal-hud 与 chat-slot 各一套。
31. `portal-hud/client/client.js:972`：`stageRegion` 取第一个 `[data-conversation-content]`，而 window-kit 用“可见最大”选择；存在隐藏 0 尺寸旧节点时舞台会错误占满主区。
32. `portal-hud` 的 StageDriver 内容闸 effect（`:1890-1951`）每次 1.5s 轮询都因新对象引用重跑，并无条件 `emitStage()` 派发 CustomEvent（无消费方）。
33. `portal-hud` 的 700ms 兜底 `ensureImperativeIdle` 与 React 接管路径并存期间会反复摘/挂占位节点；`chat-slot` 的 `window.__CAPYCLAW_CHAT_DOCK_OWNER__` 只写不读，属已死握手。

**单一真源（已漂移/重复）**

34. 技能解析器两份：`layers/l0-foundation/capyclaw-foundation/lib/skill/scan.mjs:15-59`（支持 BOM、块标量 `|`/`>`）与 `layers/l0-foundation/capyclaw-plugin-kit/src/skills/provider.mjs:9-25`（单行正则、不支持），两个包都导出 `createSkillProvider`，同一 SKILL.md 结果不同。
35. L0 混入宿主布局：`layers/l0-foundation/capyclaw-foundation/lib/workbench/faces.mjs:302-341` 的 `loadPortalFallback` 硬编码 `profiles/*` 扫描与 `core/ppt-suite/canvas-suite/browser-suite` 包名；生产路径 `resolve` 不含 portal，每次工作台启动都会走这里并同步扫盘、重复 dynamic import。
36. 能力表双写：`layers/l0-foundation/capyclaw-foundation/lib/host/caps.mjs:22-53` 大多硬编码方法与服务，只有 `os.plugins` 引用 `lib/host/contract.mjs:8-28` 的 `HOST_SERVICE_CONTRACT`；`kernel.mjs:95-99` 每次能力查询都 `assertHostContract`（内部调用两次 `capabilities()`）再取一次，`report()`/mount 内还多次重算能力表。
37. 协议常量三份：`foundation/abi/visibility.mjs:26-61`、`foundation/client/visibility.js:42-47`、`window-kit/client/client.js:796-803`；已有 parity 测试兜底，但仍是靠测试维持的复制。
38. 台账路径/格式两套：`layers/l2-libraries/capyclaw-portal/lib/ledger.mjs:33-38,99-123` 与 `layers/l4-shell/capyclaw-portal-hud-host/index.js:48,68-76` 各自解析 `portal-ledger.json`，后者忽略 `DSH_PORTAL_LEDGER` 与归一化/去重/截断规则。
39. `meta/plugin-contracts.json` 中 `@capyclaw/portal` 退役条目重复登记两次（“同一包的第二次登记＝第二份真源”自己的规则被违反）。
40. 构建/文档/脚本残留：`scripts/bootstrap.mjs:62,67-70` 调用/提示不存在脚本；`scripts/README.md` 仍描述 `scripts/build-all.mjs`、`e2e-all.mjs`；`tooling/scripts/legacy-artifact-checks/` 大量引用已删除目录；validator 版本表过期。

---

## 三、单一真源 / 单一职责专项判断

**真正守住的（值得保留）**

- 顶栏标签：`capyclaw-workbench/lib/tab-store.mjs` 为唯一写源，客户端只读投影；`running` 宿主专用；`test/rule-contract.cjs` 钉死。
- 文件入库/存储：工具面与 HTTP 面共用同一 store；外部附件不复制字节进中心 blob。
- 可见性协议：`capyclaw-foundation/client/visibility.js` 单一客户端字节，各 UI 不自带副本，`check:visibility` 有闸。
- 能力路由卡：单一来源 `tool-host/src/mode-gate.mjs`，有契约测试。
- 分层依赖方向：`meta/architecture.json` + `check:layers` 约束；`check:duplicates` 对八类助手做唯一性检查（但仅覆盖到已登记模式）。

**已经破的（按影响排序）**

| 破坏点 | 两个/多个真源 | 直接后果 |
|---|---|---|
| 拼装新鲜度 | 12 个 members vs 21 个闭包包 | 改 tool-host/foundation 等 9 个包后 `check:assemble:framework` 仍绿，发布旧代码风险 |
| 产物校验闸 | 闸仍扫 `artifacts/suites`，真实产物在 `artifacts/framework` | 组件版本/图像准入/重复助手“绿”但零覆盖框架产物 |
| CI/发布入口 | workflow 调 8 个不存在脚本；release 不跑 check | 安全网失效；可能带着漂移发版 |
| 会话状态 | mode-gate 读盘 + session-state 多次读写；tab-store 读不在锁内 | 性能损耗 + 跨进程丢更新 |
| 技能解析 | foundation 版与 plugin-kit 版已分叉 | 同一技能在不同入口行为不一致 |
| 客户端探测 | chat-slot 内嵌 window-kit 实现；6 处服务解析；2 处面板判定；2 处舞台区域算法 | 同屏不同入口判断不一致，修一处漏一处 |
| 台账 | portal/ledger.mjs 与 portal-hud-host 各自解析 | 配置覆盖失效、显示与记录不一致 |
| 能力探测 | caps.mjs 与 host/contract.mjs 各写方法清单 | 改契约需双改，易漂移 |
| 协议常量 | abi/visibility、visibility.js、window-kit 三份 | 靠 parity 测试维持，不是结构保证 |
| 清理/生命周期 | suite-kit workbench 正常 stop 与失败清理两套路径（后者才关 store） | 正常卸载泄漏 |

**职责过载的热点**

- `layers/l1-drivers/capyclaw-service-broker/lib/engine.mjs`（约 1200 行）：规格规范化、拉起/接管、身份/归属、健康探测、守护扫描、日志轮转、注册表持久化、控制面编排都在一个类里，任何一处改动都可能影响全部生命周期。
- `layers/l4-shell/capyclaw-portal-hud-host/index.js`（约 688 行）：路由 + 台账解析 + profile/manifest 扫描 + 探活 + 内容探测 + 缓存 + claim 写。
- `layers/l4-shell/capyclaw-file-center/src/store.mjs`（约 572 行）：SQLite 访问 + blob 文件 + 去重 + 物化 + library 视图 + GC。
- 客户端单文件：`portal-hud/client/client.js`（约 2300 行）、`caption-map/client/client.js`（约 1550 行）、`chat-slot/client/client.js`（约 1220 行）、`session-tabs/client/client.js`（约 990 行），各自同时承担布局探测、调度、协议、渲染与清理。
- L0 通用层出现宿主 profile 布局与套件包名（`faces.mjs:318-341`）。

---

## 四、性能结论

没有在本轮跑 `scripts/perf/*`（需要 Chromium）。仅凭源码可以确定的高成本路径：

1. **每个写工具调用**：跨进程文件锁（可能 `Atomics.wait`）→ fsync → 读整份会话状态 → 克隆 → 写整份 JSON。随会话数增长线性变慢，且阻塞宿主事件循环。
2. **每个 agent step 的工具面判定**：未锁定会话对每个领域工具执行一次整文件读 + JSON.parse（`mode-gate.mjs` + `session-state.mjs`）。
3. **每次工具调用**：`portal.recordActivity` 整份台账读 + 排序 + 写 + rename。
4. **每个静态资源请求**：gateway 读解析 `gateway.json`；service-host 缓存失效后每次重读（缓存字节计数泄漏导致永久失效）；editor-host 首次/变更命中同步 gzip。
5. **file-center**：128MB 内存缓冲 + 二次编码拷贝 + 同步 sha256/写盘；`stats` 与启动时同步遍历全部 blob。
6. **客户端空闲成本**：portal-hud 500ms tick + body MutationObserver + 700ms 舞台扫描；session-tabs 500ms anchor 轮询；caption-map 两个观察者；chat-slot body 观察者 + ResizeObserver 泄漏。流式回复期间这些探针叠加，强制同步布局会导致持续掉帧。
7. **服务端轮询**：workbench 两个 reconciler 每 5s 各全量扫会话；workspace 补登记 O(会话×工作区)；portal-hud-host `/state` 在缓存前读盘且串行探测。

结论：**当前性能不足以称为“高性能”**，主要不是算法复杂度问题，而是同步 IO/锁放在热路径、无界缓存/日志/磁盘增长、以及客户端高频全量探测。

---

## 五、建议修复顺序

**第一批（P0，先止血）**

1. 修 CI 与发布闸：workflow 收敛到当前脚本；补 `permissions`；`sourceHash` 覆盖完整依赖闭包；artifact 闸改指向 `artifacts/framework` 并在零产物时报红；release 前置 `npm run check` + 干净工作区 + lockfile；把 `test:stability`、`runtime-drift`、`caption-map/plugin-drop/skin-clean` 测试接入 `test:all` 与 CI（CI 中 skip 视为失败）。
2. 进程安全：端口/锁配置统一到环境变量真源；所有杀进程/发信号前校验身份；复用已加固的单实例锁且先拿锁再 spawn；`start-safe` 不再盲杀外部服务。
3. proxy 可靠性：连接/响应头/空闲超时分离（移除 120s 总超时截断流）、正常响应不销毁上游、WS 双向关闭 + 空闲超时、stdout 行缓冲。
4. 热路径去同步写：会话模式判定缓存（含空值）+ 同种类不落盘 + 异步锁；门户台账内存化/防抖；workbench HTTP 全路径 try/catch 与异步锁。
5. 文件中心：限制 `path/url` 来源（默认关闭，防 SSRF/任意读）；流式写入与超时；自动 GC；唯一索引与 sha 校验；原子物化。

**第二批（P1，稳定性/真源）**

6. 加载器唯一接口重挂排队；能力等待可取消；net listen 失败可重试；`writeJsonAtomic` 不再先删目标；JournalStore 唯一临时文件 + 锁；discovery 锁先写内容再可见/校验 token；shadow launch 可取消。
7. suite-kit：所有退出路径统一 `closeCreatedResources`；manifest 循环检测改为递归栈 + 深度限制；修正 0.x 版本语义。
8. broker：`staleConfig` 持久化；身份探测瞬时失败不降级所有权；shutdown 等在途 up；扫描不被慢重启阻塞；异步/并行 kill；日志周期轮转。
9. tool-host：转发 `config.catalog` 并接线 `setDeferSupport`（或删除该特性）；`declareTools` 迟到刷新改为待刷新 domain 集合。
10. 客户端收敛：把 DOM 探测/调度/服务解析/面板判定抽到 window-kit 单一实现（删除 chat-slot 内嵌副本）；改为观察具体会话/标题栏节点或属性，合并 rAF/防抖；portal-hud 舞台在 React 接管后停止测量并处理 `document.hidden`；session-tabs anchor 改事件驱动或退避轮询；修复 ResizeObserver 旧节点泄漏与 session-keeper 无超时/无 disposed 守卫。
11. 其他：gateway 读加短 TTL 缓存、写加锁；service-host 修正缓存字节扣减；editor-host 加字节上限/懒 gzip；asset-service `metaCache` 有界、`has()` 用 stat；portal-hud-host 缓存检查前置 + 并发探测单飞 + 失败时清空 activity；tags 超限明确拒绝或上报而非静默丢弃、rev 持久化；workspace 单次快照复用以消除 O(N×M)。

**第三批（P2，清理与收口）**

12. 技能解析器只留一份（plugin-kit 改为 re-export foundation 实现），补 parity 契约测试。
13. 能力探测由 `HOST_SERVICE_CONTRACT` 单表驱动，并缓存能力快照；`loadPortalFallback` 移出 L0 或由宿主显式提供 portal 服务。
14. 删除/更新残留：bootstrap 与 scripts/README、legacy artifact checks、validator 版本改从 package.json 读取并接入 check；meta registry 明确其“结构目录”定位或收窄为 framework；修正 framework 依赖版本；去掉 plugin-contracts 重复条目；删除死握手全局变量。
15. 客户端协议常量由构建期注入或从 foundation 导出，不再手抄。

---

## 六、复核说明

- 所有列出的代码证据均经 lead 亲自回读确认（除少数明确标注为“子审提供、同文件可定位”的次要项）。
- 审查期间仅新增本报告文件，未修改任何运行时代码或测试。
