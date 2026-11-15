/**
 * 注册表：`$DSH_HOME/gateway.json` 是网关唯一的真源。
 *
 * 为什么不用「内存里存一份 + 事件订阅」：进程会重启、插件会重载、用户会手动
 * 删产物，任何订阅都一定会漏。落盘 + 每次请求现读是唯一不会漂的做法；
 * 文件小（几百条以内），读一次几十微秒，不值得缓存。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const STORE_VERSION = 1

export function gatewayHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function storePath() {
  return process.env.DSH_GATEWAY_STORE || path.join(gatewayHome(), 'gateway.json')
}

export function emptyStore() {
  return { version: STORE_VERSION, updatedAt: new Date().toISOString(), entries: {} }
}

/**
 * 读注册表。文件不存在 → 空表；文件坏了 → 空表 + 把坏文件改名留证
 * （不能直接删：里面是用户产物的索引，删掉就再也找不回来了）。
 */
export function readStore() {
  const file = storePath()
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return emptyStore()
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`) } catch { /* 留证失败不影响主流程 */ }
    return emptyStore()
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
    return emptyStore()
  }
  return {
    version: STORE_VERSION,
    updatedAt: String(parsed.updatedAt || ''),
    entries: parsed.entries,
  }
}

/** 原子写：先写同目录临时文件再 rename，避免读到半截 JSON。 */
export function writeStore(store) {
  const file = storePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const next = {
    version: STORE_VERSION,
    updatedAt: new Date().toISOString(),
    entries: store?.entries && typeof store.entries === 'object' ? store.entries : {},
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
  return next
}

/** 该会话的条目表（不存在时返回空对象，不建条目——读操作不该有副作用）。 */
export function sessionEntry(store, sid) {
  const entry = store?.entries?.[sid]
  if (!entry || typeof entry !== 'object') return null
  return {
    sessionId: String(entry.sessionId || sid),
    label: typeof entry.label === 'string' ? entry.label : '',
    workspace: typeof entry.workspace === 'string' ? entry.workspace : '',
    updatedAt: String(entry.updatedAt || ''),
    items: entry.items && typeof entry.items === 'object' ? entry.items : {},
  }
}

/**
 * 写入/更新一个条目（幂等 upsert）。
 * @returns {{created:boolean, item:object}}
 */
export function upsertItem(store, sid, key, item, meta = {}) {
  const now = new Date().toISOString()
  const entries = store.entries || (store.entries = {})
  const current = entries[sid] && typeof entries[sid] === 'object'
    ? entries[sid]
    : { sessionId: sid, label: '', workspace: '', updatedAt: now, items: {} }
  if (!current.items || typeof current.items !== 'object') current.items = {}
  if (typeof meta.label === 'string' && meta.label) current.label = meta.label
  if (typeof meta.workspace === 'string' && meta.workspace) current.workspace = meta.workspace
  current.sessionId = String(current.sessionId || sid)
  current.updatedAt = now
  const exists = Boolean(current.items[key])
  current.items[key] = { ...item, addedAt: exists ? (current.items[key].addedAt || now) : now }
  entries[sid] = current
  return { created: !exists, item: current.items[key] }
}

/** 删一个条目；返回是否真的删掉了（给 404/200 区分用）。 */
export function removeItem(store, sid, key) {
  const current = sessionEntry(store, sid)
  if (!current) return false
  if (!Object.prototype.hasOwnProperty.call(current.items, key)) return false
  delete store.entries[sid].items[key]
  store.entries[sid].updatedAt = new Date().toISOString()
  if (!Object.keys(store.entries[sid].items).length) delete store.entries[sid]
  return true
}

/** 清掉整个会话（会话结束/用户关窗时用）。 */
export function removeSession(store, sid) {
  if (!store?.entries || !store.entries[sid]) return false
  delete store.entries[sid]
  return true
}

/**
 * 惰性 GC：只清「过期」和「静态文件已被删掉」的条目。
 * 用户自己删了产物不该让网关一直 500，但也不能在他还能用时提前清掉。
 */
export function pruneStore(store, now = Date.now()) {
  let removed = 0
  for (const [sid, entry] of Object.entries(store.entries || {})) {
    if (!entry || typeof entry !== 'object' || !entry.items) { delete store.entries[sid]; removed++; continue }
    for (const [key, item] of Object.entries(entry.items)) {
      const expiresAt = Number(item?.expiresAt || 0)
      if (expiresAt && expiresAt <= now) { delete entry.items[key]; removed++; continue }
      if (item?.kind === 'static' && item?.absPath && !fs.existsSync(item.absPath)) {
        delete entry.items[key]
        removed++
      }
    }
    if (!Object.keys(entry.items).length) { delete store.entries[sid]; removed++ }
  }
  return removed
}

/** 会话条目的可对外形态（不带绝对路径以外的东西；绝对路径留着给宿主半做定位）。 */
export function publicItems(entry) {
  if (!entry) return []
  return Object.entries(entry.items).map(([key, item]) => ({
    key,
    kind: item?.kind || 'static',
    label: typeof item?.label === 'string' ? item.label : '',
    absPath: item?.absPath || '',
    serviceId: item?.serviceId || '',
    mime: item?.mime || '',
    addedAt: item?.addedAt || '',
    expiresAt: Number(item?.expiresAt || 0) || 0,
  }))
}
