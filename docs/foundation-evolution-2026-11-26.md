> **历史记录（对象已删除）**：本文分析的 `@capyclaw/work-store`（`~/.dsh/works/works.db`）
> 已于 **2026-12-01** 随「作品改为与会话绑定」一并删除——作品正文现在就在各套件的会话目录里
> （`$DSH_HOME/ppt-sessions/<会话id>/deck.json`、`$DSH_HOME/canvas-sessions/<会话id>/state.json`），
> 只剩会话模式锁与顶栏标签状态，落在 `<DSH_HOME>/capyclaw/session-state.json`（`@capyclaw/plugin-kit/store/session-state`）。
> 文中的 `os.works` 能力面与 `workStore` 驱动登记已一并移除。
> 本文保留原始数据与推理，作为**为什么删**的依据；其中的 API、路径、脚本名一律不再可用。

# 底座与基建方案的进化搜索：性能 × 稳定性（2026-11-26）

> 本文所有数字均由 `evolution/` 下的脚本真实运行产生，可用文末命令复现；结论与判定口径写死在代码里，不做事后解释。

## 0. 一页结论

- **搜索对象**是底座的**内部结构策略**，不是工具接口：14 个基因跨 `@capyclaw/asset-service`（读校验/落盘/meta/投递）与 `@capyclaw/service-host`（静态资源缓存/dispatch）。工具名、schema、契约版本一律不动。
- **规模**：3 个随机种子 × 7 代 NSGA-II（+ MAP-Elites 归档），共 1386 次隔离评估，墙钟 21.1 分钟；每个候选都在独立子进程 + 独立临时目录里跑，策略经 env 注入并**逐基因回读校验**（注入失败直接判失败，不会静默用默认值拿分）。
- **分辨率**：同一方案重复测的综合分 CV 约 5.85%，因此小于 5.93% 的差异不当真。测量协议用已知答案（×1.0000 的 no-op 基因组）验证过无偏。
- **搜索最快方案**：×1.238 (23.8%)（±10.51%）。
- **留出验证**：1 个方案在 16 对相邻配对下显著快过默认基线：staticCacheMode=ttl（×1.071 (7.1%)，CI [1.019, 1.127]，p=0.0386）。
- **确认跑（32 对高重复配对）**：`staticCacheMode=ttl` 综合 ×1.066 (6.6%)（CI [1.007, 1.107]，p=0.0138），机制相关组 staticServe ×1.265 (26.5%)，其余五组区间全部跨过 1.000 ；实测/机制预测 = ×1.025（理想 1.000）。
- **确认跑（32 对高重复配对）**：`staticCacheMode=off` 综合 ×1.007 (0.7%)（CI [0.964, 1.018]，p=0.8370），机制相关组 staticServe ×0.866 (-13.4%)，其余五组区间全部跨过 1.000 ；实测/机制预测 = ×1.031（理想 1.000）。
- **确认跑（24 对高重复配对）**：`staticCacheMode=ttl,staticCacheTTLms=100` 综合 ×0.990 (-1.0%)（CI [0.962, 1.067]，p=0.7009），机制相关组 staticServe ×1.205 (20.5%)，其余五组区间全部跨过 1.000 ；实测/机制预测 = ×0.960（理想 1.000）。
- **确认跑（24 对高重复配对）**：`staticCacheMode=ttl,staticCacheTTLms=60000` 综合 ×1.049 (4.9%)（CI [1.024, 1.106]，p=0.0055），机制相关组 staticServe ×1.344 (34.4%)，其余五组区间全部跨过 1.000 ；实测/机制预测 = ×0.999（理想 1.000）。
- **稳定性（崩溃）**：28 轮「写到一半 SIGKILL」里，`atomic` 与 `direct` 都留下 **0 个内容错误对象** —— 在这个平台上进程被杀并不会撕裂单次 `writeFileSync`，所以这条测试证明的是「两种落盘方式都没有额外代价」，而不是 atomic 更快或更安全。atomic 的价值是结构性的（临时文件对读者不可见），而 `direct` 也没测出速度收益（×1.024，p=0.38）：**既然换不到速度，就没理由放弃原子落盘**。
- **稳定性（撕裂写）**：模拟断电只落一半字节时，`stat-cache` 与 `hash-always` 都拒绝交付（size 变了 ⇒ 回落全量校验）；只有 `trust` 会把坏数据当正常对象交付。
- **稳定性（静默损坏）**：同长度改一字节 + 把 mtime 写回原值 —— 这是唯一能骗过 `stat` 的损坏形态，`stat-cache`、`trust` **检不出**（会把坏数据发出去），只有 `hash-always` 能拦。默认值 `stat-cache` 的取舍是「信任对象不可变」，代价就是这个窗口；不值得为它换 `hash-always`（−18%，见消融）。

