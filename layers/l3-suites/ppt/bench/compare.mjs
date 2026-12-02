// 从 metrics_before.json / metrics_after.json 生成 before/after 对比（真实数字，不估算）。
// 用法：node bench/compare.mjs  → 打印 markdown 表 + 字节表。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const load = (n) => JSON.parse(fs.readFileSync(path.join(DIR, n), 'utf8'))
const b = load('metrics_before.json')
const a = load('metrics_after.json')
const B = b.metrics || b
const A = a.metrics || a
const pct = (x, y) => {
  if (!x) return 'n/a'
  const d = ((y - x) / x) * 100
  return (d >= 0 ? '+' : '') + d.toFixed(1) + '%'
}
const f = (v) => (v == null ? '—' : Number(v).toFixed(3))

const order = [
  'write_tool_10', 'edit_tool_10', 'route_get_ms_10', 'outline_tool_10',
  'write_tool_25', 'edit_tool_25', 'route_get_ms_25', 'outline_tool_25',
  'compile_core_10', 'edit_core_10', 'diff_10', 'samestyle_10', 'audit_10',
  'compile_core_25', 'edit_core_25', 'diff_25', 'samestyle_25', 'audit_25',
  'store_save_10', 'store_load_10', 'store_save_25', 'store_load_25',
  'watch_e2e_10', 'watch_notify_10', 'watch_e2e_25', 'watch_notify_25',
]
const keys = order.filter((k) => B[k] && A[k])

let out = '| 指标 | before 中位(ms) | after 中位(ms) | Δ中位 | before p95(ms) | after p95(ms) | Δp95 |\n'
out += '|---|---:|---:|---:|---:|---:|---:|\n'
for (const k of keys) {
  const x = B[k], y = A[k]
  out += `| ${k} | ${f(x.median)} | ${f(y.median)} | ${pct(x.median, y.median)} | ${f(x.p95)} | ${f(y.p95)} | ${pct(x.p95, y.p95)} |\n`
}
console.log(out)
console.log('### 投影字节数（outline_tool）')
console.log('| 指标 | before bytes | after bytes | Δ |')
console.log('|---|---:|---:|---:|')
for (const k of keys) {
  if (B[k].bytes != null && A[k].bytes != null) {
    console.log(`| ${k} | ${B[k].bytes} | ${A[k].bytes} | ${pct(B[k].bytes, A[k].bytes)} |`)
  }
}