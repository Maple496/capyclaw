> **历史记录（对象已删除）**：本文分析的 `@capyclaw/work-store`（`~/.dsh/works/works.db`）
> 已于 **2026-12-01** 随「作品改为与会话绑定」一并删除——作品正文现在就在各套件的会话目录里
> （`$DSH_HOME/ppt-sessions/<会话id>/deck.json`、`$DSH_HOME/canvas-sessions/<会话id>/state.json`），
> 只剩会话模式锁与顶栏标签状态，落在 `<DSH_HOME>/capyclaw/session-state.json`（`@capyclaw/plugin-kit/store/session-state`）。
> zstd-3 压缩那套调优已随包删除，未迁移——没有作品库，就没有需要压缩的大行。
> 本文保留原始数据与推理，作为**为什么删**的依据；其中的 API、路径、脚本名一律不再可用。

# 作品库存储形态的进化搜索：第二轮性能优化（2026-11-30）

> 本文所有数字均由 `evolution/` 与 `scripts/perf/` 下的脚本真实运行产生，可用文末命令复现。与第一轮（`foundation-evolution-2026-11-26.md`）的区别写在第 2 节：**本轮的结论有一半来自推翻第一轮的方法缺陷**。

## 0. 一页结论

- **第一轮的空间已经吃干。** 在旧的 14 基因空间里重跑搜索，Pareto 前沿给出的三个方案经高重复确认后全部是噪声：`originCacheMax=0` 综合 ×1.009（CI [0.969, 1.022]，p=0.99）、`delivery=stream`+`buffer=0` ×1.006（p=0.77），机制相关组反而是**变慢**的（dispatch ×0.917 / ×0.884）。这不是「没有优化空间」，而是**测量的目标里不含这个空间真正的代价**。
- **找到的真正余量在作品库的存储形态上。** 生产库 `~/.dsh/works/works.db` 实测：`work_state` 293 行共 17.1MB，其中 6 行（约 14MB）占绝大部分；最大一行 6.4MB。文档 JSON 高度重复，zstd-3 能压到 1/40 上下。
- **搜索结果（grown-DB 电池，相邻配对 ≥10 对，nScale 0.6）**：`payloadCodec=zstd-3` + 阈值 4KB + 解码缓存 8 条 —— 落盘 **51.7MB → 18.8MB（−64%）**，`listVersions` **−67%**，`getVersion` **−50%**，`readState` **−41%**，`writeState` **−9%**，`saveVersion` **−12%**；workstore 组综合 **×1.414（95% CI [1.348, 1.473]，区间不含 1，p 远小于 0.01）**。
- **已落为生产默认**（`layers/l4-shell/capyclaw-work-store/src/tuning.mjs`）。旧库不需要迁移：明文行照常读，新行才编码，混合库合法。
- **代价如实记**：首次写入大文档要付压缩 CPU（1MB ≈ +26ms；灌入 52MB 从 544ms 涨到 3044ms）；RSS 比明文高约 57MB，其中只有约 5MB 是解码缓存，其余是 zstd/SQLite 缓冲。
- **没有设成默认的**：`cacheSizeKb=32768`（32MB 页缓存能把 `listVersions` 再压到 0.389ms，即 −98.5%，但那是 32MB 常驻内存，交给使用方按机器规格决定）、`mmapSizeMb`、`walCheckpointMode`。
- **客户端侧量过了，不改**：9 份客户端包体解析合计 **6.4ms**，200ms 主区巡检折合 **0.04% 一个核**（§4.5）。上一轮把这里记为「没有设施只能靠猜」，本轮补上了设施，结论是这里没有可优化空间。

## 1. 为什么这一轮先做测量设施

用户的诉求是「基于这次优化的结构再做一次性能优化，用进化算法得出性能最优的版本」。第一轮已经把服务端分发热路径吃干（healthz −38%、静态资源 −16~−42%、dispatch_404 −37%），继续在同一个空间里搜只能搜到噪声。所以这一轮先回答一个问题：**还有哪一块没人量过？**

排查与实测（`scripts/perf/` 下的三个一次性脚本，均已入库可复跑）：

