/** 打印会话里的工具调用 + 完整结果文本（查图片失败原因）。 */
import { readFileSync } from 'node:fs'

const file = process.argv[2]
const filter = process.argv[3] || ''
const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
const fmt = (ms) => new Date(Number(ms)).toLocaleTimeString('zh-CN', { hour12: false })

const results = new Map()
for (const line of lines) {
  let rec
  try { rec = JSON.parse(line) } catch { continue }
  if (rec.type !== 'tool/result') continue
  const d = rec.data
  const callId = d?.toolCallId || d?.message?.toolCallId || d?.source?.callId
  if (!callId) continue
  let text = ''
  if (typeof d.text === 'string') text = d.text
  else if (typeof d.output === 'string') text = d.output
  else if (d.message?.content) text = d.message.content.map((c) => c.text || (c.type === 'image' ? '[image]' : '')).join('\n')
  else text = JSON.stringify(d).slice(0, 800)
  results.set(callId, text)
}

for (const line of lines) {
  let rec
  try { rec = JSON.parse(line) } catch { continue }
  if (rec.type !== 'tool/call') continue
  const name = rec.data?.name || ''
  const raw = String(rec.data?.arguments || '')
  if (filter && !new RegExp(filter, 'i').test(name + ' ' + raw)) continue
  console.log(`\n===== ${fmt(rec.time)}  ${name}`)
  console.log('args:', raw.replace(/\s+/g, ' ').slice(0, 300))
  const res = results.get(rec.data.callId) || '(无结果)'
  console.log('result:', res.replace(/\s+/g, ' ').slice(0, 900))
}
