#!/usr/bin/env node
/**
 * confirm.mjs —— 确认跑：对少量「已知候选」做高重复相邻配对，给出更紧的置信区间与机制归因。
 *
 * 为什么需要单独一支脚本：
 *   搜索阶段（evolve.mjs）每代只给每个个体 reps=3 对，SE 在 4–6%，只能用来「发现候选」；
 *   留出验证（validate.mjs）给到 reps=16 对，SE ≈2.5%，仍可能因为边缘显著而误判。
 *   确认跑把重复数提到 32–40 对，把 SE 压到 ~1.7%，并且逐个操作组给区间——
 *   这样能回答「改动到底作用在哪条路径上」，而不是只看一个综合分。
 *
 * 机制归因（本脚本的核心输出）：
 *   综合分 perf 是 6 个操作组的几何平均，所以「只改静态缓存」的基因组本应只在
 *   staticServe 组上动，其余组应当 ≈1.000。如果实测里无关组也整体偏高，说明该组
 *   变化来自测量噪声而非改动本身。据此给出：
 *     · measured   —— 实测综合分
 *     · predicted  —— 只让 expect 组变化、其余组按 1.000 折算的综合分（机制预测值）
 *     · residual   —— measured / predicted，理想为 1.000；明显 >1 说明无关组也在涨（噪声）
 *
 * 用法：
 *   node evolution/confirm.mjs --set staticCacheMode=ttl --set staticCacheMode=off \
 *        --reps 32 --nscale 1 --seed 21 --tag confirm-static --expect staticServe
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_GENOME, normalizeGenome, genomeDiff, genomeLabel, genomeSignature } from './genome.mjs'
import { evaluateCandidates } from './pairing.mjs'
import { speedRatios, groupRatios, performanceScore } from './metrics.mjs'
import { bootstrapCI, wilcoxonSignedRank } from './stats.mjs'
import { createRng } from './rng.mjs'

/** 把一组配对样本里每个候选的组比值拆成「每组一列」，供组级 bootstrap 使用 */
function perPairGroups(pairList) {
  const series = {}
  for (const pair of pairList) {
    if (!pair || !pair.cand || !pair.cand.ok || !pair.ctl || !pair.ctl.ok) continue
    const ratios = speedRatios(pair.cand.result, pair.ctl.result)
    const groups = groupRatios(ratios)
    for (const [group, value] of Object.entries(groups)) {
      if (typeof value !== 'number' || !(value > 0)) continue
      if (!series[group]) series[group] = []
      series[group].push(value)
    }
  }
  return series
}

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, 'out')

function parseArgs(argv) {
  const args = {
    sets: [],
    reps: 32,
    nScale: 1,
    seed: 21,
    tag: 'confirm',
    expect: [],
    out: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--set') args.sets.push(argv[++i])
    else if (a === '--reps') args.reps = Number(argv[++i])
    else if (a === '--nscale' || a === '--nScale') args.nScale = Number(argv[++i])
    else if (a === '--seed') args.seed = Number(argv[++i])
    else if (a === '--tag') args.tag = argv[++i]
    else if (a === '--expect') args.expect = String(argv[++i]).split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--out') args.out = argv[++i]
    else if (a.startsWith('--')) throw new Error(`未知参数: ${a}`)
  }
  if (args.sets.length === 0) throw new Error('至少需要一个 --set key=value')
  return args
}

/** 解析 `key=value`（按基因类型还原成数字/布尔） */
function parseSet(text) {
  const patch = {}
  for (const piece of String(text).split(',')) {
    const trimmed = piece.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) throw new Error(`无法解析 --set ${text}`)
    const key = trimmed.slice(0, eq).trim()
    const raw = trimmed.slice(eq + 1).trim()
    let value = raw
    if (raw === 'true') value = true
    else if (raw === 'false') value = false
    else if (/^-?\d+$/.test(raw)) value = Number(raw)
    patch[key] = value
  }
  return patch
}

