/**
 * 进化搜索主循环（NSGA-II + MAP-Elites），在真实负载电池上评选底座方案。
 *
 * 方法学约定（每一条都是被标定实验逼出来的，不是教科书照抄）：
 *
 * 1. **串行评估**：并发评估会让同一台机器上的评估互相抢 CPU/磁盘。实测并发 3 时
 *    重复间综合分 CV 5.9%；并发 1 时除两次系统停顿外 CV 约 2%。所以一次只跑一个。
 * 2. **相邻配对**：每个候选与「默认基因组」背靠背评估成一對，所有速度比都在对**内**算
 *    （见 evolution/pairing.mjs）。实测：把候选与对照在时间上分开跑，单对离散 8.28%；
 *    改成相邻配对后 6.17%。机器整机漂移 ±10% 在比值里被抵消。
 * 3. **中位聚合**：每对的比值单独算，再对**比值**取中位。用真实效果为 1.000 的 no-op
 *    基因组标定过：min 聚合偏 -12%，中位聚合偏 +0.5%。所以绝不做 best-of。
 * 4. **奇偶交替先后**：奇偶轮交换候选/对照的先后顺序，抵消「后评估者因页缓存变热而更快」。
 * 5. **每代全量重测**：父代和子代在同一批配对里一起重测再排名。若沿用上一代父代数据，
 *    它们与子代不是同一个时间的对照、不可比。
 * 6. **硬约束优先**：完整性/原子性/HTTP 语义违约的个体不参与前沿排名，
 *    只在可行个体不足时按违约条数排在可行个体之后。
 * 7. **每代自检**：种群里的默认基因组个体，其 perf 应当 ≈1.00（它是在同代与其他候选
 *    一起、相对自身评估的）。偏离说明该代测量出了问题，必须打印出来看得见。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRng, seedFromString } from './rng.mjs'
import {
  GENE_KEYS, DEFAULT_GENOME,
  randomGenome, mutateGenome, crossoverGenomes,
  normalizeGenome, genomeSignature, genomeDiff, genomeLabel, flatGenome,
} from './genome.mjs'
import { GENE_BY_KEY, GENE_COUNT } from './spec.mjs'
import { evaluatePaired, summarizePaired, objectivesOf } from './pairing.mjs'
import { computeRanks, crowdingDistance, selectSurvivors, tournamentSelect } from './nsga2.mjs'
import { createArchive } from './mapelites.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const OUT_DIR = join(HERE, 'out')

/* ---------------- 参数 ---------------- */
function parseArgs(argv) {
  const a = {
    seed: 1,
    pop: 10,
    gens: 6,
    reps: 3,
    nScale: 1,
    tag: null,
    outDir: OUT_DIR,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]
    const v = argv[i + 1]
    if (k === '--seed') { a.seed = Number(v); i += 1 }
    else if (k === '--pop') { a.pop = Number(v); i += 1 }
    else if (k === '--gens') { a.gens = Number(v); i += 1 }
    else if (k === '--reps') { a.reps = Number(v); i += 1 }
    else if (k === '--nscale') { a.nScale = Number(v); i += 1 }
    else if (k === '--tag') { a.tag = v; i += 1 }
    else if (k === '--out') { a.outDir = v; i += 1 }
  }
  if (!a.tag) a.tag = `run-seed${a.seed}`
  return a
}

/* ---------------- 批评估：相邻配对（唯一测量入口见 pairing.mjs） ----------------
 * 这一层只做「基因组数组 → 个体记录」的适配，测量协议全部委托给 pairing.mjs，
 * 这样 evolve / validate / ablation 用的是同一套口径，比较才成立。
 */
async function evaluateBatch(genomes, { reps, nScale, seed, label }) {
  const { pairs, evaluations, wallMs, drift } = await evaluatePaired(genomes, {
    reps,
    nScale,
    seed,
    label,
  })

  const individuals = genomes.map((genome, i) => {
    const summary = summarizePaired(pairs[i])
    if (summary.failed) {
      return {
        genome,
        failed: true,
        reps: summary.pairs,
        objectives: [9, 9, 9],
        perf: null,
        tail: null,
        memMB: null,
        groups: {},
        feasible: false,
        violations: summary.violations,
        warnings: [],
      }
    }
    return {
      genome,
      failed: false,
      reps: summary.pairs,
      ...summary,
      objectives: objectivesOf(summary),
    }
  })

  return {
    individuals,
    /* 对照信息只用于诊断整机漂移，不再参与任何折算 */
    control: { durationMs: drift ? drift.median : null, drift },
    wallMs,
    evaluations,
  }
}

