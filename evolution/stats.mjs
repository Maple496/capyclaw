// 统计检验与报告口径：全部为纯函数，随机性只接受外部 rng（返回 [0,1)）。
// 约定：空数组、单元素、全相同等退化输入一律返回有限值（通常 0），不返回 NaN、不抛异常。
// 分位数统一用「排序后线性插值」，因此 q=0.5 与 median 必然一致。

function asRng(rng) {
  if (typeof rng !== 'function') throw new TypeError('rng 必须是返回 [0,1) 的函数');
  return rng;
}

function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function finiteOrZero(x) {
  return Number.isFinite(x) ? x : 0;
}

// 算术平均：空集给 0，调用方不必为「还没数据」单独分支。
export function mean(xs) {
  if (!Array.isArray(xs) || xs.length === 0) return 0;
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

// 分位数（线性插值）：位置 pos = q*(n-1)，夹在 [0,1]。
export function quantile(xs, q) {
  if (!Array.isArray(xs) || xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const qq = Number.isFinite(q) ? Math.min(1, Math.max(0, q)) : 0.5;
  const pos = qq * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo] + frac * (sorted[hi] - sorted[lo]);
}

// 中位数就是 0.5 分位；这样两套口径不会出现细小偏差。
export function median(xs) {
  return quantile(xs, 0.5);
}

// 样本标准差（n-1 分母）：n<2 无离散度可言，给 0。
export function stdev(xs) {
  const n = Array.isArray(xs) ? xs.length : 0;
  if (n < 2) return 0;
  const m = mean(xs);
  let sumSq = 0;
  for (const x of xs) {
    const d = x - m;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / (n - 1));
}

// 变异系数：均值 0 时比值无意义，按约定返回 0。
export function cv(xs) {
  const m = mean(xs);
  if (m === 0) return 0;
  return stdev(xs) / m;
}

export function minMax(xs) {
  if (!Array.isArray(xs) || xs.length === 0) return { min: 0, max: 0 };
  let min = Infinity;
  let max = -Infinity;
  for (const x of xs) {
    if (x < min) min = x;
    if (x > max) max = x;
  }
  return { min, max };
}

// 尾延迟比：hi 分位 / lo 分位。分母为 0 时返回 0，避免 Infinity/NaN 污染报告。
export function percentileRatio(xs, hi = 0.99, lo = 0.5) {
  const den = quantile(xs, lo);
  if (den === 0) return 0;
  return quantile(xs, hi) / den;
}

// 统计量选择器：允许传函数，也允许传常用名字（未知名字退回 median）。
const STAT_NAMES = {
  mean,
  median,
  stdev,
  cv,
  min: (xs) => minMax(xs).min,
  max: (xs) => minMax(xs).max,
  p90: (xs) => quantile(xs, 0.9),
  p99: (xs) => quantile(xs, 0.99),
};

function resolveStat(stat) {
  if (typeof stat === 'function') return stat;
  return STAT_NAMES[stat] ?? median;
}

// 有放回重采样，取统计量的百分位区间。
// center 用原始样本的点估计；lo/hi 来自 bootstrap 分布，默认 95%。
function bootstrapInternal(xs, statName, { level = 0.95, iterations = 2000, rng } = {}) {
  const statFn = resolveStat(statName);
  const n = Array.isArray(xs) ? xs.length : 0;
  if (n === 0) return { lo: 0, hi: 0, center: 0 }; // 没有数据就没有区间
  const center = finiteOrZero(statFn(xs));
  const rand = asRng(rng);
  const rounds = Math.max(1, Math.floor(Number.isFinite(iterations) ? iterations : 2000));
  const lv = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0.95;
  const estimates = [];
  const sample = new Array(n);
  for (let it = 0; it < rounds; it += 1) {
    for (let i = 0; i < n; i += 1) {
      sample[i] = xs[Math.min(n - 1, Math.floor(rand() * n))]; // 夹一下，防 rng 返回 1
    }
    const value = statFn(sample);
    if (Number.isFinite(value)) estimates.push(value); // 极端样本产生的非有限值不参与分位
  }
  if (estimates.length === 0) return { lo: center, hi: center, center };
  const alpha = (1 - lv) / 2;
  return {
    lo: quantile(estimates, alpha),
    hi: quantile(estimates, 1 - alpha),
    center,
  };
}

export function bootstrapCI(xs, { stat = 'median', level = 0.95, iterations = 2000, rng } = {}) {
  return bootstrapInternal(xs, stat, { level, iterations, rng });
}

// 配对差值：语义上是「同一批样本的差」的置信区间，因此默认统计量是均值差。
export function pairedBootstrapCI(diffs, { stat = 'mean', level = 0.95, iterations = 2000, rng } = {}) {
  return bootstrapInternal(diffs, stat, { level, iterations, rng });
}

// 平均秩：并列值取平均秩，Wilcoxon / Mann-Whitney 都靠它处理 tie。
function averageRanks(values) {
  const n = values.length;
  const order = Array.from({ length: n }, (_, i) => i);
  order.sort((i, j) => values[i] - values[j]);
  const ranks = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && values[order[j + 1]] === values[order[i]]) j += 1;
    const avg = (i + j + 2) / 2; // 秩从 1 开始：区间 [i+1, j+1] 的平均
    for (let k = i; k <= j; k += 1) ranks[order[k]] = avg;
    i = j + 1;
  }
  return ranks;
}

