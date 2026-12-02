// nsga2 单元测试：node:test + node:assert/strict。
// 测试里的随机性全部来自固定种子的 rng，跑多少次结果都一样。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dominates,
  fastNondominatedSort,
  crowdingDistance,
  computeRanks,
  selectSurvivors,
  tournamentSelect,
} from '../nsga2.mjs';

function closeTo(actual, expected, eps = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected)),
    `期望 ${expected}，实际 ${actual}`,
  );
}

// mulberry32：确定性的 [0,1) 随机源，用于验证同种子可复现
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 把各前沿的拥挤距离摊回原下标，方便构造选择场景
function crowdAll(points) {
  const dist = new Array(points.length).fill(0);
  for (const front of fastNondominatedSort(points)) {
    const d = crowdingDistance(points, front);
    front.forEach((idx, pos) => {
      dist[idx] = d[pos];
    });
  }
  return dist;
}

test('dominates：最小化约定下的弱优于', () => {
  assert.equal(dominates([1, 2], [2, 3]), true);
  assert.equal(dominates([1, 2], [1, 2]), false); // 完全相同不算支配
  assert.equal(dominates([1, 3], [2, 2]), false); // 一维更好一维更差：互不支配
  assert.equal(dominates([2, 2], [1, 3]), false);
  assert.equal(dominates([], []), false); // 零维按「不支配」处理
});

test('fastNondominatedSort：手工构造的两目标前沿切分', () => {
  const points = [
    [1, 4],
    [2, 3],
    [4, 1],
    [5, 5],
  ];
  // 前三个互不支配；最后一个被它们全体支配
  assert.deepEqual(fastNondominatedSort(points), [[0, 1, 2], [3]]);
});

test('fastNondominatedSort：链式支配切成多个前沿', () => {
  assert.deepEqual(
    fastNondominatedSort([
      [1, 1],
      [2, 2],
      [3, 3],
    ]),
    [[0], [1], [2]],
  );
});

test('fastNondominatedSort：空 / 单点 / 全等点都不抛异常', () => {
  assert.deepEqual(fastNondominatedSort([]), []);
  assert.deepEqual(fastNondominatedSort([[5, 5]]), [[0]]);
  // 全等点谁都不支配谁 → 同属第一前沿，且下标升序
  assert.deepEqual(
    fastNondominatedSort([
      [2, 2],
      [2, 2],
      [2, 2],
    ]),
    [[0, 1, 2]],
  );
});

test('computeRanks：等级与前沿顺序一致', () => {
  const points = [
    [1, 4],
    [2, 3],
    [4, 1],
    [5, 5],
  ];
  assert.deepEqual(computeRanks(points), [0, 0, 0, 1]);
  assert.deepEqual(computeRanks([]), []);
  assert.deepEqual(computeRanks([[3, 3]]), [0]);
});

test('crowdingDistance：边界点 Infinity，内部按归一化邻距累加', () => {
  const points = [
    [1, 4],
    [2, 3],
    [3, 2],
    [4, 1],
  ];
  const d = crowdingDistance(points, [0, 1, 2, 3]);
  assert.equal(d.length, 4);
  assert.equal(d[0], Infinity);
  assert.equal(d[3], Infinity);
  closeTo(d[1], 4 / 3);
  closeTo(d[2], 4 / 3);
});

test('crowdingDistance：结果与 frontIndices 顺序逐位对齐', () => {
  const points = [
    [1, 4],
    [2, 3],
    [3, 2],
    [4, 1],
  ];
  // 只取前三个点，且故意打乱 frontIndices 的顺序
  const d = crowdingDistance(points, [2, 0, 1]);
  assert.deepEqual(d, [Infinity, Infinity, 2]);
});

test('crowdingDistance：前沿 <=2 / 空前沿 / 无差异维度', () => {
  assert.deepEqual(crowdingDistance([[1, 2], [2, 1]], [0, 1]), [Infinity, Infinity]);
  assert.deepEqual(crowdingDistance([[1, 2]], [0]), [Infinity]);
  assert.deepEqual(crowdingDistance([], []), []);
  // 第二维全相同：只有第一维贡献距离，且不会因为 span=0 产生 NaN
  const d = crowdingDistance([[1, 5], [2, 5], [3, 5]], [0, 1, 2]);
  assert.equal(d[0], Infinity);
  assert.equal(d[2], Infinity);
  closeTo(d[1], 1);
});

test('selectSurvivors：size 不小于种群时全部保留', () => {
  const points = [[1, 5], [2, 4], [3, 3], [10, 10], [11, 11]];
  const ranks = computeRanks(points);
  const crowding = crowdAll(points);
  const throwingRng = () => {
    throw new Error('没有并列时不应调用 rng');
  };
  for (const size of [5, 9]) {
    const picked = selectSurvivors({ points, ranks, crowding, size, rng: throwingRng });
    assert.equal(picked.length, 5);
    assert.deepEqual([...picked].sort((a, b) => a - b), [0, 1, 2, 3, 4]);
  }
});