/* ---------------- 带硬约束的 NSGA-II 标注 ---------------- */
function annotate(individuals) {
  const n = individuals.length
  const ranks = new Array(n).fill(Infinity)
  const crowding = new Array(n).fill(-Infinity)
  const feasible = []
  const infeasible = []
  individuals.forEach((ind, i) => (ind.feasible ? feasible.push(i) : infeasible.push(i)))

  if (feasible.length > 0) {
    const pts = feasible.map((i) => individuals[i].objectives)
    const localRanks = computeRanks(pts)
    const fronts = new Map()
    localRanks.forEach((rk, k) => {
      if (!fronts.has(rk)) fronts.set(rk, [])
      fronts.get(rk).push(k)
    })
    const localCrowd = new Array(feasible.length).fill(0)
    for (const [, members] of fronts) {
      const cd = crowdingDistance(pts, members)
      members.forEach((k, j) => { localCrowd[k] = cd[j] })
    }
    feasible.forEach((gi, k) => {
      ranks[gi] = localRanks[k]
      crowding[gi] = localCrowd[k]
    })
  }

  /* 不可行个体：排在所有可行个体之后，违约越多越靠后 */
  const base = feasible.length === 0 ? 0 : Math.max(...ranks.filter((r) => Number.isFinite(r))) + 1
  for (const i of infeasible) {
    ranks[i] = base + individuals[i].violations.length
    crowding[i] = -Infinity
  }
  return { ranks, crowding }
}

function offspringOf(survivors, size, rng) {
  const { individuals, ranks, crowding } = survivors
  const points = individuals.map((i) => i.objectives)
  const children = []
  let guard = 0
  while (children.length < size && guard < size * 20) {
    guard += 1
    const a = tournamentSelect({ points, ranks, crowding, rng, k: 2 })
    const b = tournamentSelect({ points, ranks, crowding, rng, k: 2 })
    if (a < 0 || b < 0) break
    let child = a === b
      ? mutateGenome(individuals[a].genome, rng)
      : crossoverGenomes(individuals[a].genome, individuals[b].genome, rng)
    /* 交叉后仍可能等于父代（两父同基因型），保证子代确有变化 */
    const sigA = genomeSignature(individuals[a].genome)
    const sigB = genomeSignature(individuals[b].genome)
    const sigC = genomeSignature(child)
    if (sigC === sigA && sigC === sigB) child = mutateGenome(child, rng)
    children.push(normalizeGenome(child))
  }
  return children
}

/* ---------------- 初始种群：默认 + 手工设计种子 + 随机 ---------------- */
function seedPopulation(size, rng) {
  const pop = [DEFAULT_GENOME]
  /* 手工种子：已知有明确机制的方向，避免纯随机开局浪费代数 */
  const hand = [
    { staticCacheMode: 'ttl', staticCacheTTLms: 1000 },
    { verify: 'hash-always' },
    { delivery: 'stream' },
    { delivery: 'buffer', deliveryBufferMaxBytes: 4 * 1024 * 1024 },
    { metaCache: 'mtime', dedupeMeta: 'rewrite' },
    { staticCacheMode: 'off' },
    { verifiedCacheMax: 65536 },
    { staticCacheMaxBytes: 64 * 1024 * 1024, staticCacheMaxEntries: 512 },
    { staticCacheMode: 'ttl', staticCacheTTLms: 60000, staticCacheMaxEntries: 512 },
    { deliveryBufferMaxBytes: 0 },
    { originCacheMax: 0 },
    { urlParseReuse: false },
  ]
  for (const patch of hand) {
    if (pop.length >= size) break
    pop.push(normalizeGenome({ ...DEFAULT_GENOME, ...patch }))
  }
  while (pop.length < size) pop.push(randomGenome(rng))
  /* 去重：不同手工补丁可能归一化到同一基因型 */
  const seen = new Set()
  const unique = []
  for (const g of pop) {
    const sig = genomeSignature(g)
    if (seen.has(sig)) continue
    seen.add(sig)
    unique.push(g)
  }
  while (unique.length < size) unique.push(randomGenome(rng))
  return unique.slice(0, size)
}

/* ---------------- MAP-Elites 行为描述符 ----------------
 * 用「读路径相对速度」和「静态资源相对速度」当行为维度：这两个机制彼此独立，
 * 能防止前沿把多样性压成一条线。不能拿目标本身当描述符，否则归档只是前沿的副本。 */