## 1. 为什么进化的是「内部结构」而不是「接口」

用户的要求是「面向接口开发：接口稳定的情况下，改变内部结构的速度」。所以本次把可变的部分全部收敛到**策略层**：

```
调用方（ppt / browser / canvas / wall 的桥）
        │  只认 createFileAssetStore({ dir }) / createServiceApp(...) —— 签名、返回值、HTTP 语义不变
        ▼
策略层  strategy.mjs / tuning.mjs   ← 进化算法搜索的就是这一层的等位基因
        │  默认值 = 生产行为；可经 env / setStrategy() / setTuning() 注入
        ▼
实现  index.mjs（校验缓存、落盘方式、投递形态、静态缓存三模式…）
```

这样做的好处是可验证的：搜索出来的方案不是「另一个分支」，而是**同一份实现的不同开关组合**；换方案不需要改调用方，回滚也不需要改代码（改 env 即可）。

## 2. 基因空间

共 14 个基因，跨两个包：`verify/metaCache/dedupeMeta/writeMode/fsync/delivery/deliveryBufferMaxBytes/verifiedCacheMax`（asset-service）与 `staticCacheMode/staticCacheTTLms/staticCacheMaxBytes/staticCacheMaxEntries/originCacheMax/urlParseReuse`（service-host）。默认值即 2026-11-25 的生产行为。

连续型基因不按均匀区间采样，而是走工程档位阶梯（均匀采样会把预算浪费在无意义区间，例如 `staticCacheTTLms=123457`）：

| 基因 | 包 | 类型 | 等位基因 |
| --- | --- | --- | --- |
| verify | asset | enum | stat-cache（默认） / hash-always / trust（不安全，仅消融） |
| metaCache | asset | enum | off（默认） / mtime |
| dedupeMeta | asset | enum | skip（默认） / rewrite |
| writeMode | asset | enum | atomic（默认） / direct（不安全，仅消融） |
| fsync | asset | enum | none（默认） / data |
| delivery | asset | enum | hybrid（默认） / buffer / stream |
| deliveryBufferMaxBytes | asset | int | 0 / 65536 / 262144 / 1048576（默认） / 4194304 / 16777216 / 67108864 |
| verifiedCacheMax | asset | int | 0 / 64 / 512 / 4096（默认） / 16384 / 65536 |
| staticCacheMode | host | enum | validate / ttl（默认） / off |
| staticCacheTTLms | host | int | 0 / 100 / 1000（默认） / 5000 / 60000 / 600000 |
| staticCacheMaxBytes | host | int | 0 / 1048576 / 4194304 / 16777216（默认） / 67108864 / 268435456 |
| staticCacheMaxEntries | host | int | 0 / 8 / 64（默认） / 512 / 4096 |
| originCacheMax | host | int | 0 / 16 / 64（默认） / 512 / 4096 |
| urlParseReuse | host | bool | true（默认） / false |

## 3. 噪声底与测量协议

机器：12 核 / 17GB（空闲约 2.5GB），Node v25.2.1（win32 x64），nScale=0.5、重复 8 次。标定方式是让**同一个基因组**独立评估多次，看它自己跟自己差多少。

- 综合性能分的重复间 CV = **5.85%**（最好 ×1.106，最差 ×0.956，跨度 1.16×）。
- 据此把「可检测差异」门限定在 **5.93%**：低于它的差异不当作真实差异。
- 相邻配对的自噪声：28 对里偏离中位 5.93%，P90 13.24%，最大 14.28%。
- 噪声最大的操作：`dispatchSession` 32.94%（中位 0.005ms）、`dispatch404` 32.08%（中位 0.006ms）、`dispatchPostOrigin` 31.40%（中位 0.004ms）、`dispatchPlain` 30.59%（中位 0.004ms）、`dispatchSharedSession` 27.70%（中位 0.007ms）。µs 级微操作的相对噪声天然大，这也是尾比统计跳过它们的原因。

**为什么不能直接比较绝对值**：用一个已知答案的对照实验验证测量协议本身。取一个与默认行为完全等价（纯 no-op）的基因组 `deliveryBufferMaxBytes=4MB`（1MB 对象在阈值 1MB 与 4MB 下都是整块投递，5MB 都是流式），它相对默认的真值就是 ×1.0000。用不同排班各测 8 对：

| 排班 | 均值 | 中位 | 最小 | 单对 log-sd | 先后顺序效应 |
| --- | --- | --- | --- | --- | --- |
| adjacent-nScale1 | ×0.990 (-1.0%) | ×1.005 (0.5%) | ×0.883 (-11.7%) | 6.17% | ×0.959 (-4.1%) |
| adjacent-nScale0.5 | ×0.974 (-2.6%) | ×0.960 (-4.0%) | ×0.898 (-10.2%) | 7.06% | ×1.114 (11.4%) |
| block-nScale1 | ×0.995 (-0.5%) | — | ×0.828 (-17.2%) | 8.28% | （该排班未测） |

