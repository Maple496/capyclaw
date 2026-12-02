/** 统计两份会话日志里的 ppt_* 写/读调用次数（避免 PowerShell 引号坑）。 */
import { readFileSync } from 'node:fs'

const files = { bdb: process.argv[2], mine: process.argv[3] }
const names = ['ppt_write', 'ppt_edit', 'ppt_deck', 'ppt_page', 'ppt_recolor', 'ppt_apply', 'ppt_import_pptx', 'ppt_export_pptx', 'ppt_screenshot', 'ppt_inspect', 'ppt_outline', 'ppt_audit', 'ppt_check']

for (const [label, file] of Object.entries(files)) {
  if (!file) continue
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
  const counts = {}
  for (const line of lines) {
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    if (rec.type !== 'tool/call') continue
    const n = rec.data.name
    if (names.includes(n)) counts[n] = (counts[n] || 0) + 1
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  console.log(`\n${label}: ppt_* 调用 ${total} 次`)
  for (const n of names) if (counts[n]) console.log(`  ${n.padEnd(16)} ${counts[n]}`)
}
