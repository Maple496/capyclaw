/**
 * 配对评估协议 —— 整个进化实验「唯一的测量接口」。
 *
 * 为什么需要它（实测依据，见 evolution/out/probe-noise.json）：
 *   1. 同一台机器上，**单次评估的整机漂移可达 ±10%**（CPU 频率、后台进程、页缓存），
 *      远大于我们要分辨的 5% 级差异；
 *   2. 把候选与对照在时间上分开跑（先跑完所有候选、再跑所有对照）单对离散 8.28%；
 *      改成**相邻配对**（候选与对照背靠背）后降到 6.17%——因为相邻两次评估共享同一段
 *      机器状态，漂移在比值里被抵消；
 *   3. 聚合方式必须是**中位**而不是 min：用一个真实效果为 1.000 的 no-op 基因组测过，
 *      min 聚合给出 ×0.8828（偏低 12%，因为 min(候选)/min(对照) 是有偏的），
 *      中位聚合给出 ×1.0052（偏高 0.5%），均值 ×0.9897。
 *
 * 所以本模块定义唯一正确用法：
 *   - 候选与参照**背靠背**评估，且奇偶轮交换先后顺序（抵消「第二个总是更快」）；
 *   - 每对的比值单独算，再对**比值**取中位（不是先合并样本再比）；
 *   - 报告每对的对数离散度 → 标准误，让下游知道「这个结论的分辨率是多少」。
 *
 * 想改测量方式？改这里。evolve.mjs / validate.mjs / ablation.mjs 都只认这层接口。
 */

import { evaluateGenome } from './evaluator.mjs'
import {
  speedRatios, performanceScore, groupRatios, tailPenalty,
  perRequestMemoryMB, checkFeasibility, median,
} from './metrics.mjs'
import { DEFAULT_GENOME } from './genome.mjs'
import { createRng } from './rng.mjs'
import { stdev, cv } from './stats.mjs'

/** 与 metrics.mjs 一致的夹紧逻辑：单个操作被噪声打到接近 0 时不炸掉排序。 */
function clampLog(x) {
  return Math.log(Math.min(4, Math.max(0.25, x)))
}

/**
 * 候选集合 vs 参照基因组的相邻配对评估。
 *
 * @param {object[]} candidates 待评估的扁平基因组数组
 * @param {object} opts
 * @param {object} [opts.reference] 参照基因组（默认 = 生产默认值）
 * @param {number} opts.reps 每个候选的配对数（每对 = 候选 1 次 + 参照 1 次）
 * @param {number} [opts.nScale] 电池负载倍数
 * @param {number} [opts.seed] 随机种子（决定顺序与先后，不影响测量内容）
 * @param {string} [opts.label] 进度标签
 * @returns {Promise<{pairs: object[][], evaluations: number, wallMs: number, drift: object}>}
 */
export async function evaluatePaired(candidates, {
  reference = DEFAULT_GENOME,
  reps,
  nScale = 1,
  seed = 1,
  label = 'pair',
  onPair,
} = {}) {
  /* 预热并丢弃：冷机器上前几次评估显著偏慢，属于与基因型无关的启动效应 */
  try {
    await evaluateGenome(reference, { nScale: Math.max(0.15, nScale * 0.4), seed })
  } catch { /* 预热失败不影响正式评估 */ }

  const rng = createRng(seed * 131 + 17)
  const pairs = candidates.map(() => [])
  const refDurations = []
  const total = candidates.length * reps * 2
  let evaluations = 0
  const startedAt = Date.now()

  for (let r = 0; r < reps; r += 1) {
    /* 每轮独立打乱顺序：让每个候选在「批次前/中/后」位置上的机会均等 */
    const order = candidates.map((_, i) => i)
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1))
      const tmp = order[i]
      order[i] = order[j]
      order[j] = tmp
    }
    for (let pos = 0; pos < order.length; pos += 1) {
      const idx = order[pos]
      /* 奇偶交替先后：抵消「后评估者因缓存变热而更快」的顺序偏置 */
      const candFirst = (r + pos) % 2 === 0
      let cand
      let ctl
      if (candFirst) {
        cand = await evaluateGenome(candidates[idx], { nScale, seed: seed + r * 1009 + idx })
        ctl = await evaluateGenome(reference, { nScale, seed: seed + r * 1009 + idx })
      } else {
        ctl = await evaluateGenome(reference, { nScale, seed: seed + r * 1009 + idx })
        cand = await evaluateGenome(candidates[idx], { nScale, seed: seed + r * 1009 + idx })
      }
      evaluations += 2
      pairs[idx].push({ r, pos, candFirst, cand, ctl })
      if (ctl.ok && ctl.result && ctl.result.durationMs) refDurations.push(ctl.result.durationMs)
      process.stderr.write(`\r[${label}] ${evaluations}/${total} ${cand.ok ? `${cand.wallMs}ms` : `失败:${cand.error && cand.error.phase}`}            `)
      if (onPair) onPair({ idx, r, evaluations, total })
    }
  }
  process.stderr.write('\n')

  const drift = refDurations.length > 1
    ? {
      n: refDurations.length,
      cv: +cv(refDurations).toFixed(4),
      min: +Math.min(...refDurations).toFixed(1),
      max: +Math.max(...refDurations).toFixed(1),
      median: +median(refDurations).toFixed(1),
    }
    : null

  return { pairs, evaluations, wallMs: Date.now() - startedAt, drift }
}