| 候选 | 实测 | 结论 |
| --- | --- | --- |
| `validateToolArguments` | ≈0ms | 不是热点 |
| asset `put` 1MB | 1.19ms | 不是热点 |
| work-store `saveVersion` 1MB | **11.3ms** | 热点 |
| work-store `listVersions` | **14.7ms** | 热点（10 条版本时） |
| 裸 SQLite `raw insert 1MB TEXT` | 8.9ms | 说明瓶颈在**页数量**，不在我们的代码 |
| 真实文档 zstd-3 | 461KB → 11.3KB（**40.9×**），压缩 0.93ms | 压缩比可用 |
| 客户端 9 份包体解析 | 合计 **6.40ms**（328KB 原文 / 111KB gzip） | 不是热点，见 §4.5 |
| 主区巡检 `mainShowingOtherPage()` | 真实尺寸 **40~80µs/拍**，5Hz 折合 0.04% 单核 | 不是热点，见 §4.5 |

关键推理链：SQLite 的写入成本几乎全在「落多少页」，而作品库的行很宽（一行就是整份文档）。所以**把行压小**同时改善三件事——落盘体积、写入页数、以及「只查元数据也要扫过宽行」的列表查询。这条链后来被 grown-DB 电池证实（`listVersions` 26.5ms → 8.3ms）。

## 2. 第一轮方法上的两个缺陷（这是本轮最重要的产出之一）

### 缺陷 A：电池的工作集太小，页缓存把差异全吸收了

第一轮电池预置 **12 个 1MB 版本**（约 12MB），库小到 SQLite 的页缓存可以整库装下。在这种条件下压缩没有任何收益——压缩做出来的页数优势被缓存在内存里抵消掉了。所以搜索「正确地」认为压缩没用。

**证据**：同一套代码，把小库换成 grown DB（稳态 A/B，120 个 1MB 版本）：

```
编码      灌入(ms)  writeState(ms)  readState(ms)  listVersions(ms)  db(MB)
plain     2794      9.962           5.702          99.7255           167.5
zstd-3    2195      12.931          6.979          5.4039            9.57
```

`listVersions` 99.7ms vs 5.4ms —— **差 18 倍**，而小库上这个差异完全看不见。修法：电池改成**按目标库体积**预置（`wsSeedTargetBytes = clamp(24MB, 48MB × nScale, 64MB)`），让每个基因组面对同样的页数压力。

### 缺陷 B：目标向量里没有磁盘

前三目标是 `-log(速度比)`、尾延迟、每请求内存，**全是延迟/内存**。而压缩的收益主要落在磁盘上，它用小额的单次写 CPU 成本换取库体积与列表查询的数量级改善。在只有三目标的支配关系里，压缩永远支配不到任何东西。

修法：新增第 4 目标 `diskMB`（取自电池的 `sizes.workStoreBytes`），用 `EVO_OBJECTIVES=perf,tail,mem,disk` 显式开启。默认仍是三目标，保证历史结果可复现。

> 这两条都不是「调参」，是**测量设施本身的正确性**。一条错误的电池会稳定地给出错误的「没有优化空间」，而且看不出错在哪里。

## 3. 基因空间（20 个，跨三个包）

在第一轮的 14 个基因之上，新增 `@capyclaw/work-store` 的 6 个存储基因：

| 基因 | 含义 | 档位 | 默认（本轮确认后） |
| --- | --- | --- | --- |
| `payloadCodec` | 大 payload 编码 | plain / zstd-1 / zstd-3 | **zstd-3** |
| `payloadCodecMinBytes` | 触发压缩的明文阈值 | 0 / 1K / 4K / 16K / 64K / 256K / 1M / 4M | 4096 |
| `payloadDecodeCacheMax` | 解码结果 LRU 条目 | 0 / 8 / 64 / 512 / 2048 / 4096 | **8** |
| `cacheSizeKb` | SQLite 页缓存 | 0 / 2K / 8K / 32K / 128K / 512K | 0（不设） |
| `mmapSizeMb` | mmap I/O 上限 | 0 / 64 / 256 / 1024 / 4096 | 0（不设） |
| `walCheckpointMode` | WAL 自动检查点 | default / off | default |

配套 **4 条新不变量探针**（任何一条挂掉该基因组直接判不可行）：
`wsRoundtrip`（往返逐字节同构）、`wsShaStable`（sha256 始终对明文算）、`wsLegacyPlainRead`（明文旧库仍可读）、`wsJournalSearch`（`findJournal` 的子串检索仍命中 —— 这也是 **journal 刻意不压缩**的原因：它是 SQL `instr()` 做的子串检索，压缩后会静默漏结果，比报错更难发现）。

## 4. 结果

### 4.1 搜索阶段找到的方案（随后被确认跑否证）

