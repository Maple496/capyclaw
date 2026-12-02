/**
 * 配对评估协议的契约测试（纯合成数据，不跑真实电池）。
 *
 * 这些不变量决定了「搜索结论能不能信」：
 *   - 相同方案比自身必须给出 1.000（否则整条流水线的零点就是错的）；
 *   - 聚合必须是「先算每对速度比、再取中位」，不是把样本合并后再比（两者在噪声下不同）；
 *   - 完整性违约必须判为不可行，无论速度多快；
 *   - 失败/超时的配对不能悄悄当成 0 或 1，必须计入 errorRate。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { summarizePaired, objectivesOf } from '../pairing.mjs'
import {
  performanceScore, groupRatios, checkFeasibility, tailPenalty,
  perRequestMemoryMB, speedRatios, median, OP_GROUPS,
} from '../metrics.mjs'

const OK_INTEGRITY = Object.freeze({
  roundtrip: 'ok',
  tamper: 'reject',
  tamperHttp: 'rejected-404',
  head: 'ok',
  concurrentDedupe: 'ok',
  reDedupeContentType: 'last-wins',
  immutable: 'ok',
  /* 作品库存储形态的不变量（payload 压缩若有基因改动就必须同时满足这四条） */
  wsRoundtrip: 'ok',
  wsShaStable: 'ok',
  wsLegacyPlainRead: 'ok',
  wsJournalSearch: 'ok',
})

const DELIVERY = Object.freeze({
  object5MB: { path: 'stream', shape: 'stream', perRequestMB: 5, maxChunkKB: 64 },
  object1MB: { path: 'buffer', shape: 'full-buffer', perRequestMB: 1, maxChunkKB: null },
})

/** 构造一个最小可用的电池结果（只有被断言到的操作有统计量）。 */
function batteryResult({ medians = {}, p95Factor = 2, integrity = OK_INTEGRITY, opErrors = 0, delivery = DELIVERY } = {}) {
  const stats = {}
  for (const [op, m] of Object.entries(medians)) stats[op] = { n: 20, median: m, p90: m, p95: m * p95Factor, p99: m * p95Factor }
  return { stats, integrity, opErrors, errors: {}, delivery, durationMs: 100, samples: {}, rss: { growthMB: 1 } }
}

function pair(candMedians, ctlMedians, extra = {}) {
  return {
    r: 0,
    pos: 0,
    candFirst: true,
    cand: { ok: true, wallMs: 100, result: batteryResult({ medians: candMedians, ...extra }) },
    ctl: { ok: true, wallMs: 100, result: batteryResult({ medians: ctlMedians, ...extra }) },
  }
}

test('相同方案比自身 → 综合分恰为 1.000，且可行', () => {
  const m = { assetGet1mb: 1.0, assetGet5mb: 4.0, staticSmall: 0.4 }
  const s = summarizePaired([pair(m, m), pair(m, m)])
  assert.equal(s.perf, 1)
  assert.equal(s.feasible, true)
  assert.equal(s.pairs, 2)
  assert.equal(s.errorRate, 0)
})

test('单操作快 2 倍 → 该操作组的比值是 2', () => {
  const s = summarizePaired([pair({ assetGet1mb: 0.5 }, { assetGet1mb: 1.0 })])
  assert.equal(s.ops.assetGet1mb, 2)
  assert.equal(s.groups.assetRead, 2)
})

test('聚合是「先比值再中位」，不是「先合并样本再比」', () => {
  /* 两对：第一对持平，第二对快 3 倍 → 比值中位 = 2.0 */
  const pairs = [
    pair({ assetGet1mb: 1.0 }, { assetGet1mb: 1.0 }),
    pair({ assetGet1mb: 0.3333 }, { assetGet1mb: 1.0 }),
  ]
  const s = summarizePaired(pairs)
  assert.equal(s.pairs, 2)
  assert.ok(Math.abs(s.perf - 2) < 0.01, `期望 ≈2，实际 ${s.perf}`)
  /* 若实现成「合并样本取中位再比」，两对的候选样本中位是 0.6666 vs 1.0 → 1.5，会偏离 */
})

test('速度比为乘性量：快 25% 与慢 20% 的可比聚合', () => {
  /* 两组：一组 2 倍快、一组 2 倍慢 → 几何平均应回到 1 */
  const s = summarizePaired([pair({ assetGet1mb: 0.5, staticSmall: 0.8 }, { assetGet1mb: 1.0, staticSmall: 0.4 })])
  assert.equal(s.groups.assetRead, 2)
  assert.equal(s.groups.staticServe, 0.5)
  assert.ok(Math.abs(s.perf - 1) < 1e-9, `几何平均应回到 1，实际 ${s.perf}`)
})

