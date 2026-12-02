/**
 * 指标折算：把电池的**原始样本**折算成可比的目标值，并把约束判定与打分彻底分开。
 *
 * 两个原则：
 *   1. **一切与「对照」配对**：同一代里默认基因组会被再测一遍（control），
 *      每个基因组的每个操作都换成「相对 control 的速度比」再聚合。
 *      这样机器变慢、页缓存变热、后台进程抢 CPU 这些**对所有个体同时发生**的漂移，
 *      在比值里自然抵消——这是让「差 5% 也能看出来」的前提。
 *   2. **按机制分组投票**：同一机制下的多个操作（如读路径的 1MB/5MB/扫描/HTTP）
 *      先组内取中位，再在组间平均。否则「读路径」因为操作多就压过「静态资源」，
 *      优化方向会被操作数量而不是真实权衡决定。
 */

const MB = 1024 * 1024

/** 性能打分用到的操作，按机制分组（组间等权）。 */
export const OP_GROUPS = {
  /** 读路径：校验策略、元数据缓存、校验缓存容量主要影响这里 */
  assetRead: ['assetGet1mb', 'assetGet5mb', 'assetGet1mbScan'],
  /** 写路径：落盘方式、去重元数据策略 */
  assetWrite: ['assetPut1mbCold', 'assetPut5mbCold', 'assetPut1mbDedupe'],
  /** 资产经 HTTP 投递：open 旁路、投递方式 */
  assetHttp: ['httpGet1mb', 'httpGet5mb', 'httpHead1mb'],
  /** 静态资源：静态读盘策略 */
  staticServe: ['staticSmall', 'staticLarge'],
  /** dispatch 热路径：URL 复用、origin 缓存、会话段剥离 */
  dispatch: ['dispatchPlain', 'dispatchSession', 'dispatch404', 'dispatchPostOrigin', 'dispatchSharedSession'],
  /** 并发：连接复用与队列行为 */
  concurrency: ['httpConcurrent8x1mb'],
}

/** 全部计时操作（用于尾延迟统计）。 */
export const TIMED_OPS = Object.values(OP_GROUPS).flat()

/** 不能被噪声掩盖的硬约束（违反即不可用于生产，不参与排名）。 */
export const INTEGRITY_REQUIRED = {
  roundtrip: 'ok',
  tamper: 'reject',
  head: 'ok',
  concurrentDedupe: 'ok',
  immutable: 'ok',
}

const OP_FLOOR_MS = 0.002 /* 2000µs 以下的操作比值方差极大，聚合时降权 */

function median(xs) {
  if (!xs || xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

function quantile(xs, q) {
  if (!xs || xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))
  return s[idx]
}

/** 硬约束判定：返回 { feasible, violations:[], warnings:[] }（warnings 只记录不淘汰）。 */
export function checkFeasibility(result) {
  const violations = []
  const warnings = []
  for (const [key, expected] of Object.entries(INTEGRITY_REQUIRED)) {
    const actual = result.integrity ? result.integrity[key] : undefined
    if (actual !== expected) violations.push(`integrity.${key}=${actual}（要求 ${expected}）`)
  }
  if (result.opErrors > 0) {
    const first = Object.entries(result.errors || {}).slice(0, 3)
      .map(([op, info]) => `${op}:${info.count || info}${info.first ? `(${info.first})` : ''}`)
      .join('; ')
    violations.push(`操作失败 ${result.opErrors} 次${first ? `：${first}` : ''}`)
  }
  /* 告警（不淘汰）：内容相同的重复 put 改不改 content-type 是语义选择，不是违约 */
  if (result.integrity && result.integrity.reDedupeContentType === 'last-wins') {
    warnings.push('重复 put 同内容时 content-type 被后写者覆盖（dedupeMeta=rewrite 的语义）')
  }
  if (result.integrity && result.integrity.tamperHttp === 'served-200') {
    warnings.push('HTTP 层向外发出了被篡改的对象（应由 tamper 违约兜住）')
  }
  return { feasible: violations.length === 0, violations, warnings }
}

/**
 * 相对对照的速度比：ratio = control中位 / 本组中位，> 1 表示比对照快。
 * 返回 null 表示该操作样本不足（评估失败/超时），在聚合时跳过。
 */
export function speedRatios(result, control) {
  const out = {}
  for (const op of TIMED_OPS) {
    const own = result.stats ? result.stats[op] : null
    const ctl = control.stats ? control.stats[op] : null
    if (!own || !ctl || !own.median || !ctl.median) { out[op] = null; continue }
    out[op] = ctl.median / own.median
  }
  return out
}

/**
 * 性能综合分：组内取中位速度比，组间等权平均，再取指数。
 * > 1 = 整体比默认方案快，< 1 = 更慢。
 * 组内中位（而非平均）让单个噪声操作左右不了整组。
 */
export function performanceScore(ratios) {
  const groupScores = []
  for (const [group, ops] of Object.entries(OP_GROUPS)) {
    const vals = ops.map((op) => ratios[op]).filter((v) => typeof v === 'number' && v > 0)
    if (vals.length === 0) continue
    groupScores.push(median(vals))
  }
  if (groupScores.length === 0) return null
  /* 几何平均：速度比是乘性量，取几何平均才与「快 10%」和「慢 10%」对称 */
  return Math.exp(groupScores.reduce((sum, v) => sum + Math.log(v), 0) / groupScores.length)
}

/** 每个操作的速度比（分组明细，报告用）。 */
export function groupRatios(ratios) {
  const out = {}
  for (const [group, ops] of Object.entries(OP_GROUPS)) {
    const vals = ops.map((op) => ratios[op]).filter((v) => typeof v === 'number' && v > 0)
    out[group] = vals.length ? +median(vals).toFixed(4) : null
  }
  return out
}

/** 尾延迟惩罚：各操作 p95/p50 的均值（1.0 = 无尾巴，>1 越大越抖）。 */
export function tailPenalty(result) {
  const ratios = []
  for (const op of TIMED_OPS) {
    const st = result.stats ? result.stats[op] : null
    if (!st || !st.median || st.median < OP_FLOOR_MS) continue
    /* tailRatio 由聚合层按重复平均（尺度无关量）；没有就用单次 p95/median */
    const r = typeof st.tailRatio === 'number' ? st.tailRatio : (st.p95 / st.median)
    if (Number.isFinite(r)) ratios.push(r)
  }
  return ratios.length ? +(ratios.reduce((a, b) => a + b, 0) / ratios.length).toFixed(4) : null
}

/** 每并发请求驻留内存（MB，确定性来自投递形状探针）。
 *
 * 取**两种对象尺寸里的最坏情况**：一次请求只会投递一个对象，但容量规划要按最坏的那个算。
 * 只看 5MB 对象是不够的——hybrid 默认策略下 5MB 走流式、1MB 走整块，只统计 5MB 会把
 * 「1MB 对象整块驻留 1MB」这件事整个漏掉，从而让 hybrid 与 stream 在这个维度上无法区分。
 */
export function perRequestMemoryMB(result) {
  const d = result.delivery
  if (!d) return null
  const shapes = [d.object5MB, d.object1MB].filter(Boolean)
  if (shapes.length === 0) return null
  const values = []
  for (const o of shapes) {
    if (o.shape === 'full-buffer' || o.path === 'buffer') {
      if (typeof o.perRequestMB === 'number') values.push(o.perRequestMB)
    } else if (typeof o.maxChunkKB === 'number') {
      /* stream：每并发只驻留一个分片 */
      values.push(o.maxChunkKB / 1024)
    }
  }
  if (values.length === 0) return null
  return +Math.max(...values).toFixed(3)
}

/**
 * 单个评估 → 目标向量（全部**最小化**）+ 明细。
 * @param {object} result 电池结果
 * @param {object} control 同一代的对照结果（默认基因组）
 */
/** 当前启用的目标维度（默认 perf,tail,mem）。 */
export function objectiveSet() {
  const raw = String(process.env.EVO_OBJECTIVES || 'perf,tail,mem')
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean)
  return new Set(parts.length ? parts : ['perf', 'tail', 'mem'])
}

