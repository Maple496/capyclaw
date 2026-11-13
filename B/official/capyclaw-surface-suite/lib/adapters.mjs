/**
 * 适配器：把世界上已有的两种东西翻译成同一种记录。
 *
 *   dsh 会话   → kind=conversation，route=/capyclaw/chatbox/s/<会话>/（会话也能当一扇窗被打开）
 *   工作台台账 → kind=workbench，route=/capyclaw/<名字>/
 *
 * 两边都要给出同一套字段：id / kind / label / route / lastAt。role 由 store 保留，适配器不覆盖。
 */

import fs from 'node:fs'
import path from 'node:path'

/** `http://host:port/capyclaw/ppt/` → `/capyclaw/ppt/`；不同源返回空串。 */
export function sameOriginPath(url, origin = '') {
  const text = String(url || '')
  if (!text) return ''
  try {
    const parsed = new URL(text)
    if (origin) {
      const base = new URL(origin)
      if (parsed.origin !== base.origin) return ''
    }
    const pathname = parsed.pathname || '/'
    return pathname.endsWith('/') ? pathname : `${pathname}/`
  } catch {
    return ''
  }
}

/** 工作台 id `ppt-workbench` → 路径 `/capyclaw/ppt/`。 */
export function workbenchPath(id) {
  const slug = String(id || '').replace(/-workbench$/i, '').trim().toLowerCase()
  return /^[a-z0-9][a-z0-9._-]*$/.test(slug) ? `/capyclaw/${slug}/` : ''
}

export function readLedger(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(parsed && parsed.ports) ? parsed.ports : []
  } catch {
    return []
  }
}

/** 工作台 → 表面记录（标题、地址、最近活动都来自台账）。 */
export function workbenchSurfaces({ ledgerFile, origin = '' }) {
  const rows = []
  for (const entry of readLedger(ledgerFile)) {
    const id = String((entry && entry.id) || '').trim()
    if (!id) continue
    const route = sameOriginPath(entry.url, origin) || workbenchPath(id)
    if (!route) continue
    rows.push({
      id: `workbench:${id.replace(/-workbench$/i, '')}`,
      kind: 'workbench',
      label: String(entry.title || id),
      route,
      sessionId: '',
      role: 'closed',
      lastAt: String(entry.lastAt || entry.firstAt || ''),
    })
  }
  return rows
}

/** 会话 → 表面记录；标题优先用 dsh 自己的标题快照（也就是主界面上看到的那个标题）。 */
export async function conversationSurfaces({ sessionQuery, workspace = '', limit = 60 } = {}) {
  if (!sessionQuery || typeof sessionQuery.listSessions !== 'function') return []
  let listed = []
  try {
    listed = await sessionQuery.listSessions()
  } catch {
    return []
  }
  const headers = (Array.isArray(listed) ? listed : []).map((one) => (one && one.header) || one).filter(Boolean)
  const scoped = workspace
    ? headers.filter((one) => !one.workspace || String(one.workspace) === String(workspace))
    : headers
  const picked = scoped.slice(0, Math.max(1, limit))
  const ids = picked.map((one) => String(one.id || '')).filter(Boolean)
  let titles = new Map()
  if (ids.length && typeof sessionQuery.readTitleSnapshots === 'function') {
    try {
      const snap = await sessionQuery.readTitleSnapshots(ids)
      if (snap instanceof Map) titles = snap
      else if (Array.isArray(snap)) {
        for (const one of snap) {
          if (one && one.sessionId) titles.set(String(one.sessionId), one)
          else if (one && one.id) titles.set(String(one.id), one)
        }
      } else if (snap && typeof snap === 'object') {
        titles = new Map(Object.entries(snap))
      }
    } catch {
      titles = new Map()
    }
  }
  const rows = []
  for (const header of picked) {
    const sid = String(header.id || '')
    if (!sid) continue
    const snapshot = titles.get(sid)
    const title = String((snapshot && (snapshot.title || snapshot.text)) || header.title || '').trim()
    rows.push({
      id: `conversation:${sid}`,
      kind: 'conversation',
      label: title || sid.replace(/^session-/, '').slice(0, 8),
      route: `/capyclaw/chatbox/s/${encodeURIComponent(sid)}/`,
      sessionId: sid,
      role: 'closed',
      lastAt: new Date(Number(header.updatedAt || header.createdAt || Date.now())).toISOString(),
    })
  }
  return rows
}

export function homeOf(env = process.env) {
  const explicit = String(env.DSH_HOME || '').trim()
  if (explicit) return explicit
  return path.join(env.USERPROFILE || env.HOME || '.', '.dsh')
}