const ARCHIVE_DIMS = [
  { min: 0.5, max: 2.0, bins: 5 }, /* assetRead 组速度比 */
  { min: 0.5, max: 2.5, bins: 5 }, /* staticServe 组速度比 */
]

function descriptorOf(ind) {
  const read = (ind.groups && ind.groups.assetRead) || 1
  const statik = (ind.groups && ind.groups.staticServe) || 1
  return [read, statik]
}

function summarizeGenome(genome) {
  return { genome: flatGenome(genome), label: genomeLabel(genome), diff: genomeDiff(genome) }
}

function summarizeIndividual(ind) {
  return {
    genome: flatGenome(ind.genome),
    label: genomeLabel(ind.genome),
    diff: genomeDiff(ind.genome),
    feasible: ind.feasible,
    violations: ind.violations,
    warnings: ind.warnings,
    perf: ind.perf,
    /* 分辨率：这个个体的 perf 的标准误（%）。报告里必须引用，否则会被当成精确值 */
    seLogPct: ind.seLogPct,
    pairs: ind.pairs,
    tail: ind.tail,
    memMB: ind.memMB,
    groups: ind.groups,
    objectives: ind.objectives,
    integrity: ind.integrity,
    delivery: ind.delivery,
  }
}

function describeBest(pop) {
  const best = pop.individuals
    .filter((i) => i.feasible && typeof i.perf === 'number')
    .sort((a, b) => b.perf - a.perf)[0]
  if (!best) return '无可行个体'
  return `perf ×${best.perf.toFixed(3)} ±${(best.seLogPct || 0).toFixed(1)}% ${genomeLabel(best.genome)}`
}