读法：真值是 ×1.0000。**按「最小」聚合会系统性偏低约 −12%**（把等价方案误判成变慢）——因为 `min` 估计量的期望随样本数单调下降，而候选与对照的样本数一旦不等就会出现这种偏置，这正是第一版设计翻车的地方。**按「比值的中位数」聚合**才落在 1.0000 附近。

因此最终测量协议是：**背靠背相邻配对（候选与对照紧挨着跑）+ 奇偶交替先后顺序 + 每对先算比值再取中位**。`evolution/pairing.mjs` 是这套协议的唯一实现，所有脚本（搜索/验证/消融）都走它。

## 4. 搜索收敛

### search-s1（seed 1，pop 10，7 代，reps 3）

| 代 | 评估次数 | 耗时 | 可行个体 | 最快个体 | 中位个体 | 批次自检 |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 66 | 57.6s | 10/10 | ×1.097 (9.7%) | ×0.956 (-4.4%) | ×1.035 |
| 1 | 66 | 56.4s | 10/10 | ×1.163 (16.3%) | ×1.075 (7.5%) | ×0.983 |
| 2 | 66 | 57.4s | 10/10 | ×1.163 (16.3%) | ×1.075 (7.5%) | ×0.953 |
| 3 | 66 | 59.9s | 10/10 | ×1.163 (16.3%) | ×1.082 (8.2%) | ×0.955 |
| 4 | 66 | 62.3s | 10/10 | ×1.163 (16.3%) | ×1.082 (8.2%) | ×0.993 |
| 5 | 66 | 58.8s | 10/10 | ×1.163 (16.3%) | ×1.095 (9.5%) | ×1.035 |
| 6 | 66 | 57.1s | 10/10 | ×1.163 (16.3%) | ×1.095 (9.5%) | ×0.974 |

该种子最快方案：×1.163 (16.3%)（±6.59%，3 对），尾比 1.70，每请求 0.06MB

| 基因 | 默认 | 该方案 |
| --- | --- | --- |
| delivery | hybrid | [object Object] |

MAP-Elites 归档：6/25 格（24% 覆盖），行为描述符 = [读路径速度比, 静态资源速度比]。

### search-s2（seed 2，pop 10，7 代，reps 3）

| 代 | 评估次数 | 耗时 | 可行个体 | 最快个体 | 中位个体 | 批次自检 |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 66 | 57.8s | 10/10 | ×1.085 (8.5%) | ×1.005 (0.5%) | ×1.021 |
| 1 | 66 | 56.8s | 10/10 | ×1.117 (11.7%) | ×1.038 (3.8%) | ×1.060 |
| 2 | 66 | 56.6s | 10/10 | ×1.117 (11.7%) | ×1.070 (7.0%) | ×0.872 ⚠ |
| 3 | 66 | 56.7s | 10/10 | ×1.194 (19.4%) | ×1.085 (8.5%) | ×1.081 |
| 4 | 66 | 56.7s | 10/10 | ×1.194 (19.4%) | ×1.106 (10.6%) | ×0.930 |
| 5 | 66 | 62.8s | 10/10 | ×1.194 (19.4%) | ×1.117 (11.7%) | ×1.044 |
| 6 | 66 | 66.6s | 10/10 | ×1.238 (23.8%) | ×1.145 (14.5%) | ×1.030 |

该种子最快方案：×1.238 (23.8%)（±10.51%，3 对），尾比 1.72，每请求 0.06MB

| 基因 | 默认 | 该方案 |
| --- | --- | --- |
| verifiedCacheMax | 4096 | [object Object] |
| staticCacheMode | ttl | [object Object] |

MAP-Elites 归档：6/25 格（24% 覆盖），行为描述符 = [读路径速度比, 静态资源速度比]。

### search-s3（seed 3，pop 10，7 代，reps 3）

| 代 | 评估次数 | 耗时 | 可行个体 | 最快个体 | 中位个体 | 批次自检 |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 66 | 65.0s | 10/10 | ×1.237 (23.7%) | ×1.020 (2.0%) | ×0.984 |
| 1 | 66 | 58.8s | 10/10 | ×1.237 (23.7%) | ×1.032 (3.2%) | ×1.093 |
| 2 | 66 | 59.1s | 10/10 | ×1.237 (23.7%) | ×1.056 (5.6%) | ×0.915 |
| 3 | 66 | 58.9s | 10/10 | ×1.237 (23.7%) | ×1.095 (9.5%) | ×0.985 |
| 4 | 66 | 62.3s | 10/10 | ×1.237 (23.7%) | ×1.102 (10.2%) | ×0.956 |
| 5 | 66 | 62.3s | 10/10 | ×1.237 (23.7%) | ×1.102 (10.2%) | ×1.047 |
| 6 | 66 | 64.0s | 10/10 | ×1.237 (23.7%) | ×1.145 (14.5%) | ×0.851 ⚠ |

