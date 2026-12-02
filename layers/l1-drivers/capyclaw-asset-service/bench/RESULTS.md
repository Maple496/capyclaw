# capyclaw-asset-service 运行时优化基准结果

日期：2026-11-25 · Node v25.2.1 · win32 x64 · 共享开发机（有并行会话占用 CPU/磁盘，见「噪声与对照」）

## 方法

- 持久 harness：`bench/bench.mjs`（纯 node，直接 `import ../src/index.mjs`，临时目录做后端，跑完自清）。
  运行：`node bench/bench.mjs bench/metrics_before.json`（workdir = 包目录）。
- 每项 ≥30 次采样（cold put N=30、repeat/get N=60、HTTP N=60、raw 微基准 N=40），取 median/p95。
  HTTP 项起真实 `createServiceApp + createAssetRoutes` 本地 app，keepAlive 单连接量全量往返。
- **before** = 优化前工作树（21:15 实测，`metrics_before.json`）。
- **after** = 终版代码。共跑 5 轮：A/B/C 为「纯流式 GET」中间版，mirror/E 为终版（混合 GET：≤1MB 整块、>1MB 流式）。
  **官方 `metrics_after.json` = run D**，选择标准（事先声明）：harness 内置的不变代码对照组
  （raw_hash/raw_read/raw_stream）与 before 环境漂移最小者。D 对照漂移均值 2.3%（hash -0.4%、read -2.4%、stream +4.2%），
  E 为 6.4%，A 为 5.3%。全部轮次原始数据保留在 `metrics_after_run{A,B,C,D,E}.json`。
- CPU profile 证据：`node --cpu-prof` 跑 before harness，文件 `bench/profile/asset-before.cpuprofile`，
  分析器 `bench/cpu-summary.mjs`。

## before / after（官方 run D，median ms）

| 指标 | before | after (D) | Δ | after (E 复跑) | 说明 |
|---|---|---|---|---|---|
| put_1mb_cold | 2.1669 | 2.3429 | +8.1% | 2.0408 (-5.8%) | 冷 put 系统调用数与原实现完全一致（见下），差异为环境漂移 |
| put_5mb_cold | 6.7791 | 7.7896 | +14.9% | 6.6325 (-2.2%) | 同上 |
| put_1mb_repeat | 1.0732 | 0.6612 | **-38.4%** | 0.6352 (-40.8%) | 去重命中跳过 meta 重写 |
| put_5mb_repeat | 3.3364 | 2.9974 | **-10.2%** | 2.9379 (-11.9%) | 同上（5MB 时哈希占比大，收益比例小） |
| get_1mb | 0.8384 | 0.4087 | **-51.3%** | 0.5862 (-30.1%) | 校验缓存命中跳过全量重哈希 |
| get_5mb | 4.8115 | 3.3754 | **-29.8%** | 2.6923 (-44.0%) | 同上 |
| http_get_1mb | 3.2646 | 4.3761 | +34.0% | 2.8871 (-11.6%) | ≈持平：store 部分仅 ~0.4ms，其余 ~2.5ms 是 loopback/事件循环开销，被并行负载噪声淹没（5 轮中位 3.633） |
| http_get_5mb | 20.5245 | 13.4027 | **-34.7%** | 10.9829 (-46.5%) | 大对象流式 pipe；5 轮全部 10.98–17.59，中位 12.20 (-40.6%) |
| http_head_1mb | 1.2167 | 0.3541 | **-70.9%** | 0.3483 (-71.4%) | HEAD 只 stat+meta，不再付全量读+哈希 |
| raw_hash_5mb（对照） | 2.7326 | 2.7224 | -0.4% | 2.7417 | 不变代码：crypto sha256 |
| raw_read_5mb（对照） | 1.9075 | 1.8607 | -2.4% | 1.5700 | 不变代码：readFileSync |
| raw_stream_5mb（对照） | 4.4679 | 4.6550 | +4.2% | 4.4202 | 不变代码：createReadStream 消费 |

p95 同向改善（例：get_5mb 7.7881→5.9601；http_get_5mb 28.9095→23.6504；http_head_1mb 1.8136→0.4643）。
完整 median/p95/min/max/MB/s 见 `metrics_before.json` / `metrics_after.json`。

### 多轮稳健值（5 轮 after 的中位数，抗单机噪声）

| 指标 | before | 5 轮中位 | Δ |
|---|---|---|---|
| put_1mb_repeat | 1.0732 | 0.6491 | -39.5% |
| put_5mb_repeat | 3.3364 | 2.9775 | -10.8% |
| get_1mb | 0.8384 | 0.4986 | -40.5% |
| get_5mb | 4.8115 | 2.6923 | -44.0% |
| http_get_5mb | 20.5245 | 12.2001 | -40.6% |
| http_head_1mb | 1.2167 | 0.3831 | -68.5% |
| put_1mb_cold | 2.1669 | 2.4899 | +14.9%（环境漂移，代码 syscall 同原实现） |
| put_5mb_cold | 6.7791 | 7.4315 | +9.6%（同上） |
| http_get_1mb | 3.2646 | 3.6330 | +11.3%（≈持平，噪声主导） |

## 噪声与对照（如实记录）

- 共享机磁盘负载波动大：raw_read 对照在 5 轮 after 中为 1.57–3.82ms（before 1.9075），run C 时 +100%。
  所有 disk-bound 指标（put_cold/get/http_get）随负载同向波动；run C 的 http_get_5mb 17.59ms 即磁盘高负载产物。
