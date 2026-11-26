/**
 * 文件中心存储层（唯一真源）。
 *
 * 两层模型（与 docs/suite-interop-standard.md §B.2 一致）：
 *   blobs/<sha256>   不可变字节（内容寻址，写入一次永不覆盖）
 *   files 表         具名条目（fileId + name + mime + tags + scope + 归属），指向 sha256
 *
 * 之所以要「具名条目」而不是直接用 sha：人会改名、会打标签、要按目录浏览；
 * 而字节必须不可变才能去重与校验。两层分工，文件名不进 blob 路径。
 *
 * 字节来源两种（files.origin），这是「不复制字节」那条规范落地的位置：
 *   blob        字节进了中心，落在 blobs/（只该用于套件自产、DSH 原生没有的产物）
 *   attachment  只登记引用，字节留在 DSH 聊天附件仓（对象名 == 内容 sha256），
 *               读取时由 resolveExternal 现场定位——同一份字节不再复制第二遍。
 * 两种来源对上层是同一个形状（同样的 fileId / name / mime / 去重规则），
 * 只有「字节从哪读」不同；调用方不需要知道区别。
 *
 * 目录布局（root 缺省 $DSH_HOME/files，全机器所有会话共享）：
 *   <root>/blobs/<sha256>          字节（仅 origin=blob）
 *   <root>/library/<fileId>__<n>   人类可浏览的硬链接视图（仅 origin=blob，见 syncLibrary）
 *   <root>/tmp/<fileId>__<n>       物化副本（给只认路径的能力消费，按 TTL 清理）
 *   <root>/index.sqlite            条目索引（node:sqlite，零第三方依赖）
 *
 * 单一真源：条目只在 files 表里；library/tmp 都是可丢的派生物，gc 可重建/清理。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export const SCOPE = Object.freeze({ WORK: 'work', SESSION: 'session', GLOBAL: 'global' })

/** 字节来源：blob=字节在中心；attachment=只登记引用，字节在 DSH 附件仓。 */
export const ORIGIN = Object.freeze({ BLOB: 'blob', ATTACHMENT: 'attachment' })

const MAX_NAME = 200

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  file_id    TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  sha256     TEXT NOT NULL,
  origin     TEXT NOT NULL DEFAULT 'blob',
  scope      TEXT NOT NULL DEFAULT 'work',
  work_id    TEXT NOT NULL DEFAULT 'main',
  session_id TEXT,
  producer   TEXT,
  tags       TEXT NOT NULL DEFAULT '[]',
  meta       TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_files_sha      ON files(sha256);
