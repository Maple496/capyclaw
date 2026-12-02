# 高速通道优化与量化测试报告（2026-11-25）

> 目标：在**不改工具名/schema/契约版本/op 语义/公共 API** 的前提下，把「AI ↔ 底座 ↔ 套件」链路里仍有余量的热路径做实质优化，并用真实运行数据给出 before/after。
> 三轨并行：底座（asset-service + service-host）、PPT、Browser。所有数字来自本机真实运行（Node v25.2.1 / win32），非估算。

## 0. 一页结论

| 轨 | 最强收益（中位） | 主要机制 |
| --- | --- | --- |
| 底座 asset-service | `http_head_1mb` **−70.9%**（1.22→0.35 ms）<br>`get_1mb` **−51.3%**（0.84→0.41 ms）<br>`http_get_5mb` **−34.7%**（20.5→13.4 ms） | (size,mtime) 校验缓存跳过重哈希；去重命中跳过 meta 写；HEAD 只 stat；>1MB 流式 pipe |
| 底座 service-host | `http_static_small` **−41.7%**（258→150 µs）<br>`dispatch_post` **−42.1%**（1.9→1.1 µs）<br>`http_healthz` **−38.4%**（192→118 µs） | dispatch 同步快路径；静态读缓存（stat 校验）；`/s/` 守卫；origin 判定缓存 |
| PPT | `route_get_ms_25` **−67.5%**（2.27→0.74 ms）<br>`outline_tool_25` **−61.3%**（1.64→0.63 ms）<br>`write/edit_tool_25` **−20~−24%** | 编译结果按会话+src 的 LRU memo；outline 紧凑投影；写后回填 |
| Browser | `tabs_list` **−98.1%**（0.337→0.006 ms）<br>`snapshot_latency` **−45.8%**（0.775→0.420 ms）<br>`click/fill` **−35%/−38%** | 快照全局编号直通；标签列表免全量 status；vault 摘要单读；端口面单真源 |

- **接口面零破坏**：18 个 browser 工具、ppt 工具与入参、契约版本、op 语义全部不变；唯一结构性改动是把 browser 引擎端口清单从「手抄镜像」变成 `engine.mjs` 导出的**单一真源** + parity 测试钉死。
- **诚实边界**：这些是桥/存储/投影层的本地开销；端到端延迟仍以 LLM API 往返 + 模型上下文为主，用户可感知的提升集中在「工具调用密集」的批量操作上。
- **交回后补修 2 个 bug**（授权后）：① `browser_upload` 经 relay/MCP 必失败（端口清单漏 `upload`）已修，端口方法面 18→19 并加回归；② `optimizations.test.mjs` 模块级改 env 污染同进程的 `headless-policy` 断言已修。

---

## 1. 背景与目标

你提出两点：

1. 「这套高速通道能不能继续优化」——现有设计已是三层（指令进程内直达 / 二进制走 sha256 对象仓库旁路 / 状态用 ref 与增量同步），需要找的是每层里仍然存在的重复计算与串行等待。
2. 「面向接口开发：接口稳定的情况下，改变内部结构的速度」——即接口优先不是口号，要有机制保证换内部实现时不动契约。

据此给三条子代理定下的硬约束：只改自己项目目录；不改工具名/schema/契约版本/op 语义/公共 API；**禁止改测试迁就改动**；不重启宿主、不动 `dist/verification` 与 profile 运行副本、不跑根级 build/assemble；基准脚本与 metrics JSON 持久化到项目 `bench/`；数字必须真实运行。

---

## 2. 底座轨：capyclaw-asset-service + capyclaw-service-host

### 2.1 asset-service（median ms，每项 N≥30；官方 after = run D，E 为复跑）

