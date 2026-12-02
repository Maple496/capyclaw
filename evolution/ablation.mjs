/**
 * 消融实验（ablation）—— 回答「到底是哪个基因起了作用」，以及「省下的时间值不值得放弃的安全属性」。
 *
 * 两组实验：
 *
 * A. **单基因机制探针**：从默认方案出发，一次只改一个基因，测它对六个操作组的影响。
 *    这是把「综合分快 5%」拆解成机制归因的唯一办法；否则报告只能说「某个组合快」，
 *    说不出为什么，也没法判断换机器/换负载后还成不成立。
 *
 * B. **不安全等位基因的代价**：verify=trust 与 writeMode=direct 在搜索里被硬排除，
 *    因为它们放弃内容寻址完整性与落盘原子性。这里测量它们**能换来多少速度**，
 *    与 fault.mjs 的崩溃一致性/静默损坏检出结果放在一起，得出「代价-收益」结论。
 *
 * 测量口径与 validate.mjs 完全一致（同一套相邻配对 + 中位聚合），否则数字不可比。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateCandidates } from './pairing.mjs'
import { DEFAULT_GENOME, normalizeGenome, genomeSignature, genomeLabel, genomeDiff, flatGenome } from './genome.mjs'
import { createRng } from './rng.mjs'
import { bootstrapCI, wilcoxonSignedRank } from './stats.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const OUT_DIR = join(HERE, 'out')

function parseArgs(argv) {
  const a = { reps: 8, nScale: 1, seed: 11, tag: 'ablation', outDir: OUT_DIR, validate: null }
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i]
    const v = argv[i + 1]
    if (k === '--reps') { a.reps = Number(v); i += 1 }
    else if (k === '--nscale') { a.nScale = Number(v); i += 1 }
    else if (k === '--seed') { a.seed = Number(v); i += 1 }
    else if (k === '--tag') { a.tag = v; i += 1 }
    else if (k === '--out') { a.outDir = v; i += 1 }
    else if (k === '--validate') { a.validate = v; i += 1 }
  }
  return a
}

function resolvePath(p) {
  return isAbsolute(p) ? p : join(HERE, p)
}

/**
 * 单基因机制探针清单：每条 = 一个基因的一组等位基因值。
 * 只列「有明确机制假设」的值，不做无意义的全组合——那是搜索阶段做的事。
 */
const PROBES = [
  /* 静态资源读盘策略：validate 每次 stat 校验 vs ttl 窗口内不校验 vs 完全不缓存 */
  { patch: { staticCacheMode: 'ttl' }, note: '静态资源 TTL 校验（默认 1s 窗口内不 stat）' },
  { patch: { staticCacheMode: 'off' }, note: '静态资源完全不缓存' },
  { patch: { staticCacheMode: 'ttl', staticCacheTTLms: 100 }, note: 'TTL 收紧到 100ms' },
  { patch: { staticCacheMode: 'ttl', staticCacheTTLms: 60000 }, note: 'TTL 放宽到 60s' },
  { patch: { staticCacheMaxBytes: 1024 * 1024 }, note: '静态缓存容量降到 1MB' },
  { patch: { staticCacheMaxBytes: 256 * 1024 * 1024 }, note: '静态缓存容量升到 256MB' },
  { patch: { staticCacheMaxEntries: 0 }, note: '静态缓存条目上限 0（等于关闭）' },
  { patch: { staticCacheMaxEntries: 4096 }, note: '静态缓存条目上限 4096' },

  /* 资产读校验：stat-cache（默认）vs hash-always */
  { patch: { verify: 'hash-always' }, note: '读时永远重算 sha256（放弃 stat 校验缓存）' },
  { patch: { metaCache: 'mtime' }, note: '元数据按 mtime 缓存（省 readFile+JSON.parse）' },
  { patch: { dedupeMeta: 'rewrite' }, note: '重复 put 总是重写 meta' },
  { patch: { fsync: 'data' }, note: '落盘后 fsync 数据（耐久性换速度）' },
  { patch: { verifiedCacheMax: 0 }, note: '校验缓存关闭' },
  { patch: { verifiedCacheMax: 65536 }, note: '校验缓存容量 65536' },

  /* 投递方式：1MB 对象用整块 buffer 还是流式分片 */
  { patch: { delivery: 'buffer' }, note: '所有对象整块 buffer 投递' },
  { patch: { delivery: 'stream' }, note: '所有对象流式投递' },
  { patch: { deliveryBufferMaxBytes: 0 }, note: '投递阈值 0 = 一律流式' },
  { patch: { deliveryBufferMaxBytes: 4 * 1024 * 1024 }, note: '投递阈值 4MB（1MB 对象仍整块）' },
  { patch: { deliveryBufferMaxBytes: 16 * 1024 * 1024 }, note: '投递阈值 16MB（5MB 也整块）' },

  /* dispatch 热路径 */
  { patch: { originCacheMax: 0 }, note: 'origin 判定不缓存' },
  { patch: { originCacheMax: 4096 }, note: 'origin 缓存 4096' },
  { patch: { urlParseReuse: false }, note: '不复用已解析 URL' },

  /* 不安全等位基因：只测代价，不进生产 */
  { patch: { verify: 'trust' }, note: '【不安全】信任磁盘内容，不校验 sha256', unsafe: true },
  { patch: { writeMode: 'direct' }, note: '【不安全】直接写目标文件，不用 tmp+rename', unsafe: true },
]