test('selectSurvivors：先 rank 升序、再 crowding 降序', () => {
  const points = [[1, 5], [2, 4], [3, 3], [10, 10], [11, 11]];
  const ranks = computeRanks(points); // [0,0,0,1,2]
  const crowding = crowdAll(points); // [Inf, 2, Inf, Inf, Inf]
  const throwingRng = () => {
    throw new Error('截断处没有并列时不应调用 rng');
  };
  assert.deepEqual(selectSurvivors({ points, ranks, crowding, size: 3, rng: throwingRng }), [0, 2, 1]);
  assert.deepEqual(selectSurvivors({ points, ranks, crowding, size: 4, rng: throwingRng }), [0, 2, 1, 3]);
  assert.deepEqual(selectSurvivors({ points, ranks, crowding, size: 0, rng: throwingRng }), []);
});

test('selectSurvivors：末位并列用 rng 打破，且同种子可复现', () => {
  const points = Array.from({ length: 6 }, () => [0, 0]);
  const ranks = computeRanks(points); // 全 0
  const crowding = crowdAll(points); // [Inf,0,0,0,0,Inf]
  const size = 4; // 前两名（Inf）稳进，后两名从 4 个 0 里抽
  const a = selectSurvivors({ points, ranks, crowding, size, rng: mulberry32(7) });
  const b = selectSurvivors({ points, ranks, crowding, size, rng: mulberry32(7) });
  assert.deepEqual(a, b);
  assert.equal(a.length, size);
  assert.ok(a.includes(0) && a.includes(5)); // Infinity 拥挤度的两个点必留
  const rest = a.filter((i) => i !== 0 && i !== 5);
  assert.equal(rest.length, 2);
  for (const i of rest) assert.ok([1, 2, 3, 4].includes(i));
});

test('selectSurvivors：rng 恒返回 0 / 接近 1 的边界也稳定', () => {
  const points = Array.from({ length: 6 }, () => [1, 1]);
  const ranks = computeRanks(points);
  const crowding = crowdAll(points);
  const sel0a = selectSurvivors({ points, ranks, crowding, size: 4, rng: () => 0 });
  const sel0b = selectSurvivors({ points, ranks, crowding, size: 4, rng: () => 0 });
  assert.deepEqual(sel0a, sel0b);
  const selNear1 = selectSurvivors({ points, ranks, crowding, size: 4, rng: () => 0.999999 });
  assert.equal(selNear1.length, 4);
  for (const i of selNear1) assert.ok(i >= 0 && i < points.length);
});

test('selectSurvivors：空种群 / 负 size 安全', () => {
  assert.deepEqual(selectSurvivors({ points: [], ranks: [], crowding: [], size: 3 }), []);
  assert.deepEqual(
    selectSurvivors({
      points: [[1, 1]],
      ranks: [0],
      crowding: [Infinity],
      size: -2,
      rng: () => 0,
    }),
    [],
  );
});

test('tournamentSelect：rng 恒返回 0 时结果稳定（总是抽到下标 0）', () => {
  const points = [[5, 5], [1, 1], [2, 2]];
  const ranks = computeRanks(points); // [2, 0, 1]
  const crowding = [Infinity, Infinity, Infinity];
  for (let i = 0; i < 2; i += 1) {
    assert.equal(tournamentSelect({ points, ranks, crowding, rng: () => 0 }), 0);
  }
  assert.equal(tournamentSelect({ points, ranks, crowding, rng: () => 0, k: 5 }), 0);
});

test('tournamentSelect：k 个候选里取 rank 最小、并列取 crowding 最大', () => {
  const n = 10;
  const points = Array.from({ length: n }, (_, i) => [i, i]);
  // 候选固定为 9 和 1：rank 1 更好
  const seqRng = (values) => {
    let i = 0;
    return () => values[i++ % values.length];
  };
  const ranksOneBetter = new Array(n).fill(0);
  ranksOneBetter[9] = 3;
  ranksOneBetter[1] = 0;
  assert.equal(
    tournamentSelect({
      points,
      ranks: ranksOneBetter,
      crowding: new Array(n).fill(0),
      rng: seqRng([0.9, 0.1]),
      k: 2,
    }),
    1,
  );
  // 等级相同时看拥挤距离：候选 9 的 crowding 更大
  const crowding9 = new Array(n).fill(0);
  crowding9[9] = 5;
  assert.equal(
    tournamentSelect({
      points,
      ranks: new Array(n).fill(0),
      crowding: crowding9,
      rng: seqRng([0.9, 0.1]),
      k: 2,
    }),
    9,
  );
});

test('tournamentSelect：k=1 直接返回抽中的个体；空种群返回 -1', () => {
  const n = 10;
  const points = Array.from({ length: n }, (_, i) => [i, i]);
  assert.equal(
    tournamentSelect({
      points,
      ranks: new Array(n).fill(0),
      crowding: new Array(n).fill(0),
      rng: () => 0.5, // floor(0.5*10) = 5
      k: 1,
    }),
    5,
  );
  assert.equal(
    tournamentSelect({ points: [], ranks: [], crowding: [], rng: () => 0 }),
    -1,
  );
});