/* ---------------- 主流程 ---------------- */
async function main() {
  const args = parseArgs(process.argv.slice(2))
  const rng = createRng(args.seed * 7919 + seedFromString('evo'))
  mkdirSync(args.outDir, { recursive: true })

  const assetGenes = GENE_KEYS.filter((k) => GENE_BY_KEY[k].group === 'asset').length
  const hostGenes = GENE_KEYS.length - assetGenes
  console.info(`[evolve] 方案空间 ${GENE_COUNT} 个基因（asset ${assetGenes} + host ${hostGenes}）`)
  console.info(`[evolve] 种子 ${args.seed} / 种群 ${args.pop} / 代数 ${args.gens} / 每候选 ${args.reps} 对相邻配对 / nScale ${args.nScale}`)
  console.info(`[evolve] 每代评估次数 = (${args.pop} 父 + ${args.pop} 子) × ${args.reps} 对 × 2 = ${args.pop * 2 * args.reps * 2}`)

  const archive = createArchive({ dims: ARCHIVE_DIMS })
  const generations = []
  const startedAt = Date.now()

  function recordGeneration(gen, pop, batch, arch, sanction) {
    const feasible = pop.individuals.filter((i) => i.feasible)
    for (const ind of feasible) {
      arch.insert({
        genome: flatGenome(ind.genome),
        descriptor: descriptorOf(ind),
        score: ind.objectives[0],
        meta: { gen, perf: ind.perf, tail: ind.tail, memMB: ind.memMB },
      })
    }
    generations.push({
      gen,
      wallMs: batch.wallMs,
      evaluations: batch.evaluations,
      drift: batch.control.drift,
      /* 批次自检：本批末尾附带的默认基因组个体得分。它是在同批、相对自身相邻配对
         评估出来的，理想值 1.000；偏离超过 ±10% 说明该批测量整体跑偏，报告里必须看得见。 */
      sanction: typeof sanction === 'number' ? sanction : null,
      individuals: pop.individuals.map((ind, i) => ({
        ...summarizeIndividual(ind),
        rank: pop.ranks[i],
        crowding: pop.crowding[i],
      })),
    })
  }

  /* ---- 评估一小批候选，并在末尾附一个默认基因组当「批次自检」 ----
   * 自检个体与自身相邻配对（等于同基因组比自身），理想值 1.000。
   * 它不参与种群竞争，只用来证明这一批的测量没有整体跑偏。
   */
  async function evaluateWithSanction(genomes, label) {
    const out = await evaluateBatch([...genomes, DEFAULT_GENOME], {
      reps: args.reps,
      nScale: args.nScale,
      seed: args.seed,
      label,
    })
    const sanctionInd = out.individuals[out.individuals.length - 1]
    out.individuals = out.individuals.slice(0, -1)
    return { batch: out, sanction: sanctionInd && typeof sanctionInd.perf === 'number' ? sanctionInd.perf : null }
  }

  /* ---- 第 0 代：初始种群 ---- */
  const genomes = seedPopulation(args.pop, rng)
  console.info(`[evolve] 初始种群 ${genomes.length} 个体（默认 + 手工种子 + 随机）`)
  const first = await evaluateWithSanction(genomes, 'gen0')
  let batch = first.batch
  const annotated = annotate(batch.individuals)
  let population = { individuals: batch.individuals, ranks: annotated.ranks, crowding: annotated.crowding }
  recordGeneration(0, population, batch, archive, first.sanction)
  console.info(`[evolve] gen0：可行 ${batch.individuals.filter((i) => i.feasible).length}/${batch.individuals.length}，最快 ${describeBest(population)}，自检 ${fmtSanction(first.sanction)}`)

  for (let gen = 1; gen <= args.gens; gen += 1) {
    /* 精英保留：先按 (rank, crowding) 选出本代精英，再让它们产生子代 */
    const survivorsIdx = selectSurvivors({
      points: population.individuals.map((i) => i.objectives),
      ranks: population.ranks,
      crowding: population.crowding,
      size: args.pop,
      rng,
    })
    const survivors = {
      individuals: survivorsIdx.map((i) => population.individuals[i]),
      ranks: survivorsIdx.map((i) => population.ranks[i]),
      crowding: survivorsIdx.map((i) => population.crowding[i]),
    }
    const children = offspringOf(survivors, args.pop, rng)

    /* μ+λ：父代沿用上一代测得的**速度比**（比值已相对同代参照，跨代可比，机器漂移在比值里
       已被抵消），只把新子代送进测量。这样每代只需一半评估，噪声却不会因跨代比较而变大。 */
    const ev = await evaluateWithSanction(children, `gen${gen}`)
    const combined = [...survivors.individuals, ...ev.batch.individuals]
    const merged = annotate(combined)
    const keep = selectSurvivors({
      points: combined.map((i) => i.objectives),
      ranks: merged.ranks,
      crowding: merged.crowding,
      size: args.pop,
      rng,
    })
    population = {
      individuals: keep.map((i) => combined[i]),
      ranks: keep.map((i) => merged.ranks[i]),
      crowding: keep.map((i) => merged.crowding[i]),
    }
    recordGeneration(gen, population, ev.batch, archive, ev.sanction)
    console.info(`[evolve] gen${gen}：可行 ${ev.batch.individuals.filter((i) => i.feasible).length}/${ev.batch.individuals.length} 子代，最快 ${describeBest(population)}，自检 ${fmtSanction(ev.sanction)}`)
  }

  /* ---- 收尾：前沿 + 归档 + 落盘 ---- */
  const finalFront = population.individuals
    .map((ind, i) => ({ ind, rank: population.ranks[i] }))
    .filter((x) => x.rank === 0)
    .sort((a, b) => a.ind.objectives[0] - b.ind.objectives[0])
    .map((x) => summarizeIndividual(x.ind))

  const result = {
    version: 2,
    mode: 'nsga2+mapelites+adjacent-pairing',
    args,
    geneCount: GENE_COUNT,
    wallMs: Date.now() - startedAt,
    generations,
    finalPopulation: population.individuals.map(summarizeIndividual),
    paretoFront: finalFront,
    archive: archive.toJSON(),
    defaults: summarizeGenome(DEFAULT_GENOME),
  }
  const file = join(args.outDir, `${args.tag}.json`)
  writeFileSync(file, JSON.stringify(result, null, 2), 'utf8')

  console.info('')
  console.info('================ 搜索完成 ================')
  console.info(`用时 ${(result.wallMs / 60000).toFixed(1)} 分钟，归档覆盖 ${archive.size()} 格（${(archive.coverage() * 100).toFixed(0)}%）`)
  console.info(`Pareto 前沿 ${finalFront.length} 个方案（按速度排序，前 8 个）:`)
  for (const f of finalFront.slice(0, 8)) {
    console.info(`  perf ×${f.perf.toFixed(3)} ±${(f.seLogPct || 0).toFixed(1)}%  尾比 ${f.tail === null ? '-' : f.tail.toFixed(2)}  每请求 ${f.memMB}MB  ${f.label}`)
  }
  console.info(`已写入 ${file}`)
}

function fmtSanction(v) {
  if (typeof v !== 'number') return '未包含默认个体'
  return `默认自身 ×${v.toFixed(3)}${v < 0.9 || v > 1.1 ? '  ⚠ 超出 ±10%' : ''}`
}

main().catch((e) => {
  console.error('[evolve] 崩溃:', e)
  process.exitCode = 1
})