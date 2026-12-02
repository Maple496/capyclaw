/**
 * 留出验证（finalist validation）—— 进化搜索之后、把默认值改掉之前的最后一道闸。
 *
 * 搜索阶段每代只测几次配对，分辨率约 ±4%。这个脚本只做一件事：
 * 把搜索给出的几个决赛方案 + 默认方案，用**更多配对（默认 16 对）**重测一遍，
 * 给出「相对默认的真实速度比 + 95% 置信区间 + Wilcoxon p 值 + 逐对胜率」。
 *
 * 判定口径（写死在代码里，避免事后挑口径）：
 *   - 显著更快：置信区间下界 > 1.00 且 p < 0.05 且硬约束全过；
 *   - 显著更慢：置信区间上界 < 1.00；
 *   - 其余一律「分辨不出」——不吹、不挑、不当作优化。
 *
 * 关键：候选与参照（默认基因组）**相邻配对**，比值在对内算，再对对数比值做 bootstrap。
 * 这样机器整机 ±10% 的漂移不会污染结论，见 evolution/pairing.mjs 的标定说明。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateCandidates } from './pairing.mjs'
import { DEFAULT_GENOME, normalizeGenome, genomeSignature, genomeLabel, genomeDiff, flatGenome } from './genome.mjs'
import { createRng } from './rng.mjs'
import { bootstrapCI, wilcoxonSignedRank, median } from './stats.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const OUT_DIR = join(HERE, 'out')

function parseArgs(argv) {
  const a = {
    searches: [],
    reps: 16,
    nScale: 1,
    seed: 7,
    max: 6,
    tag: 'validate',
    outDir: OUT_DIR,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]
    const v = argv[i + 1]
    if (k === '--search') { a.searches.push(v); i += 1 }
    else if (k === '--reps') { a.reps = Number(v); i += 1 }
    else if (k === '--nscale') { a.nScale = Number(v); i += 1 }
    else if (k === '--seed') { a.seed = Number(v); i += 1 }
    else if (k === '--max') { a.max = Number(v); i += 1 }
    else if (k === '--tag') { a.tag = v; i += 1 }
    else if (k === '--out') { a.outDir = v; i += 1 }
  }
  return a
}

function resolvePath(p) {
  return isAbsolute(p) ? p : join(HERE, p)
}

function loadSearch(file) {
  const full = resolvePath(file)
  if (!existsSync(full)) throw new Error(`找不到搜索结果：${full}`)
  return { file: full, data: JSON.parse(readFileSync(full, 'utf8')) }
}

/** 从各次搜索里挑决赛方案：每个搜索取最快 2 个 + 各自膝点，再补一个尾延迟最好的。 */
function pickFinalists(searches, max) {
  const bySig = new Map()
  const add = (genome, why, meta) => {
    const g = normalizeGenome(genome)
    const sig = genomeSignature(g)
    if (bySig.has(sig)) {
      bySig.get(sig).why.push(why)
      return
    }
    bySig.set(sig, { genome: g, why: [why], meta: meta || {} })
  }

  add(DEFAULT_GENOME, 'baseline', {})

  for (const { data } of searches) {
    const pool = [...(data.paretoFront || []), ...(data.finalPopulation || [])]
      .filter((i) => i.feasible && typeof i.perf === 'number')
    const sorted = pool.slice().sort((a, b) => b.perf - a.perf)
    for (const ind of sorted.slice(0, 2)) add(ind.genome, `seed${data.args && data.args.seed}:fastest`, { perf: ind.perf })
  }

  /* 膝点：在可行集合里把三目标 min-max 归一化后取和最小（离理想点最近） */
  const all = [...bySig.values()].filter((x) => x.meta.perf)
  if (all.length >= 3) {
    const f1 = all.map((x) => x.meta.perf)
    const lo = Math.min(...f1)
    const hi = Math.max(...f1)
    let best = null
    for (const x of all) {
      const norm = hi > lo ? (hi - x.meta.perf) / (hi - lo) : 0
      if (!best || norm < best.score) best = { x, score: norm }
    }
    if (best) add(best.x.genome, 'seed:knee', { perf: best.x.meta.perf })
  }

  /* 尾延迟/内存维度：从所有搜索的可行个体里挑尾比最小、内存最小的各一个 */
  const tailPool = []
  const memPool = []
  for (const { data } of searches) {
    for (const i of [...(data.paretoFront || []), ...(data.finalPopulation || [])]) {
      if (!i.feasible) continue
      if (typeof i.tail === 'number') tailPool.push(i)
      if (typeof i.memMB === 'number') memPool.push(i)
    }
  }
  if (tailPool.length) {
    const t = tailPool.slice().sort((a, b) => a.tail - b.tail)[0]
    add(t.genome, 'seed:best-tail', { tail: t.tail })
  }
  if (memPool.length) {
    const m = memPool.slice().sort((a, b) => a.memMB - b.memMB)[0]
    add(m.genome, 'seed:best-mem', { memMB: m.memMB })
  }

  /* 默认基线必须在，且排第一（后面的分析都以它为参照） */
  const list = [...bySig.values()]
  list.sort((a, b) => {
    if (a.why[0] === 'baseline') return -1
    if (b.why[0] === 'baseline') return 1
    return (b.meta.perf || 0) - (a.meta.perf || 0)
  })
  const kept = [list[0], ...list.slice(1, max)]
  return kept
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.searches.length === 0) throw new Error('至少需要一个 --search <run.json>')
  mkdirSync(args.outDir, { recursive: true })
  const searches = args.searches.map(loadSearch)

  const finalists = pickFinalists(searches, args.max)
  console.info(`[validate] 决赛方案 ${finalists.length} 个（${finalists.length - 1} 个来自搜索 + 默认基线）`)
  for (const f of finalists) {
    console.info(`  · ${f.why.join(',')}  ${genomeLabel(f.genome)}`)
  }
  console.info(`[validate] 每个方案 ${args.reps} 对相邻配对（每对 = 候选 1 次 + 默认 1 次），nScale ${args.nScale}`)
  console.info(`[validate] 总评估次数 ≈ ${finalists.length * args.reps * 2}`)

  const rng = createRng(args.seed * 31 + 7)
  const startedAt = Date.now()
  const { summaries, pairs, evaluations, wallMs, drift } = await evaluateCandidates(finalists.map((f) => f.genome), {
    reps: args.reps,
    nScale: args.nScale,
    seed: args.seed,
    label: 'validate',
  })

  /* 参照 = 第一个候选（默认基因组），它相对自身的配对就是噪声底 */
  const baseIndex = 0
  const baseLog = summaries[baseIndex].perPairPerf.map((v) => Math.log(v))
  const baseCi = bootstrapCI(baseLog, { stat: 'mean', iterations: 4000, rng })
  console.info('')
  console.info(`[validate] 噪声底（默认方案 vs 自身）：perf ×${summaries[baseIndex].perf.toFixed(4)}，95% CI [×${Math.exp(baseCi.lo).toFixed(3)}, ×${Math.exp(baseCi.hi).toFixed(3)}]，单对离散 ±${summaries[baseIndex].pairLogSdPct.toFixed(1)}%`)

  const results = finalists.map((f, i) => {
    const s = summaries[i]
    const logs = s.perPairPerf.map((v) => Math.log(v))
    const ci = bootstrapCI(logs, { stat: 'mean', iterations: 4000, rng })
    const wil = wilcoxonSignedRank(logs, { rng })
    const wins = s.perPairPerf.filter((v) => v > 1).length
    const verdict = (() => {
      if (!s.feasible) return 'rejected（硬约束违约）'
      if (Math.exp(ci.lo) > 1 && wil.pValue < 0.05) return 'faster（显著更快）'
      if (Math.exp(ci.hi) < 1) return 'slower（显著更慢）'
      return 'indeterminate（分辨不出）'
    })()
    return {
      index: i,
      isBaseline: i === baseIndex,
      why: f.why,
      genome: flatGenome(f.genome),
      signature: genomeSignature(f.genome),
      diff: genomeDiff(f.genome),
      label: genomeLabel(f.genome),
      perf: s.perf,
      ci95: { lo: +Math.exp(ci.lo).toFixed(4), hi: +Math.exp(ci.hi).toFixed(4) },
      pValue: +wil.pValue.toFixed(5),
      winRate: +(wins / Math.max(1, s.perPairPerf.length)).toFixed(3),
      pairs: s.pairs,
      pairLogSdPct: s.pairLogSdPct,
      seLogPct: s.seLogPct,
      feasible: s.feasible,
      violations: s.violations,
      warnings: s.warnings,
      tail: s.tail,
      memMB: s.memMB,
      groups: s.groups,
      ops: s.ops,
      integrity: s.integrity,
      delivery: s.delivery,
      perPairPerf: s.perPairPerf,
      verdict,
    }
  })

  const out = {
    version: 1,
    kind: 'finalist-validation',
    generatedAt: new Date().toISOString(),
    args,
    searches: searches.map((s) => ({ file: s.file, seed: s.data.args && s.data.args.seed, mode: s.data.mode })),
    wallMs: Date.now() - startedAt,
    evaluations,
    /* 对照跑动漂移：reference 每次评估的 durationMs 离散度，用来证明这一轮机器没有大抖动 */
    referenceDrift: drift,
    noiseFloor: {
      perf: summaries[baseIndex].perf,
      ci95: { lo: +Math.exp(baseCi.lo).toFixed(4), hi: +Math.exp(baseCi.hi).toFixed(4) },
      pairLogSdPct: summaries[baseIndex].pairLogSdPct,
    },
    results,
  }
  const file = join(args.outDir, `${args.tag}.json`)
  writeFileSync(file, JSON.stringify(out, null, 2), 'utf8')

  console.info('')
  console.info('================ 留出验证结果（相对默认方案） ================')
  console.info('方案                                                                  perf        95% CI              p       胜率   判定')
  for (const r of results.slice().sort((a, b) => b.perf - a.perf)) {
    const name = r.isBaseline ? 'default（基线）' : r.label
    const ci = `[${r.ci95.lo.toFixed(3)}, ${r.ci95.hi.toFixed(3)}]`
    console.info(`${name.slice(0, 66).padEnd(66)} ×${r.perf.toFixed(3)}  ${ci.padEnd(19)} ${String(r.pValue).padEnd(8)} ${(r.winRate * 100).toFixed(0).padStart(3)}%  ${r.verdict}`)
  }
  console.info('')
  const winners = results.filter((r) => !r.isBaseline && r.verdict.startsWith('faster'))
  if (winners.length === 0) {
    console.info('结论：没有方案能在统计上显著超过默认值。（差异 < 置信区间宽度的都算分辨不出）')
  } else {
    const best = winners.sort((a, b) => b.perf - a.perf)[0]
    console.info(`结论：${winners.length} 个方案显著更快，最优 ${best.label}`)
    console.info(`  perf ×${best.perf.toFixed(3)}（95% CI ${best.ci95.lo.toFixed(3)}–${best.ci95.hi.toFixed(3)}），p=${best.pValue}，逐对胜率 ${(best.winRate * 100).toFixed(0)}%`)
    if (best.diff) console.info(`  与默认值差异：${JSON.stringify(best.diff)}`)
  }
  console.info('')
  console.info(`已写入 ${file}`)
}

main().catch((e) => {
  console.error('[validate] 崩溃:', e)
  process.exitCode = 1
})