该种子最快方案：×1.237 (23.7%)（±8.43%，3 对），尾比 1.96，每请求 0.06MB

| 基因 | 默认 | 该方案 |
| --- | --- | --- |
| staticCacheMode | ttl | [object Object] |

MAP-Elites 归档：8/25 格（32% 覆盖），行为描述符 = [读路径速度比, 静态资源速度比]。

### 种子间一致性

同一套基因、不同随机种子的搜索如果真学到了东西，冠军应该落在同一个吸引子附近。下表把每个种子的 Top-2 冠军按基因摊开：

| 基因 | 默认 | Top-2 冠军里的众数 | 判定 |
| --- | --- | --- | --- |
| verify | 默认 stat-cache | stat-cache (6/6) | 与默认相同 |
| metaCache | 默认 off | off (6/6) | 与默认相同 |
| dedupeMeta | 默认 skip | skip (6/6) | 与默认相同 |
| writeMode | 默认 atomic | atomic (6/6) | 与默认相同 |
| fsync | 默认 none | none (6/6) | 与默认相同 |
| delivery | 默认 hybrid | hybrid (4/6) | 与默认相同 |
| deliveryBufferMaxBytes | 默认 1048576 | 1048576 (6/6) | 与默认相同 |
| verifiedCacheMax | 默认 4096 | 4096 (5/6) | 与默认相同 |
| staticCacheMode | 默认 ttl | ttl (4/6) | 与默认相同 |
| staticCacheTTLms | 默认 1000 | 1000 (6/6) | 与默认相同 |
| staticCacheMaxBytes | 默认 16777216 | 16777216 (6/6) | 与默认相同 |
| staticCacheMaxEntries | 默认 64 | 64 (6/6) | 与默认相同 |
| originCacheMax | 默认 64 | 64 (6/6) | 与默认相同 |
| urlParseReuse | 默认 true | true (6/6) | 与默认相同 |

## 5. 留出验证

留出验证协议：候选方案与默认基线**背靠背相邻配对**，每方案 16 对、nScale=1；统计量是每对速度比的中位，区间用 bootstrap，显著性用 Wilcoxon 符号秩检验。

噪声底自检（默认 vs 默认）：×1.020 [0.971, 1.154]，单对 log-sd 18.27%。**区间跨过 1.000 是正常的**，它标出了这套测量的分辨率。

| 方案 | 速度比 vs 默认 | 95% CI | Wilcoxon p | 胜率 | 尾比 | 每请求内存 | 约束 | 判定 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| default（基线） | ×1.020 (2.0%) | [0.970, 1.153] | 0.3755 | 63% | 2.15 | 1.00 | 可行 | indeterminate（分辨不出） |
| verifiedCacheMax=65536,staticCacheMode=ttl | ×1.041 (4.1%) | [0.930, 1.057] | 0.7820 | 69% | 2.10 | 1.00 | 可行 | indeterminate（分辨不出） |
| staticCacheMode=ttl | ×1.071 (7.1%) | [1.019, 1.127] | 0.0386 | 69% | 2.14 | 1.00 | 可行 | faster（显著更快） |
| delivery=stream | ×1.044 (4.4%) | [0.970, 1.121] | 0.3484 | 56% | 2.08 | 0.06 | 可行 | indeterminate（分辨不出） |

判定口径（写死在代码里，不事后调整）：**更快** = CI 下界 > 1 且 p < 0.05 且硬约束全过；**更慢** = CI 上界 < 1；**不可行** = 完整性/一致性硬约束违约；其余一律记为**分辨不出**。

结果：更快 1 个（staticCacheMode=ttl），更慢 0 个，不可行 0 个，分辨不出 2 个。

## 6. 确认跑（高重复 + 机制归因）

搜索只负责「发现候选」，留出验证负责「筛掉噪声」，确认跑负责最后一步：**把重复数提到 32 对以上，看改动到底作用在哪条路径上**。这一步的判据不是综合分，而是分组比值——只有机制上真正受影响的组才应该显著偏离 1.000。

#### `confirm-delivery.json`

32 对相邻配对/候选，nScale=1，共 64 次评估，墙钟 56.7s。
机制预期：这份基因组只可能影响 **concurrency、assetHttp** 组，其余组应当落在 1.000 附近——这正好用来检验测量本身是否干净。

| 方案 | 综合速度比 | 95% CI | Wilcoxon p | 胜率 | 机制预测 | 残余 | 机制相关组 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| delivery=stream | ×1.033 (3.3%) | [0.997, 1.066] | 0.0732 | 59% | ×1.026 | ×1.007 | concurrency ×1.155 [1.073, 1.232]<br>assetHttp ×1.010 [0.976, 1.044] |