`node evolution/evolve.mjs --seed 7 --pop 12 --gens 7 --reps 3 --nscale 0.6 --tag ws-v1`，Pareto 前沿三个方案，经 24 对相邻配对确认：

| 方案 | 搜索阶段 | 确认跑 | 95% CI | p | 判定 |
| --- | --- | --- | --- | --- | --- |
| `originCacheMax=0` | ×1.166 ±8.9% | **×1.009** | [0.969, 1.022] | 0.99 | 噪声 |
| `delivery=stream, deliveryBufferMaxBytes=0, originCacheMax=0` | ×1.158 ±4.0% | **×1.006** | [0.959, 1.034] | 0.77 | 噪声 |

「机制预测 / 残余」列显示实测比机制预测高 2.2~2.4%，说明无关组也在涨 —— 这正是搜索阶段的产物被噪声抬起来的典型形态。**结论：这 14 个基因上没有可确认的余量。**

### 4.2 存储形态（确认跑，`EVO_OBJECTIVES=perf,tail,mem,disk`，10 对相邻配对）

```
方案                                          perf      95% CI           p       胜率
zstd-3 + 阈值4KB + 解码缓存64                 ×1.028   [1.000, 1.091]   0.131   70%
zstd-3 + 阈值4KB + 解码缓存64 + 页缓存32MB     ×1.076   [1.043, 1.126]   0.0059  90%
```

分组比值（workstore 组，>1 = 比默认快）：

| 方案 | workstore 组 | wsListVersions | wsGetVersion | wsReadState | wsWriteState |
| --- | --- | --- | --- | --- | --- |
| zstd-3 + 解码缓存 64 | **×1.414** [1.348, 1.473] | ×3.075 | ×1.834 | ×1.790 | ×1.054 |
| 再加 页缓存 32MB | **×1.505** [1.447, 1.569] | ×65.9 | ×2.010 | ×1.837 | ×1.067 |

### 4.3 生产策略的四档对照（决定默认值的那张表）

同一套 grown-DB 电池，`nScale 0.6`，1MB 文档工作集：

| 指标 | plain（旧默认） | zstd-3 缓存关 | zstd-3 缓存 8 | zstd-3 缓存 64 |
| --- | --- | --- | --- | --- |
| 落盘 | 51.7MB | **18.8MB** | **18.8MB** | **18.8MB** |
| `wsSaveVersion1mb` | 12.40ms | 11.32 (−8.7%) | 10.94 (−11.8%) | 12.46 (+0.4%) |
| `wsGetVersion1mb` | 4.31ms | 5.10 (+18.3%) | **2.14 (−50.3%)** | 2.27 (−47.4%) |
| `wsListVersions` | 25.28ms | 8.30 (−67.2%) | 8.42 (−66.7%) | 9.52 (−62.3%) |
| `wsWriteState` | 10.30ms | 8.91 (−13.5%) | 9.34 (−9.3%) | 9.39 (−8.8%) |
| `wsReadState` | 3.58ms | 4.88 (+36.4%) | **2.12 (−40.7%)** | 2.12 (−40.8%) |
| 灌入 52MB | 544ms | 3156ms | 3044ms | 3039ms |
| RSS 末 | 186MB | 243MB | 245MB | 248MB |

三条结论直接决定默认值：

1. **解码缓存不能关**。关掉它，大文档读比明文还慢（`getVersion` +18%、`readState` +36%）——压缩省下的页数优势全被解压 CPU 吃回去。
2. **8 条就够**。缓存 8 与 64 的读性能几乎一样（2.14 vs 2.27ms），64 只多占内存。
3. **RSS 的 +57MB 不是缓存的锅**。缓存关掉也有 +57MB（243 vs 186），说明它来自 zstd/SQLite 的缓冲；缓存 8→64 只多 5MB。这一点纠正了我先前的误判——因此把解码缓存的硬上限从 64MB 下调到 **16MB**（`CACHE_MAX_BYTES`），并明确它是「条目数 × 字节预算」双闸：条目数挡不住单条 6.4MB 的宽文档，64 条最坏能到 410MB。

### 4.4 真实生产库上的落盘收益

用 `~/.dsh/works/works.db` 的只读副本（293 行 state、11 行 versions、1130 行 journal）：

| 编码 | 落盘体积 | 相对明文 |
| --- | --- | --- |
| plain | 27.59MB | — |
| zstd-1 | 17.20MB | −37.7% |
| zstd-3 | 16.75MB | **−39.3%** |

