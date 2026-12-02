# evolution/ —— 底座内部结构的进化搜索与统计验证

用 Google 开源的进化算法思路（**NSGA-II** 多目标遗传算法 + **MAP-Elites** 质量-多样性归档）
搜索 `@capyclaw/asset-service` 与 `@capyclaw/service-host` 两个包的**内部结构策略**，
选出「性能最强 + 稳定性最佳」的默认值，并用配对统计验证结论不是噪声。

- **接口不变**：搜索的 14 个「基因」全部是已有接口内部的策略开关（读校验方式、落盘方式、
  投递形态、缓存校验方式…）。工具名、schema、契约版本一律不动。
- **结论可复现**：所有随机性走 `rng.mjs`（mulberry32，按种子）；每个候选在独立子进程 +
  独立临时目录 + `127.0.0.1:0` 端口里跑，策略经 env 注入并**逐基因回读校验**。
- **完整报告**：`docs/foundation-evolution-2026-11-26.md`（由 `report.mjs` 从 `out/*.json` 生成，
  不手写数字）。

## 快速开始

```bash
# 契约测试（纯合成数据，秒级）
node --test --test-isolation=none evolution/test/*.test.mjs

# 单次评估冒烟（≈1s）
node evolution/calibrate.mjs --reps 3 --nscale 0.5 --seed 1

# 完整流水线见 docs/foundation-evolution-2026-11-26.md 的「复现」一节
```

## 文件分工

| 文件 | 职责 |
| --- | --- |
| `spec.mjs` | 基因空间**单一真源**：从两个包的 `STRATEGY_SPACE` / `TUNING_SPACE` 自动合并成 14 基因，连续型基因用工程档位阶梯；`UNSAFE_ALLELES`（`verify:trust`、`writeMode:direct`）只进消融、不进主搜索 |
| `genome.mjs` | 基因型算子：归一化（int 吸附档位、enum 回落）、随机、变异、交叉、签名、env 生成 |
| `battery.mjs` | 负载电池：真实 asset store + service-host，18 个操作 + 完整性探针 + 投递形状探针 |
| `evaluator.mjs` / `evaluator-child.mjs` | 子进程隔离评估（父进程只解析 `EVO_RESULT` 前缀行） |
| `pairing.mjs` | **唯一测量接口**：相邻配对（背靠背、奇偶交替先后）+ 比值取中位；无偏性由 `probe-noise.mjs` 用已知答案 ×1.0000 验证 |
| `metrics.mjs` | 折算成三个最小化目标：`[-log(速度比), 尾比, 每请求内存MB]`，含硬约束可行性判定 |
| `nsga2.mjs` / `mapelites.mjs` | 非支配排序、拥挤距离、锦标赛、精英保留；按行为描述符归档 |
| `evolve.mjs` | 主循环（μ+λ，每代含默认基因组自检） |
| `validate.mjs` | 留出验证：决赛方案 vs 默认，bootstrap CI + Wilcoxon 符号秩，判定 faster/slower/indeterminate |
| `confirm.mjs` | 确认跑：提高重复次数、按操作组拆样本，做机制归因（predicted / residual） |
| `ablation.mjs` | 单基因机制探针 + 不安全等位基因代价 + 逐基因回撤 |
| `fault.mjs` | 崩溃一致性：SIGKILL 注入、撕裂写模拟、静默损坏检出 |
| `report.mjs` | 从 `out/*.json` 生成 `docs/foundation-evolution-*.md`；缺失产物打「未运行」，不编数 |
| `out/` | 实验产物（标定、探针、3 份搜索、验证、3 份确认、消融、崩溃） |

## 测量纪律（这些是踩过的坑）

1. **先标定噪声底**，再谈差异。实测同方案重复的 CV ≈5.85%，所以 <5.93% 的差异不当真。
2. **必须相邻配对**：候选与对照背靠背、各重复轮次内奇偶交替先后。分成两大块跑会引入
   ±8% 的系统漂移；用 `min` 聚合会系统性低估约 12%（`probe-noise.mjs` 用 no-op 基因组实测）。
3. **先算每对的比值，再对比值取中位**（不是合并两堆样本再比）。
4. **综合分会被无关组稀释**：perf 是六个操作组的几何平均，只影响一个组的改动会被其余
   五组的抖动掩盖。判断机制成立与否**看分组比值**，不要只看综合分。
5. **注入必须回读校验**：env 被静默忽略时，评估会拿默认值的数据去排名。不一致直接判失败。
6. **非法/不安全等位基因不得被静默改写**：`normalizeGenome` 默认只吸附安全集合，
   传 `{ allowUnsafe: true }` 才能测 trust/direct —— 否则「测 direct」其实在测 atomic。