CREATE INDEX IF NOT EXISTS idx_files_work     ON files(work_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_files_session  ON files(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_files_created  ON files(created_at DESC);
`

function failure(message, code) {
  return Object.assign(new Error(message), { code })
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

/** 文件 id：时间前缀 + 随机，天然按创建顺序排序，又不需要自增锁。 */
export function newFileId() {
  return `f_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`
}

/** 名字只留最后一段、去控制字符、限长；空则回落 file。 */
export function sanitizeName(input) {
  const base = path.basename(String(input == null ? '' : input).replace(/[\\/]+$/, ''))
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file'
  return cleaned.length > MAX_NAME ? cleaned.slice(0, MAX_NAME) : cleaned
}

function parseTags(text) {
  try {
    const value = JSON.parse(text || '[]')
    return Array.isArray(value) ? value.map(String) : []
  } catch {
    return []
  }
}

function parseMeta(text) {
  try {
    const value = JSON.parse(text || '{}')
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function rowToEntry(row) {
  if (!row) return null
  return {
    fileId: row.file_id,
    name: row.name,
    mime: row.mime,
    size: row.size,
    sha256: row.sha256,
    origin: row.origin === ORIGIN.ATTACHMENT ? ORIGIN.ATTACHMENT : ORIGIN.BLOB,
    ref: `@file/${row.file_id}`,
    scope: row.scope,
    workId: row.work_id,
    sessionId: row.session_id || null,
    producer: row.producer || null,
    tags: parseTags(row.tags),
    meta: parseMeta(row.meta),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at || null,
    url: `/capyclaw/files/${row.file_id}`,
  }
}

/** 旧库补列：0.1.0 的 files 表没有 origin，就地加列，老行按 blob 解释。 */
function migrate(db) {
  const columns = db.prepare('PRAGMA table_info(files)').all().map((row) => row.name)
  if (!columns.includes('origin')) db.exec("ALTER TABLE files ADD COLUMN origin TEXT NOT NULL DEFAULT 'blob'")
}

/**
 * @param {object} options
 * @param {string} options.root  共享根目录（$DSH_HOME/files）
 * @param {(sha256: string) => string} [options.resolveExternal]
 *   外部字节定位器：给一个 sha256，返回本机绝对路径；找不到就抛（code=ATTACHMENT_NOT_FOUND）。
 *   缺省为 undefined —— 此时只能登记 blob 来源，link() 会直接拒绝，避免造出读不出来的条目。
 */
export function createFileStore({ root, now = () => Date.now(), resolveExternal } = {}) {
  if (!root) throw new Error('createFileStore 需要 root')
  const blobDir = path.join(root, 'blobs')
  const libraryDir = path.join(root, 'library')
  const tmpDir = path.join(root, 'tmp')
  for (const dir of [root, blobDir, libraryDir, tmpDir]) fs.mkdirSync(dir, { recursive: true })

  const db = new DatabaseSync(path.join(root, 'index.sqlite'))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(SCHEMA)
  migrate(db)

  const q = {
    byId: db.prepare('SELECT * FROM files WHERE file_id = ?'),
    byShaName: db.prepare('SELECT * FROM files WHERE sha256 = ? AND name = ? AND scope = ? AND work_id = ? AND deleted_at IS NULL LIMIT 1'),
    insert: db.prepare(`INSERT INTO files
      (file_id, name, mime, size, sha256, origin, scope, work_id, session_id, producer, tags, meta, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    touch: db.prepare('UPDATE files SET name = ?, tags = ?, meta = ?, scope = ?, updated_at = ? WHERE file_id = ?'),
    softDelete: db.prepare('UPDATE files SET deleted_at = ?, updated_at = ? WHERE file_id = ? AND deleted_at IS NULL'),
    hardDelete: db.prepare('DELETE FROM files WHERE file_id = ?'),
    liveBySha: db.prepare('SELECT 1 FROM files WHERE sha256 = ? AND deleted_at IS NULL LIMIT 1'),
    staleDeleted: db.prepare('SELECT file_id, sha256 FROM files WHERE deleted_at IS NOT NULL AND deleted_at < ?'),
    allLive: db.prepare('SELECT * FROM files WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT ?'),
    stats: db.prepare('SELECT COUNT(*) AS entries, COALESCE(SUM(size),0) AS bytes FROM files WHERE deleted_at IS NULL'),
    statsLinked: db.prepare("SELECT COUNT(*) AS entries, COALESCE(SUM(size),0) AS bytes FROM files WHERE deleted_at IS NULL AND origin = 'attachment'"),
  }

  const blobPath = (sha) => path.join(blobDir, sha)

  /** 条目字节的真实位置：中心 blob 或外部（聊天附件仓）。解析失败按调用方语义抛出。 */
  function bytePath(entry) {
    if (entry.origin !== ORIGIN.ATTACHMENT) return blobPath(entry.sha256)
    if (typeof resolveExternal !== 'function') {
      throw failure(`外部引用不可解析（未配置 resolveExternal）：${entry.ref}`, 'EXTERNAL_UNAVAILABLE')
    }
    return resolveExternal(entry.sha256)
  }

  /** 字节落盘：内容寻址 + 临时文件原子替换；已存在且大小一致就跳过。 */
  function writeBlob(buffer, sha) {
    const target = blobPath(sha)
    try {
      if (fs.statSync(target).size === buffer.length) return target
    } catch { /* 不存在，继续写 */ }
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    fs.writeFileSync(tmp, buffer)
    try {
      fs.renameSync(tmp, target)
    } catch (error) {
      /* Windows 上目标已存在时 rename 失败：对方大小一致就当场认账，否则上报。 */
      try { fs.rmSync(tmp, { force: true }) } catch { /* 尽力 */ }
      try {
        if (fs.statSync(target).size === buffer.length) return target
      } catch { /* 目标也没了 */ }
      throw error
    }
    return target
  }

  /**
   * library 只是给人看的硬链接视图：失败（跨卷/权限/已存在）一律忽略。
   *
   * 只给 origin=blob 建视图：硬链接共享 inode，若把 DSH 附件仓的对象链进可写目录，
   * 一次「就地编辑」就会改到宿主自己的附件字节。外部引用宁可在目录视图里缺席。
   */
  function syncLibrary(entry) {
    if (entry.origin !== ORIGIN.BLOB) return
    try {
      const target = path.join(libraryDir, `${entry.fileId}__${entry.name}`)
      if (fs.existsSync(target)) return
      fs.linkSync(blobPath(entry.sha256), target)
    } catch {
      /* 硬链接不可用时退化为「不建视图」，真源仍只有 blobs + files 表 */
    }
  }

  function findByRef(ref) {
    if (!ref) return null
    const id = String(ref).replace(/^@?file[/:]/, '')
    return rowToEntry(q.byId.get(id))
  }

  function normalizeScope(value) {
    return Object.values(SCOPE).includes(value) ? value : SCOPE.WORK
  }

  /** 写入条目的公共收尾：落库 + 视图。两种来源共用，保证对外形状一致。 */
  function insertEntry({ name, mime, size, sha, origin, scope, workId, input }) {
    const ts = now()
    const fileId = newFileId()
    const entry = {
      fileId,
      name,
      mime: String(mime || 'application/octet-stream'),
      size,
      sha256: sha,
      origin,
      ref: `@file/${fileId}`,
      scope,
      workId,
      sessionId: input.sessionId ? String(input.sessionId) : null,
      producer: input.producer ? String(input.producer) : null,
      tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
      meta: input.meta && typeof input.meta === 'object' ? input.meta : {},
      createdAt: ts,
      updatedAt: ts,
      deletedAt: null,
      url: `/capyclaw/files/${fileId}`,
    }
    q.insert.run(
      entry.fileId, entry.name, entry.mime, entry.size, entry.sha256, entry.origin, entry.scope, entry.workId,
      entry.sessionId, entry.producer, JSON.stringify(entry.tags), JSON.stringify(entry.meta),
      entry.createdAt, entry.updatedAt,
    )
    syncLibrary(entry)
    return entry
  }

  /**
   * 写入一个具名条目（字节进中心）。
   * 同一 (sha256, name, scope, workId) 重复写入是幂等的——返回已有条目，不产生重复项。
   */
  async function put(buffer, input = {}) {
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '')
    const name = sanitizeName(input.name)
    const scope = normalizeScope(input.scope)
    const workId = String(input.workId || 'main')
    const sha = sha256(data)
    const existing = q.byShaName.get(sha, name, scope, workId)
    if (existing) return { ...rowToEntry(existing), deduped: true }

    writeBlob(data, sha)
    return insertEntry({
      name,
      mime: input.mime,
      size: data.length,
      sha,
      origin: ORIGIN.BLOB,
      scope,
      workId,
      input,
    })
  }

  /**
   * 登记一条「字节不在中心」的具名条目：只存引用，不复制字节。
   *
   * 目前唯一来源是 DSH 聊天附件仓——那里的对象名就是内容 sha256（已实测），
   * 所以 sha256 字段可以直接填附件 id，去重、`@file/<id>` 引用、HTTP 下载全都照旧工作，
   * 只有字节由 resolveExternal 现场定位。
   *
   * 为什么不复制：同一份字节已经在宿主附件仓里存过一遍（本机实测数百 MB），
   * 再拷进 blobs/ 就是纯重复占用，而且两边生命周期不一致（那边 never deleted，这边有 gc）。
   */
  function link(input = {}) {
    const sha = String(input.sha256 || '').trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(sha)) throw failure(`不是合法 sha256：${input.sha256}`, 'ARG_INVALID')
    if (typeof resolveExternal !== 'function') {
      throw failure('本实例未配置外部字节解析（resolveExternal），不能登记外部引用', 'EXTERNAL_UNAVAILABLE')
    }
    const file = resolveExternal(sha) // 找不到时由解析器抛 ATTACHMENT_NOT_FOUND
    const size = fs.statSync(file).size // 大小以磁盘为准，不接受调用方声明
    const name = sanitizeName(input.name)
    const scope = normalizeScope(input.scope)
    const workId = String(input.workId || 'main')
    const existing = q.byShaName.get(sha, name, scope, workId)
    if (existing) return { ...rowToEntry(existing), deduped: true }

    return insertEntry({
      name,
      mime: input.mime,
      size,
      sha,
      origin: ORIGIN.ATTACHMENT,
      scope,
      workId,
      input,
    })
  }

  function get(ref) {
    const entry = findByRef(ref)
    return entry && !entry.deletedAt ? entry : null
  }

  function open(ref) {
    const entry = get(ref)
    if (!entry) throw failure(`文件不存在：${ref}`, 'FILE_NOT_FOUND')
    const file = bytePath(entry)
    let buffer
    try {
      buffer = fs.readFileSync(file)
    } catch {
      throw failure(`文件字节缺失（可能已被 gc）：${entry.ref}`, 'FILE_BLOB_MISSING')
    }
    if (buffer.length !== entry.size) {
      throw failure(`文件字节与索引不一致（size ${buffer.length} != ${entry.size}）：${entry.ref}`, 'FILE_CORRUPT')
    }
    return { entry, buffer }
  }

  /** 裸字节读取（按 sha256），供「只有 asset 引用、没有具名条目」的场景复用。只看中心 blobs。 */
  function readSha(sha) {
    const key = String(sha || '').toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(key)) throw failure(`不是合法 sha256：${sha}`, 'ARG_INVALID')
    const file = blobPath(key)
    try {
      return { buffer: fs.readFileSync(file), sha256: key }
    } catch {
      return null
    }
  }

  function stream(ref) {
    const entry = get(ref)
    if (!entry) throw failure(`文件不存在：${ref}`, 'FILE_NOT_FOUND')
    const file = bytePath(entry)
    if (!fs.existsSync(file)) throw failure(`文件字节缺失：${entry.ref}`, 'FILE_BLOB_MISSING')
    return { entry, stream: fs.createReadStream(file) }
  }

  /**
   * 目录里找文件：给只有本地路径可用、不会调工具/接口的消费者（browser_upload、office 等）。
   * 一律复制（不硬链接）：物化副本是给消费者写的，绝不能通过共享 inode 改到不可变字节。
   */
  function materialize(ref, { dir } = {}) {
    const entry = get(ref)
    if (!entry) throw failure(`文件不存在：${ref}`, 'FILE_NOT_FOUND')
    const source = bytePath(entry)
    const targetDir = dir ? path.resolve(String(dir)) : tmpDir
    fs.mkdirSync(targetDir, { recursive: true })
    const target = path.join(targetDir, `${entry.fileId}__${entry.name}`)
    try {
      if (fs.statSync(target).size === entry.size) return { entry, path: target, reused: true }
    } catch { /* 不存在，复制 */ }
    fs.copyFileSync(source, target)
    return { entry, path: target, reused: false }
  }

  /** 列表：q 按名字模糊、tag 精确命中、scope/workId 过滤；默认只看未删。 */
  function list(options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 500)
    const where = ['deleted_at IS NULL']
    const params = []
    if (options.scope) { where.push('scope = ?'); params.push(String(options.scope)) }
    if (options.workId) { where.push('work_id = ?'); params.push(String(options.workId)) }
    if (options.sessionId) { where.push('session_id = ?'); params.push(String(options.sessionId)) }
    if (options.q) { where.push('name LIKE ?'); params.push(`%${String(options.q)}%`) }
    if (options.tag) { where.push('tags LIKE ?'); params.push(`%"${String(options.tag)}"%`) }
    const sql = `SELECT * FROM files WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`
    const rows = db.prepare(sql).all(...params, limit)
    return rows.map(rowToEntry)
  }

  function update(ref, patch = {}) {
    const entry = get(ref)
    if (!entry) throw failure(`文件不存在：${ref}`, 'FILE_NOT_FOUND')
    const next = {
      name: patch.name === undefined ? entry.name : sanitizeName(patch.name),
      tags: patch.tags === undefined ? entry.tags : (Array.isArray(patch.tags) ? patch.tags.map(String) : entry.tags),
      meta: patch.meta === undefined ? entry.meta : { ...entry.meta, ...(patch.meta || {}) },
      scope: patch.scope === undefined ? entry.scope : (Object.values(SCOPE).includes(patch.scope) ? patch.scope : entry.scope),
    }
    q.touch.run(next.name, JSON.stringify(next.tags), JSON.stringify(next.meta), next.scope, now(), entry.fileId)
    return get(entry.fileId)
  }

  function remove(ref, { purge = false } = {}) {
    const entry = get(ref)
    if (!entry) return false
    if (purge) {
      q.hardDelete.run(entry.fileId)
      try { fs.rmSync(path.join(libraryDir, `${entry.fileId}__${entry.name}`), { force: true }) } catch { /* 尽力 */ }
      try { fs.rmSync(path.join(tmpDir, `${entry.fileId}__${entry.name}`), { force: true }) } catch { /* 尽力 */ }
      return true
    }
    q.softDelete.run(now(), now(), entry.fileId)
    return true
  }

  function stats() {
    const row = q.stats.get()
    const linkedRow = q.statsLinked.get()
    let blobBytes = 0
    let blobCount = 0
    try {
      for (const name of fs.readdirSync(blobDir)) {
        if (name.includes('.tmp-')) continue
        try { blobBytes += fs.statSync(path.join(blobDir, name)).size; blobCount += 1 } catch { /* 跳过 */ }
      }
    } catch { /* 目录不可读 */ }
    return {
      root,
      entries: row.entries,
      entryBytes: row.bytes,
      blobs: blobCount,
      blobBytes,
      /* 只登记引用的条目：字节不在中心，所以 entryBytes 与 blobBytes 的差额就是省下的占用。 */
      linked: { entries: linkedRow.entries, bytes: linkedRow.bytes },
    }
  }

  /**
   * 清理：过期 tmp 物化副本、无存活条目的孤儿字节、超期软删条目。
   * 只动派生物与无引用的字节，绝不碰被条目引用的 blob；
   * 外部引用（origin=attachment）的字节属于宿主附件仓，这里既不统计也不删除。
   */
  function gc({ tmpMaxAgeMs = 24 * 3600 * 1000, purgeMaxAgeMs = 7 * 24 * 3600 * 1000 } = {}) {
    const ts = now()
    let tmpRemoved = 0
    let blobsRemoved = 0
    let freedBytes = 0
    let entriesPurged = 0

    for (const name of fs.readdirSync(tmpDir)) {
      const file = path.join(tmpDir, name)
      try {
        if (ts - fs.statSync(file).mtimeMs > tmpMaxAgeMs) { fs.rmSync(file, { force: true }); tmpRemoved += 1 }
      } catch { /* 并发删除 */ }
    }

    for (const row of q.staleDeleted.all(ts - purgeMaxAgeMs)) {
      q.hardDelete.run(row.file_id)
      entriesPurged += 1
    }

    for (const name of fs.readdirSync(blobDir)) {
      if (name.includes('.tmp-')) {
        const file = path.join(blobDir, name)
        try {
          if (ts - fs.statSync(file).mtimeMs > 3600 * 1000) { freedBytes += fs.statSync(file).size; fs.rmSync(file, { force: true }) }
        } catch { /* 跳过 */ }
        continue
      }
      if (q.liveBySha.get(name)) continue
      const file = path.join(blobDir, name)
      try {
        freedBytes += fs.statSync(file).size
        fs.rmSync(file, { force: true })
        blobsRemoved += 1
      } catch { /* 并发删除 */ }
    }

    /* library 里指向已消失条目的死链一并清掉（视图可丢，不影响真源）。 */
    for (const name of fs.readdirSync(libraryDir)) {
      const fileId = name.split('__')[0]
      if (q.byId.get(fileId)) continue
      try { fs.rmSync(path.join(libraryDir, name), { force: true }) } catch { /* 跳过 */ }
    }

    return { tmpRemoved, blobsRemoved, entriesPurged, freedBytes }
  }

  function close() {
    try { db.close() } catch { /* 已关闭 */ }
  }

  return {
    root, blobDir, libraryDir, tmpDir,
    put, link, get, open, stream, readSha, list, update, remove, materialize, stats, gc, close,
    blobPath, bytePath,
  }
}