分组比值（`*` = 该组 95% CI 不含 1.000，即统计上真的动了）：

| 方案 | assetRead | assetWrite | assetHttp | staticServe | dispatch | concurrency |
| --- | --- | --- | --- | --- | --- | --- |
| delivery=stream | 0.990 [0.937, 1.044] | 1.012 [0.985, 1.044] | 1.010 [0.976, 1.044] | 1.006 [0.952, 1.062] | 1.020 [0.897, 1.171] | 1.155 [1.073, 1.232] * |

**读数**：`delivery=stream` 的显著变化只出现在机制相关组上，无关组的区间都跨过 1.000 ⇒ 这份测量的噪声没有被误判成「提速」。

#### `confirm-static.json`

32 对相邻配对/候选，nScale=1，共 128 次评估，墙钟 127.7s。
机制预期：这份基因组只可能影响 **staticServe** 组，其余组应当落在 1.000 附近——这正好用来检验测量本身是否干净。

| 方案 | 综合速度比 | 95% CI | Wilcoxon p | 胜率 | 机制预测 | 残余 | 机制相关组 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| staticCacheMode=ttl | ×1.066 (6.6%) | [1.007, 1.107] | 0.0138 | 69% | ×1.040 | ×1.025 | staticServe ×1.265 [1.177, 1.349] |
| staticCacheMode=off | ×1.007 (0.7%) | [0.964, 1.018] | 0.8370 | 56% | ×0.976 | ×1.031 | staticServe ×0.866 [0.824, 0.910] |

分组比值（`*` = 该组 95% CI 不含 1.000，即统计上真的动了）：

| 方案 | assetRead | assetWrite | assetHttp | staticServe | dispatch | concurrency |
| --- | --- | --- | --- | --- | --- | --- |
| staticCacheMode=ttl | 1.044 [0.969, 1.122] | 1.022 [0.982, 1.068] | 1.020 [0.969, 1.072] | 1.265 [1.177, 1.349] * | 0.981 [0.852, 1.119] | 1.035 [0.956, 1.124] |
| staticCacheMode=off | 0.997 [0.956, 1.043] | 0.996 [0.967, 1.024] | 0.987 [0.946, 1.029] | 0.866 [0.824, 0.910] * | 1.070 [0.961, 1.183] | 1.049 [0.970, 1.132] |

**读数**：`staticCacheMode=ttl`、`staticCacheMode=off` 的显著变化只出现在机制相关组上，无关组的区间都跨过 1.000 ⇒ 这份测量的噪声没有被误判成「提速」。

#### `confirm-ttl-sweep.json`

24 对相邻配对/候选，nScale=1，共 144 次评估，墙钟 140.7s。
机制预期：这份基因组只可能影响 **staticServe** 组，其余组应当落在 1.000 附近——这正好用来检验测量本身是否干净。

| 方案 | 综合速度比 | 95% CI | Wilcoxon p | 胜率 | 机制预测 | 残余 | 机制相关组 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| staticCacheMode=ttl,staticCacheTTLms=100 | ×0.990 (-1.0%) | [0.962, 1.067] | 0.7009 | 50% | ×1.032 | ×0.960 | staticServe ×1.205 [1.096, 1.308] |
| staticCacheMode=ttl | ×1.052 (5.2%) | [1.003, 1.101] | 0.0639 | 67% | ×1.038 | ×1.014 | staticServe ×1.250 [1.192, 1.313] |
| staticCacheMode=ttl,staticCacheTTLms=60000 | ×1.049 (4.9%) | [1.024, 1.106] | 0.0055 | 79% | ×1.050 | ×0.999 | staticServe ×1.344 [1.247, 1.458] |

分组比值（`*` = 该组 95% CI 不含 1.000，即统计上真的动了）：

| 方案 | assetRead | assetWrite | assetHttp | staticServe | dispatch | concurrency |
| --- | --- | --- | --- | --- | --- | --- |
| staticCacheMode=ttl,staticCacheTTLms=100 | 0.980 [0.928, 1.034] | 1.003 [0.980, 1.030] | 0.962 [0.902, 1.024] | 1.205 [1.096, 1.308] * | 0.998 [0.814, 1.230] | 0.961 [0.858, 1.062] |
| staticCacheMode=ttl | 1.053 [0.997, 1.115] | 1.046 [1.012, 1.085] * | 1.004 [0.941, 1.067] | 1.250 [1.192, 1.313] * | 1.052 [0.873, 1.262] | 0.921 [0.851, 1.002] |
| staticCacheMode=ttl,staticCacheTTLms=60000 | 0.983 [0.914, 1.054] | 1.014 [0.986, 1.044] | 1.022 [0.966, 1.076] | 1.344 [1.247, 1.458] * | 1.022 [0.888, 1.185] | 1.038 [0.970, 1.115] |