// Wilcoxon 符号秩（双尾）。剔除 0 差值后：
//  - n<=20：枚举全部 2^n 种符号翻转（精确分布，含 tie 的平均秩）；
//  - n>20：随机符号翻转近似，p 用 +1 平滑避免报 0。
// statistic 取 min(W+, W-)（双尾秩和，越小越显著）。
export function wilcoxonSignedRank(diffs, { rng, iterations = 10000 } = {}) {
  const d = (Array.isArray(diffs) ? diffs : []).filter((x) => Number.isFinite(x) && x !== 0);
  const n = d.length;
  if (n === 0) return { statistic: 0, pValue: 1, n: 0 }; // 没有非零差值 = 没有证据
  const ranks = averageRanks(d.map((x) => Math.abs(x)));
  let wPlus = 0;
  let rankSum = 0;
  for (let i = 0; i < n; i += 1) {
    rankSum += ranks[i];
    if (d[i] > 0) wPlus += ranks[i];
  }
  const statistic = Math.min(wPlus, rankSum - wPlus);
  const expected = rankSum / 2;
  const deviation = Math.abs(wPlus - expected); // 双尾：偏离期望越远越显著
  const EPS = 1e-9; // 秩可能是 .5，浮点比较留一点余量
  let pValue;
  if (n <= 20) {
    const total = 2 ** n;
    let atLeast = 0;
    for (let mask = 0; mask < total; mask += 1) {
      let wp = 0;
      for (let b = 0; b < n; b += 1) {
        if ((mask & (1 << b)) !== 0) wp += ranks[b];
      }
      if (Math.abs(wp - expected) >= deviation - EPS) atLeast += 1;
    }
    pValue = atLeast / total;
  } else {
    const rand = asRng(rng);
    const rounds = Math.max(1, Math.floor(Number.isFinite(iterations) ? iterations : 10000));
    let atLeast = 0;
    for (let r = 0; r < rounds; r += 1) {
      let wp = 0;
      for (let b = 0; b < n; b += 1) {
        if (rand() < 0.5) wp += ranks[b]; // 原假设下每个符号等概率
      }
      if (Math.abs(wp - expected) >= deviation - EPS) atLeast += 1;
    }
    pValue = (atLeast + 1) / (rounds + 1);
  }
  return { statistic, pValue: clamp01(pValue), n };
}

// 标准正态分布函数，用 Abramowitz–Stegun 7.1.26 的 erf 近似（误差 ~1e-7，够 p 值用）。
function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return sign * (1 - poly * Math.exp(-ax * ax));
}

