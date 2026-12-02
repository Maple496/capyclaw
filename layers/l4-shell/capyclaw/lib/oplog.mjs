import fs from 'node:fs'
import path from 'node:path'

/**
 * Operation log for the environment wizard. Every manager call outcome (install,
 * update, remove, enable, activate, superseded-cleanup, auto-stop, recovery) is
 * recorded with its FULL diagnostic so the user can review/copy complete error
 * information instead of a truncated one-line summary. Entries live in a capped
 * in-memory ring and are persisted best-effort to the profile's plugin-data dir,
 * so the log survives a DSH restart ("方便后续修复").
 */
export function createOpLog({ file = null, max = 400, mirror = null } = {}) {
  let entries = []
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (Array.isArray(raw)) entries = raw.filter((e) => e && typeof e === 'object').slice(-max)
    } catch { /* fresh log */ }
  }
  const persist = () => {
    if (!file) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(entries), 'utf8')
    } catch { /* best-effort: memory copy stays authoritative */ }
  }
  const add = (entry) => {
    if (!entry || typeof entry !== 'object') return null
    const e = { at: Date.now(), ...entry }
    if (e.error && typeof e.error === 'object') {
      if (e.code == null) e.code = e.error.code ?? null
      if (e.diagnostic == null) e.diagnostic = e.error.diagnostic ?? null
      delete e.error
    } else if (typeof e.error === 'string' && e.diagnostic == null) {
      e.diagnostic = e.error
      delete e.error
    }
    if (typeof e.diagnostic === 'string' && e.diagnostic.length > 6000) e.diagnostic = e.diagnostic.slice(0, 6000) + '\n…(truncated at 6000 chars)'
    entries.push(e)
    if (entries.length > max) entries = entries.slice(-max)
    persist()
    // 统一台账镜像（2026-11-25）：ring 保留给 wizard GUI，JSONL 台账跨插件统一查询。
    if (typeof mirror === 'function') { try { mirror(e) } catch { /* mirror best-effort */ } }
    return e
  }
  const list = ({ jobId, name, limit = 200 } = {}) => {
    let out = entries
    if (jobId) out = out.filter((e) => e.jobId === jobId)
    if (name) out = out.filter((e) => e.name === name)
    const n = Math.max(1, Math.min(Number(limit) || 200, max))
    return out.slice(-n)
  }
  const clear = () => { entries = []; persist() }
  return { add, list, clear, file, get size() { return entries.length } }
}