**读数**：`staticCacheMode=ttl,staticCacheTTLms=100`、`staticCacheMode=ttl,staticCacheTTLms=60000` 的显著变化只出现在机制相关组上，无关组的区间都跨过 1.000 ⇒ 这份测量的噪声没有被误判成「提速」。


## 7. 机理归因（单基因探针）

单基因机制探针：把默认基因组里的**一个**基因换成另一个等位基因，其余全不动。这是因果归因，不是相关。

| 类别 | 基因 | 取值 | 速度比 | 95% CI | p | 胜率 | 约束 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 探针 | staticCacheMode | staticCacheMode=off | ×0.915 (-8.5%) | [0.872, 0.975] | 0.0391 | 25% | 可行 |
| 探针 | staticCacheMode | staticCacheMode=ttl,staticCacheTTLms=100 | ×0.941 (-5.9%) | [0.903, 1.057] | 0.5469 | 38% | 可行 |
| 探针 | staticCacheMode | staticCacheMode=ttl,staticCacheTTLms=60000 | ×1.022 (2.2%) | [0.934, 1.189] | 0.7422 | 50% | 可行 |
| 探针 | staticCacheMaxBytes | staticCacheMaxBytes=1048576 | ×1.059 (5.9%) | [0.997, 1.124] | 0.1484 | 75% | 可行 |
| 探针 | staticCacheMaxBytes | staticCacheMaxBytes=268435456 | ×1.040 (4.0%) | [0.839, 1.141] | 0.6406 | 63% | 可行 |
| 探针 | staticCacheMaxEntries | staticCacheMaxEntries=0 | ×0.977 (-2.3%) | [0.828, 0.982] | 0.0391 | 25% | 可行 |
| 探针 | staticCacheMaxEntries | staticCacheMaxEntries=4096 | ×1.003 (0.3%) | [0.958, 1.122] | 0.6406 | 50% | 可行 |
| 探针 | verify | verify=hash-always | ×0.819 (-18.1%) | [0.788, 0.913] | 0.0078 | 0% | 可行 |
| 探针 | metaCache | metaCache=mtime | ×0.956 (-4.4%) | [0.905, 1.045] | 0.8438 | 38% | 可行 |
| 探针 | dedupeMeta | dedupeMeta=rewrite | ×1.009 (0.9%) | [0.942, 1.085] | 0.9453 | 50% | 可行 |
| 探针 | fsync | fsync=data | ×0.873 (-12.7%) | [0.803, 0.967] | 0.0781 | 25% | 可行 |
| 探针 | verifiedCacheMax | verifiedCacheMax=0 | ×0.830 (-17.0%) | [0.805, 0.897] | 0.0078 | 0% | 可行 |
| 探针 | verifiedCacheMax | verifiedCacheMax=65536 | ×0.966 (-3.4%) | [0.948, 1.054] | 1.0000 | 38% | 可行 |
| 探针 | delivery | delivery=buffer | ×0.978 (-2.2%) | [0.922, 1.082] | 1.0000 | 50% | 可行 |
| 探针 | delivery | delivery=stream | ×0.982 (-1.8%) | [0.960, 1.034] | 0.3828 | 25% | 可行 |
| 探针 | deliveryBufferMaxBytes | deliveryBufferMaxBytes=0 | ×1.077 (7.7%) | [1.006, 1.145] | 0.0547 | 88% | 可行 |
| 探针 | deliveryBufferMaxBytes | deliveryBufferMaxBytes=4194304 | ×1.009 (0.9%) | [0.942, 1.030] | 0.8438 | 63% | 可行 |
| 探针 | deliveryBufferMaxBytes | deliveryBufferMaxBytes=16777216 | ×0.981 (-1.9%) | [0.910, 1.037] | 0.6406 | 50% | 可行 |
| 探针 | originCacheMax | originCacheMax=0 | ×1.049 (4.9%) | [0.945, 1.094] | 0.7422 | 63% | 可行 |
| 探针 | originCacheMax | originCacheMax=4096 | ×0.968 (-3.2%) | [0.925, 0.992] | 0.0781 | 25% | 可行 |
| 探针 | urlParseReuse | urlParseReuse=false | ×1.040 (4.0%) | [0.983, 1.146] | 0.4609 | 63% | 可行 |
| ⚠ 不安全 | verify | verify=trust | ×0.996 (-0.4%) | [0.906, 1.049] | 1.0000 | 50% | **不可行** |
| ⚠ 不安全 | writeMode | writeMode=direct | ×1.024 (2.4%) | [0.971, 1.108] | 0.3828 | 63% | 可行 |

### 不安全等位基因的代价

