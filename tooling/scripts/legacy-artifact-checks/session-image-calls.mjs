/** 把某个会话里的「图片相关」调用与结果按时间打印出来。 */
import { readFileSync } from 'node:fs'

const file = process.argv[2]
const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
const fmt = (ms) => new Date(Number(ms)).toLocaleTimeString('zh-CN', { hour12: false })
const results = new Map()
for (const line of lines) {
  let rec
  try { rec = JSON.parse(line) } catch { continue }
  if (rec.type === 'tool/result' && rec.data?.toolCallId) {
    const text = (rec.data.message?.content || []).map((c) => c.text || '').join('\n')
      || String(rec.data.text || rec.data.output || JSON.stringify(rec.data))
    results.set(rec.data.toolCallId, text)
  }
}
const IMG_RE = /ppt_image|ppt_images|\.png|\.jpg|\.jpeg|\.webp|\.gif|attachment:|@media\/|!\[|插图|配图|图片/
for (const line of lines) {
  let rec
  try { rec = JSON.parse(line) } catch { continue }
  if (rec.type === 'tool/call') {
    const name = rec.data?.name
    const raw = String(rec.data?.arguments || '')
    if (!IMG_RE.test(raw) && !/^ppt_(image|images)$/.test(name)) continue
    let args = {}
    try { args = JSON.parse(raw) } catch { /* ignore */ }
    const brief = name === 'ppt_image'
      ? JSON.stringify({ attachment_id: args.attachment_id, path: args.path, src: args.src, slide: args.slide })
      : name === 'ppt_write' || name === 'ppt_edit'
        ? `src/ops 含图片: ${(raw.match(/!\[[^\]]*\]\(([^)]+)\)/g) || []).join(' ').slice(0, 200)}`
        : raw.replace(/\s+/g, ' ').slice(0, 200)
    console.log(`\n### ${fmt(rec.time)} ${name}  ${brief}`)
    const res = results.get(rec.data.callId)
    if (res) console.log('   →', res.replace(/\s+/g, ' ').slice(0, 400))
  }
  if (rec.type === 'user/message') {
    const text = (rec.data?.message?.content || rec.data?.content || []).map?.((c) => c.text || '').join(' ') || ''
    if (text) console.log(`\n[USER ${fmt(rec.time)}] ${text.replace(/\s+/g, ' ').slice(0, 300)}`)
  }
}