| 指标 | before | after | Δ | 机制 |
| --- | --- | --- | --- | --- |
| put_1mb_repeat | 1.0732 | 0.6612 | **−38.4%** | 去重命中跳过 meta write+rename |
| put_5mb_repeat | 3.3364 | 2.9974 | **−10.2%** | 同上 |
| get_1mb | 0.8384 | 0.4087 | **−51.3%** | (size,mtime) 校验缓存跳过全量重哈希 |
| get_5mb | 4.8115 | 3.3754 | **−29.8%** | 同上 |
| http_get_5mb | 20.5245 | 13.4027 | **−34.7%** | >1MB 流式 pipe |
| http_head_1mb | 1.2167 | 0.3541 | **−70.9%** | HEAD 只 stat+meta，不读数据/不算哈希 |
| put_1mb_cold | 2.1669 | 2.3429 | +8.1% | **无余量不改**：冷 put 系统调用与原实现完全一致，波动=环境漂移（复跑 −5.8%） |
| put_5mb_cold | 6.7791 | 7.7896 | +14.9% | 同上（复跑 −2.2%） |
| http_get_1mb | 3.2646 | 4.3761 | +34.0% | **≈持平**：store 仅占 ~0.4ms，loopback 噪声主导（5 轮 2.89–5.25），故 ≤1MB 保留整块发送 |

profile 证据：before 自耗时 `crypto hash update` 占 **30.1%**、read 13.8% ⇒ 重哈希是最大瓶颈；实测 Windows `stat` ≈0.14ms/次（`bench/probe-stat.mjs`），据此删除了 put 后无谓的缓存登记（+0.28ms）。

### 2.2 service-host（median µs）

| 指标 | before | after #1 | Δ | 机制 |
| --- | --- | --- | --- | --- |
| http_healthz | 192.0 | 118.2 | **−38.4%** | routes/get/post 同步快路径（免每请求 2 微任务） |
| http_metrics | 128.9 | 100.1 | **−22.3%** | 同上 |
| http_static_small | 257.8 | 150.4 | **−41.7%** | (size,mtime) LRU 读缓存（16MB/64 条，每请求 stat 校验） |
| http_static_large | 1260.8 | 1053.4 | **−16.4%** | 同上（512KB 免每请求读盘） |
| dispatch_post_origin | 1.9 | 1.1 | **−42.1%** | loopback origin 纯函数判定缓存 |
| dispatch_404 | 3.0 | 1.8 | **−40.0%** | 同步快路径 |
| http_session | 106.2 | 78.2 | **−26.4%** | `/s/` startsWith 守卫 + 快路径 |
| dispatch_shared_session | 3.0 | 2.7 | **−10.0%** | 共享宿主一次性 URL 复用 |
| dispatch_plain/prefix/session/301 | 1.4/1.8/2.3/2.0 | 1.3/2.1/3.8/1.9 | ≈持平 | µs 级调度噪声 ±50%，如实记录 |

### 2.3 改动与验证

- `layers/l1-drivers/capyclaw-asset-service/src/index.mjs`：校验缓存 get / 去重 meta 跳过 / stat() HEAD / open() 混合 GET（delete/gc 同步失效缓存）。
- `layers/l1-drivers/capyclaw-service-host/src/index.mjs`：dispatch 同步快路径 + `/s/` 守卫 + origin 缓存 + shared URL 复用 + 静态读缓存。
- 测试（未改任何测试）：asset **12/12**、host **17/17**，我方复核各自重跑通过。
- 公共语义逐字节保持：`/assets/<id>` 不可变、200 五头、POST 严格 base64、301 补尾斜杠、healthz/metrics 字段。
- 产物：`layers/l1-drivers/capyclaw-asset-service/bench/RESULTS.md`、`layers/l1-drivers/capyclaw-service-host/bench/RESULTS.md`（含 5 轮 after 原始数据与 cpuprofile）。

---

## 3. PPT 轨

### 3.1 指标（median ms）

| 指标 | before | after | Δ |
| --- | --- | --- | --- |
| write_tool_10 | 4.793 | 4.124 | **−14.0%** |
| edit_tool_10 | 4.793 | 4.050 | **−15.5%** |
| write_tool_25 | 7.168 | 5.703 | **−20.4%** |
| edit_tool_25 | 7.462 | 5.676 | **−23.9%** |
| route_get_ms_10 | 1.329 | 0.792 | **−40.4%** |
| route_get_ms_25 | 2.271 | 0.739 | **−67.5%** |
| outline_tool_10 | 1.056 | 0.537 | **−49.1%** |
| outline_tool_25 | 1.635 | 0.632 | **−61.3%** |
| outline 字节 | — | — | −20.3% / −18.6% |
| compile_core | — | — | −21.9% / −23.4% |
| store_save/load、watch、audit、diff、samestyle | — | — | 噪声持平（未改） |

