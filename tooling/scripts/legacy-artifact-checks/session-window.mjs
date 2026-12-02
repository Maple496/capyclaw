/** 打印某会话某时间窗内的工具调用 + 结果文本（查因果用）。 */
import { readFileSync } from 'node:fs'

const file = process.argv[2]
const from = Number(process.argv[3])  // epoch ms
const to = Number(process.argv[4])
const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
const fmt = (ms) => new Date(Number(ms)).toLocaleTimeString('zh-CN', { hour12: false })
const results = new Map()
for (const line of lines) {
  let rec
  try { rec = JSON.parse(line) } catch { continue }
  if (rec.type === 'tool/result' && rec.data && rec.data.toolCallId) {
    results.set(rec.data.toolCallId, String(rec.data.text || rec.data.output || JSON.stringify(rec.data)).slice(0, 1500))
  }
}
for (const line of lines) {
  let rec
  try { rec = JSON.parse(line) } catch { continue }
  if (rec.type !== 'tool/call') continue
  if (Number(rec.time) < from || Number(rec.time) > to) continue
  let args = {}
  try { args = JSON.parse(rec.data.arguments || '{}') } catch { /* ignore */ }
  const cmd = args.command || args.file_path || ''
  console.log(`\n### ${fmt(rec.time)} ${rec.data.name} ${String(cmd).replace(/\s+/g, ' ').slice(0, 150)}`)
  const res = results.get(rec.data.callId)
  if (res) console.log(res.split('\n').slice(0, 14).join('\n'))
}
