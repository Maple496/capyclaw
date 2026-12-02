/**
 * CPU profile 汇总：node --cpu-prof 产出的 .cpuprofile → 按自耗时（self time）排序的函数表。
 * 用法：node bench/cpu-summary.mjs <file.cpuprofile> [topN]
 * 只读分析，不改任何运行时代码。
 */
import fs from 'node:fs'

const file = process.argv[2]
const topN = Number(process.argv[3] || 25)
if (!file) { console.error('用法: node cpu-summary.mjs <file.cpuprofile> [topN]'); process.exit(1) }
const prof = JSON.parse(fs.readFileSync(file, 'utf8'))
const intervalUs = prof.endTime - prof.startTime > 0
  ? (prof.endTime - prof.startTime) / Math.max(1, prof.samples?.length || 1)
  : 1000
const byId = new Map(prof.nodes.map((n) => [n.id, n]))
const self = new Map()
for (const n of prof.nodes) {
  if (!n.hitCount) continue
  const f = n.callFrame
  const key = `${f.functionName || '(anonymous)'} @ ${(f.url || '').replace(/^file:\/\/\//, '')}:${f.lineNumber + 1}`
  self.set(key, (self.get(key) || 0) + n.hitCount)
}
const totalHits = [...self.values()].reduce((a, b) => a + b, 0)
const rows = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, topN)
console.log(`profile: ${file}  samples≈${totalHits}  interval≈${intervalUs.toFixed(1)}µs`)
for (const [key, hits] of rows) {
  const ms = (hits * intervalUs) / 1000
  console.log(`${ms.toFixed(1).padStart(9)} ms  ${((hits / totalHits) * 100).toFixed(1).padStart(5)}%  ${key}`)
}
