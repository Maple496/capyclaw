// stats 单元测试：node:test + node:assert/strict。
// bootstrap / 置换检验都用固定种子 rng，因此 p 值与区间可复现、无 flaky。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mean,
  median,
  quantile,
  stdev,
  cv,
  minMax,
  percentileRatio,
  bootstrapCI,
  pairedBootstrapCI,
  wilcoxonSignedRank,
  mannWhitneyU,
  permutationTest,
  cliffsDelta,
  summarize,
} from '../stats.mjs';

function closeTo(actual, expected, eps = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected)),
    `期望 ${expected}，实际 ${actual}`,
  );
}

// mulberry32：确定性 [0,1) 随机源
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('mean / median / quantile：已知值与线性插值', () => {
  assert.equal(mean([]), 0);
  assert.equal(mean([1, 2, 3]), 2);
  assert.equal(median([]), 0);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(quantile([0, 10], 0.5), 5);
  closeTo(quantile([0, 10, 20, 30], 0.9), 27); // 位置 2.7 → 20 + 0.7*10
  assert.equal(quantile([4], 0.3), 4);
  assert.equal(quantile([], 0.5), 0);
  assert.equal(quantile([1, 2, 3], NaN), 2); // 非法 q 退回中位
  // q=0.5 必须与 median 完全一致（同一套插值口径）
  for (const xs of [[1, 2, 3, 4], [5, 1, 9, 3, 7], [2, 2, 2], [-5, 0, 5]]) {
    assert.equal(quantile(xs, 0.5), median(xs));
  }
});

test('stdev / cv：样本标准差，均值 0 时 cv 为 0', () => {
  closeTo(stdev([1, 2, 3, 4, 5]), Math.sqrt(2.5)); // 样本方差 = 10/4
  assert.equal(stdev([]), 0);
  assert.equal(stdev([5]), 0);
  assert.equal(cv([]), 0);
  assert.equal(cv([-1, 1]), 0); // mean=0
  assert.equal(cv([5, 5]), 0); // stdev=0
  closeTo(cv([1, 2, 3, 4, 5]), Math.sqrt(2.5) / 3);
});

test('minMax：最小/最大，空集给 0', () => {
  assert.deepEqual(minMax([3, 1, 2]), { min: 1, max: 3 });
  assert.deepEqual(minMax([]), { min: 0, max: 0 });
  assert.deepEqual(minMax([7]), { min: 7, max: 7 });
});

test('percentileRatio：p99/p50 与退化输入', () => {
  const xs = Array.from({ length: 100 }, (_, i) => i + 1);
  // p99 = 99.01，p50 = 50.5
  closeTo(percentileRatio(xs, 0.99, 0.5), 99.01 / 50.5);
  assert.equal(percentileRatio([7, 7, 7]), 1);
  assert.equal(percentileRatio([0, 0], 0.99, 0.5), 0); // 分母 0：返回 0 而不是 Infinity
  assert.equal(percentileRatio([]), 0);
});

test('bootstrapCI：固定种子下 lo <= center <= hi，且可复现', () => {
  const xs = Array.from({ length: 20 }, (_, i) => i + 1);
  const a = bootstrapCI(xs, { stat: 'median', iterations: 500, rng: mulberry32(12345) });
  assert.equal(a.center, 10.5); // 原始样本中位数
  assert.ok(a.lo <= a.center && a.center <= a.hi);
  assert.ok(Number.isFinite(a.lo) && Number.isFinite(a.hi));
  const b = bootstrapCI(xs, { stat: 'median', iterations: 500, rng: mulberry32(12345) });
  assert.deepEqual(a, b);

  const m = bootstrapCI(xs, { stat: 'mean', iterations: 300, rng: mulberry32(1) });
  assert.equal(m.center, 10.5);
  assert.ok(m.lo <= m.center && m.center <= m.hi);

  // 退化输入：不返回 NaN
  assert.deepEqual(bootstrapCI([], { rng: mulberry32(1) }), { lo: 0, hi: 0, center: 0 });
  assert.deepEqual(bootstrapCI([42], { rng: mulberry32(1) }), { lo: 42, hi: 42, center: 42 });
  assert.deepEqual(bootstrapCI([5, 5, 5], { iterations: 50, rng: mulberry32(1) }), {
    lo: 5,
    hi: 5,
    center: 5,
  });
});

test('pairedBootstrapCI：配对差值的均值区间', () => {
  const diffs = [
    0.5, 0.7, 0.2, 0.4, 0.6, 0.3, 0.8, 0.1, 0.9, 0.55,
    0.45, 0.65, 0.35, 0.75, 0.25, 0.85, 0.15, 0.95, 0.05, 0.5,
  ];
  const r = pairedBootstrapCI(diffs, { iterations: 500, rng: mulberry32(3) });
  closeTo(r.center, mean(diffs));
  assert.ok(r.lo <= r.center && r.center <= r.hi);
  assert.deepEqual(pairedBootstrapCI([], { rng: mulberry32(3) }), { lo: 0, hi: 0, center: 0 });
});

