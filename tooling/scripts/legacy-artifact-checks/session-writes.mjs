/**
 * 两个会话的「改外部状态」行为对比：谁在什么时候写了什么。
 *
 * 用法：node artifacts/session-writes.mjs <jsonl> [--all]
 *   只列出会改外部状态的调用（写文件 / 跑构建 / 装插件 / 写 PPT 数据 / 存盘）。
 */
import { readFileSync } from 'node:fs'

const file = process.argv[2]
const showAll = process.argv.includes('--all')
const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)

const MS_TO_LOCAL = (ms) => {
  const d = new Date(Number(ms))
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

const parseArgs = (raw) => {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  try { return JSON.parse(raw) } catch { return { _raw: String(raw).slice(0, 200) } }
}

const rows = []
const changes = []
for (const line of lines) {
  let rec
  try { rec = JSON.parse(line) } catch { continue }
  if (rec.type === 'tool/call') {
    rows.push({
      time: rec.time,
      name: rec.data.name,
      args: parseArgs(rec.data.arguments),
      callId: rec.data.callId,
      turn: rec.data.turn,
      step: rec.data.step,
    })
  } else if (rec.type === 'workspace/changes') {
    changes.push({ time: rec.time, data: rec.data })
  }
}

const SHELL = new Set(['pwsh', 'bash', 'shell', 'run_command', 'terminal'])
const FS_WRITE = new Set(['write', 'edit', 'str_replace', 'apply_patch', 'create_file', 'multi_edit'])
const PPT_WRITE = /^ppt_(write|edit|deck|page|recolor|style|text|fill|element|image|chart|table|formula|shape|line|slide|notes|apply|import_pptx|export_pptx|task)$/
const PPT_READ = /^ppt_(inspect|audit|get_deck|outline|check|capabilities|screenshot|images|history|present)$/

const brief = (row) => {
  const a = row.args || {}
  if (SHELL.has(row.name)) return String(a.command || a.cmd || '').replace(/\s+/g, ' ').slice(0, 190)
  if (FS_WRITE.has(row.name)) {
    const target = a.file_path || a.path || ''
    const size = String(a.content || a.new_string || a.old_string || '').length
    return `${target} (~${size} chars)`
  }
  if (row.name === 'plugin_manager') return `${a.action} ${a.target || ''}`
  if (row.name === 'ppt_write') {
    const src = String(a.src || '')
    return `完整稿件 ${src.length} 字 / ${(src.match(/^## /gm) || []).length} 页`
  }
  if (row.name === 'ppt_edit') return `块操作 ${(a.ops || []).length} 条 ${JSON.stringify((a.ops || []).map((o) => o.id || o.title || o.op).slice(0, 6))}`
  if (row.name === 'ppt_export_pptx') return `导出 → ${a.path || ''} ${a.file_name || ''}`
  if (row.name === 'ppt_screenshot') return `slide=${a.slide ?? '-'} engine=${a.engine || 'auto'}`
  if (row.name === 'ppt_inspect') return `slide=${a.slide ?? '-'}`
  return JSON.stringify(a).slice(0, 150)
}

/** 只有会改外部状态的调用值得列出来。 */
const isWrite = (row) => {
  const a = row.args || {}
  if (PPT_WRITE.test(row.name)) return !/^ppt_(task|history|present)$/.test(row.name)
  if (FS_WRITE.has(row.name)) {
    return /<workspace>|A[\\/]projects[\\/]ppt|suites[\\/]ppt|\.dsh-ppt-bridge|artifacts/.test(String(a.file_path || a.path || ''))
  }
  if (SHELL.has(row.name)) {
    const cmd = String(a.command || a.cmd || '')
    return /build-plugin|assemble-suite|plugin_manager|npm (run|i)|pnpm|node .*(build|assemble)|Remove-Item|rm -|Copy-Item|mv |git (add|commit|checkout|reset)|install/.test(cmd)
  }
  if (row.name === 'plugin_manager') return a.action !== 'list_plugins' && a.action !== 'list_bundles'
  return false
}

const writes = rows.filter(isWrite)
console.log(`# ${file.split('\\').pop()}`)
console.log(`工具调用 ${rows.length} 次；其中改外部状态 ${writes.length} 次；workspace/changes 记录 ${changes.length} 条`)
console.log(`时间范围 ${MS_TO_LOCAL(rows[0]?.time)} → ${MS_TO_LOCAL(rows[rows.length - 1]?.time)}`)
if (showAll) {
  for (const row of rows) console.log(`${MS_TO_LOCAL(row.time)}  ${row.name.padEnd(18)} ${brief(row)}`)
} else {
  for (const row of writes) console.log(`${MS_TO_LOCAL(row.time)}  ${row.name.padEnd(18)} ${brief(row)}`)
}

for (const change of changes) {
  console.log('\n--- workspace/changes ---')
  console.log(JSON.stringify(change.data).slice(0, 2000))
}