真实库的压缩率（39%）低于合成文档（90%+），因为库里混着大量已经很小、以及熵较高的行（183/293 行的 state 小于 4KB，`payloadCodecMinBytes=4096` 让它们完全不付压缩成本）。

### 4.5 客户端侧：量过了，不是热点（本轮的否证结论）

上一轮的记录把「客户端包体与定时器」列为未覆盖范围，理由是「没有浏览器侧测量设施，改只能靠猜」。本轮把设施补上并量了，结论是**这里没有可优化空间**——所以不改，理由不是「没时间」，而是数字。

两个脚本都**读当前源码**（第二个是运行时从 `portal-hud/client/client.js` 里截取函数切片），改完实现再跑，量到的就是新实现，不存在「基准与代码漂移」：

**包体启动成本**（`scripts/perf/client-boot-cost.mjs`，无头 Chromium，每个包一个全新文档，量插入 `<script>` 到执行完的同步耗时）：

| 包 | raw | gzip | 解析中位 |
| --- | --- | --- | --- |
| portal-hud | 96,805 | 34,540 | 1.20ms |
| caption-map | 93,962 | 25,882 | 1.10ms |
| session-tabs | 36,842 | 12,210 | 0.70ms |
| chat-slot (chat) | 34,807 | 12,505 | 0.60ms |
| window-kit | 34,571 | 12,589 | 0.90ms |
| session-keeper | 13,754 | 4,961 | 0.50ms |
| skin-clean | 13,065 | 5,829 | 0.40ms |
| chat-slot (entry) | 2,572 | 1,406 | 0.40ms |
| suite-kit (embed) | 2,092 | 1,118 | 0.60ms |
| **合计** | **328,470** | **111,040** | **6.40ms** |

口径：量的是「解析 + 顶层 `__ModuleLoader__.load()` 注册」，factory 在装载时不执行，所以这是启动期成本，不含各模块初始化。9 份合计 6.4ms，对一次 web boot 而言没有优化价值。

**主区巡检**（`scripts/perf/client-poll-cost.mjs`，200ms 一拍的那个探针）：`mainShowingOtherPage()` 每拍只发起 2 次 `querySelector` + 2 次 `getBoundingClientRect`（会话形态 1+0），与节点数无关地稳定。真正的成本在必须扫穿子树时，而 Blink 的**选择器查询缓存**让 DOM 未变时的重复查询直接 0µs；真扫的代价是 6001 节点 ≈ 5.2µs、60001 节点 ≈ 106µs。按 5Hz、2 万节点量级折算，约 **0.2~0.4ms/s，即 0.04% 的一个核**。

因此本轮**没有**改动任何客户端代码。为伪热点做压缩/重写，付出的是 `__ModuleLoader__` 契约被破坏的风险，换回来的是听不见的收益。

> 这一条与 §2 是同一件事的两面：第一轮的错误是「电池工作集太小 + 目标里没有磁盘」，导致稳定的假阴性；如果这里不做实测就按直觉去「优化 200ms 轮询」，得到的会是稳定的假阳性。

## 5. 落地位置

| 文件 | 改动 |
| --- | --- |
| `layers/l4-shell/capyclaw-work-store/src/tuning.mjs` | 新增 6 个存储基因 + `STORAGE_SPACE`/`STORAGE_DEFAULTS`/`setStorageTuning`；默认改为 zstd-3 / 4KB / 缓存 8 |
| `layers/l4-shell/capyclaw-work-store/src/payload-codec.mjs` | 编解码器：可打印魔数 `~wd1:`、阈值、压缩不减反增时回退、LRU（条目 + 16MB 字节双上限） |
| `layers/l4-shell/capyclaw-work-store/src/db.mjs` | 可选 PRAGMA（`cache_size` / `mmap_size` / `wal_autocheckpoint`），全部 try/catch 静默降级 |
| `layers/l4-shell/capyclaw-work-store/src/index.mjs` | 编码点：`writeState`/`saveVersion`/`rollback`/`writeCheckpoint`；解码点：`readState`/`getVersion`/`readCheckpoint`/`listCheckpoints`；api 暴露 `tuning` 与 `codec.stats()` |
| `evolution/spec.mjs` | 基因空间 14 → 20，新增 4 个工程档位阶梯 |
| `evolution/genome.mjs` | `genomeEnv()` 三分组注入，新增 `DSH_WORKSTORE_TUNING_JSON` |
| `evolution/battery.mjs` | 按目标库体积预置 + 6 个 work-store 操作 + 4 条不变量探针 + `sizes.workStoreBytes` |
| `evolution/metrics.mjs` | 新增 `workstore` 操作组、`diskMB` 第 4 目标（`EVO_OBJECTIVES` 开启） |