### 3.2 机制

- `layers/l3-suites/ppt/src/server/routes/manuscript.mjs`：per-会话 LRU 编译 memo（`MEMO_MAX 128`，key=src），写后回填；`isolateCmds` 对交给 store 的 slide/deck 做 `structuredClone`，切断共享引用。drift 检测的 `expect` 只读、绝不进 store。
- `layers/l3-suites/ppt/src/mcp/tools/capabilities/manuscript.mjs`：outline 紧凑 JSON。
- 新增 `test/manuscript-cache.test.mjs` 9 项 parity。

### 3.3 未做项（实测无收益或前提不成立）

- store 原子写 `tmp+rename` 实测 0.42ms > 直写 0.12ms，**更慢，不采用**。
- README 提到的 `contract/ops.json` 实际不存在（`contract/` 下只有 `ppt-contract.json`）；`OP_MODULES→createOpRegistry` 已是单一真源，无需再改。
- audit 每写仅一次；watch 已事件驱动。

### 3.4 验证

- 测试 **200/200**（我方复核重跑，EXIT=0）。
- 两个改动源文件与 `artifacts/plugin/capyclaw-ppt-workbench` 逐字节哈希一致（构建产物非手写）。
- 证据：`layers/l3-suites/ppt/bench/test-run.log`；`package.json`/contract 的 2.5.71→2.5.74 版本变化是**并行会话的预存改动**，未触碰。

---

## 4. Browser 轨

### 4.1 ⚠ 测量边界（必须先读）

本会话沙箱**无法运行真实 Chromium**（`chromium.launch` → `spawn EPERM`；手动 spawn headless shell → `FATAL:mojo...platform_channel.cc:112 Check failed: 拒绝访问 (0x5)`，受限 token 拒绝 Chrome Mojo 管道安全描述符，无 flag 可改，未绕过沙箱）。

因此数字来自 **node 模式**：注入假 playwright，驱动**真实 `createBrowserEngine` 的全部 node 侧代码路径**（解析/编号/注册/文本改写/status/tabs/序列化），页内快照用同规模（715 元素）逼真 payload 代替。

> **这些数字不含浏览器渲染与 CDP 传输成本，不得外推为端到端延迟。** 真实端到端复跑请在可 spawn 浏览器的环境执行 `node bench/bench.mjs --mode=real`（harness 已双模式持久化，`meta.mode` 写入 JSON 可查）。

### 4.2 指标（p50 ms，n=24，warmup=3）

| 指标 | before | after | Δ |
| --- | --- | --- | --- |
| snapshot_latency | 0.7752 | 0.4204 | **−45.8%** |
| click_roundtrip | 0.6052 | 0.3944 | **−34.8%** |
| fill_roundtrip | 0.5846 | 0.3645 | **−37.6%** |
| status | 0.3177 | 0.2475 | **−22.1%** |
| tabs_list | 0.3372 | 0.0063 | **−98.1%** |
| resolveRef_lookup | 0.000042 | 0.000042 | 0%（已 Map O(1)，无余量） |
| screenshotBuffer | 0.0087 | 0.0096 | 噪声级 |
| output_serialize | 0.0043 | 0.0054 | 噪声级（绝对差 0.0011ms） |
| snapshot_bytes | 27450 B | 27451 B | +1 B（结构不变） |

click/fill 提速机理已证实：动作后 `observe()` 回一次新快照（`engine.mjs` click→observe、fill→observe），快照优化直接传导到动作往返。

### 4.3 四项优化