test('wilcoxonSignedRank：全正差值 p 很小，正负各半 p 较大', () => {
  const allPos = wilcoxonSignedRank([1, 2, 3, 4, 5, 6, 7, 8], { rng: mulberry32(0) });
  assert.equal(allPos.n, 8);
  assert.ok(allPos.pValue < 0.05);
  closeTo(allPos.pValue, 2 / 256); // 精确枚举：全正 / 全负两种极端
  assert.equal(allPos.statistic, 0);
  assert.ok(allPos.pValue >= 0 && allPos.pValue <= 1);

  const mixed = wilcoxonSignedRank([1, -1, 2, -2, 3, -3], { rng: mulberry32(0) });
  assert.equal(mixed.n, 6);
  assert.ok(mixed.pValue > 0.1);

  // 0 差值剔除后没有样本 / 空输入：p=1，不抛异常
  assert.deepEqual(wilcoxonSignedRank([0, 0, 0], { rng: mulberry32(0) }), {
    statistic: 0,
    pValue: 1,
    n: 0,
  });
  assert.deepEqual(wilcoxonSignedRank([], { rng: () => 0 }), { statistic: 0, pValue: 1, n: 0 });
  assert.deepEqual(wilcoxonSignedRank([0, NaN, Infinity], { rng: () => 0 }), {
    statistic: 0,
    pValue: 1,
    n: 0,
  });
});

test('wilcoxonSignedRank：大样本走随机置换近似且同种子可复现', () => {
  const big = Array.from({ length: 30 }, (_, i) => i + 1); // n>20，走近似分支
  const a = wilcoxonSignedRank(big, { rng: mulberry32(99), iterations: 500 });
  assert.equal(a.n, 30);
  assert.ok(a.pValue < 0.05);
  assert.ok(a.pValue > 0 && a.pValue <= 1);
  const b = wilcoxonSignedRank(big, { rng: mulberry32(99), iterations: 500 });
  assert.deepEqual(a, b);
});

test('mannWhitneyU：完全分离时 p 小，全同分布时 p 接近 1', () => {
  const sep = mannWhitneyU([1, 2, 3, 4], [10, 11, 12, 13]);
  assert.equal(sep.u, 0);
  assert.ok(sep.z < 0);
  assert.ok(sep.pValue < 0.05);
  assert.ok(sep.pValue >= 0 && sep.pValue <= 1);

  const same = mannWhitneyU([1, 2, 3, 4], [1, 2, 3, 4]);
  closeTo(same.z, 0);
  assert.ok(same.pValue > 0.99);

  assert.deepEqual(mannWhitneyU([], [1, 2]), { u: 0, z: 0, pValue: 1 });
  const one = mannWhitneyU([1], [2]);
  assert.ok(one.pValue > 0.1 && one.pValue <= 1);
  for (const r of [sep, same, one]) {
    assert.ok(Number.isFinite(r.z));
    assert.ok(Number.isFinite(r.pValue));
  }
});

test('permutationTest：观测差与 p 值方向正确', () => {
  const a = Array.from({ length: 10 }, (_, i) => i + 1);
  const b = Array.from({ length: 10 }, (_, i) => 101 + i);
  const perm = permutationTest(a, b, { statistic: 'median', iterations: 1000, rng: mulberry32(11) });
  assert.equal(perm.observed, -100); // a 组整体更小
  assert.ok(perm.pValue < 0.05);
  assert.ok(perm.pValue >= 0 && perm.pValue <= 1);
  assert.deepEqual(
    perm,
    permutationTest(a, b, { statistic: 'median', iterations: 1000, rng: mulberry32(11) }),
  );

  const same = permutationTest([1, 2, 3, 4, 5], [1, 2, 3, 4, 5], {
    iterations: 200,
    rng: mulberry32(12),
  });
  assert.equal(same.observed, 0);
  assert.ok(same.pValue > 0.1);

  assert.deepEqual(permutationTest([], [1], { rng: () => 0 }), { observed: 0, pValue: 1 });

  const withMean = permutationTest([1, 2, 3], [10, 11, 12], {
    statistic: 'mean',
    iterations: 200,
    rng: mulberry32(13),
  });
  assert.equal(withMean.observed, -9);
  assert.ok(withMean.pValue >= 0 && withMean.pValue <= 1);
});

test("cliffsDelta：负值表示 a 整体更小", () => {
  assert.equal(cliffsDelta([1, 2, 3], [4, 5, 6]), -1);
  assert.equal(cliffsDelta([4, 5, 6], [1, 2, 3]), 1);
  assert.equal(cliffsDelta([1, 2, 3], [1, 2, 3]), 0);
  assert.equal(cliffsDelta([], [1]), 0);
  closeTo(cliffsDelta([1, 2], [2, 3]), -0.75); // 4 对里 3 对 a<b
});

test('summarize：字段齐全、数值与退化输入', () => {
  const s = summarize([1, 2, 3, 4, 5]);
  assert.deepEqual(Object.keys(s), [
    'n', 'mean', 'median', 'stdev', 'cv', 'min', 'p50', 'p90', 'p99', 'max',
  ]);
  assert.equal(s.n, 5);
  closeTo(s.mean, 3);
  closeTo(s.median, 3);
  closeTo(s.stdev, Math.sqrt(2.5));
  closeTo(s.cv, Math.sqrt(2.5) / 3);
  assert.equal(s.min, 1);
  closeTo(s.p50, 3);
  closeTo(s.p90, 4.6);
  closeTo(s.p99, 4.96);
  assert.equal(s.max, 5);

  assert.deepEqual(summarize([]), {
    n: 0, mean: 0, median: 0, stdev: 0, cv: 0, min: 0, p50: 0, p90: 0, p99: 0, max: 0,
  });

  const constant = summarize([7, 7, 7]);
  assert.equal(constant.n, 3);
  assert.equal(constant.stdev, 0);
  assert.equal(constant.cv, 0);
  for (const v of Object.values(constant)) assert.ok(Number.isFinite(v));
});