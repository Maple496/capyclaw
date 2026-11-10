/* 设计搜索：把「怎么设计这套接口」当成一个离散基因组合，用遗传算法找成本最低的方案。
 *
 * 为什么用 GA 而不是拍脑袋：这些选择互相牵制（读得多就少一次调用、回得多就不用确认、
 * 补丁小就快但可能丢视觉层）。单看任何一项都会得出相反结论，需要联合搜索。
 *
 * 成本模型只用一个可解释的量：一次任务里「模型要读写的 token 数 + 调用次数 × 每轮固定开销」。
 * 每轮固定开销取 300 token（一轮的思考 + 上下文重放），这是保守估计。
 *
 * 原料是 test/e2e/measure.mjs 的实测字节与毫秒，不重新跑服务。
 *
 * 跑法：node test/e2e/evolve.mjs
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const raw = JSON.parse(readFileSync(join(root, 'artifacts', 'tmp-e2e', 'measure.json'), 'utf8'))
const row = (id) => raw.rows.find((r) => r.id === id)

const B = (id, field = 'responseBytes') => row(id)?.[field] ?? 0
const REQ = (id) => row(id)?.requestBytes ?? 0

const CALL_TOKENS = 300     // 每轮调用的固定开销（思考 + 上下文）
const TURN_MS = 2500        // 每轮模型往返的真实耗时（经验值，只用于排序）
const BYTES_PER_TOKEN = 3   // 中文为主，1 token ≈ 3 字节

const GENES = {
  outline: ['src', 'preview', 'blocks'],   // 读稿给多少
  read: ['always', 'once', 'whenNeeded'],  // 什么时候读稿
  reply: ['verbose', 'compact', 'terse'],  // 写回什么
  addr: ['idOnly', 'idOrTitle'],           // 寻址能力
  patch: ['load', 'diff'],                 // 写盘方式
  audit: [true, false],                    // 回执带不带审计结论
}

/* 实测原语（缺的用同族数字衬托，宁可保守）。 */
const P = {
  outlineSrc: B('new.outline'),
  outlineBlocks: 2060,
  outlinePreview: 2633,
  getDeck: B('old.getDeck'),
  writeReq: REQ('new.write9'),
  writeResp: { verbose: B('new.write9', 'responseBytes') * 4.9, compact: B('new.write9'), terse: 60 },
  editResp: { verbose: 577, compact: B('new.edit'), terse: 60 },
  editReq: REQ('new.edit'),
  removeReq: REQ('new.remove'),
  oldTextResp: B('old.text'),
  oldTextReq: REQ('old.text'),
  oldDeckResp: B('old.deck9'),
  oldRemoveResp: B('old.remove'),
  driftResp: B('new.drift'),
}

const bytesOf = (g) => ({
  outline: g.outline === 'src' ? P.outlineSrc : g.outline === 'preview' ? P.outlinePreview : P.outlineBlocks,
  reply: P.editResp[g.reply],
  writeReply: P.writeResp[g.reply],
})

/* 每个任务的调用序列。这里编码的是「一个称职的 agent 在这个设计下必须走几步」。 */
const TASKS = [
  { id: 'create9', label: '建一份 9 页 deck', weight: 1 },
  { id: 'edit1', label: '改一条要点（用户点名第 3 页）', weight: 4 },
  { id: 'remove1', label: '删一页', weight: 2 },
  { id: 'multi3', label: '一次改三处', weight: 2 },
  { id: 'drift', label: '稿件与 deck 分叉后恢复', weight: 1 },
]

function cost(g) {
  const b = bytesOf(g)
  let calls = 0
  let read = 0
  let write = 0
  let serverMs = 0
  const per = {}

  // 建 deck：一次写，不需要先读（新 deck 没有现状可读）
  calls += 1; write += P.writeReq; read += b.writeReply; serverMs += 4.2
  per.create9 = { calls: 1, read: b.writeReply, write: P.writeReq }

  // 改一条：能不能不读直接改，取决于寻址与读稿策略
  {
    let c = 1
    let r = 0
    const needRead = g.read === 'always' || (g.addr === 'idOnly')
    if (needRead) { c += 1; r += b.outline }
    calls += c; read += r + b.reply; write += P.editReq; serverMs += 5.4 * c
    per.edit1 = { calls: c, read: r + b.reply, write: P.editReq }
  }

  // 删一页：只有 id 寻址才行；只有 id 就必须先读
  {
    let c = 1
    let r = 0
    if (g.addr === 'idOnly') { c += 1; r += g.read === 'always' ? b.outline : P.getDeck }
    calls += c; read += r + b.reply; write += P.removeReq; serverMs += 6.5 * c
    per.remove1 = { calls: c, read: r + b.reply, write: P.removeReq }
  }

  // 三处：一次提交
  {
    const c = 1
    calls += c; read += b.reply; write += REQ('new.multi3'); serverMs += 5.5
    per.multi3 = { calls: 1, read: b.reply, write: REQ('new.multi3') }
  }

  // 分叉恢复：被拒 → 读稿看漂移 → force
  {
    let c = 2
    let r = P.driftResp
    if (g.read === 'always') { c += 1; r += b.outline }
    calls += c; read += r + P.writeReq; write += P.writeReq; serverMs += 3
    per.drift = { calls: c, read: r, write: P.writeReq }
  }

  const tokens = (read + write) / BYTES_PER_TOKEN + calls * CALL_TOKENS
  const latency = serverMs + calls * TURN_MS
  return { tokens, latency, calls, bytes: read + write, per }
}