/**
 * 把一个候选的所有配对折算成可比指标。
 * 关键：先对**每一对**算速度比，再对速度比取中位——而不是先把候选/参照的样本合并再比。
 */
export function summarizePaired(filledPairs) {
  const usable = (filledPairs || []).filter((p) => p && p.cand && p.cand.ok && p.ctl && p.ctl.ok && p.cand.result && p.ctl.result)
  if (usable.length === 0) {
    return {
      failed: true,
      pairs: 0,
      perf: null,
      tail: null,
      memMB: null,
      groups: {},
      feasible: false,
      violations: ['评估失败（超时或崩溃）'],
      warnings: [],
      integrity: null,
      delivery: null,
    }
  }

  const perPerf = []
  const logPerf = []
  const perGroups = []
  const perTail = []
  const perOps = {}
  for (const p of usable) {
    const ratios = speedRatios(p.cand.result, p.ctl.result)
    const perf = performanceScore(ratios)
    /* 逐操作的速度比也留一份中位：报告要列出「到底哪个操作快了」，而不只是综合分 */
    for (const [op, v] of Object.entries(ratios)) {
      if (typeof v !== 'number' || !(v > 0)) continue
      if (!perOps[op]) perOps[op] = []
      perOps[op].push(v)
    }
    if (typeof perf === 'number' && perf > 0) {
      perPerf.push(perf)
      logPerf.push(Math.log(perf))
    }
    perGroups.push(groupRatios(ratios))
    const tail = tailPenalty(p.cand.result)
    if (typeof tail === 'number') perTail.push(tail)
  }
  if (perPerf.length === 0) {
    return {
      failed: true,
      pairs: usable.length,
      perf: null,
      tail: null,
      memMB: null,
      groups: {},
      feasible: false,
      violations: ['配对样本不足，无法折算速度比'],
      warnings: [],
      integrity: null,
      delivery: null,
    }
  }

  const perf = median(perPerf)
  const groups = {}
  for (const key of Object.keys(perGroups[0] || {})) {
    const vals = perGroups.map((g) => g[key]).filter((v) => typeof v === 'number')
    groups[key] = vals.length ? +median(vals).toFixed(4) : null
  }
  const logSd = logPerf.length > 1 ? stdev(logPerf) : 0
  const feasibility = usable.map((p) => checkFeasibility(p.cand.result))
  const violations = [...new Set(feasibility.flatMap((f) => f.violations))]
  const warnings = [...new Set(feasibility.flatMap((f) => f.warnings))]

  return {
    failed: false,
    pairs: usable.length,
    perf: +perf.toFixed(4),
    /* 单对对数离散度与均值的标准误：报告里必须写出「分辨率」，否则 3% 的差异会被当成结论 */
    pairLogSdPct: +(logSd * 100).toFixed(2),
    seLogPct: +((logSd / Math.sqrt(logPerf.length)) * 100).toFixed(2),
    perPairPerf: perPerf.map((v) => +v.toFixed(4)),
    tail: typeof median(perTail) === 'number' ? +median(perTail).toFixed(4) : null,
    memMB: perRequestMemoryMB(usable[0].cand.result),
    groups,
    /* 逐操作中位速度比（>1 表示该操作更快） */
    ops: Object.fromEntries(Object.entries(perOps).map(([k, v]) => [k, +median(v).toFixed(4)])),
    feasible: violations.length === 0,
    violations,
    warnings,
    integrity: usable[0].cand.result.integrity,
    delivery: usable[0].cand.result.delivery,
    opErrors: usable.reduce((s, p) => s + (p.cand.result.opErrors || 0), 0),
    errorRate: +((filledPairs.length - usable.length) / Math.max(1, filledPairs.length)).toFixed(4),
    durationMs: usable.reduce((s, p) => s + (p.cand.result.durationMs || 0), 0),
  }
}

/** 配对结果 → NSGA-II 目标向量（全部最小化）。 */
export function objectivesOf(summary) {
  if (summary.failed || typeof summary.perf !== 'number') return [9, 9, 9]
  return [
    -clampLog(summary.perf),
    summary.tail === null ? 9 : summary.tail,
    summary.memMB === null ? 9 : summary.memMB,
  ]
}

/**
 * 一组候选按同一协议批量评估（供 search / validate / ablation 复用）。
 * 返回每个候选的 summary（含 objectives / feasible）。
 */
export async function evaluateCandidates(candidates, opts = {}) {
  const { pairs, evaluations, wallMs, drift } = await evaluatePaired(candidates, opts)
  const summaries = candidates.map((genome, i) => {
    const summary = summarizePaired(pairs[i])
    return { genome, ...summary, objectives: objectivesOf(summary) }
  })
  return { summaries, pairs, evaluations, wallMs, drift }
}