// NSGA-II 数值内核：非支配排序 + 拥挤距离 + 选择。
// 约定：所有目标一律最小化；调用方若手里是「越大越好」的指标，请先取负再传进来。
// 随机性只来自外部 rng（返回 [0,1)），不用不可播种的随机源，保证同一种子可复现。

// rng 缺失属于调用方契约错误（不是数据退化），直接报错，避免悄悄换成别的随机源。
function asRng(rng) {
  if (typeof rng !== 'function') throw new TypeError('rng 必须是返回 [0,1) 的函数');
  return rng;
}

// rank/crowd 缺字段时按「最差」处理，让选择过程退化而不是抛出。
function rankOf(ranks, i) {
  const r = ranks?.[i];
  return typeof r === 'number' && !Number.isNaN(r) ? r : Infinity;
}

function crowdOf(crowding, i) {
  const c = crowding?.[i];
  return typeof c === 'number' && !Number.isNaN(c) ? c : -Infinity;
}

// a 是否在「先等级、再拥挤距离」的偏序下严格优于 b。
function prefers(ranks, crowding, a, b) {
  const ra = rankOf(ranks, a);
  const rb = rankOf(ranks, b);
  if (ra !== rb) return ra < rb;
  return crowdOf(crowding, a) > crowdOf(crowding, b);
}

// 弱优于：每一维都不差，且至少一维严格更小。完全相等不算支配。
export function dominates(a, b) {
  const n = Math.min(a?.length ?? 0, b?.length ?? 0);
  if (n === 0) return false;
  let strict = false;
  for (let i = 0; i < n; i += 1) {
    if (a[i] > b[i]) return false; // 任一维更差就不构成支配
    if (a[i] < b[i]) strict = true;
  }
  return strict;
}

// 快速非支配排序：返回前沿数组，前沿之间按优劣排序，同前沿内下标升序。
// 种群规模 16~64 时 O(n^2) 完全够用，不引入更复杂的算法。
export function fastNondominatedSort(points) {
  const n = points?.length ?? 0;
  if (n === 0) return [];
  const dominatedBy = new Array(n).fill(0); // 每个点被多少个点支配
  const sinks = Array.from({ length: n }, () => []); // 每个点各自支配了谁
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      if (dominates(points[i], points[j])) {
        dominatedBy[j] += 1;
        sinks[i].push(j);
      } else if (dominates(points[j], points[i])) {
        dominatedBy[i] += 1;
        sinks[j].push(i);
      }
    }
  }
  const fronts = [];
  let current = [];
  for (let i = 0; i < n; i += 1) {
    if (dominatedBy[i] === 0) current.push(i); // 不被任何人支配 = 第一前沿
  }
  while (current.length > 0) {
    current.sort((x, y) => x - y); // 同一前沿内按下标升序，输出稳定
    fronts.push(current);
    const next = [];
    for (const i of current) {
      for (const j of sinks[i]) {
        dominatedBy[j] -= 1;
        if (dominatedBy[j] === 0) next.push(j); // 支配者全部剥离后进入下一前沿
      }
    }
    current = next;
  }
  return fronts;
}

// 拥挤距离：结果与 frontIndices 等长、逐位对齐。
// 边界点 Infinity（必须保留）；中间点 = 各维归一化相邻间距之和。
export function crowdingDistance(points, frontIndices) {
  const m = frontIndices?.length ?? 0;
  if (m === 0) return [];
  if (m <= 2) return new Array(m).fill(Infinity); // 一两个点没有可插的中间位置
  const dims = Array.isArray(points?.[frontIndices[0]]) ? points[frontIndices[0]].length : 0;
  if (dims === 0) return new Array(m).fill(Infinity); // 没有目标维度，无法区分
  const dist = new Array(m).fill(0);
  const pos = new Array(m);
  for (let d = 0; d < dims; d += 1) {
    for (let k = 0; k < m; k += 1) pos[k] = k;
    pos.sort((p, q) => points[frontIndices[p]][d] - points[frontIndices[q]][d]);
    dist[pos[0]] = Infinity;
    dist[pos[m - 1]] = Infinity;
    const span = points[frontIndices[pos[m - 1]]][d] - points[frontIndices[pos[0]]][d];
    if (!(span > 0)) continue; // 这一维没有差异，跳过，避免除零放大
    for (let k = 1; k < m - 1; k += 1) {
      const prev = points[frontIndices[pos[k - 1]]][d];
      const next = points[frontIndices[pos[k + 1]]][d];
      dist[pos[k]] += (next - prev) / span; // 归一化，防止某个量纲大的目标独占权重
    }
  }
  return dist;
}

