/**
 * 噪声底标定（calibration）。
 *
 * 目的只有一个：**在没有改任何东西的情况下，这套测量本身能分辨多大的差异？**
 *
 * 做法：把「默认基因组」当作不变的真值，独立评估 N 次，观察每个操作的中位数
 * 在重复之间的波动，以及综合性能分（fitness）本身的离散度。
 * 得到的数字决定了后面所有结论的口径：
 *   - 若性能分在重复间的 CV 是 3%，那么「快 2%」的结论不可信，「快 15%」才可信；
 *   - 若某个操作的 CV 是 40%，它就不该单独作为决策依据，只能进入分组取中位。
 *
 * 这一步不做任何优化，也不产生排名，只产生「分辨率」。
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluatePool } from './evaluator.mjs'
import { defaultsGenome, genomeLabel } from './genome.mjs'
import { TIMED_OPS, performanceScore, speedRatios, tailPenalty, combineReps, median } from './metrics.mjs'
import { describeSpace, GENE_COUNT } from './spec.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const OUT_DIR = join(HERE, 'out')

function parseArgs(argv) {
  const args = { reps: 8, nScale: 0.5, concurrency: 2, seed: 20260101, tag: 'calibration' }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--reps') args.reps = Number(argv[++i])
    else if (a === '--nscale') args.nScale = Number(argv[++i])
    else if (a === '--concurrency') args.concurrency = Number(argv[++i])
    else if (a === '--seed') args.seed = Number(argv[++i])
    else if (a === '--tag') args.tag = argv[++i]
  }
  return args
}

function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
}

function stdev(xs) {
  if (xs.length < 2) return null
  const m = mean(xs)
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1))
}

function round(x, digits = 4) {
  if (x === null || x === undefined || Number.isNaN(x)) return null
  const f = 10 ** digits
  return Math.round(x * f) / f
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const genome = defaultsGenome()

  console.info(`[calibrate] 标定噪声底：${genomeLabel(genome)}`)
  console.info(`[calibrate] 基因数 ${GENE_COUNT}，重复 ${args.reps} 次，nScale=${args.nScale}，并发 ${args.concurrency}`)
  console.info('[calibrate] 方案空间（自动合并自两个包）:')
  for (const g of describeSpace()) {
    console.info(`  · ${g.key.padEnd(24)} [${g.group}] ${g.kind === 'int' ? '档位' : '取值'} ${g.options}（安全 ${g.safeOptions}）默认 ${JSON.stringify(g.default)}`)
  }

  const startedAt = Date.now()
  const settled = await evaluatePool(
    Array.from({ length: args.reps }, () => ({ ...genome })),
    {
      nScale: args.nScale,
      concurrency: args.concurrency,
      seed: args.seed,
      onSettled: ({ outcome, done, total }) => {
        const tag = outcome && outcome.ok ? `${outcome.wallMs}ms` : `失败(${outcome?.error?.phase})`
        process.stderr.write(`\r[calibrate] ${done}/${total} 完成 ${tag}            `)
      },
    },
  )
  process.stderr.write('\n')

  const results = []
  const failures = []
  settled.forEach((s, i) => {
    if (s && s.ok) results.push(s.result)
    else failures.push({ slot: i, error: s ? s.error : { phase: 'missing' } })
  })
  if (results.length < 3) {
    console.error(`[calibrate] 有效重复只有 ${results.length} 次，不足以标定`)
    process.exitCode = 1
    return
  }

  /* ---- 1. 每个操作在重复之间的波动 ---- */
  const perOp = {}
  for (const op of TIMED_OPS) {
    const medians = results.map((r) => (r.stats && r.stats[op] ? r.stats[op].median : null)).filter((v) => v !== null)
    if (medians.length === 0) continue
    const m = mean(medians)
    const sd = stdev(medians)
    const spread = medians.length >= 2 ? Math.max(...medians) / Math.min(...medians) : null
    perOp[op] = {
      n: medians.length,
      mean: round(m),
      median: round(median(medians)),
      stdev: round(sd),
      cv: m > 0 && sd !== null ? round(sd / m) : null,
      /* 重复间极值比：单次测量最坏会偏多少。> 1.2 就别单独看这个操作 */
      maxMinRatio: round(spread),
      values: medians.map((v) => round(v)),
    }
  }

  /* ---- 2. 综合性能分的离散度（这是真正的分辨率） ---- */
  /* 用「所有重复合并后的中位」当控制组，逐个重复单独算性能分：
     每次重复相当于「同一个方案跟自己比」，理想值恒为 1.0，偏离量就是噪声。 */
  const control = combineReps(results)
  const perRepPerf = results.map((r, i) => ({
    slot: i,
    perf: round(performanceScore(speedRatios(r, control))),
    tail: round(tailPenalty(r)),
    durationMs: r.durationMs,
  }))
  const perfValues = perRepPerf.map((p) => p.perf).filter((v) => v !== null)
  const perfMean = mean(perfValues)
  const perfSd = stdev(perfValues)

  /* 配对比较的自噪声：任意两次重复互比，得到的速度比应该都是 1.0，
     实际偏离多少 = 「两个方案对比时」的噪声底（比单次绝对值更贴近真实决策场景）。 */
  const pairRatios = []
  for (let i = 0; i < results.length; i += 1) {
    for (let j = i + 1; j < results.length; j += 1) {
      const p = performanceScore(speedRatios(results[i], results[j]))
      if (p !== null) pairRatios.push(p)
    }
  }
  const pairDeviation = pairRatios.map((p) => Math.abs(p - 1))

  const summary = {
    /* 判定门槛：配对比较时性能分偏离 1 的 95 分位；超过它的差异才算「看得出」 */
    resolution: {
      perfCV: round(perfMean > 0 && perfSd !== null ? perfSd / perfMean : null),
      pairCount: pairRatios.length,
      pairAbsDeviationMedian: round(median(pairDeviation)),
      pairAbsDeviationP90: round([...pairDeviation].sort((a, b) => a - b)[Math.floor(pairDeviation.length * 0.9)] ?? null),
      pairAbsDeviationMax: round(pairDeviation.length ? Math.max(...pairDeviation) : null),
      /* 单次评估的最小可分辨相对差异（建议：小于这个数就不要声称更快） */
      detectThresholdPct: round(100 * (median(pairDeviation) ?? 0), 2),
    },
    environment: {
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      cpus: (await import('node:os')).cpus().length,
      totalMemGB: round((await import('node:os')).totalmem() / 1e9, 1),
      freeMemGB: round((await import('node:os')).freemem() / 1e9, 1),
      nScale: args.nScale,
      reps: args.reps,
      concurrency: args.concurrency,
    },
    genome: genomeLabel(genome),
    genomeRaw: genome,
    failures: failures.length,
    perOp,
    perRepPerf,
    perfSpread: {
      mean: round(perfMean),
      stdev: round(perfSd),
      cv: round(perfMean > 0 && perfSd !== null ? perfSd / perfMean : null),
      best: round(perfValues.length ? Math.max(...perfValues) : null),
      worst: round(perfValues.length ? Math.min(...perfValues) : null),
      bestWorstRatio: round(perfValues.length ? Math.max(...perfValues) / Math.min(...perfValues) : null),
    },
    wallMs: Date.now() - startedAt,
  }

  mkdirSync(OUT_DIR, { recursive: true })
  const file = join(OUT_DIR, `${args.tag}.json`)
  writeFileSync(file, JSON.stringify(summary, null, 2), 'utf8')

  /* ---- 人类可读摘要 ---- */
  console.info('')
  console.info('================ 噪声底标定结果 ================')
  console.info(`环境: Node ${summary.environment.node} / ${summary.environment.platform} / ${summary.environment.cpus} 核 / 空闲内存 ${summary.environment.freeMemGB}GB`)
  console.info(`重复 ${results.length} 次（失败 ${failures.length}），总计 ${(summary.wallMs / 1000).toFixed(1)}s`)
  console.info('')
  console.info('综合性能分（同一方案自己跟自己比，理想值 1.000）:')
  console.info(`  均值 ${summary.perfSpread.mean}  标准差 ${summary.perfSpread.stdev}  CV ${(summary.perfSpread.cv * 100).toFixed(2)}%`)
  console.info(`  区间 ${summary.perfSpread.worst} ~ ${summary.perfSpread.best}（极差 ${((summary.perfSpread.bestWorstRatio - 1) * 100).toFixed(1)}%）`)
  console.info('')
  console.info(`配对比较自噪声（${summary.resolution.pairCount} 对）: 中位偏离 ${(summary.resolution.pairAbsDeviationMedian * 100).toFixed(2)}%  P90 ${(summary.resolution.pairAbsDeviationP90 * 100).toFixed(2)}%  最大 ${(summary.resolution.pairAbsDeviationMax * 100).toFixed(2)}%`)
  console.info(`=> 单次评估的可分辨门槛约 ${summary.resolution.detectThresholdPct}%（低于此值的差异视为噪声）`)
  console.info('')
  console.info('各操作重复间波动（CV 高的操作不能单独作为决策依据）:')
  const rows = Object.entries(perOp)
    .filter(([, v]) => v.cv !== null)
    .sort((a, b) => b[1].cv - a[1].cv)
  for (const [op, v] of rows) {
    const flag = v.cv > 0.25 ? '  ⚠ 高波动' : ''
    console.info(`  ${op.padEnd(22)} 中位 ${String(v.median).padStart(9)}ms  CV ${(v.cv * 100).toFixed(1).padStart(6)}%  极值比 ${v.maxMinRatio}${flag}`)
  }
  console.info('')
  console.info(`已写入 ${file}`)
}

main().catch((e) => {
  console.error('[calibrate] 崩溃:', e)
  process.exitCode = 1
})