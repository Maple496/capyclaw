# 进化搜索复跑与 harness 修复（2026-12-03）

> 本文数字均由 `evolution/` 脚本在本机真实运行产生；复现命令见文末。结论与判定口径由代码写死，
> 不做「事后挑一个好看的数字」。

## 0. 一页结论

- **修了一条静默死链**：2026-12-03 仓库按层重构（`8e186da`）后，`evolution/spec.mjs` 与
  `evolution/battery.mjs` 仍 import 已不存在的 `C/packages/...`，整条 NSGA-II / MAP-Elites 搜索
  只有在真跑时才报错。本文的复跑先修了这条链，并加了秒级接线测试防止再次漂移。
- **搜索没有找到可采纳的新方案**：3 个随机种子 × 3 代（594 次隔离评估），Pareto 前沿上的
  非默认候选在留出验证（4 个决赛方案 × 12 对相邻配对，nScale 1）中全部**分辨不出**：
  - `staticCacheTTLms=60000`：×1.045，95% CI [0.992, 1.064]，p=0.110，胜率 67%；
  - `delivery=stream`：×0.995，95% CI [0.958, 1.055]，p=0.831，胜率 42%；
  - 默认基线自比：×1.023，95% CI [0.984, 1.064] —— 这就是本次的噪声底；
  - `verify=hash-always,…` 组合：×0.753，p=0.00049，**显著更慢**（−24.7%）。
- **默认值保持不动**。`staticCacheTTLms=60000` 的 +4.5% 方向与 2026-11-26 的 24 对确认跑
  （×1.049，CI [1.024, 1.106]，p=0.0055）一致，但当时已因「静态资源最多 60 秒陈旧」拒绝；
  本次样本更小（12 对）也未能复现显著，不构成改默认值的理由。
- **本次真正的产出是「可复跑的优化通道」**：入口修好、评估器不再依赖管道（沙箱/受限 CI 也能跑）、
  `test:evolution` 进入 `test:all`。后续扩大基因空间时不必再从坏入口开始。

## 1. 修了什么

| 文件 | 问题 | 修法 |
| --- | --- | --- |
| `evolution/spec.mjs` | import `../C/packages/capyclaw-asset-service/src/strategy.mjs`（重构前路径） | 改为 `../layers/l1-drivers/...`（asset-service / service-host 两处） |
| `evolution/battery.mjs` | 四处同样的旧路径 | 同上 |
| `evolution/evaluator.mjs` | 子进程用管道收结果；沙箱禁止带管道 stdio 的 spawn（EPERM），且父进程 exit 前可能没读完管道 | `stdio:'ignore'` + `EVO_OUT_FILE` 临时文件；超时 SIGKILL；结果/错误文件解析后清理目录 |
| `evolution/evaluator-child.mjs` | 只写 stdout | `emit()` 同时写 stdout 与 `EVO_OUT_FILE`，协议不变 |
| `evolution/test/harness.test.mjs` | 无接线守卫 | 断言基因组 ≥14、每个基因有 choices、`runBattery`/`evaluateGenome` 可导出 |
| `package.json` | 进化测试不在 CI | 新增 `test:evolution`，插到 `test:all` 的 `test:migration` 之后 |

接线测试的价值：路径再被重构改掉时，`npm run test:evolution` 会在秒级失败，而不是等下一次真跑搜索才发现。

## 2. 搜索协议

- 基因组 14 个（asset 8 + service-host 6），与 2026-11-26 相同；**没有新增基因**。
- 每个候选在独立子进程 + 独立临时目录中运行，策略经 env 注入并逐基因回读校验；注入失败判失败。
- 评估用相邻配对：候选 1 次 + 默认 1 次，奇偶交替，取每对比值的中位，抵消机器漂移。
- 本机沙箱禁止管道 spawn，评估器改为临时文件；本机 `node --test evolution/test/*.test.mjs`
  默认隔离会 EPERM（测试运行器自己 spawn），用 `--test-isolation=none` 可跑（64/64 通过）。

搜索命令（每个种子）：

```bash
node evolution/evolve.mjs --seed 11 --pop 10 --gens 2 --reps 3 --nscale 0.3 --tag review-s11
node evolution/evolve.mjs --seed 12 --pop 10 --gens 2 --reps 3 --nscale 0.3 --tag review-s12
node evolution/evolve.mjs --seed 13 --pop 10 --gens 2 --reps 3 --nscale 0.3 --tag review-s13
```

规模与墙钟：每种子 3 代 × 66 次 = 198 次评估，约 1.8–1.9 分钟；三种子合计 594 次，约 5.5 分钟。
这是**缩小预算的复跑**，不是 2026-11-26 那次 7 代 × 1386 次评估的替代。

