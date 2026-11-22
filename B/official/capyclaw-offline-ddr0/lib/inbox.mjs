/**
 * inbox 投递协议（STANDARD v2 V2-6 / 附录 A：消费方 inbox 层）。
 *
 * 只管「文件 → 待入库输入」的协议知识，不碰存储/锁：
 *   - inboxCandidates：列出可摄入文件（.part 与隐藏文件永不读——半截文件不入库；
 *     扩展名白名单 .json/.html/.htm/.js；只要 regular file）；
 *   - parseInboxFile：按扩展名解析成 add 输入，并算幂等键
 *     （显式 idempotency_key > 文件内容 sha256）；
 *   - archiveInbox：处理完归档到 done/<ts>-<name>，坏件加 .bad。
 *
 * 「查重 → 入库 → 归档」的原子提交仍由存储层在同一把锁内完成（store.importInbox），
 * 因为幂等查重必须和写入互斥。协议与提交分离后，两层各自可测、各自演进。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const INBOX_EXTS = ['.json', '.html', '.htm', '.js']

/** 投递口里可摄入的文件（过滤未完成/隐藏/非白名单/非文件）。 */
export function inboxCandidates(inboxDir) {
  let files
  try {
    files = fs.readdirSync(inboxDir)
  } catch {
    return []
  }
  const out = []
  for (const name of files) {
    if (name.startsWith('.') || name.toLowerCase().endsWith('.part')) continue
    const full = path.join(inboxDir, name)
    let stat
    try {
      stat = fs.statSync(full)
    } catch {
      continue
    }
    if (!stat.isFile()) continue
    if (!INBOX_EXTS.includes(path.extname(name).toLowerCase())) continue
    out.push({ name, full })
  }
  return out
}

/**
 * 读一个投递文件 → {input, key}。
 * .json 原样作为 add 输入；.js → {name, code}；.html/.htm → {name, html}。
 * key = 显式 idempotency_key（.json 内）或文件内容 sha256。解析失败向上抛（调用方归档 .bad）。
 */
export function parseInboxFile(full, name) {
  const text = fs.readFileSync(full, 'utf8')
  const ext = path.extname(name).toLowerCase()
  let input
  if (ext === '.json') input = JSON.parse(text)
  else if (ext === '.js') input = { name: path.basename(name, ext), code: text }
  else input = { name: path.basename(name, ext), html: text }
  const key = String(input.idempotency_key || createHash('sha256').update(text).digest('hex'))
  return { input, key }
}

/** 归档：done/<ts>-<name>；bad=true 时加 .bad 后缀（坏件不原地反复重试）。 */
export function archiveInbox(doneDir, full, name, { bad = false } = {}) {
  fs.renameSync(full, path.join(doneDir, `${Date.now()}-${name}${bad ? '.bad' : ''}`))
}
