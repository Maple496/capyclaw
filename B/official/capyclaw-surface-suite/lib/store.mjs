/**
 * 表面的存储层：一个目录，一种形状，所有窗口一视同仁。
 *
 *   <root>/index.json        目录：每个表面一条记录（id / kind / label / route / sessionId / geometry / generation）
 *   <root>/<id>.jsonl        该表面的 journal：append-only 的操作流水（和会话日志同构）
 *   <root>/<id>.state.json   该表面的文档状态：对象，浅合并，null 删键
 *   <root>/cache/<id>.json   该表面的投影缓存：按 generation 失效
 *
 * 注意：这里**不存**「谁是主窗」。主窗/浮窗只是载体（宿主大窗口 / 右下角浮窗），
 * 是前端的呈现位置，后端只保证每个表面的身份、地址、文档与缓存一样。
 */

import fs from 'node:fs'
import path from 'node:path'

export const KINDS = ['conversation', 'workbench', 'document']

const VERSION = 1

/** 表面 id 里可能出现冒号（`workbench:ppt`），文件名要换成安全字符。 */
export function fileId(id) {
  return String(id || '').replace(/[^A-Za-z0-9._-]+/g, '_')
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

export function createSurfaceStore({ root, workspace = '' } = {}) {
  const base = String(root || '')
  if (!base) throw new Error('surface store 需要 root')
  const indexFile = path.join(base, 'index.json')
  const cacheDir = path.join(base, 'cache')

  function readIndex() {
    const parsed = readJson(indexFile, null)
    const surfaces = parsed && parsed.surfaces && typeof parsed.surfaces === 'object' ? parsed.surfaces : {}
    return {
      version: VERSION,
      updatedAt: parsed && parsed.updatedAt ? String(parsed.updatedAt) : '',
      workspace: String((parsed && parsed.workspace) || workspace || ''),
      surfaces,
    }
  }

  function writeIndex(index) {
    const next = { ...index, version: VERSION, updatedAt: new Date().toISOString() }
    writeJson(indexFile, next)
    return next
  }

  function clean(rec) {
    const at = String(rec.lastAt || '').trim() || new Date().toISOString()
    return {
      id: String(rec.id || ''),
      kind: KINDS.includes(rec.kind) ? rec.kind : 'workbench',
      label: String(rec.label || '').trim(),
      route: String(rec.route || ''),
      sessionId: String(rec.sessionId || ''),
      geometry: rec.geometry && typeof rec.geometry === 'object' ? rec.geometry : null,
      generation: Number.isFinite(rec.generation) ? Number(rec.generation) : 0,
      lastAt: at,
    }
  }

  /** 目录里 upsert 一批（适配器每轮刷新用）：id 相同的保留 generation/geometry，其余字段跟随来源。 */
  function upsertAll(records, { keepMissing = true } = {}) {
    const index = readIndex()
    const seen = new Set()
    for (const raw of Array.isArray(records) ? records : []) {
      const rec = clean(raw)
      if (!rec.id) continue
      seen.add(rec.id)
      const old = index.surfaces[rec.id] || null
      index.surfaces[rec.id] = {
        ...rec,
        geometry: old && old.geometry ? old.geometry : rec.geometry,
        generation: old ? Number(old.generation || 0) : rec.generation,
        lastAt: rec.lastAt || (old && old.lastAt) || new Date().toISOString(),
      }
    }
    if (!keepMissing) {
      for (const id of Object.keys(index.surfaces)) if (!seen.has(id)) delete index.surfaces[id]
    }
    return writeIndex(index)
  }

  function list() {
    return Object.values(readIndex().surfaces).sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
  }

  function get(id) {
    return readIndex().surfaces[String(id || '')] || null
  }

  function ensure(id) {
    const index = readIndex()
    if (!index.surfaces[id]) {
      index.surfaces[id] = clean({ id, kind: 'workbench', lastAt: new Date().toISOString() })
      writeIndex(index)
    }
    return index.surfaces[id]
  }

  function touch(id, patch = {}) {
    const index = readIndex()
    const rec = index.surfaces[id]
    if (!rec) return null
    if (patch.geometry && typeof patch.geometry === 'object') rec.geometry = { ...rec.geometry, ...patch.geometry }
    rec.lastAt = new Date().toISOString()
    writeIndex(index)
    return rec
  }

  function journalFile(id) {
    return path.join(base, `${fileId(id)}.jsonl`)
  }

  function stateFile(id) {
    return path.join(base, `${fileId(id)}.state.json`)
  }

  function append(id, op, data = {}) {
    const index = readIndex()
    const rec = index.surfaces[id]
    if (!rec) throw new Error(`没有这个表面：${id}`)
    rec.generation = Number(rec.generation || 0) + 1
    rec.lastAt = new Date().toISOString()
    writeIndex(index)
    const line = JSON.stringify({ seq: rec.generation, at: rec.lastAt, op: String(op || ''), data })
    fs.mkdirSync(base, { recursive: true })
    fs.appendFileSync(journalFile(id), `${line}\n`)
    return rec.generation
  }

  function readJournal(id) {
    try {
      return fs
        .readFileSync(journalFile(id), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line)
          } catch {
            return null
          }
        })
        .filter(Boolean)
    } catch {
      return []
    }
  }

  function readState(id) {
    const parsed = readJson(stateFile(id), null)
    return parsed && typeof parsed === 'object' ? parsed : {}
  }

  /** 浅合并：`null` 删键（和 capyclaw 会话 state 的约定一致）。 */
  function patchState(id, patch = {}) {
    if (!get(id)) throw new Error(`没有这个表面：${id}`)
    const next = { ...readState(id) }
    for (const [key, value] of Object.entries(patch || {})) {
      if (value === null) delete next[key]
      else next[key] = value
    }
    writeJson(stateFile(id), next)
    append(id, 'state', { keys: Object.keys(patch || {}) })
    return next
  }

  function cacheFile(id) {
    return path.join(cacheDir, `${fileId(id)}.json`)
  }

  function readCache(id, generation) {
    const rec = get(id)
    if (!rec) return null
    const parsed = readJson(cacheFile(id), null)
    if (!parsed || typeof parsed !== 'object') return null
    if (Number(parsed.generation) !== Number(rec.generation)) return null
    if (Number.isFinite(generation) && Number(generation) !== Number(rec.generation)) return null
    return parsed.value === undefined ? null : parsed.value
  }

  function writeCache(id, value) {
    const rec = get(id)
    if (!rec) return null
    writeJson(cacheFile(id), { generation: rec.generation, at: new Date().toISOString(), value })
    return rec.generation
  }

  function snapshot() {
    const index = readIndex()
    return {
      version: index.version,
      updatedAt: index.updatedAt,
      workspace: index.workspace,
      surfaces: list(),
    }
  }

  return {
    root: base,
    readIndex,
    writeIndex,
    upsertAll,
    list,
    get,
    ensure,
    touch,
    append,
    readJournal,
    readState,
    patchState,
    readCache,
    writeCache,
    snapshot,
  }
}
