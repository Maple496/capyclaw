/**
 * 表面状态的「原生后端」：不自己造状态机，直接用 dsh 侧已有的 `ctx.state`。
 *
 * `ctx.state.createFileBackend(file, {initialDoc})` 给的是 dsh 自己那套
 * 原子 JSON + append-only journal + checkpoint + 崩溃恢复；
 * 这里只是把它按「一个表面一份文档」摆好，对外仍是和 lib/store.mjs 一样的门面。
 *
 * 好处（也就是用户要的「和系统本来就有的一套逻辑」）：
 *   - 落盘语义、journal 轮转、恢复重放都交给 @capyclaw/state-service，不再各写一份；
 *   - 每个表面一份 `<id>.json`，字段和会话的 state 一样（对象、浅合并、null 删键）；
 *   - 缓存挂在文档里、按 generation 失效，跟会话投影缓存一个思路。
 *
 * 没有 state-service 时（老 profile / 单测）index.js 会退回 lib/store.mjs，
 * 两条后端对调用方完全等价。
 */

import path from 'node:path'

/** 表面 id 里可能出现冒号（`workbench:ppt`），文件名要换成安全字符。 */
export function fileId(id) {
  return String(id || '').replace(/[^A-Za-z0-9._-]+/g, '_')
}

const INDEX_DOC = () => ({ version: 1, updatedAt: '', workspace: '', surfaces: {} })
const SURFACE_DOC = () => ({ version: 1, generation: 0, updatedAt: '', state: {}, cache: null })

export function createNativeStore({ state, root, workspace = '' } = {}) {
  if (!state || typeof state.createFileBackend !== 'function') throw new Error('原生后端需要 ctx.state')
  const base = String(root || '')
  if (!base) throw new Error('原生后端需要 root')

  const indexBackend = state.createFileBackend(path.join(base, 'index.json'), { initialDoc: INDEX_DOC() })
  let indexCache = indexBackend.readState() || INDEX_DOC()
  const indexDoc = () => {
    if (!indexCache || typeof indexCache !== 'object') indexCache = INDEX_DOC()
    if (!indexCache.surfaces || typeof indexCache.surfaces !== 'object') indexCache.surfaces = {}
    if (!indexCache.workspace) indexCache.workspace = String(workspace || '')
    return indexCache
  }

  const docs = new Map()
  function docFor(id) {
    if (docs.has(id)) return docs.get(id)
    const backend = state.createFileBackend(path.join(base, `${fileId(id)}.json`), { initialDoc: SURFACE_DOC() })
    const entry = { backend, doc: backend.readState() || SURFACE_DOC() }
    if (!entry.doc.state || typeof entry.doc.state !== 'object') entry.doc.state = {}
    docs.set(id, entry)
    return entry
  }

  function saveIndex() {
    const doc = indexDoc()
    doc.updatedAt = new Date().toISOString()
    indexBackend.writeState(doc)
    return doc
  }

  function saveSurface(id) {
    const entry = docFor(id)
    entry.doc.updatedAt = new Date().toISOString()
    entry.backend.writeState(entry.doc)
    return entry.doc
  }

  function list() {
    const doc = indexDoc()
    return Object.values(doc.surfaces).sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
  }

  function get(id) {
    const doc = indexDoc()
    return doc.surfaces[String(id || '')] || null
  }

  function record(rec) {
    const at = String(rec.lastAt || '').trim() || new Date().toISOString()
    const out = {
      id: String(rec.id || ''),
      kind: ['conversation', 'workbench', 'document'].includes(rec.kind) ? rec.kind : 'workbench',
      label: String(rec.label || '').trim(),
      route: String(rec.route || ''),
      sessionId: String(rec.sessionId || ''),
      lastAt: at,
    }
    const doc = docFor(out.id).doc
    out.generation = Number(doc.generation || 0)
    return out
  }

  /** 目录刷新：同一 id 保留 generation（自适应），label/route 跟随来源。 */
  function upsertAll(records, { keepMissing = true } = {}) {
    const doc = indexDoc()
    const seen = new Set()
    for (const raw of Array.isArray(records) ? records : []) {
      const rec = record(raw)
      if (!rec.id) continue
      seen.add(rec.id)
      doc.surfaces[rec.id] = { ...(doc.surfaces[rec.id] || {}), ...rec }
    }
    if (!keepMissing) for (const id of Object.keys(doc.surfaces)) if (!seen.has(id)) delete doc.surfaces[id]
    return saveIndex()
  }

  function touch(id, patch = {}) {
    const doc = indexDoc()
    const rec = doc.surfaces[id]
    if (!rec) return null
    rec.lastAt = new Date().toISOString()
    saveIndex()
    return rec
  }

  function append(id, op, data = {}) {
    if (!get(id)) throw new Error(`没有这个表面：${id}`)
    const entry = docFor(id)
    entry.doc.generation = Number(entry.doc.generation || 0) + 1
    entry.backend.appendJournal({ seq: entry.doc.generation, at: new Date().toISOString(), op: String(op || ''), data })
    saveSurface(id)
    const index = indexDoc()
    if (index.surfaces[id]) {
      index.surfaces[id].generation = entry.doc.generation
      saveIndex()
    }
    return entry.doc.generation
  }

  function readJournal(id, limit = 200) {
    if (!get(id)) return []
    try {
      const rows = docFor(id).backend.journalTail(limit)
      return Array.isArray(rows) ? rows : []
    } catch {
      return []
    }
  }

  function readState(id) {
    if (!get(id)) return {}
    return { ...(docFor(id).doc.state || {}) }
  }

  function patchState(id, patch = {}) {
    if (!get(id)) throw new Error(`没有这个表面：${id}`)
    const entry = docFor(id)
    const next = { ...(entry.doc.state || {}) }
    for (const [key, value] of Object.entries(patch || {})) {
      if (value === null) delete next[key]
      else next[key] = value
    }
    entry.doc.state = next
    append(id, 'state', { keys: Object.keys(patch || {}) })
    return next
  }

  function readCache(id, generation) {
    const rec = get(id)
    if (!rec) return null
    const cache = docFor(id).doc.cache
    if (!cache || typeof cache !== 'object') return null
    if (Number(cache.generation) !== Number(rec.generation)) return null
    if (Number.isFinite(generation) && Number(generation) !== Number(rec.generation)) return null
    return cache.value === undefined ? null : cache.value
  }

  function writeCache(id, value) {
    const rec = get(id)
    if (!rec) return null
    const entry = docFor(id)
    entry.doc.cache = { generation: Number(rec.generation), at: new Date().toISOString(), value }
    saveSurface(id)
    return rec.generation
  }

  function snapshot() {
    const doc = indexDoc()
    return { version: doc.version, updatedAt: doc.updatedAt, workspace: doc.workspace, surfaces: list() }
  }

  return {
    root: base,
    native: true,
    list,
    get,
    upsertAll,
    touch,
    append,
    readJournal,
    readState,
    patchState,
    readCache,
    writeCache,
    snapshot,
    readIndex: indexDoc,
  }
}