`verify=trust`（放弃内容寻址校验）与 `writeMode=direct`（放弃 tmp+rename 原子落盘）**不进主搜索**：它们用完整性/崩溃一致性换速度，属于「不能买的速度」。这里单独量化它们换来了多少，以便判断这些护栏值不值：

| 取值 | 速度比 | 95% CI | 完整性 | 崩溃一致性 |
| --- | --- | --- | --- | --- |
| verify=trust | ×0.996 (-0.4%) | [0.906, 1.049] | tamper=served-corrupt tamperHttp=served-200 | — |
| writeMode=direct | ×1.024 (2.4%) | [0.971, 1.108] | 通过 | 见崩溃一致性一节 |

## 8. 崩溃一致性与静默损坏

做法：子进程用指定 `writeMode` 连续写对象，父进程在 40–400ms 之间随机 **SIGKILL**，然后逐个重算 sha256 与文件名比对。共 14 轮/模式。

| 落盘方式 | 轮次 | 出现坏对象的轮次 | 内容错误对象 | 截断对象 | 残留临时文件 | 坏对象被 get() 放行 |
| --- | --- | --- | --- | --- | --- | --- |
| atomic（tmp+rename，默认） | 14 | 0 | 0 | 0 | 0 | 0 |
| direct（直写目标） | 14 | 0 | 0 | 0 | 0 | 0 |

读数：28 轮 SIGKILL **没有产生任何坏对象**，两种 writeMode 都是 0。原因不是 atomic 保护得好，而是平台事实：`fs.writeFileSync` 是单次内核写，`TerminateProcess` 不会撤销已提交的写操作 —— **进程被杀死不等于写被撕裂**。所以「SIGKILL 测崩溃一致性」在 Windows 上测不出 atomic 的价值，只能证明它没有额外代价。

atomic 的真正保护是结构性的：临时文件对读者不可见，只有 rename 之后对象才出现在哈希地址上。为了真正检验「写只落了一半」会怎样，下面用**撕裂写模拟**（直接按比例截断，制造断电后的现场）代替无法在进程层复现的故障。

### 撕裂写模拟（模拟断电把对象写成前缀，文件名仍是完整哈希）

| 读校验模式 | 落盘比例 | get() 是否交付坏对象 | stat() 报的字节数 | 实际应有 |
| --- | --- | --- | --- | --- |
| stat-cache | 50.0% | 拒绝 | 131072 | 262144 |
| stat-cache | 99.9% | 拒绝 | 261881 | 262144 |
| hash-always | 50.0% | 拒绝 | 131072 | 262144 |
| hash-always | 99.9% | 拒绝 | 261881 | 262144 |
| trust | 50.0% | **交付了坏对象** | 131072 | 262144 |
| trust | 99.9% | **交付了坏对象** | 261881 | 262144 |

只有 `trust` 会把撕裂对象当正常数据交付；`stat-cache` 与 `hash-always` 都因为 size 变了而回落全量校验并拒绝。注意 `stat()`/HEAD 不算哈希，它会把坏对象报成「存在、131072 字节」—— HEAD 通过而 GET 拒绝，是这套设计的正常表现（不会把坏数据发出去）。

### 静默损坏检出（同长度改一字节 + 把 mtime 写回原值）

这是最刁钻的损坏形态：长度不变、mtime 不变，`stat` 完全看不出来。

| 读校验模式 | 是否检出 | 是否把坏数据发出去了 |
| --- | --- | --- |
| stat-cache | **未检出** | **发出了坏数据** |
| hash-always | 检出并拒绝 | 没有 |
| trust | **未检出** | **发出了坏数据** |

未检出的模式：`stat-cache`、`trust`。这正是为什么 `verify` 的默认值必须是 `stat-cache`（在 stat 可见变化时校验）而不能是 `trust` —— 但反过来也说明 `stat-cache` 挡不住**保持 size/mtime 不变**的写坏，需要更下层（文件系统校验和或定期 scrub）才完备。

## 9. 最终默认值

本节的判定方式是**机器比对**，比对两次：① 当前默认值 vs 上轮（2026-11-25）生产默认值 —— 报「本轮已经固化了什么」；② 胜出基因组 vs 当前默认值 —— 报「还有没有该改却没改的」。这样既不会出现「报告说已固化、代码却没改」，也不会出现「改完了、报告里看不出改过」。

### 本轮已固化的改动

| 基因 | 上轮生产默认 | 当前默认 | 依据 |
| --- | --- | --- | --- |
| staticCacheMode | validate | ttl | 留出验证 ×1.071 (7.1%)（CI [1.019, 1.127]，p=0.0386）+ 三份确认跑的机制归因 |