- **A 快照全局编号直通**：`takeSnapshot` 传 `startRef=nextRefId` 给页内函数，页内直接全局编号（回传 `refBase` 自证），node 侧校验后直接注册——省掉 remap Map + 逐条 spread + 全文 `[ref=]` regex 改写；假页无 `refBase` 自动回退原 remap。
- **C status 保险箱摘要单读**：`vaultSummary` 由「读盘+parse 两次」改为一次，同一纯函数 `toSettableCookie` 计数（同口径），返回形状/null 条件不变。
- **D tabs list/close/resume 免全量 status**：抽 `tabListSnapshot()` helper，不再为取标签列表白付保险箱读盘 + `gov.stats` + `existsSync`（before `tabs_list≈status` 实证）。
- **item3 端口面单真源**：`engine.mjs` 导出冻结 `ENGINE_PORT_METHODS`（18 项），`ports.mjs` import 派生并删除手抄镜像；新增 `test/ports-parity.test.mjs`（6 例钉死端口面不变 + 引擎实现 + 转发 + `ENGINE_UNBOUND`）。

### 4.4 测试与构建

- 改前基线 252/249/3 → 改后 **258/255/3**（+6 为新增 parity 全绿）。
- **失败集合与基线完全相同**：唯一失败 = `optimizations.test.mjs` 优化 1/3/6（需真实浏览器导航，沙箱 EPERM，环境性，非代码回归）；其余 31 文件全绿。
- `npm run build:plugin` 成功（18 工具/5 包），`npm run check:plugin` EXIT=0（无漂移、无未登记文件）；重建后 artifacts 依赖测试复跑全绿。
- 产物：`layers/l3-suites/browser/bench/RESULTS.md`、`bench/metrics_before.json`、`bench/metrics_after.json`、`bench/bench.mjs`（双模式）、715 元素夹具。

### 4.5 ✅ 交回后补修的两个 bug

**① `browser_upload` 经 relay/MCP 必失败（已修）**：端口方法表（原 18 项）不含 `upload`，而 handler（`src/mcp/tools/capabilities/interaction.mjs:142`）调 `ctx.engine.upload` ⇒ `TypeError`；引擎本身实现了 upload（`engine.mjs:2330`），只有端口转发面漏了它。修法：`ENGINE_PORT_METHODS` 加 `'upload'`（现 19 项，注释标明「必须在内」+ 修复日期）；`test/ports-parity.test.mjs` 的 `EXPECTED_SURFACE` 同步，并新增回归用例「browser_upload 端口可达且转发参数」；parity 7/7。工具面仍是 18 个工具——扩的是引擎端口面（内部接口），不动任何工具 schema，因此不违反「表面不变」。

**② 测试隔离污染（已修）**：`test/optimizations.test.mjs:13` 在模块顶层设 `process.env.DSH_BROWSER_HEADLESS='true'` 且不还原，同进程跑全套时污染 `test/headless-policy.test.mjs` 的 `resolveHeadlessPolicy({})` 断言（`engine.mjs:203` 默认 `env=process.env`）。修法：headless-policy 的默认用例显式传 `env:{}`（5 处），optimizations 记 `SAVED_HEADLESS_ENV` 并在 `test.after` 还原。修完全套 **259 例 / 256 过 / 3 失败**，失败恰为 `optimizations` 1/3/6（需真实浏览器，环境性，与基线失败集合一致）。

---

## 5. 接口面发生了什么（你最关心的「接口稳定、内部可快改」）

| 维度 | 结论 |
| --- | --- |
| 工具名/入参/返回形状 | 全部不变（三轨均未新增/删除/改名工具） |
| 契约版本 | 不变（browser 18 工具面、ppt ops 语义、foundation ABI v1） |
| 新增的「真源」 | `ENGINE_PORT_METHODS`（engine 导出）成为端口面唯一真源，`ports.mjs` 不再手抄；parity 测试把它钉死 |
| 内部可替换性 | 引擎实现与端口转发解耦（换引擎不改 ports）；ppt route 与 store 通过 memo/克隆解耦（换存储不破投影）；service-host dispatch 快路径对 handler 透明 |
| 尚未解决的接口摩擦 | ① 宿主侧拼装产物 + 重启才生效（`assemble:capyclaw`）② `src/mcp/shared` 仍构建期快照 ③ 桥契约把长轮询形态写死 ④ `deck.json` 存储格式仍耦合 ⑤ 编辑器↔宿主是 loopback HTTP 长轮询（非 WS） |

---

## 6. 验证矩阵