function weighted(g) {
  let tokens = 0
  let latency = 0
  let calls = 0
  for (const t of TASKS) {
    const c = costForTask(g, t.id)
    tokens += c.tokens * t.weight
    latency += c.latency * t.weight
    calls += c.calls * t.weight
  }
  return { tokens, latency, calls }
}
function costForTask(g, taskId) {
  const c = cost(g)
  const p = c.per[taskId]
  const tokens = (p.read + p.write) / BYTES_PER_TOKEN + p.calls * CALL_TOKENS
  return { tokens, latency: p.calls * TURN_MS + 5, calls: p.calls }
}

/* —— 遗传算法 —— */
const geneKeys = Object.keys(GENES)
const randomGene = (k) => GENES[k][Math.floor(Math.random() * GENES[k].length)]
const randomGenome = () => Object.fromEntries(geneKeys.map((k) => [k, randomGene(k)]))
const key = (g) => geneKeys.map((k) => `${k}=${g[k]}`).join('|')

/** 安全性约束：这些组合会让模型失去判断依据，直接判死。 */
const safe = (g) => g.reply !== 'terse' || g.audit === true

function fitness(g) {
  if (!safe(g)) return Infinity
  return weighted(g).tokens
}

function tournament(pop, k = 3) {
  let best = null
  for (let i = 0; i < k; i++) {
    const c = pop[Math.floor(Math.random() * pop.length)]
    if (!best || fitness(c) < fitness(best)) best = c
  }
  return best
}
function crossover(a, b) {
  const child = {}
  for (const k of geneKeys) child[k] = Math.random() < 0.5 ? a[k] : b[k]
  return child
}
function mutate(g, rate = 0.25) {
  const out = { ...g }
  for (const k of geneKeys) if (Math.random() < rate) out[k] = randomGene(k)
  return out
}

const POP = 36
const GENS = 24
let pop = Array.from({ length: POP }, randomGenome)
const history = []
for (let gen = 0; gen < GENS; gen++) {
  pop.sort((a, b) => fitness(a) - fitness(b))
  const best = pop[0]
  const uniq = new Map()
  for (const g of pop) uniq.set(key(g), g)
  history.push({ gen, best: fitness(best), diversity: uniq.size, genome: best })
  const next = pop.slice(0, 4) // 精英
  while (next.length < POP) {
    const child = mutate(crossover(tournament(pop), tournament(pop)), 0.22)
    next.push(child)
  }
  pop = next
}
pop.sort((a, b) => fitness(a) - fitness(b))

const CURRENT = { outline: 'src', read: 'once', reply: 'compact', addr: 'idOrTitle', patch: 'diff', audit: true }
const OLD = { outline: 'src', read: 'once', reply: 'terse', addr: 'idOnly', patch: 'load', audit: false }

const fmt = (v) => Math.round(v).toLocaleString('en-US')
const show = (label, g) => {
  const w = weighted(g)
  console.log(`\n${label}`)
  console.log('  ' + key(g))
  console.log(`  加权 token ${fmt(w.tokens)} · 加权调用 ${w.calls} 次 · 加权耗时 ${Math.round(w.latency / 1000)}s`)
  for (const t of TASKS) {
    const c = costForTask(g, t.id)
    console.log(`    ${t.id.padEnd(8)} w=${t.weight}  ${String(c.calls).padStart(2)} 次  ${fmt(c.tokens).padStart(7)} tok`)
  }
}

console.log('='.repeat(72))
console.log('设计搜索：36 个体 × 24 代；成本 = (读+写字节)/3 + 调用×300 token')
console.log('='.repeat(72))
show('当前实现（compact + 序号寻址 + 补丁写）', CURRENT)
show('统一方案之前（元素级工具）', OLD)
console.log('\n进化曲线（每代最优 token）:', history.map((h) => fmt(h.best)).join(' → '))

console.log('\n前 5 名设计：')
const seen = new Set()
const top = []
for (const g of pop) {
  const k = key(g)
  if (seen.has(k)) continue
  seen.add(k)
  top.push(g)
  if (top.length >= 5) break
}
top.forEach((g, i) => show(`#${i + 1}`, g))

const best = top[0]
const cur = weighted(CURRENT)
const bw = weighted(best)
console.log('\n结论：最佳设计相对当前实现 ' +
  `${bw.tokens < cur.tokens ? '再省 ' + Math.round((1 - bw.tokens / cur.tokens) * 100) + '%' : '没有更好'}，` +
  `相对旧路径 ${Math.round((1 - bw.tokens / weighted(OLD).tokens) * 100)}%`)