async function main() {
  const args = parseArgs(process.argv.slice(2))
  mkdirSync(args.outDir, { recursive: true })

  /* 若给了 validate 结果，就在「胜出方案」上做回撤分析：把它的每个改动单独退回默认值 */
  let base = DEFAULT_GENOME
  let baseTag = 'default'
  let reversion = []
  if (args.validate) {
    const vp = resolvePath(args.validate)
    if (!existsSync(vp)) throw new Error(`找不到验证结果：${vp}`)
    const v = JSON.parse(readFileSync(vp, 'utf8'))
    const best = (v.results || [])
      .filter((r) => !r.isBaseline && typeof r.verdict === 'string' && r.verdict.startsWith('faster'))
      .sort((a, b) => b.perf - a.perf)[0]
    if (best) {
      base = normalizeGenome(best.genome)
      baseTag = `winner(${best.label})`
      const diff = genomeDiff(base)
      for (const key of Object.keys(diff || {})) {
        reversion.push({
          patch: { [key]: DEFAULT_GENOME[key] },
          note: `回撤 ${key}: ${JSON.stringify(diff[key])} → 默认`,
          kind: 'reversion',
          gene: key,
        })
      }
      console.info(`[ablation] 基准 = 验证胜出方案：${baseTag}`)
      console.info(`[ablation] 回撤分析 ${reversion.length} 个基因`)
    } else {
      console.info('[ablation] 验证结果里没有显著更快的方案，基准退回默认方案')
    }
  }

  const candidates = [{ genome: base, label: `${baseTag}（基准）`, kind: 'base', gene: null, note: '基准方案' }]
  for (const p of PROBES) {
    candidates.push({
      /* allowUnsafe 必开：normalizeGenome 默认只吸附到 safeChoices，会把 `verify:'trust'`
       * 悄悄改回 stat-cache、把 `writeMode:'direct'` 改回 atomic —— 第一版就是这样，
       * 于是「不安全等位基因的代价」那两行其实在拿默认方案和默认方案比（×1.002）。
       * 不安全等位基因不参加搜索，但消融实验必须真的把它们打开。 */
      genome: normalizeGenome({ ...DEFAULT_GENOME, ...p.patch }, { allowUnsafe: true }),
      label: Object.entries(p.patch).map(([k, v]) => `${k}=${v}`).join(','),
      kind: p.unsafe ? 'unsafe' : 'probe',
      gene: Object.keys(p.patch)[0],
      note: p.note,
    })
  }
  for (const r of reversion) {
    candidates.push({
      genome: normalizeGenome({ ...base, ...r.patch }),
      label: `revert:${r.gene}`,
      kind: 'reversion',
      gene: r.gene,
      note: r.note,
    })
  }
  /* 去重：不同补丁可能归一化到同一基因型 */
  const seen = new Set()
  const unique = []
  for (const c of candidates) {
    const sig = genomeSignature(c.genome)
    if (seen.has(sig)) continue
    seen.add(sig)
    unique.push(c)
  }

  console.info(`[ablation] 方案 ${unique.length} 个（${unique.filter((c) => c.kind === 'probe').length} 机制探针 + ${unique.filter((c) => c.kind === 'unsafe').length} 不安全等位基因 + ${unique.filter((c) => c.kind === 'reversion').length} 回撤）`)
  console.info(`[ablation] 每个 ${args.reps} 对相邻配对，nScale ${args.nScale}，总评估 ≈ ${unique.length * args.reps * 2}`)

  const rng = createRng(args.seed * 17 + 3)
  const startedAt = Date.now()
  const { summaries, evaluations, wallMs, drift } = await evaluateCandidates(unique.map((c) => c.genome), {
    reps: args.reps,
    nScale: args.nScale,
    seed: args.seed,
    label: 'ablation',
  })

  const rows = unique.map((c, i) => {
    const s = summaries[i]
    const logs = s.perPairPerf.map((v) => Math.log(v))
    const ci = bootstrapCI(logs, { stat: 'mean', iterations: 4000, rng })
    const wil = wilcoxonSignedRank(logs, { rng })
    return {
      label: c.label,
      kind: c.kind,
      gene: c.gene,
      note: c.note,
      genome: flatGenome(c.genome),
      diff: genomeDiff(c.genome),
      perf: s.perf,
      ci95: { lo: +Math.exp(ci.lo).toFixed(4), hi: +Math.exp(ci.hi).toFixed(4) },
      pValue: +wil.pValue.toFixed(5),
      pairs: s.pairs,
      seLogPct: s.seLogPct,
      winRate: +(s.perPairPerf.filter((v) => v > 1).length / Math.max(1, s.perPairPerf.length)).toFixed(3),
      groups: s.groups,
      ops: s.ops,
      tail: s.tail,
      memMB: s.memMB,
      feasible: s.feasible,
      violations: s.violations,
      integrity: s.integrity,
      delivery: s.delivery,
    }
  })

  const out = {
    version: 1,
    kind: 'ablation',
    generatedAt: new Date().toISOString(),
    args,
    base: { tag: baseTag, genome: flatGenome(base), diff: genomeDiff(base) },
    wallMs: Date.now() - startedAt,
    evaluations,
    referenceDrift: drift,
    rows,
  }
  const file = join(args.outDir, `${args.tag}.json`)
  writeFileSync(file, JSON.stringify(out, null, 2), 'utf8')

  console.info('')
  console.info('================ 消融结果（相对默认方案的配对速度比） ================')
  const order = { base: 0, reversion: 1, probe: 2, unsafe: 3 }
  for (const r of rows.slice().sort((a, b) => (order[a.kind] - order[b.kind]) || (b.perf - a.perf))) {
    const tag = r.kind === 'unsafe' ? '⚠不安全' : r.kind === 'reversion' ? '回撤' : r.kind === 'base' ? '基准 ' : '探针 '
    console.info(`${tag} ${r.label.slice(0, 44).padEnd(44)} ×${r.perf.toFixed(3)} [${r.ci95.lo.toFixed(3)},${r.ci95.hi.toFixed(3)}] p=${String(r.pValue).padEnd(7)} ${r.note}`)
  }
  console.info('')
  console.info(`已写入 ${file}`)
}

main().catch((e) => {
  console.error('[ablation] 崩溃:', e)
  process.exitCode = 1
})