| 轨 | 命令 | 结果 |
| --- | --- | --- |
| asset-service | `node --test --test-isolation=none test/*.test.mjs` | 12/12 pass |
| service-host | 同上 | 17/17 pass |
| ppt | 同上（`test/*.test.mjs`） | 200/200 pass |
| browser | 逐文件直跑 `node test/x.test.mjs`（`npm test` 的 spawn+pipe 在沙箱 EPERM） | 258/255/3，失败集合=基线 |
| browser（补修后） | `node --test --test-isolation=none test/*.test.mjs` | **259/256/3**，失败=optimizations 1/3/6（环境性） |
| browser parity | `node test/ports-parity.test.mjs` | **7/7**（含 upload 回归） |
| browser 构建 | `npm run build:plugin` / `npm run check:plugin` | 成功 / EXIT=0 |

我方独立复核：三轨测试由我亲自重跑；ppt 改动文件与 artifacts 哈希比对一致；asset 校验缓存与 delete/gc 的同步失效已逐行确认；ppt memo 的「expect 只读不进 store、isolateCmds 深克隆」已读码确认。

---

## 7. 生效方式（已全部拼装，只差重启宿主）

代码、artifacts、**全部 suite 拼装**都已完成：

1. `npm run build:plugin`（browser）→ artifacts 已含 `upload`；
2. `npm run assemble`（全量：ppt 2.5.74 / browser 0.2.44 / canvas 0.3.46 / wall 0.1.4）→ **EXIT=0**，随后 `npm run check:assemble` **EXIT=0**；
3. 已核对 suite 内实际代码：`artifacts/suites/browser/package/node_modules/@capyclaw/browser-workbench/server/engine.mjs` 含 `'upload'`；`artifacts/suites/ppt/package/node_modules/@capyclaw/ppt-workbench/server/routes/manuscript.mjs` 含 `MEMO_MAX`（3 处）。

**唯一剩余步骤：重启宿主进程。** 当前 GUI 进程于 22:41:53 启动，早于 22:56 的拼装，所以现在跑着的仍是旧代码。重启后 ppt/browser 的优化与 upload 修复同时生效；底座两包（asset-service / service-host）在 profile 里是符号链接直指 `layers` 源码，重启即生效、无需拼装。

> 拼装时踩到的坑：受限沙箱命令以低完整性运行，`artifacts/suites/{ppt,browser}` 两个目录没有 Low 完整性标签（早前由中完整性进程创建），低完整性令牌一律 `Access denied`（EPERM）；`robocopy` 也回 EXIT 0 但 0 文件复制。改用 danger-full-access 一次 `npm run assemble` 即成功。

---

## 8. 待决项

1. **真实 Chromium 下的端到端基准**：`node layers/l3-suites/browser/bench/bench.mjs --mode=real`，在可 spawn 浏览器的机器上跑，补齐 CDP 成本。
2. 冷 put / 1MB HTTP GET 无稳定余量，保持原样（数字已如实记录，未硬凑）。
3. `document-workbench` 未动（file-backend 已被前一轮进化搜索调优过）。
4. 并行会话在 `package.json`/`dsh-suite.json` 留下的未提交改动未触碰；`git HEAD` ≠ 本次基线，before 以工作树实测为准。

---

## 9. 复现命令

```bash
# 底座
node layers/l1-drivers/capyclaw-asset-service/bench/bench.mjs
node layers/l1-drivers/capyclaw-service-host/bench/bench.mjs

# PPT
node layers/l3-suites/ppt/bench/bench.mjs

# Browser（node 模式；real 模式需能 spawn Chromium）
node layers/l3-suites/browser/bench/bench.mjs --mode=node
node layers/l3-suites/browser/bench/bench.mjs --mode=real

# 测试（沙箱内用 in-process 规避 spawn EPERM）
node --test --test-isolation=none <project>/test/*.test.mjs
```

产物索引：`layers/l3-suites/browser/bench/RESULTS.md`、`layers/l3-suites/ppt/bench/`、`layers/l1-drivers/capyclaw-asset-service/bench/RESULTS.md`、`layers/l1-drivers/capyclaw-service-host/bench/RESULTS.md`。
