/**
 * 微基准：量化候选优化点的真实成本/余量（与 bench.mjs 同一 fixture 生成方式）。
 * 跑法：node bench/micro.mjs
 */
import { register } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
register('./resolve-hook.mjs', import.meta.url)

const { compileManuscript } = await import('../src/core/manuscript/compile.mjs')
const { expandMediaRefs, expandDeckMediaRefs, landImages } = await import('../src/mcp/tools/domains/manuscript-media.mjs')

/* fixture 与 bench.mjs 一致 */
const cover = (id) => `## 封面 {#${id} layout=cover}\ntitle: 智能办公平台年度汇报\nsubtitle: 2026 年度产品与运营数据\n`
const bullets = (id, i) => `## 要点 ${i} {#${id} layout=bullets}\ntitle: 关键结论 ${i}：效率与质量同步提升\n- 审批时长从 3 天缩短到 2 小时\n- 报表生成从 2 小时缩短到 5 分钟\n- 跨部门协同会议减少 ${30 + i}%\n- 员工满意度提升到 ${90 + (i % 8)}%\n`
const two = (id, i) => `## 对比 ${i} {#${id} layout=two}\ntitle: 优化前后对比（${i}）\n### 优化前\n- 审批 3 天\n- 报表 2 小时\n- 会议频繁\n### 优化后\n- 审批 2 小时\n- 报表 5 分钟\n- 异步协同\n`
const table = (id, i) => `## 区域表 ${i} {#${id} layout=table}\ntitle: 各区域目标达成（${i}）\n| 区域 | 目标 | 实际 | 达成率 |\n| --- | --- | --- | --- |\n| 华东 | 70 | ${68 + (i % 5)} | 97% |\n| 华南 | 66 | 64 | 97% |\n| 华北 | 58 | 57 | 98% |\n| 西部 | 49 | 48 | 98% |\n`
const stat = (id, i) => `## 指标 ${i} {#${id} layout=stat}\ntitle: 核心指标（${i}）\n| ${96 + (i % 4)}% | 客户满意度 |\n| ${40 + i} | 覆盖城市 |\n| ${120 + i * 3} | 企业客户（百家） |\n`
const chart = (id, i) => `## 图表 ${i} {#${id} layout=chart}\ntitle: 季度营收趋势（${i}）\n` + '```chart\n' + `type: column\nlabels: 华东,华南,华北,西部\nseries: ${70 + (i % 3)},66,58,49;62,${60 + (i % 4)},55,47\nlegends: 目标,实际\n` + '```\n'
const quote = (id) => `## 引言 {#${id} layout=quote}\n> 把复杂留给自己，把简单交给用户\n— 产品团队\n`
const end = (id) => `## 结束 {#${id} layout=end}\ntitle: 谢谢\nsubtitle: 让每一次协作都更快一步\n`
function buildSrc(n) {
  const kinds = n === 10
    ? [cover, bullets, two, table, stat, chart, bullets, two, quote, end]
    : [cover, ...Array.from({ length: 4 }, () => [bullets, two, table, stat, chart]).flat(), bullets, two, table, end]
  const body = kinds.map((fn, i) => fn(`p${i + 1}`, i + 1)).join('\n')
  return `---\ntitle: 运行时基准 ${n} 页\npreset: clean\n---\n${body}`
}
const SRC = { 10: buildSrc(10), 25: buildSrc(25) }

const now = () => Number(process.hrtime.bigint()) / 1e6
function med(fn, iters = 60, warmup = 5) {
  for (let i = 0; i < warmup; i++) fn(i)
  const s = []
  for (let i = 0; i < iters; i++) { const t = now(); fn(i); s.push(now() - t) }
  s.sort((a, b) => a - b)
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]
  return { median: Math.round(q(0.5) * 1000) / 1000, p95: Math.round(q(0.95) * 1000) / 1000 }
}
const show = (name, r) => console.log(`${name.padEnd(34)} med=${String(r.median).padStart(8)}ms p95=${String(r.p95).padStart(8)}ms`)
async function medAsync(fn, iters = 60, warmup = 5) {
  for (let i = 0; i < warmup; i++) await fn(i)
  const s = []
  for (let i = 0; i < iters; i++) { const t = now(); await fn(i); s.push(now() - t) }
  s.sort((a, b) => a - b)
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]
  return { median: Math.round(q(0.5) * 1000) / 1000, p95: Math.round(q(0.95) * 1000) / 1000 }
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-micro-'))
const compiled = { 10: compileManuscript(SRC[10]), 25: compileManuscript(SRC[25]) }
for (const n of [10, 25]) {
  const deck = compiled[n].deck
  const state = { src: SRC[n], media: {}, updatedAt: Date.now() }
  const pretty = JSON.stringify(state, null, 2)
  const compact = JSON.stringify(state)
  const file = path.join(home, `ms-${n}.json`)
  const tmp = file + '.tmp'
  console.log(`\n== ${n} 页（src ${Buffer.byteLength(SRC[n])}B，deck ${Buffer.byteLength(JSON.stringify(deck))}B，state pretty ${pretty.length}B / compact ${compact.length}B）==`)
  show(`compile`, med(() => compileManuscript(SRC[n])))
  show(`structuredClone(deck)`, med(() => structuredClone(deck)))
  show(`expandDeckMediaRefs(clone+expand)`, med(() => expandDeckMediaRefs(deck, '/x/media')))
  show(`expandMediaRefs(in-place)`, med(() => expandMediaRefs(structuredClone(deck), '/x/media')))
  show(`landImages(no images, regex+join)`, await medAsync(() => landImages(SRC[n], {}, [])))
  show(`state stringify pretty`, med(() => JSON.stringify(state, null, 2)))
  show(`state stringify compact`, med(() => JSON.stringify(state)))
  show(`writeFileSync pretty`, med(() => fs.writeFileSync(file, pretty)))
  show(`writeFileSync compact`, med(() => fs.writeFileSync(file, compact)))
  show(`write tmp+rename compact`, med(() => { fs.writeFileSync(tmp, compact); fs.renameSync(tmp, file) }))
  fs.writeFileSync(file, pretty)
  show(`loadState read+parse`, med(() => JSON.parse(fs.readFileSync(file, 'utf8'))))
  show(`statSync only`, med(() => fs.statSync(file)))
  show(`readFileSync only`, med(() => fs.readFileSync(file, 'utf8')))
}
fs.rmSync(home, { recursive: true, force: true })