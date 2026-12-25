/**
 * 浏览历史：history.json（与 state.json 同目录），形状 { [appId]: { count, lastAt } }。
 * recordView 原子写（tmp + rename）；recent() 按最近查看排序。任何读失败按空历史处理，不抛错。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * @param {{ filePath?: string|null, log?: object }} opts  filePath 为 null → 内存空历史（不落盘）
 */
export function createHistory({ filePath = null, log = console } = {}) {
  let data = null

  async function load() {
    if (data) return data
    let parsed = null
    if (filePath) {
      try { parsed = JSON.parse(await fs.readFile(filePath, 'utf8')) }
      catch (e) {
        if (e?.code !== 'ENOENT') log?.warn?.(`[app-store] 浏览历史不可读 ${filePath}：${e?.message || e}`)
      }
    }
    data = normalize(parsed)
    return data
  }

  function normalize(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const [id, entry] of Object.entries(parsed)) {
      if (!id || !entry || typeof entry !== 'object') continue
      out[id] = { count: Number.isFinite(Number(entry.count)) && Number(entry.count) > 0 ? Math.floor(Number(entry.count)) : 0, lastAt: typeof entry.lastAt === 'string' ? entry.lastAt : null }
    }
    return out
  }

  async function persist(next) {
    if (!filePath) { data = next; return }
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    const tmp = `${filePath}.tmp-${process.pid}`
    await fs.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
    await fs.rename(tmp, filePath)
    data = next
  }

  async function recordView(id, at = new Date()) {
    const current = await load()
    const prev = current[id] || { count: 0, lastAt: null }
    const entry = { count: prev.count + 1, lastAt: at.toISOString() }
    await persist({ ...current, [id]: entry })
    return entry
  }

  async function recent({ limit } = {}) {
    const current = await load()
    const ids = Object.entries(current)
      .sort((a, b) => String(b[1].lastAt || '').localeCompare(String(a[1].lastAt || '')) || a[0].localeCompare(b[0]))
      .map(([id]) => id)
    return Number.isFinite(limit) ? ids.slice(0, Math.max(0, limit)) : ids
  }

  async function snapshot() {
    return { history: await load(), recent: await recent() }
  }

  return { file: filePath, recordView, recent, snapshot }
}