test('完整性违约 → 不可行（速度再快也不行）', () => {
  const bad = { ...OK_INTEGRITY, tamper: 'served' }
  const s = summarizePaired([pair({ assetGet1mb: 0.1 }, { assetGet1mb: 1.0 }, { integrity: bad })])
  assert.equal(s.feasible, false)
  assert.ok(s.violations.some((v) => v.includes('integrity.tamper')))
})

test('操作错误计数 > 0 → 不可行', () => {
  const s = summarizePaired([pair({ assetGet1mb: 1.0 }, { assetGet1mb: 1.0 }, { opErrors: 3 })])
  assert.equal(s.feasible, false)
  assert.ok(s.violations.some((v) => v.includes('操作失败')))
})

test('失败的配对进入 errorRate，不计入速度比', () => {
  const good = pair({ assetGet1mb: 0.5 }, { assetGet1mb: 1.0 })
  const broken = { r: 1, pos: 1, candFirst: false, cand: { ok: false, error: { phase: 'timeout' } }, ctl: { ok: true, result: batteryResult({ medians: { assetGet1mb: 1.0 } }) } }
  const s = summarizePaired([good, broken])
  assert.equal(s.pairs, 1)
  assert.equal(s.errorRate, 0.5)
  assert.equal(s.ops.assetGet1mb, 2)
})

test('全部配对失败 → 明确标记 failed，不伪造 1.0', () => {
  const broken = { r: 0, pos: 0, candFirst: true, cand: { ok: false }, ctl: { ok: false } }
  const s = summarizePaired([broken])
  assert.equal(s.failed, true)
  assert.equal(s.perf, null)
  assert.equal(s.feasible, false)
  assert.deepEqual(objectivesOf(s), [9, 9, 9])
})

test('目标向量全部最小化，且 perf 极端时被夹紧', () => {
  const normal = summarizePaired([pair({ assetGet1mb: 0.5 }, { assetGet1mb: 1.0 })])
  const obj = objectivesOf(normal)
  assert.equal(obj.length, 3)
  assert.ok(obj[0] < 0, '更快 → f1 更小')
  /* 1000 倍速也被夹到 log(4)，不炸排序 */
  const extreme = objectivesOf({ failed: false, perf: 1000, tail: 1.5, memMB: 1 })
  assert.ok(Math.abs(extreme[0] + Math.log(4)) < 1e-9)
})

test('尾延迟惩罚：p95/p50 均匀时等于该系数', () => {
  const r = batteryResult({ medians: { assetGet1mb: 1, assetGet5mb: 4, staticSmall: 0.4 }, p95Factor: 3 })
  assert.equal(tailPenalty(r), 3)
  /* 微操作（< 2µs）不参与尾延迟统计，否则 dispatch 的噪声会主导 */
  const noisyMicro = batteryResult({ medians: { assetGet1mb: 1, dispatchPlain: 0.0005 }, p95Factor: 2 })
  assert.equal(tailPenalty(noisyMicro), 2)
})

test('每请求内存：整块投递 = 对象大小，流式 = 分片大小', () => {
  const buffered = batteryResult({ medians: {}, delivery: { object5MB: { shape: 'full-buffer', perRequestMB: 5, maxChunkKB: null } } })
  assert.equal(perRequestMemoryMB(buffered), 5)
  const streamed = batteryResult({ medians: {}, delivery: { object5MB: { shape: 'stream', perRequestMB: 5, maxChunkKB: 64 } } })
  assert.equal(perRequestMemoryMB(streamed), 0.063)
})

test('性能分按机制分组等权：多操作的组不压制少操作的组', () => {
  /* assetRead 有 3 个操作、staticServe 只有 2 个；两者都 2 倍快 → 综合仍 2 */
  const ratios = {}
  for (const op of OP_GROUPS.assetRead) ratios[op] = 2
  for (const op of OP_GROUPS.staticServe) ratios[op] = 2
  assert.equal(performanceScore(ratios), 2)
  const groups = groupRatios(ratios)
  assert.equal(groups.assetRead, 2)
  assert.equal(groups.staticServe, 2)
  assert.equal(groups.assetWrite, null)
})

test('checkFeasibility：last-wins 只是警告，不是违约', () => {
  const { feasible, violations, warnings } = checkFeasibility(batteryResult({ medians: {} }))
  assert.equal(feasible, true)
  assert.deepEqual(violations, [])
  assert.equal(warnings.length, 1)
})

test('median / speedRatios 对缺失操作返回 null 而不是 NaN', () => {
  const a = batteryResult({ medians: { assetGet1mb: 1 } })
  const b = batteryResult({ medians: { assetGet1mb: 2 } })
  const ratios = speedRatios(a, b)
  assert.equal(ratios.assetGet1mb, 2)
  assert.equal(ratios.staticSmall, null)
  assert.equal(median([]), null)
})