取舍写在这里，不藏在代码注释里：`staticCacheMode` 从 `validate`（每次 stat 校验 size+mtime）改成 `ttl`（1 秒内不 stat），**收益集中在静态资源路径**（机制相关组 ×1.250–1.344），代价是静态资源最多 1 秒陈旧。需要「改完立刻可见」的场景不必改代码：`setTuning({ staticCacheMode: 'validate' })` 或 env `DSH_TUNING_JSON` 注入即可，`validate` 档位保留。

生效方式：这两个包在 profile 里是以**符号链接**指向 `layers` 源码的（`~/.dsh/profiles/desktop/node_modules/@capyclaw/{asset-service,service-host}` → `layers/...`），改动**不需要重新拼装**，重启宿主即生效。截至本报告生成时宿主仍是旧进程，因此运行中的实例仍按 `validate` 工作；重启后 `tuning()` 才会返回 `ttl`。

胜出方案与当前默认值完全一致：**没有待固化的基因**。

## 10. 复现

```bash
# 1) 噪声底标定（决定这次实验能分辨多大的差异）
node evolution/calibrate.mjs --reps 8 --nscale 1 --seed 3

# 2) 排班偏置探针（验证测量协议本身无偏，已知答案 ×1.0000）
node evolution/probe-noise.mjs --reps 8 --nscale 1

# 3) 三个随机种子的 NSGA-II + MAP-Elites 搜索（必须串行，并发会互相抢 CPU）
node evolution/evolve.mjs --seed 1 --pop 10 --gens 6 --reps 3 --nscale 1 --tag search-s1
node evolution/evolve.mjs --seed 2 --pop 10 --gens 6 --reps 3 --nscale 1 --tag search-s2
node evolution/evolve.mjs --seed 3 --pop 10 --gens 6 --reps 3 --nscale 1 --tag search-s3

# 4) 留出验证（16 对相邻配对 + bootstrap CI + Wilcoxon）
node evolution/validate.mjs --search out/search-s1.json --search out/search-s2.json --search out/search-s3.json --reps 16 --nscale 1 --seed 7 --tag validate

# 5) 确认跑（高重复 32 对，看改动作用在哪条路径上）
node evolution/confirm.mjs --set staticCacheMode=ttl --set staticCacheMode=off --reps 32 --nscale 1 --seed 21 --tag static --expect staticServe
node evolution/confirm.mjs --set "staticCacheMode=ttl,staticCacheTTLms=100" --set "staticCacheMode=ttl,staticCacheTTLms=1000" --set "staticCacheMode=ttl,staticCacheTTLms=60000" --reps 24 --nscale 1 --seed 23 --tag ttl-sweep --expect staticServe
node evolution/confirm.mjs --set delivery=stream --reps 32 --nscale 1 --seed 27 --tag delivery --expect concurrency,assetHttp

# 6) 机理归因（单基因探针 + 不安全等位基因代价）
node evolution/ablation.mjs --validate out/validate.json --reps 8 --nscale 1 --seed 11

# 7) 崩溃一致性（写到一半 SIGKILL，对比 atomic/direct；含撕裂写与静默损坏模拟）
node evolution/fault.mjs --rounds 14 --objects 200 --size-kb 4096 --tag fault

# 8) 生成本报告
node evolution/report.mjs
```

## 11. 局限

- **单机、非独占**：12 核 / 17GB，空闲内存约 2.4GB，评估全程串行。绝对数字换机器会变，所以全文一律用「相对同批对照的速度比」，不用绝对值。
- **负载是合成的**：电池按生产热路径的形态构造（1MB/5MB 对象、24 对象工作集、8 路并发、静态小/大文件、dispatch 微操作），但不是真实 suite 流量回放。
- **策略层之外没动**：sqlite（work-store）、文件系统本身、Node 版本都当作常量。真正的底层优化（io_uring、sendfile、零拷贝）超出本仓可控范围。
- **三个种子不构成统计保证**：种子间一致性只用于发现「结果是否偶然」，不是置信区间；真正的判定在留出验证 + 确认跑阶段用配对统计完成。
- **综合分会被无关组的噪声稀释**：perf 是六个操作组的几何平均，每个组权重 1/6。因此「只影响一个组」的改动，其综合分会被其余五组的 ±5% 抖动掩盖（TTL=100ms 那一档就是这样：staticServe 明显更快，综合分却是 0.990）。**想判断机制是否成立，请看分组比值，不要只看综合分。**
- **静态缓存 ttl 模式换来了什么、付出了什么**：`validate` 每次请求 stat 一次以确认文件未变；`ttl` 在 TTL 窗口内直接复用缓冲区，省掉这次 stat，代价是窗口内文件被替换也不会立刻反映（默认 1000ms）。对「构建产物按版本发布、人来刷新页面」的场景无感，对「边改边看、1 秒内连续刷新」的场景是可见的取舍——所以它被做成可注入策略而不是写死在实现里。