/** 对一列对数比值算均值、几何均值与 bootstrap 区间 */
function logSummary(logs, rng) {
  const mean = logs.reduce((s, v) => s + v, 0) / logs.length
  const ci = bootstrapCI(logs, { stat: 'mean', iterations: 4000, rng })
  return {
    ratio: +Math.exp(mean).toFixed(4),
    ciLo: +Math.exp(ci.lo).toFixed(4),
    ciHi: +Math.exp(ci.hi).toFixed(4),
    excludesOne: Math.exp(ci.lo) > 1 || Math.exp(ci.hi) < 1,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const candidates = args.sets.map((text) => {
    const patch = parseSet(text)
    /* allowUnsafe：命令行显式给的不安全等位基因（verify=trust / writeMode=direct）必须真的生效，
     * 否则「你测的」和「你想测的」不是同一个方案（ablation/fault 都踩过这个坑）。 */
    const genome = normalizeGenome({ ...DEFAULT_GENOME, ...patch }, { allowUnsafe: true })
    return { text, genome }
  })

  /* 去重：同一个基因组写两次是笔误，不重复烧测量预算 */
  const seen = new Set()
  const unique = []
  for (const c of candidates) {
    const sig = genomeSignature(c.genome)
    if (seen.has(sig)) continue
    seen.add(sig)
    unique.push(c)
  }

  console.info(`[confirm] ${unique.length} 个候选，每个 ${args.reps} 对相邻配对（每对 = 候选 1 次 + 默认 1 次），nScale ${args.nScale}`)
  for (const c of unique) console.info(`  · ${c.text}  →  ${genomeLabel(c.genome)}`)
  if (args.expect.length) console.info(`[confirm] 机制预期受影响的组：${args.expect.join(', ')}（其余组应 ≈1.000）`)
  console.info(`[confirm] 总评估次数 ≈ ${unique.length * args.reps * 2}`)

  const startedAt = Date.now()
  const { summaries, pairs, evaluations, wallMs, drift } = await evaluateCandidates(
    unique.map((c) => c.genome),
    { reps: args.reps, nScale: args.nScale, seed: args.seed, label: 'confirm' },
  )

  const rng = createRng(args.seed * 7919 + 3)
  const baseLog = summaries[0].perPairPerf.map((v) => Math.log(v))

  const results = unique.map((c, idx) => {
    const s = summaries[idx]
    const logs = s.perPairPerf.map((v) => Math.log(v))
    const overall = logSummary(logs, rng)
    const wil = wilcoxonSignedRank(logs, { rng })
    const wins = s.perPairPerf.filter((v) => v > 1).length

    /* 逐对的组比值 → 每组一列对数样本 → 组级区间 */
    const groupSeries = perPairGroups(pairs[idx])
    const groups = {}
    for (const [group, series] of Object.entries(groupSeries)) {
      if (series.length === 0) continue
      groups[group] = { n: series.length, ...logSummary(series.map((v) => Math.log(v)), rng) }
    }

    /* 机制预测：只让预期组按实测比值变化，其余组按 1.000 折算 */
    let predicted = null
    if (args.expect.length) {
      const entries = Object.entries(groups)
      let sum = 0
      let count = 0
      for (const [group, g] of entries) {
        sum += Math.log(args.expect.includes(group) ? g.ratio : 1)
        count += 1
      }
      if (count > 0) predicted = +Math.exp(sum / count).toFixed(4)
    }

    return {
      label: genomeLabel(c.genome),
      set: c.text,
      signature: genomeSignature(c.genome),
      diff: genomeDiff(c.genome),
      perf: s.perf,
      ci95: { lo: overall.ciLo, hi: overall.ciHi },
      pValue: +wil.pValue.toFixed(5),
      winRate: +(wins / Math.max(1, s.perPairPerf.length)).toFixed(3),
      pairs: s.pairs,
      pairLogSdPct: s.pairLogSdPct,
      seLogPct: s.seLogPct,
      groups,
      ops: s.ops,
      tail: s.tail,
      memMB: s.memMB,
      feasible: s.feasible,
      violations: s.violations,
      warnings: s.warnings,
      integrity: s.integrity,
      delivery: s.delivery,
      predicted,
      residual: predicted ? +(s.perf / predicted).toFixed(4) : null,
    }
  })

  const noiseFloor = logSummary(baseLog, rng)

  console.info('')
  console.info(`[confirm] 噪声底参照（第 1 个候选是自身时才有意义）：若含默认基因组则 perf ×1.0000`)
  console.info('')
  console.info('================ 确认跑结果（相对默认方案） ================')
  console.info('方案'.padEnd(34) + 'perf'.padEnd(9) + '95% CI'.padEnd(20) + 'p'.padEnd(9) + '胜率'.padEnd(7) + '机制预测'.padEnd(10) + '残余')
  for (const r of results) {
    console.info(
      `${r.label.slice(0, 33).padEnd(34)}×${r.perf.toFixed(3).padEnd(8)}` +
      `[${r.ci95.lo.toFixed(3)}, ${r.ci95.hi.toFixed(3)}]`.padEnd(20) +
      `${String(r.pValue).padEnd(9)}${`${(r.winRate * 100).toFixed(0)}%`.padEnd(7)}` +
      `${(r.predicted === null ? '-' : `×${r.predicted.toFixed(3)}`).padEnd(10)}` +
      `${r.residual === null ? '-' : `×${r.residual.toFixed(3)}`}`,
    )
  }
  console.info('')
  console.info('-------------- 分组比值（>1 = 比默认快；粗体意义 = 区间不含 1） --------------')
  const groupNames = ['assetRead', 'assetWrite', 'assetHttp', 'staticServe', 'dispatch', 'concurrency']
  console.info('方案'.padEnd(30) + groupNames.map((g) => g.padEnd(22)).join(''))
  for (const r of results) {
    const cells = groupNames.map((g) => {
      const v = r.groups[g]
      if (!v) return '-'.padEnd(22)
      const mark = v.excludesOne ? '*' : ' '
      return `${v.ratio.toFixed(3)} [${v.ciLo.toFixed(2)},${v.ciHi.toFixed(2)}]${mark}`.padEnd(22)
    })
    console.info(`${r.label.slice(0, 29).padEnd(30)}${cells.join('')}`)
  }
  console.info('')
  console.info('-------------- 关键操作级比值 --------------')
  const opNames = ['staticSmall', 'staticLarge', 'assetGet1mb', 'assetGet5mb', 'httpGet1mb', 'dispatchPlain']
  console.info('方案'.padEnd(30) + opNames.map((o) => o.padEnd(14)).join(''))
  for (const r of results) {
    const cells = opNames.map((o) => {
      const v = r.ops ? r.ops[o] : null
      return (typeof v === 'number' ? v.toFixed(3) : '-').padEnd(14)
    })
    console.info(`${r.label.slice(0, 29).padEnd(30)}${cells.join('')}`)
  }

  const out = {
    version: 1,
    kind: 'confirmation-run',
    generatedAt: new Date().toISOString(),
    args,
    wallMs,
    evaluations,
    measuredWallMs: wallMs,
    totalWallMs: Date.now() - startedAt,
    referenceDrift: drift,
    noiseFloor,
    expectGroups: args.expect,
    results,
  }
  mkdirSync(OUT, { recursive: true })
  const file = args.out ? join(HERE, args.out) : join(OUT, `confirm-${args.tag}.json`)
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
  console.info('')
  console.info(`已写入 ${file}`)
}

main().catch((err) => {
  console.error('[confirm] 失败：', err && err.stack ? err.stack : err)
  process.exitCode = 1
})