export function toObjectives(result, control) {
  const ratios = speedRatios(result, control)
  const perf = performanceScore(ratios)
  const tail = tailPenalty(result)
  const memMB = perRequestMemoryMB(result)
  const feasible = checkFeasibility(result)
  const enabled = objectiveSet()
  const objectives = [
    perf === null ? 99 : -safeLog(perf), /* f1: -log(速度比)，越小越快 */
    tail === null ? 99 : tail, /* f2: 尾延迟，越小越稳 */
    memMB === null ? 99 : memMB, /* f3: 每并发请求内存 MB，越小越省 */
  ]
  return {
    objectives,
    perf,
    tail,
    memMB,
    ratios,
    groups: groupRatios(ratios),
    feasible: feasible.feasible,
    violations: feasible.violations,
    warnings: feasible.warnings,
    rssGrowthMB: result.rss ? result.rss.growthMB : null,
    opErrors: result.opErrors || 0,
    delivery: result.delivery || null,
    integrity: result.integrity || null,
    durationMs: result.durationMs || null,
  }
}

function safeLog(x) {
  /* 速度比可能极端（某操作被噪声打到接近 0），夹紧避免单个操作炸掉整代排序 */
  const clamped = Math.min(4, Math.max(0.25, x))
  return Math.log(clamped)
}

/**
 * 多重复（rep）合并：对每个操作取所有 rep 样本的中位（样本合并，抗单次抖动），
 * 同时返回每个 rep 的性能分（用于算重复间一致性 CV）。
 */
export function combineReps(results) {
  const valid = results.filter(Boolean)
  if (valid.length === 0) return null
  const merged = {
    samples: {},
    stats: {},
    opErrors: valid.reduce((sum, r) => sum + (r.opErrors || 0), 0),
    errors: {},
    integrity: valid[0].integrity,
    delivery: valid[0].delivery,
    sizes: valid[0].sizes,
    costs: valid[0].costs,
    rss: valid[0].rss,
    durationMs: valid.reduce((sum, r) => sum + (r.durationMs || 0), 0),
    reps: valid.length,
  }
  for (const op of TIMED_OPS) {
    const pool = []
    for (const r of valid) if (r.samples && r.samples[op]) pool.push(...r.samples[op])
    if (pool.length === 0) continue
    merged.samples[op] = pool
    merged.stats[op] = {
      n: pool.length,
      median: +median(pool).toFixed(4),
      p90: +quantile(pool, 0.9).toFixed(4),
      p95: +quantile(pool, 0.95).toFixed(4),
      p99: +quantile(pool, 0.99).toFixed(4),
    }
  }
  /* 一致性：每个 rep 单独算一次性能分，看离散度 */
  if (valid.length >= 2) {
    const perRep = valid.map((r) => performanceScore(speedRatios(r, valid[0])))
    const mean = perRep.reduce((a, b) => a + b, 0) / perRep.length
    const sd = Math.sqrt(perRep.reduce((a, b) => a + (b - mean) ** 2, 0) / perRep.length)
    merged.repCV = mean > 0 ? +(sd / mean).toFixed(4) : null
  }
  return merged
}

export { median, quantile }