// Mann-Whitney U 检验（双尾、正态近似、带 tie 方差校正）。
// u 是 a 组的 U 统计量；z 用 (u - n1*n2/2)/sigma；p = 2*(1-Φ(|z|))。
export function mannWhitneyU(a, b) {
  const x = Array.isArray(a) ? a : [];
  const y = Array.isArray(b) ? b : [];
  const n1 = x.length;
  const n2 = y.length;
  if (n1 === 0 || n2 === 0) return { u: 0, z: 0, pValue: 1 }; // 一组没数据，无法检验
  const combined = [...x, ...y];
  const ranks = averageRanks(combined);
  let rankA = 0;
  for (let i = 0; i < n1; i += 1) rankA += ranks[i];
  const u = rankA - (n1 * (n1 + 1)) / 2;
  const mu = (n1 * n2) / 2;
  const N = n1 + n2;
  // tie 校正：合并样本里的同值会降低方差，按 (t^3 - t) 汇总
  const sorted = combined.slice().sort((p, q) => p - q);
  let tieSum = 0;
  let i = 0;
  while (i < N) {
    let j = i;
    while (j + 1 < N && sorted[j + 1] === sorted[i]) j += 1;
    const t = j - i + 1;
    tieSum += t * t * t - t;
    i = j + 1;
  }
  const variance = ((n1 * n2) / 12) * (N + 1 - tieSum / (N * (N - 1)));
  if (!(variance > 0)) return { u, z: 0, pValue: 1 }; // 全部同值：没有差异可检验
  const z = (u - mu) / Math.sqrt(variance);
  const pValue = clamp01(1 - erf(Math.abs(z) / Math.SQRT2)); // = 2*(1-Φ(|z|))
  return { u, z, pValue };
}

// 两独立样本置换检验（双尾）：observed = stat(a) - stat(b)，负数表示 a 组更小。
// 把两组合并后随机重排标签，统计量偏离观测值的比例即 p，+1 平滑避免 p=0。
export function permutationTest(a, b, { statistic = 'median', iterations = 5000, rng } = {}) {
  const x = Array.isArray(a) ? a : [];
  const y = Array.isArray(b) ? b : [];
  if (x.length === 0 || y.length === 0) return { observed: 0, pValue: 1 };
  const statFn = resolveStat(statistic);
  const observedRaw = statFn(x) - statFn(y);
  if (!Number.isFinite(observedRaw)) return { observed: 0, pValue: 1 };
  const observed = observedRaw;
  const rand = asRng(rng);
  const rounds = Math.max(1, Math.floor(Number.isFinite(iterations) ? iterations : 5000));
  const pooled = [...x, ...y];
  const n1 = x.length;
  const groupA = new Array(n1);
  const absObserved = Math.abs(observed);
  const EPS = 1e-12;
  let atLeast = 0;
  for (let r = 0; r < rounds; r += 1) {
    // 整池 Fisher–Yates 打乱，再切前 n1 个当 a 组——等价于随机重排标签
    for (let i = pooled.length - 1; i > 0; i -= 1) {
      const j = Math.min(i, Math.floor(rand() * (i + 1)));
      const tmp = pooled[i];
      pooled[i] = pooled[j];
      pooled[j] = tmp;
    }
    for (let i = 0; i < n1; i += 1) groupA[i] = pooled[i];
    const diff = statFn(groupA) - statFn(pooled.slice(n1));
    if (Math.abs(diff) >= absObserved - EPS) atLeast += 1;
  }
  return { observed, pValue: clamp01((atLeast + 1) / (rounds + 1)) };
}

// Cliff's delta 效应量：P(a>b) - P(a<b)，范围 [-1,1]。
// 负数表示 a 整体更小（与「目标最小化」的直觉一致）。
export function cliffsDelta(a, b) {
  const x = Array.isArray(a) ? a : [];
  const y = Array.isArray(b) ? b : [];
  const na = x.length;
  const nb = y.length;
  if (na === 0 || nb === 0) return 0;
  let gt = 0;
  let lt = 0;
  for (const p of x) {
    for (const q of y) {
      if (p > q) gt += 1;
      else if (p < q) lt += 1;
    }
  }
  return (gt - lt) / (na * nb);
}

// 统一报告口径：一次算齐 n/mean/median/stdev/cv/min/分位/max。
// 空数组也返回完整字段（全 0），方便直接落表。
export function summarize(xs) {
  const n = Array.isArray(xs) ? xs.length : 0;
  if (n === 0) {
    return { n: 0, mean: 0, median: 0, stdev: 0, cv: 0, min: 0, p50: 0, p90: 0, p99: 0, max: 0 };
  }
  const { min, max } = minMax(xs);
  return {
    n,
    mean: mean(xs),
    median: median(xs),
    stdev: stdev(xs),
    cv: cv(xs),
    min,
    p50: quantile(xs, 0.5),
    p90: quantile(xs, 0.9),
    p99: quantile(xs, 0.99),
    max,
  };
}