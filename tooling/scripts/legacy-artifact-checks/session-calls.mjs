/** 列出某会话里指定的工具调用及其时间（判断是否落在某个时间窗内）。 */
import { readFileSync } from 'node:fs'

const file = process.argv[2]
const want = new Set(process.argv.slice(3))
const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
const fmt = (ms) => {
  const d = new Date(Number(ms))
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
for (const line of lines) {
  let rec
  try { rec = JSON.parse(line) } catch { continue }
  if (rec.type !== 'tool/call') continue
  const name = rec.data.name
  if (want.size && !want.has(name)) continue
  let args = {}
  try { args = JSON.parse(rec.data.arguments || '{}') } catch { /* ignore */ }
  const extra = name === 'pwsh' ? String(args.command || '').replace(/\s+/g, ' ').slice(0, 120) : ''
  console.log(`${fmt(rec.time)}  ${name.padEnd(16)} ${extra}`)
}