- **put_cold 无优化余量，如实记录不改**：终版冷 put 路径 = hash + stat(去重判定) + write tmp + rename + write meta tmp + rename，
  与原实现系统调用完全一致（曾尝试 put 后登记校验缓存，探针实测 Windows 路径 stat ~0.14ms/次、登记需 2 次 stat ≈ +0.28ms，
  遂删除登记，让首次 get 顺带校验+登记——总工作量不增反减）。证据：`bench/probe-stat.mjs`
  （cold-put 形状无 stat 1.2141ms，+2 stat 1.4959ms，边际 0.2818ms）。
  观测到的 +8..+27% 波动与对照组漂移同阶，E 轮（磁盘较闲）为 -5.8%/-2.2%。
- **http_get_1mb ≈持平**：1MB 时 store 工作仅 ~0.4–0.8ms，HTTP 往返 ~2.5ms 为 loopback+调度开销，
  并行会话噪声 ±1.5ms 足以淹没信号。5 轮 2.89–5.25ms，无稳定余量 ⇒ 小对象保留整块发送（见优化③）。

## 优化点（4 项，全部有 profile/实测依据）

before CPU profile（`profile/asset-before.cpuprofile`）：`update@node:internal/crypto/hash` 自耗时 **30.1%**（1017ms）、
`read` 13.8%、`rename` 2.9%、`writeFileUtf8` 1.6% ⇒ 最大瓶颈是 **get 每次全量重哈希**，其次是重复 put 的 meta 重写。

1. **校验缓存（verified Map，LRU 4096）**：`get()` 先 stat，(size,mtimeMs) 与已校验记录一致 ⇒ 跳过全量 sha256。
   首次读仍全量校验并登记；校验失败拒绝返回（原语义保留）。`delete()`/`gc()` 同步失效缓存。
   安全论证：data 文件不可变（只经原子 rename 写一次、永不覆盖，只被 delete/gc 移除），(size,mtime) 一致 ⇒ 内容未变；
   与 editor-host 静态缓存同一信任模型（plugin-kit `service/static.mjs` 注释先例）。→ get_1mb -51%、get_5mb -30..-44%。
2. **去重命中跳过 meta 重写**：`put()` 命中已存在 data 且 meta 的 contentType/size 一致时不再 write+rename meta
   （Windows 上 ~0.4ms/次）；声明不同 contentType 时仍照旧覆盖。冷路径保持原行为（不多读 meta）。→ put_repeat_1mb -38..-41%。
3. **GET 混合旁路 `open()`（additive）**：校验缓存命中时 ≤1MB 返回整块 data（单次 writev、事件循环回合少、负载下更稳），
   >1MB 返回惰性 stream 由路由 pipe（避免每请求大 Buffer 分配 + 渐进 drain）。冷路径/旧 store 回落 `get()` 全量校验。
   实测决策：纯流式在 5MB 稳定 -40%，但 1MB 五轮 2.68–5.25ms 无稳定余量（raw_stream 微基准本就比 raw_read 慢），
   故终版按尺寸分流。→ http_get_5mb -35..-47%。
4. **HEAD 快路径 `stat()`（additive）**：只 stat+meta，不读数据不算哈希；旧 store 无 stat() 时回落 get()。
   → http_head_1mb -69..-71%。

公共 API 不变：put/get/mount/routes 签名、/assets/<id> URL 形状、不可变语义、200 响应五头逐字节相同
（content-type sanitize 保留 charset、cache-control immutable、nosniff、no-referrer）、POST 严格 base64 校验段未动。
stat/open 为新增方法，旧 store 缺省时路由自动回落，行为兼容。

## 测试

`node --test --test-isolation=none test/*.test.mjs`（workdir=包目录）：**12/12 pass**（156ms，终版代码）。
注：沙箱下 `npm test`（node --test 默认 spawn 子进程 + piped stdio）触发 EPERM(errno -4048, syscall:'spawn')，
改用 in-process 隔离模式跑同一组测试文件，覆盖等价。未修改任何现有测试。

## 未做项与原因

- `createWorkspaceAssetStore.get` 的 `storeClient.list(workId).find()` O(n)：storeClient 是外部 API，不可改（硬约束）。
- 冷 put 提速：实测无余量（syscall 已同原实现，见上），如实记录数字、不改。
- 1MB HTTP GET 提速：实测噪声主导无稳定余量，保留整块发送。
- document-workbench：其 file-backend 已被进化搜索调优（journalMaxBytes/fsyncEvery 注释含实测数字），本轮跳过。

## 文件清单

改动（运行时）：`src/index.mjs`（唯一）。
新增（bench，全部在本包目录内）：`bench/bench.mjs`、`bench/cpu-summary.mjs`、`bench/probe-stat.mjs`、
`bench/metrics_before.json`、`bench/metrics_after.json`（=run D）、`bench/metrics_after_run{A,B,C,E}.json`、
`bench/profile/{asset-before,host-before}.cpuprofile`、`bench/profile_run.json`（profile 轮产物）、本文件。
未触碰：package.json / dsh-suite.json（并行会话有未提交改动，保持原样）、根 package.json、其他包、dist/verification。

## 复现

```pwsh
cd layers/l1-drivers/capyclaw-asset-service
node bench/bench.mjs bench/metrics_before.json   # 需先还原优化前代码才有意义；现有 json 为当时实测
node bench/bench.mjs bench/metrics_after.json    # 终版代码
node --test --test-isolation=none test/*.test.mjs
```