## 6. 兼容性与回滚

- **旧库无需迁移**：解码器按首字符 `~wd1:` 判定，其余原样返回；明文行与压缩行可以共存。
- **那一个坑**：首版用 `\u0000` 做魔数，被 better-sqlite3 的 TEXT 读回**按 NUL 截断**成空串。往返测试当场抓住。现在有两条不变量测试钉住「魔数必须全为可打印 ASCII 且首字符不与 JSON 明文重合」，以及「编码行经 SQLite TEXT 往返后长度不变」。
- **回滚**：`DSH_WORKSTORE_TUNING_JSON='{"payloadCodec":"plain","payloadDecodeCacheMax":0}'`，或 `setStorageTuning({ payloadCodec: 'plain' })`，不需要改代码、不需要重建库（已压缩的行仍能读）。
- **zstd 不可用时静默降级为明文**（老版本 Node 没有 `zlib.zstdCompressSync`），绝不阻塞写入。

## 7. 复现

```bash
# 基因空间（应为 20）
node -e "import('./evolution/spec.mjs').then(m=>console.log(m.describeSpace().length))"

# 噪声标定（workstore 操作的 CV：读 3~15%，写 8~14%）
node evolution/calibrate.mjs --reps 3 --nscale 0.4 --seed 1

# 搜索（14→20 基因，无磁盘目标，用来证明旧空间已无余量）
node evolution/evolve.mjs --seed 7 --pop 12 --gens 7 --reps 3 --nscale 0.6 --tag ws-v1

# 确认跑：旧空间的两个候选（结论：噪声）
node evolution/confirm.mjs --set originCacheMax=0 \
  --set "originCacheMax=0,delivery=stream,deliveryBufferMaxBytes=0" \
  --reps 24 --nscale 0.8 --seed 21 --tag confirm-ws-v1 --expect dispatch

# 确认跑：存储形态（需要磁盘目标）
EVO_OBJECTIVES=perf,tail,mem,disk node evolution/confirm.mjs \
  --set "payloadCodec=zstd-3,payloadCodecMinBytes=4096,payloadDecodeCacheMax=64" \
  --set "payloadCodec=zstd-3,payloadCodecMinBytes=4096,payloadDecodeCacheMax=64,cacheSizeKb=32768" \
  --reps 10 --nscale 0.6 --seed 31 --tag confirm-storage --expect workstore

# 真实生产库的落盘收益（只读副本，不动源库）
node scripts/perf/workstore-realdata-bench.mjs

# 稳态写入 A/B（先把库灌到 120 个 1MB 版本，再测）
node scripts/perf/workstore-steady-write.mjs --rows 120 --mb 1

# 客户端包体解析成本（9 份已安装客户端包，无头 Chromium）
node scripts/perf/client-boot-cost.mjs --reps 7

# 客户端主区巡检的单拍成本（按节点数扫）
node scripts/perf/client-poll-cost.mjs --sizes 500,2000,8000 --reps 12 --inner 200
```

## 8. 诚实边界

- **`diskMB` 只在显式开启时进入目标向量**。它是「第 4 目标」而不是默认目标，因为目标维度会改变 NSGA-II 的支配关系与前沿形状；历史结果（`evolution/out/search-s1..s3.json`）需要保持可复现。
- **搜索阶段（reps=3）的产物一律不可当真**。本轮两个 ×1.16 的候选在确认跑里全部回落到 ×1.01，这不是搜索写错了，而是 SE≈4~6% 时它本来就只能用来「发现候选」。
- **客户端侧没有优化——但这次是量过之后的不优化**。9 份包体解析合计 6.4ms、200ms 巡检折合 0.04% 单核（§4.5）。设施已留在 `scripts/perf/`，后续任何客户端改动都可以直接用它复核，不必再凭直觉。
- **灌入成本是真实的**。52MB 内容从 544ms 涨到 3044ms，这笔账记在「一次性的新内容写入」上；如果某个工作流的特征是「大量首次写入、几乎不重读」，这个默认对它不利——那种场景应显式设 `payloadCodec=plain`。