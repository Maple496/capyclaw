/**
 * 噪声探针：直接测量「评估设计」本身的噪声底，而不是猜。
 *
 * 做法：拿一个**对实现完全无影响**的基因组（no-op：只把 deliveryBufferMaxBytes 从
 * 1MB 改成 4MB —— 1MB 对象在两边都是 full-buffer、5MB 对象在两边都是 stream，
 * 所以真实速度比恰好是 1.000），与默认基因组做交替配对评估。
 * 观察估计值离 1.000 有多远 —— 那就是设计的噪声底。
 *
 * 对比三种排班：
 *   adjacent-1  ：相邻配对（cand, control 背靠背），nScale=1
 *   adjacent-05 ：相邻配对，nScale=0.5
 *   block-1     ：先跑完所有 cand 再跑所有 control（旧的 r-major 排班），nScale=1
 */

import { evaluateGenome } from './evaluator.mjs'
import { speedRatios, performanceScore, groupRatios } from './metrics.mjs'
import { defaultsGenome, normalizeGenome, genomeSignature } from './genome.mjs'

const REPS = 8
const NOOP = normalizeGenome({ ...defaultsGenome(), deliveryBufferMaxBytes: 4 * 1024 * 1024 })
const DEF = defaultsGenome()

console.info(`no-op 签名 ${genomeSignature(NOOP).slice(0, 60)}…`)
console.info(`default 签名 ${genomeSignature(DEF).slice(0, 60)}…\n`)

function fmt(x) {
  return (x >= 1 ? '+' : '') + ((x - 1) * 100).toFixed(2) + '%'
}

async function runAdjacent(nScale, label) {
  const pairs = []
  const startedAt = Date.now()
  for (let r = 0; r < REPS; r += 1) {
    /* 交替方向：奇偶轮交换顺序，抵消「第二个总是更慢/更快」的顺序效应 */
    const candFirst = r % 2 === 0
    let cand
    let ctl
    if (candFirst) {
      cand = await evaluateGenome(NOOP, { nScale, seed: 1000 + r })
      ctl = await evaluateGenome(DEF, { nScale, seed: 1000 + r })
    } else {
      ctl = await evaluateGenome(DEF, { nScale, seed: 1000 + r })
      cand = await evaluateGenome(NOOP, { nScale, seed: 1000 + r })
    }
    const perf = performanceScore(speedRatios(cand.result, ctl.result))
    pairs.push({ perf, candFirst })
    const acc = pairs.slice(0, 2).length === 2 ? pairs.slice(0, 2) : pairs
    console.info(`  ${label} 第 ${r + 1} 对：perf ×${perf.toFixed(4)}（累计 ${pairs.length} 对，min ×${Math.min(...pairs.map((p) => p.perf)).toFixed(4)}，前2对min ×${Math.min(...acc.map((p) => p.perf)).toFixed(4)}）`)
  }
  const perfs = pairs.map((p) => p.perf)
  const logs = perfs.map((p) => Math.log(p))
  const meanLog = logs.reduce((a, b) => a + b, 0) / logs.length
  const sd = Math.sqrt(logs.reduce((a, b) => a + (b - meanLog) ** 2, 0) / logs.length)
  const out = {
    label,
    nScale,
    reps: REPS,
    wallMs: Date.now() - startedAt,
    perPairPerf: perfs.map((p) => +p.toFixed(4)),
    meanEstimate: +Math.exp(meanLog).toFixed(4),
    minEstimate: +Math.min(...perfs).toFixed(4),
    medianEstimate: +perfs.slice().sort((a, b) => a - b)[Math.floor(perfs.length / 2)].toFixed(4),
    logSdPct: +(sd * 100).toFixed(2),
    orderEffect: +(pairs.filter((p) => p.candFirst).reduce((a, p) => a + p.perf, 0) / pairs.filter((p) => p.candFirst).length
      / (pairs.filter((p) => !p.candFirst).reduce((a, p) => a + p.perf, 0) / pairs.filter((p) => !p.candFirst).length)).toFixed(4),
  }
  console.info(`  → ${label}：均值 ×${out.meanEstimate.toFixed(4)}（偏差 ${fmt(out.meanEstimate)}）、min ×${out.minEstimate.toFixed(4)}、中位 ×${out.medianEstimate.toFixed(4)}、单对 log-sd ${out.logSdPct}%、顺序效应 ×${out.orderEffect.toFixed(4)}、耗时 ${(out.wallMs / 1000).toFixed(1)}s\n`)
  return out
}

async function runBlock(nScale, label) {
  /* 旧排班：所有 cand 跑完再跑所有 control —— 用来证明「时间上分开」有多坏 */
  const startedAt = Date.now()
  const cands = []
  const ctls = []
  for (let r = 0; r < REPS; r += 1) cands.push(await evaluateGenome(NOOP, { nScale, seed: 2000 + r }))
  for (let r = 0; r < REPS; r += 1) ctls.push(await evaluateGenome(DEF, { nScale, seed: 2000 + r }))
  const perfs = cands.map((c, i) => performanceScore(speedRatios(c.result, ctls[i].result)))
  const logs = perfs.map((p) => Math.log(p))
  const meanLog = logs.reduce((a, b) => a + b, 0) / logs.length
  const sd = Math.sqrt(logs.reduce((a, b) => a + (b - meanLog) ** 2, 0) / logs.length)
  const out = {
    label, nScale, reps: REPS, wallMs: Date.now() - startedAt,
    perPairPerf: perfs.map((p) => +p.toFixed(4)),
    meanEstimate: +Math.exp(meanLog).toFixed(4),
    minEstimate: +Math.min(...perfs).toFixed(4),
    logSdPct: +(sd * 100).toFixed(2),
  }
  console.info(`  → ${label}：均值 ×${out.meanEstimate.toFixed(4)}（偏差 ${fmt(out.meanEstimate)}）、min ×${out.minEstimate.toFixed(4)}、单对 log-sd ${out.logSdPct}%、耗时 ${(out.wallMs / 1000).toFixed(1)}s\n`)
  return out
}

const results = []
results.push(await runAdjacent(1, 'adjacent-nScale1'))
results.push(await runAdjacent(0.5, 'adjacent-nScale0.5'))
results.push(await runBlock(1, 'block-nScale1'))

console.info('================ 结论（真值应为 ×1.0000） ================')
for (const r of results) {
  console.info(`${r.label.padEnd(18)} 均值 ×${r.meanEstimate.toFixed(4)}  单对离散 ${String(r.logSdPct).padStart(5)}%  ${(r.wallMs / 1000).toFixed(1)}s`)
}

const { writeFileSync, mkdirSync } = await import('node:fs')
mkdirSync(new URL('./out/', import.meta.url), { recursive: true })
writeFileSync(new URL('./out/probe-noise.json', import.meta.url), JSON.stringify({ generatedAt: new Date().toISOString(), reps: REPS, results }, null, 2), 'utf8')