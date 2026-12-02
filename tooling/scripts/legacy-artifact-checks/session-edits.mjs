/** 从会话日志里抽出对指定文件的编辑内容（用于判断「谁覆盖了谁」）。 */
import { readFileSync } from 'node:fs'

const file = process.argv[2]
const targets = process.argv.slice(3).map((t) => t.replace(/\\/g, '/').toLowerCase())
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
  if (!/^(edit|write|str_replace|apply_patch)$/.test(name)) continue
  let args
  try { args = JSON.parse(rec.data.arguments || '{}') } catch { continue }
  const path = String(args.file_path || args.path || '')
  const norm = path.replace(/\\/g, '/').toLowerCase()
  if (targets.length && !targets.some((t) => norm.endsWith(t))) continue
  console.log(`\n### ${fmt(rec.time)}  ${name}  ${path}`)
  if (args.old_string != null) console.log('--- old ---\n' + String(args.old_string).slice(0, 700))
  if (args.new_string != null) console.log('+++ new +++\n' + String(args.new_string).slice(0, 900))
  if (args.content != null) console.log('--- content ---\n' + String(args.content).slice(0, 500))
}
