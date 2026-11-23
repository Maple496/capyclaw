/**
 * @capyclaw/work-store —— 通用作品持久化底座。
 *
 * 提供 ctx.workStore：作品目录（分类清晰）+ 当前状态 + 不可变版本 + journal +
 * checkpoint + 前端查询面。结构化正文进 SQLite；非结构化字节委托内容寻址 blob 仓
 * （ctx.assets），正文只存 @asset/<sha> 引用（见 refs.mjs）。
 *
 * 标准见 STANDARD.md（v2 增量：tx 单事务 / purgeWork 硬删 / work_meta KV /
 * findJournal 台账查询 / 通用 checkpoint 清单 / schema 迁移执行器）。
 * 第一个适配者是 PPT（backendFor 返回 FileStateBackend 同接口）。
 */
import { createHash } from 'node:crypto'
import { createServiceApi } from '@capyclaw/plugin-kit/service/api'
import { openWorkDb } from './db.mjs'
import { createSqliteBackend } from './backend.mjs'
import { createWorkRoutes } from './routes.mjs'
import { collectRefs, resolveRefs } from './refs.mjs'
import {
  makeArtifactId, normalizeEnvelopeInput, shapeArtifact, assetIdOf,
} from './envelope.mjs'

export const WORK_STORE_API = createServiceApi('workStore', '1.2.0', [
  'workStore.store', 'workStore.catalog', 'workStore.versions', 'workStore.query',
  'workStore.artifacts',
])

const CHECKPOINT_NAME = /^[a-zA-Z0-9._-]{1,64}$/
const sha256Of = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const now = () => Date.now()

function parseJson(text, fallback) {
  try { return JSON.parse(text) } catch { return fallback }
}