### 搜索结果（相对默认，×>1 为更快）

| 种子 | 前沿上非默认候选 | perf | ±se |
| --- | --- | --- | --- |
| 11 | `staticCacheTTLms=60000,staticCacheMaxEntries=512` | ×1.054 | 6.5% |
| 11 | `delivery=stream` | ×1.040 | 3.1% |
| 12 | `staticCacheTTLms=60000` | ×1.066 | 2.7% |
| 12 | `delivery=stream` | ×1.062 | 9.4% |
| 12 | `delivery=stream,staticCacheMaxEntries=512,originCacheMax=16` | ×1.044 | 0.2% |
| 13 | `deliveryBufferMaxBytes=4194304` | ×1.068 | 2.2% |
| 13 | `delivery=stream` | ×0.981 | 2.5% |

三种子的默认自检值在 ×0.946–×1.164 之间（前沿上的默认自比为 ×1.164 / 未进前沿 / ×1.095），
说明 nScale 0.3 下噪声足以把默认自己排到第一；因此不能拿前沿排序直接下结论。

## 3. 留出验证（判定是否采纳）

```bash
node evolution/validate.mjs \
  --search out/review-s11.json --search out/review-s12.json --search out/review-s13.json \
  --reps 12 --nscale 1 --seed 23
```

> 注意：`validate.mjs` 的 `--search` 相对 `evolution/` 解析，所以写 `out/...`，不要写 `evolution/out/...`
> （后者会被拼成 `evolution/evolution/out/...`）。

| 方案 | perf | 95% CI | p | 胜率 | 判定 |
| --- | --- | --- | --- | --- | --- |
| `staticCacheTTLms=60000` | ×1.045 | [0.992, 1.064] | 0.10986 | 67% | 分辨不出 |
| 默认（基线自比） | ×1.023 | [0.984, 1.064] | 0.38037 | 58% | 分辨不出 |
| `delivery=stream` | ×0.995 | [0.958, 1.055] | 0.83105 | 42% | 分辨不出 |
| `verify=hash-always,dedupeMeta=rewrite,delivery=stream,deliveryBufferMaxBytes=0,+4` | ×0.753 | [0.740, 0.797] | 0.00049 | 0% | **显著更慢** |

噪声底：默认 vs 自身的 12 对相邻配对为 ×1.0228，CI [0.982, 1.064]，单对离散 ±7.4%。
因此本次能分辨的最小效应约 6%–7%；`staticCacheTTLms=60000` 的 +4.5% 落在分辨率以下。

## 4. 为什么不采纳 TTL=60000

1. **统计上不显著**：本次 12 对下 CI 跨过 1（下界 0.992）；历史 24 对虽显著（×1.049，p=0.0055），
   但两次测量的共同结论是「收益集中在 staticServe 组，幅度约 5%」。
2. **语义代价明确**：`staticCacheMode=ttl` 的代价是静态资源最多 TTL 毫秒陈旧；1000ms 是
   2026-11-26 明确接受的折中（改完 1 秒内可见），60 秒会把「改文件后立刻刷新」变成一分钟的困惑。
3. **不值得用可感知的陈旧换 5% 的静态路径吞吐**：静态资源不是当前瓶颈；需要强一致的场景仍可
   `setTuning({ staticCacheMode:'validate' })` 或 env 注入。

## 5. 下一步（如果还要继续挖性能）

同一套 14 基因已经搜过两轮（2026-11-26 的 1386 次 + 本次 594 次），继续加代数只会重复采样，
**不会产生新信息**。要获得新收益，应扩「搜索对象」而不是扩「预算」：

- `layers/l1-drivers/capyclaw-tool-host/bench/catalog-bench.mjs` 已有 909 会话 / 238 工具的真实调用样本，
  可把「常驻全量 vs 热常驻 + 冷目录」的驻留阈值做成基因（内存 × 召回）；
- `../capyclaw-app-suites/layers/l3-suites/capyclaw/workbench/lib/tab-store.mjs` 的每次 `setMeta` 都是同步整表写，可评估
  reconciler 批量 admit 的持久化合并（需保持 5s 扫描与单写入者规则不变）；
- service-broker / gateway 的 dispatch 微基准尚未进入基因组。

这些都需要新的 evaluator 目标与判据，不能直接复用当前的 `perf × mem` 双目标。

## 6. 复现与环境

- 机器：Windows，Node v25.2.1；沙箱 workspace-write。
- 原始数据：`evolution/out/review-s11.json`、`review-s12.json`、`review-s13.json`、
  `validate.json`（均在 `evolution/out/`，默认不入库）。
- 本机无法跑带管道 spawn 的步骤（`npm run check`、默认隔离的 `node --test`）；CI 不受影响。