// 每个点的前沿等级：0 最好。逐点写回，保证输出与输入下标对齐。
export function computeRanks(points) {
  const n = points?.length ?? 0;
  const ranks = new Array(n).fill(0);
  const fronts = fastNondominatedSort(points ?? []);
  for (let level = 0; level < fronts.length; level += 1) {
    for (const i of fronts[level]) ranks[i] = level;
  }
  return ranks;
}

// 截断选择：按 (rank 升序, crowding 降序) 取前 size 个。
// 仅当末位出现同 (rank, crowding) 并列时才调用 rng，名额在并列组内随机洗牌。
export function selectSurvivors({ points, ranks, crowding, size, rng } = {}) {
  const n = points?.length ?? 0;
  if (n === 0) return [];
  const want = Number.isFinite(size) ? Math.max(0, Math.min(n, Math.floor(size))) : n;
  if (want === 0) return [];
  const order = Array.from({ length: n }, (_, i) => i);
  // 稳定排序：等级升序、拥挤距离降序；键完全相同的保持原序，留到截断处再随机
  order.sort((a, b) => {
    const ra = rankOf(ranks, a);
    const rb = rankOf(ranks, b);
    if (ra !== rb) return ra < rb ? -1 : 1;
    const ca = crowdOf(crowding, a);
    const cb = crowdOf(crowding, b);
    if (ca !== cb) return ca > cb ? -1 : 1;
    return 0;
  });
  if (want >= n) return order;
  const boundary = want - 1;
  const sameKey = (a, b) =>
    rankOf(ranks, a) === rankOf(ranks, b) && crowdOf(crowding, a) === crowdOf(crowding, b);
  let start = boundary;
  while (start > 0 && sameKey(order[start - 1], order[boundary])) start -= 1;
  let end = boundary;
  while (end + 1 < n && sameKey(order[end + 1], order[boundary])) end += 1;
  if (end >= want) {
    // 并列组跨越了截断线：组内 Fisher–Yates 洗牌，截断线之上的人选因此公平随机
    const rand = asRng(rng);
    for (let i = end; i > start; i -= 1) {
      const j = start + Math.min(i - start, Math.floor(rand() * (i - start + 1)));
      const tmp = order[i];
      order[i] = order[j];
      order[j] = tmp;
    }
  }
  return order.slice(0, want);
}

// k 元锦标赛：随机抽 k 个（可重复），取 rank 最小、并列取 crowding 最大者。
// 并列全等时保留「先抽到」的个体，使给定 rng 序列下结果确定。
export function tournamentSelect({ points, ranks, crowding, rng, k = 2 } = {}) {
  const n = points?.length ?? 0;
  if (n === 0) return -1; // 空种群没有可选个体，用 -1 表示而不是抛异常
  const rand = asRng(rng);
  const rounds = Math.max(1, Number.isFinite(k) ? Math.floor(k) : 2);
  let best = -1;
  for (let t = 0; t < rounds; t += 1) {
    const candidate = Math.min(n - 1, Math.floor(rand() * n)); // 夹一下，防 rng 返回 1 时越界
    if (best === -1 || prefers(ranks, crowding, candidate, best)) best = candidate;
  }
  return best;
}