/** 把一行 works 记录整理成对外形状（tags/meta 解析成对象）。 */
function shapeWork(row) {
  if (!row) return null
  return {
    id: row.id,
    suite: row.suite,
    kind: row.kind,
    sessionId: row.session_id || '',
    title: row.title || '',
    brief: row.brief || '',
    tags: parseJson(row.tags, []),
    status: row.status,
    coverAsset: row.cover_asset || '',
    currentVersion: row.current_version,
    meta: parseJson(row.meta, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  }
}

/**
 * 创建作品库服务。
 * @param {{ dir?: string, file?: string, env?: object, db?: object }} config
 */
export function createWorkStore(config = {}) {
  const handle = config.db ? { db: config.db, dir: config.dir || '', file: config.file || '', close() {} } : openWorkDb(config)
  const { db } = handle

  const stmt = {
    insertWork: db.prepare(`INSERT INTO works(id, suite, kind, session_id, title, brief, tags, status, cover_asset, current_version, meta, created_at, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getWork: db.prepare('SELECT * FROM works WHERE id = ?'),
    updateWork: db.prepare(`UPDATE works SET title=?, brief=?, tags=?, status=?, cover_asset=?, meta=?, updated_at=? WHERE id=?`),
    touchWork: db.prepare('UPDATE works SET title=?, updated_at=? WHERE id=?'),
    setVersionPointer: db.prepare('UPDATE works SET current_version=?, updated_at=? WHERE id=?'),
    softDelete: db.prepare('UPDATE works SET deleted_at=?, updated_at=? WHERE id=?'),
    upsertState: db.prepare(`INSERT INTO work_state(work_id, payload, seq, updated_at) VALUES(?, ?, ?, ?)
      ON CONFLICT(work_id) DO UPDATE SET payload=excluded.payload, seq=excluded.seq, updated_at=excluded.updated_at`),
    getState: db.prepare('SELECT * FROM work_state WHERE work_id = ?'),
    maxVersion: db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM work_versions WHERE work_id = ?'),
    insertVersion: db.prepare('INSERT INTO work_versions(work_id, version, payload, payload_sha256, note, created_at) VALUES(?, ?, ?, ?, ?, ?)'),
    getVersion: db.prepare('SELECT * FROM work_versions WHERE work_id = ? AND version = ?'),
    listVersions: db.prepare('SELECT version, payload_sha256, note, created_at FROM work_versions WHERE work_id = ? ORDER BY version DESC'),
    insertJournal: db.prepare('INSERT INTO work_journal(work_id, seq, type, data, ts) VALUES(?, ?, ?, ?, ?)'),
    journalTail: db.prepare('SELECT * FROM work_journal WHERE work_id = ? ORDER BY id DESC LIMIT ?'),
    upsertCheckpoint: db.prepare(`INSERT INTO work_checkpoints(work_id, name, payload, created_at) VALUES(?, ?, ?, ?)
      ON CONFLICT(work_id, name) DO UPDATE SET payload=excluded.payload, created_at=excluded.created_at`),
    getCheckpoint: db.prepare('SELECT * FROM work_checkpoints WHERE work_id = ? AND name = ?'),
    listCheckpoints: db.prepare('SELECT * FROM work_checkpoints WHERE work_id = ? ORDER BY created_at DESC'),
    deleteAssets: db.prepare('DELETE FROM work_assets WHERE work_id = ?'),
    insertAsset: db.prepare('INSERT INTO work_assets(work_id, asset_id, role) VALUES(?, ?, ?) ON CONFLICT DO NOTHING'),
    listAssets: db.prepare('SELECT asset_id, role FROM work_assets WHERE work_id = ?'),
    insertArtifact: db.prepare(`INSERT INTO artifacts(id, work_id, session_id, type, mime, asset_ref, title, producer, producer_suite, version, lineage, meta, created_at, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getArtifact: db.prepare('SELECT * FROM artifacts WHERE id = ?'),
    softDeleteArtifact: db.prepare('UPDATE artifacts SET deleted_at=?, updated_at=? WHERE id=?'),
  }

  /* ---- 事务（STANDARD v2 V2-2） ---- */

  let txDepth = 0
  /**
   * 单事务执行组合写（目录+状态+版本必须原子）。不支持嵌套：
   * 事务内直接调用存储方法即可，它们会自动加入当前事务。
   */
  function tx(fn) {
    if (txDepth > 0) throw new Error('tx 不支持嵌套：请在外层事务内直接调用存储方法')
    if (typeof fn !== 'function') throw new Error('tx 需要一个函数')
    db.exec('BEGIN IMMEDIATE')
    txDepth = 1
    try {
      const result = fn(api)
      db.exec('COMMIT')
      return result
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* 已回滚 */ }
      throw error
    } finally {
      txDepth = 0
    }
  }

  /** 内部原子化：已在事务内则直接执行，否则自成单事务（saveVersion/rollback/purge 用）。 */
  function atomic(fn) {
    return txDepth > 0 ? fn() : tx(fn)
  }

  /** 自然键：同一 suite+kind+session 幂等映射到同一个作品。 */
  function naturalId({ suite, kind, sessionId }) {
    return `${suite}:${kind}:${sessionId || '_'}`
  }

  function ensureWork(input = {}) {
    const suite = String(input.suite || '').trim()
    const kind = String(input.kind || '').trim()
    if (!suite || !kind) throw new Error('ensureWork 需要 suite 与 kind')
    const sessionId = String(input.sessionId || '')
    const id = String(input.id || naturalId({ suite, kind, sessionId }))
    const existing = stmt.getWork.get(id)
    if (existing) return shapeWork(existing)
    const ts = now()
    const tags = JSON.stringify(Array.isArray(input.tags) ? input.tags : [])
    const meta = JSON.stringify(input.meta && typeof input.meta === 'object' ? input.meta : {})
    stmt.insertWork.run(id, suite, kind, sessionId, String(input.title || ''), String(input.brief || ''),
      tags, Number.isInteger(input.status) ? input.status : 1, String(input.coverAsset || ''), 0, meta, ts, ts)
    return shapeWork(stmt.getWork.get(id))
  }

  function getWork(id) {
    return shapeWork(stmt.getWork.get(String(id)))
  }

  function requireWork(id) {
    const row = stmt.getWork.get(String(id))
    if (!row) throw new Error(`作品不存在: ${id}`)
    return row
  }

  /** 原地更新当前活状态（= 文件后端 writeState）。同时刷新目录的 title/updated_at。 */
  function writeState(id, doc) {
    requireWork(id)
    const payload = JSON.stringify(doc ?? {})
    const seq = Number(doc?.seq) | 0
    const ts = now()
    stmt.upsertState.run(String(id), payload, seq, ts)
    stmt.touchWork.run(String(doc?.title || ''), ts, String(id))
    indexRefs(id, doc)
    return { seq, updatedAt: ts }
  }

  function readState(id) {
    const row = stmt.getState.get(String(id))
    if (!row) return null
    return parseJson(row.payload, null)
  }

  /** 把正文里引用的 blob 记进 work_assets（供 GC 与前端）。 */
  function indexRefs(id, doc) {
    try {
      const refs = collectRefs(doc)
      stmt.deleteAssets.run(String(id))
      for (const ref of refs) stmt.insertAsset.run(String(id), ref, '')
    } catch { /* 索引失败不阻塞主状态 */ }
  }

  /** 取当前文档（documentKey 下的领域产物，缺省整份状态）。 */
  function getDocument(id, documentKey) {
    const state = readState(id)
    if (state == null) return null
    return documentKey ? (state[documentKey] ?? null) : state
  }

  /** 存一个不可变版本快照，并把 current_version 指过去（单事务，V2-2）。 */
  function saveVersion(id, payload, options = {}) {
    return atomic(() => {
      requireWork(id)
      const version = stmt.maxVersion.get(String(id)).v + 1
      const text = payload == null ? null : JSON.stringify(payload)
      const sha = text == null ? '' : sha256Of(text)
      const ts = now()
      stmt.insertVersion.run(String(id), version, text, sha, String(options.note || ''), ts)
      stmt.setVersionPointer.run(version, ts, String(id))
      if (payload != null) indexRefs(id, payload)
      return { version, sha256: sha, createdAt: ts }
    })
  }

  function listVersions(id) {
    return stmt.listVersions.all(String(id)).map((r) => ({
      version: r.version, sha256: r.payload_sha256, note: r.note, createdAt: r.created_at,
    }))
  }

  function getVersion(id, version) {
    const row = stmt.getVersion.get(String(id), Number(version))
    if (!row) return null
    return { version: row.version, payload: parseJson(row.payload, null), sha256: row.payload_sha256, note: row.note, createdAt: row.created_at }
  }

  /** 回滚 = 挪指针 + 把当前状态恢复成该版本（历史不可变，不生成新版本；单事务，V2-2）。 */
  function rollback(id, version) {
    return atomic(() => {
      requireWork(id)
      const v = getVersion(id, version)
      if (!v) throw new Error(`版本不存在: ${id} v${version}`)
      const ts = now()
      stmt.setVersionPointer.run(v.version, ts, String(id))
      if (v.payload != null) {
        stmt.upsertState.run(String(id), JSON.stringify(v.payload), Number(v.payload.seq) | 0, ts)
        indexRefs(id, v.payload)
      }
      return getWork(id)
    })
  }

  function updateWork(id, patch = {}) {
    const row = requireWork(id)
    const title = patch.title != null ? String(patch.title) : row.title
    const brief = patch.brief != null ? String(patch.brief) : row.brief
    const tags = patch.tags != null ? JSON.stringify(Array.isArray(patch.tags) ? patch.tags : []) : row.tags
    const status = Number.isInteger(patch.status) ? patch.status : row.status
    const cover = patch.coverAsset != null ? String(patch.coverAsset) : row.cover_asset
    const meta = patch.meta != null ? JSON.stringify(patch.meta && typeof patch.meta === 'object' ? patch.meta : {}) : row.meta
    stmt.updateWork.run(title, brief, tags, status, cover, meta, now(), String(id))
    return getWork(id)
  }

  function deleteWork(id) {
    requireWork(id)
    const ts = now()
    stmt.softDelete.run(ts, ts, String(id))
    return { id: String(id), deletedAt: ts }
  }

  /**
   * 硬删除（V2-5）：目录+状态+版本+checkpoint+资产引用级联清除（FK CASCADE），
   * journal 无 FK 得以保留，并追加 {type:'purge'} tombstone 事件供审计。单事务。
   */
  function purgeWork(id) {
    return atomic(() => {
      requireWork(id)
      const ts = now()
      db.prepare('DELETE FROM works WHERE id = ?').run(String(id))
      stmt.insertJournal.run(String(id), null, 'purge', JSON.stringify({ type: 'purge', id: String(id), ts }), ts / 1000)
      return { id: String(id), purgedAt: ts }
    })
  }

  /* ---- 产物信封（artifacts，schema 3 / API 1.2.0，能力 workStore.artifacts） ----
   * 套件间引用交接：只存 @asset/<sha> 引用 + 类型/来源/谱系，字节在 ctx.assets。
   * 规范见 docs/suite-interop-standard.md §B。work_id 软引用，产物可独立于作品存续。 */

  /** 注册一个产物信封（单事务）。lineage.parent 存在时版本自动 +1 并继承 root。 */
  function registerArtifact(input = {}) {
    return atomic(() => {
      const norm = normalizeEnvelopeInput(input)
      if (norm.workId) requireWork(norm.workId)
      const id = String(input.id || makeArtifactId())
      let version = Number.isInteger(input.version) ? input.version : 1
      if (norm.lineage.parent) {
        const parent = stmt.getArtifact.get(norm.lineage.parent)
        if (parent) {
          version = parent.version + 1
          if (!norm.lineage.root) norm.lineage.root = parseJson(parent.lineage, {}).root || parent.id
        }
      }
      if (!norm.lineage.root) norm.lineage.root = id
      const ts = now()
      stmt.insertArtifact.run(id, norm.workId, norm.sessionId, norm.type, norm.mime, norm.assetRef,
        norm.title, norm.producer, norm.producerSuite, version,
        JSON.stringify(norm.lineage), JSON.stringify(norm.meta), ts, ts)
      if (norm.workId) stmt.insertAsset.run(norm.workId, assetIdOf(norm.assetRef), 'artifact')
      return shapeArtifact(stmt.getArtifact.get(id))
    })
  }

  function getArtifact(id) {
    return shapeArtifact(stmt.getArtifact.get(String(id)))
  }

  /** 产物查询面：work/session/type/producer 筛选 + 标题全文 + 排序 + 分页 + total。 */
  function listArtifacts(query = {}) {
    const where = []
    const params = []
    if (!query.includeDeleted) where.push('deleted_at IS NULL')
    if (query.workId) { where.push('work_id = ?'); params.push(String(query.workId)) }
    if (query.sessionId != null && query.sessionId !== '') { where.push('session_id = ?'); params.push(String(query.sessionId)) }
    if (query.type) { where.push('type = ?'); params.push(String(query.type)) }
    if (query.producer) { where.push('producer = ?'); params.push(String(query.producer)) }
    if (query.producerSuite) { where.push('producer_suite = ?'); params.push(String(query.producerSuite)) }
    if (query.query) { where.push('title LIKE ?'); params.push(`%${String(query.query)}%`) }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const sort = query.sort === 'created' ? 'created_at DESC' : query.sort === 'title' ? 'title ASC' : 'updated_at DESC'
    const limit = Math.max(1, Math.min(500, Number(query.limit) || 50))
    const offset = Math.max(0, Number(query.offset) || 0)
    const total = db.prepare(`SELECT COUNT(*) AS n FROM artifacts ${clause}`).get(...params).n
    const rows = db.prepare(`SELECT * FROM artifacts ${clause} ORDER BY ${sort} LIMIT ? OFFSET ?`).all(...params, limit, offset)
    return { items: rows.map(shapeArtifact), total, limit, offset }
  }

  function deleteArtifact(id) {
    const row = stmt.getArtifact.get(String(id))
    if (!row) throw new Error(`产物不存在: ${id}`)
    const ts = now()
    stmt.softDeleteArtifact.run(ts, ts, String(id))
    return { artifactId: String(id), deletedAt: ts }
  }

  /** 读取展开：把信封 assetRef 展开成可加载 URL（urlBase 如 /capyclaw/ppt/）。返回新副本。 */
  function resolveArtifact(id, urlBase) {
    const env = getArtifact(id)
    if (!env) return null
    return { ...env, url: resolveRefs({ ref: env.assetRef }, urlBase).ref }
  }

  /** 沿 lineage.parent 回溯谱系链（根 → … → 当前），上限 64 防环。 */
  function artifactChain(id) {
    const chain = []
    const seen = new Set()
    let cur = getArtifact(id)
    while (cur && !seen.has(cur.artifactId) && chain.length < 64) {
      seen.add(cur.artifactId)
      chain.unshift(cur)
      cur = cur.lineage?.parent ? getArtifact(cur.lineage.parent) : null
    }
    return chain
  }

  /* ---- work_meta 通用 KV（迁移标志 / highWater / idmap 等套件级状态，V2-5） ---- */

  function getMeta(key, fallback = null) {
    const row = db.prepare('SELECT value FROM work_meta WHERE key = ?').get(String(key))
    return row ? parseJson(row.value, fallback) : fallback
  }

  function setMeta(key, value) {
    db.prepare('INSERT INTO work_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(String(key), JSON.stringify(value ?? null))
    return value
  }

  /* ---- 会话模式锁（F：一个会话只有一次认领工作台种类的机会，认领后终生固化） ----
   * 单一真源：所有 bridge 共用 works.db 的这条会话级记录。认领走 tx（BEGIN IMMEDIATE）
   * 保证跨 bridge 原子——两个工作台同时首写同一会话时，只有一个能认领成功。
   * 无会话身份（standalone default）不启用：返回 skipped，调用方照常工作。 */

  const sessionModeKey = (sessionId) => `session-mode:${String(sessionId)}`

  /** 读会话已固化的模式：{kind, claimedAt, claimedBy, explicit?} 或 null（未认领）。
   * explicit=true 表示这次认领是用户显式选择（展示墙点选），而非工具首写懒认领——
   * 主区舞台据此对该种类豁免「有没有内容」闸（选了就要摆出来，哪怕还没内容）。 */
  function getSessionMode(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return null
    return getMeta(sessionModeKey(sid), null)
  }

  /**
   * 认领/校验会话模式。opts.explicit=true 标记「用户显式选择」（展示墙点选）：
   * 首认领落 explicit:true；同种类再认领只升不降（懒认领可被显式选择升级）。
   * 返回：
   *   {ok:true, kind, fresh, explicit} 未认领→认领成功；或已固化为本种类→放行
   *   {ok:false, kind, lockedTo}       已固化为别的种类→硬拒（调用方据此报错「请新开会话」）
   *   {ok:true, kind, skipped:true}    无会话身份→不启用
   */
  function claimSessionMode(sessionId, kind, claimedBy = '', opts = {}) {
    const sid = String(sessionId || '')
    const k = String(kind || '')
    if (!sid) return { ok: true, kind: k, skipped: true }
    if (!k) throw new Error('claimSessionMode 需要 kind')
    const explicit = !!(opts && opts.explicit)
    return atomic(() => {
      const cur = getMeta(sessionModeKey(sid), null)
      if (cur && cur.kind && cur.kind !== k) {
        return { ok: false, kind: k, lockedTo: cur.kind, claimedAt: cur.claimedAt }
      }
      if (!cur) {
        const rec = { kind: k, claimedAt: now(), claimedBy: String(claimedBy || '') }
        if (explicit) rec.explicit = true
        setMeta(sessionModeKey(sid), rec)
        return { ok: true, kind: k, fresh: true, explicit }
      }
      /* 同种类再认领：explicit 只升不降，不改 claimedAt/claimedBy（首次认领者留痕）。 */
      if (explicit && !cur.explicit) setMeta(sessionModeKey(sid), { ...cur, explicit: true })
      return { ok: true, kind: k, fresh: false, explicit: !!(cur.explicit || explicit) }
    })
  }

  /**
   * 按事件类型 + 字面子串查 journal（摄入幂等台账等，V2-6）。
   * needle 用 instr 字面匹配（无 LIKE 通配符歧义）；调用方拼 JSON 字面量，
   * 如 `"ingest_key":${JSON.stringify(key)}`，转义由 JSON.stringify 保证。
   */
  function findJournal(type, needle, limit = 50) {
    const rows = db.prepare('SELECT work_id, data, ts FROM work_journal WHERE type = ? AND instr(data, ?) > 0 ORDER BY id DESC LIMIT ?')
      .all(String(type), String(needle), Math.max(1, Number(limit) || 50))
    return rows.map((r) => ({ workId: r.work_id, ...parseJson(r.data, {}), ts: r.ts }))
  }

  /**
   * 前端查询面：分类筛选 + 全文 + 排序 + 分页。
   * @returns {{ items: object[], total: number, limit: number, offset: number }}
   */
  function listWorks(query = {}) {
    const where = []
    const params = []
    if (!query.includeDeleted) where.push('deleted_at IS NULL')
    if (query.suite) { where.push('suite = ?'); params.push(String(query.suite)) }
    if (query.kind) { where.push('kind = ?'); params.push(String(query.kind)) }
    if (query.sessionId != null && query.sessionId !== '') { where.push('session_id = ?'); params.push(String(query.sessionId)) }
    if (Number.isInteger(query.status)) { where.push('status = ?'); params.push(query.status) }
    if (query.tag) { where.push('tags LIKE ?'); params.push(`%"${String(query.tag)}"%`) }
    if (query.query) { where.push('(title LIKE ? OR brief LIKE ?)'); const like = `%${String(query.query)}%`; params.push(like, like) }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const sort = query.sort === 'created' ? 'created_at DESC'
      : query.sort === 'title' ? 'title ASC'
      : 'updated_at DESC'
    const limit = Math.max(1, Math.min(500, Number(query.limit) || 50))
    const offset = Math.max(0, Number(query.offset) || 0)
    const total = db.prepare(`SELECT COUNT(*) AS n FROM works ${clause}`).get(...params).n
    const rows = db.prepare(`SELECT * FROM works ${clause} ORDER BY ${sort} LIMIT ? OFFSET ?`).all(...params, limit, offset)
    return { items: rows.map(shapeWork), total, limit, offset }
  }

  /** 分类统计（前端仪表盘）：按 suite/kind 计数。 */
  function stats() {
    const bySuite = db.prepare("SELECT suite, COUNT(*) AS n FROM works WHERE deleted_at IS NULL GROUP BY suite ORDER BY n DESC").all()
    const byKind = db.prepare("SELECT suite, kind, COUNT(*) AS n FROM works WHERE deleted_at IS NULL GROUP BY suite, kind ORDER BY n DESC").all()
    const total = db.prepare('SELECT COUNT(*) AS n FROM works WHERE deleted_at IS NULL').get().n
    return { total, bySuite, byKind }
  }

  /* ---- journal / checkpoint（与 FileStateBackend 同语义） ---- */

  function appendJournal(id, event = {}) {
    const ts = now() / 1000
    stmt.insertJournal.run(String(id), event.seq ?? null, String(event.type || ''), JSON.stringify(event), ts)
  }

  function journalTail(id, limit = 8) {
    const rows = stmt.journalTail.all(String(id), Math.max(1, Number(limit) || 8))
    return rows.reverse().map((r) => ({ ...parseJson(r.data, {}), ts: r.ts }))
  }

  function writeCheckpoint(id, name, payload) {
    const safe = String(name || '')
    if (!CHECKPOINT_NAME.test(safe)) throw new Error('checkpoint 名称必须是 1-64 位字母/数字/._-')
    stmt.upsertCheckpoint.run(String(id), safe, JSON.stringify(payload ?? {}), now())
    return { name: safe }
  }

  function readCheckpoint(id, name) {
    const row = stmt.getCheckpoint.get(String(id), String(name))
    return row ? parseJson(row.payload, null) : null
  }

  /**
   * 通用 checkpoint 清单（V2-5）：{name, ts, createdAt, size, meta}——
   * 内核不解析 payload 内部任何业务形状（PPT 的 slides/title、会话的 seq 等）。
   * 扩展字段由套件适配层经 options.project(payload, base) 显式声明并叠加；
   * 旧 checkpoint 的 payload 原样保留（readCheckpoint 返回全量），套件投影兼容读旧形状。
   * 合并约定与 document-workbench/store/projection 的 projectCheckpoint 一致
   * （底座刻意不 import document-workbench，故内联同约定）。
   */
  function listCheckpoints(id, options = {}) {
    const project = typeof options.project === 'function' ? options.project : null
    return stmt.listCheckpoints.all(String(id)).map((r) => {
      const parsed = parseJson(r.payload, {})
      const p = parsed && typeof parsed === 'object' ? parsed : {}
      const base = {
        name: r.name,
        ts: r.created_at,
        createdAt: r.created_at,
        size: Buffer.byteLength(r.payload, 'utf8'),
        meta: p.meta && typeof p.meta === 'object' ? p.meta : {},
      }
      if (!project) return base
      const extra = project(p, base)
      return extra && typeof extra === 'object' ? { ...base, ...extra } : base
    })
  }

  function listAssets(id) {
    return stmt.listAssets.all(String(id)).map((r) => ({ assetId: r.asset_id, role: r.role }))
  }

  /**
   * 给 DocumentSession 用的后端：实现 FileStateBackend 同接口，上层零改。
   * 先 ensureWork（幂等），再返回绑定该作品的 SqliteStateBackend。
   * input.project：checkpoint 列表的套件投影（形状声明），透传给 backend。
   */
  function backendFor(input = {}) {
    const work = ensureWork(input)
    return createSqliteBackend({
      store: api,
      workId: work.id,
      initialDoc: input.initialDoc || {},
      transform: typeof input.transform === 'function' ? input.transform : null,
      project: typeof input.project === 'function' ? input.project : null,
    })
  }

  const api = {
    api: WORK_STORE_API,
    dir: handle.dir,
    file: handle.file,
    naturalId,
    tx,
    ensureWork,
    getWork,
    writeState,
    readState,
    getDocument,
    saveVersion,
    listVersions,
    getVersion,
    rollback,
    updateWork,
    deleteWork,
    purgeWork,
    getMeta,
    setMeta,
    getSessionMode,
    claimSessionMode,
    findJournal,
    listWorks,
    stats,
    appendJournal,
    journalTail,
    writeCheckpoint,
    readCheckpoint,
    listCheckpoints,
    listAssets,
    registerArtifact,
    getArtifact,
    listArtifacts,
    deleteArtifact,
    resolveArtifact,
    artifactChain,
    backendFor,
    flush() { try { db.exec('PRAGMA wal_checkpoint(PASSIVE)') } catch { /* 尽力收 WAL */ } },
    routes(options = {}) { return createWorkRoutes({ store: api, ...options }) },
    close() { handle.close() },
  }
  return api
}

export { createSqliteBackend } from './backend.mjs'
export { createWorkRoutes } from './routes.mjs'
export { extractDataUris, resolveRefs, collectRefs } from './refs.mjs'
export { openWorkDb, defaultWorkDir, SCHEMA_VERSION } from './db.mjs'
export {
  ARTIFACT_TYPES, ARTIFACT_EXT, makeArtifactId, normalizeAssetRef, assetIdOf,
  normalizeEnvelopeInput, normalizeLineage, shapeArtifact, isAssetRef, mimeFor,
} from './envelope.mjs'
export { registerBytesArtifact, registerFileArtifact, materializeArtifact } from './interop.mjs'
