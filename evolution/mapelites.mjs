// MAP-Elites 风格的行为归档：按行为描述符（descriptor）分箱，每格只保留 score 最小的个体。
// 约定：score 越小越好；描述符越界时夹紧到边界格，绝不抛异常。
// 纯内存结构，不读写文件、不使用随机数——归档本身是确定性的。

// 每格用分箱下标拼成字符串当 key（如 "0,3"），可读、可直接存进 Map / JSON。
const CELL_SEP = ',';

// 规格归一：区间退化时给单位宽度，bins 至少 1，保证所有格都算得出来。
function normalizeDims(dims) {
  if (!Array.isArray(dims)) return []; // 没有行为维度 = 整个空间只有一格
  return dims.map((d) => {
    const min = Number.isFinite(d?.min) ? d.min : 0;
    let max = Number.isFinite(d?.max) ? d.max : min;
    if (!(max > min)) max = min + 1;
    const bins = Math.max(1, Math.floor(Number.isFinite(d?.bins) ? d.bins : 1));
    return { min, max, bins };
  });
}

// 值 → 分箱下标：先夹紧到 [min,max]，再线性映射；NaN 落到第 0 格。
function binIndex(spec, value) {
  if (!Number.isFinite(value)) return 0;
  if (value <= spec.min) return 0;
  if (value >= spec.max) return spec.bins - 1;
  const span = spec.max - spec.min;
  if (!(span > 0)) return 0;
  const idx = Math.floor(((value - spec.min) / span) * spec.bins);
  return Math.min(spec.bins - 1, Math.max(0, idx));
}

export function createArchive({ dims } = {}) {
  const spec = normalizeDims(dims);
  // 总格数 = 各维 bins 之积；dims 为空时是 1 格（行为空间只有一个点）
  const totalCells = spec.reduce((product, d) => product * d.bins, 1);
  const cells = new Map(); // key → entry；Map 保插入顺序，同分时输出顺序也稳定

  function locate(descriptor) {
    const bin = spec.map((s, i) => binIndex(s, Array.isArray(descriptor) ? descriptor[i] : NaN));
    return { bin, cell: bin.join(CELL_SEP) };
  }

  function insert({ genome, descriptor, score, meta } = {}) {
    const { bin, cell } = locate(descriptor);
    const raw = Number(score);
    // 缺失/NaN 分数视为最差（Infinity），这样它占位但随时会被任何有效分数挤掉
    const value = Number.isFinite(raw) ? raw : Infinity;
    const existing = cells.get(cell);
    if (existing && !(value < existing.score)) {
      // 同格只认严格更小：相等也保留旧个体，保证归档状态不因重复插入而抖动
      return { replaced: false, cell, score: existing.score };
    }
    const entry = {
      cell,
      bin,
      genome,
      descriptor: Array.isArray(descriptor) ? descriptor.slice() : [],
      score: value,
      meta,
    };
    cells.set(cell, entry);
    return { replaced: true, cell, score: value };
  }

  function get(cell) {
    return cells.get(cell) ?? null;
  }

  function size() {
    return cells.size;
  }

  function coverage() {
    return totalCells === 0 ? 0 : cells.size / totalCells;
  }

  function entries() {
    return [...cells.values()];
  }

  function best(n = 1) {
    // 稳定排序：同分时保持插入顺序，best() 多次调用结果一致
    const sorted = [...cells.values()].sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : 0));
    const want = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 1;
    return sorted.slice(0, want);
  }

  function toJSON() {
    // 快照只复制结构；genome/meta 保持引用，JSON.stringify 会把它们一起序列化
    return {
      version: 1,
      dims: spec.map((d) => ({ min: d.min, max: d.max, bins: d.bins })),
      totalCells,
      filled: cells.size,
      entries: entries().map((e) => ({
        cell: e.cell,
        bin: e.bin.slice(),
        genome: e.genome,
        descriptor: e.descriptor.slice(),
        score: e.score,
        meta: e.meta,
      })),
    };
  }

  return { insert, get, size, coverage, entries, best, toJSON };
}