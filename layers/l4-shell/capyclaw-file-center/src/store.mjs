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
import { Readable } from 'node:stream'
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

/** 文件内容的 sha256；读不到就返回 null（调用方按「不是同一份」处理）。 */
function fileSha(file) {
  try { return sha256(fs.readFileSync(file)) } catch { return null }
}

/**
 * 条目在中心自己目录（library / tmp）里的文件名。
 *
 * 带 fileId 前缀：这两个目录是跨会话共享的，同名不同内容必须能并存。
 * 物化到调用方指定的目录时**不用**它——那个目录是调用方自己的命名空间，见 materialize。
 * 命名只有这一份实现：libray 视图、物化、删除清理都必须走这里，否则三处各写一遍就会漂移。
 */
function storageName(entry) {
  return `${entry.fileId}__${entry.name}`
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
 * @param {object} [options.bytes]
 *   可选字节后端（2026-11-30 收敛）：传入 assets 服务的 store，则 blobs/ 的读写交给
 *   asset-service 的内容寻址仓库，本模块只保留「具名条目索引 + @file 引用 + 派生物」。
 *   契约：{ put(buffer, contentType) => Promise<{id}>, get(id) => {data,contentType}|null,
 *           open?(id) => {size,contentType,data?|stream?}|null, has?(id), delete?(id) }，
 *   其中 get/open 必须是同步返回（file 后端满足；workspace 后端也是同步的）。
 *   缺省 undefined —— 保持自持 blobs/ 的旧行为，所有既有调用与测试不受影响。
 */
export function createFileStore({ root, now = () => Date.now(), resolveExternal, bytes } = {}) {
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
      if (fs.statSync(target).size === buffer.length) {
        /* 同长度不代表同内容：复用前重算一次 sha，损坏字节不得被当成有效对象。 */
        if (sha256(fs.readFileSync(target)) === sha) return target
      }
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

  /* ── 可选字节后端（assets 服务 → asset-service 的 file store）─────────────────
   * 收敛动机（2026-11-30）：asset-service 与 file-center 本来各有一套内容寻址仓库——
   * 都是 <dir>/<sha256> + sha 去重 + 原子写 + gc，两份实现各自演进，同一份字节也可能
   * 被两个目录各存一遍。asset-service 已是 `/assets` 的唯一 owner，因此中心把「字节」
   * 这一层交给它，自己只保留索引（files 表）、`@file` 引用与派生物（library/tmp）。
   *
   * 约束：get/open 必须同步返回（file 后端满足；workspace 后端也是同步的），
   * 否则 open/stream/materialize 这些同步 API 会被迫改成 Promise，波及全部调用方。
   * 未注入 bytes 时一切照旧（自持 blobs/），既有调用与测试不受影响。 */
  const externalBytes = bytes && typeof bytes.put === 'function' && typeof bytes.get === 'function' ? bytes : null

  /** 读中心字节（按 sha）。不存在返回 null；外部后端读失败同样折成 null。 */
  function readBlobBytes(sha) {
    if (externalBytes) {
      try { return externalBytes.get(sha)?.data || null } catch { return null }
    }
    try { return fs.readFileSync(blobPath(sha)) } catch { return null }
  }

  /** 打开中心字节：给 HTTP 下载用，优先走后端 open() 的流式旁路。 */
  function openBlobBytes(sha) {
    if (externalBytes) {
      try {
        if (typeof externalBytes.open === 'function') {
          const opened = externalBytes.open(sha)
          if (opened) return opened
        }
        const got = externalBytes.get(sha)
        if (!got) return null
        return { size: got.data.length, contentType: got.contentType, data: got.data }
      } catch { return null }
    }
    try {
      const st = fs.statSync(blobPath(sha))
      if (!st.isFile()) return null
      return { size: st.size, stream: fs.createReadStream(blobPath(sha)) }
    } catch { return null }
  }

  /** 字节入库：返回内容 sha。外部后端负责去重/原子写/自己的 gc。 */
  async function writeBytes(buffer, mime) {
    const sha = sha256(buffer)
    if (externalBytes) {
      const id = String((await externalBytes.put(buffer, mime || 'application/octet-stream'))?.id || '')
      if (id && id !== sha) throw failure(`字节后端返回的 id 与内容 sha256 不一致：${id} != ${sha}`, 'FILE_CORRUPT')
      return sha
    }
    writeBlob(buffer, sha)
    return sha
  }

  /** 把某条目的字节复制到目标路径（物化用）：附件走真实路径，中心字节走字节后端。 */
  function copyEntryBytes(entry, target) {
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    if (entry.origin !== ORIGIN.ATTACHMENT && !externalBytes) {
      try {
        fs.copyFileSync(blobPath(entry.sha256), tmp)
        fs.renameSync(tmp, target)
        return
      } catch (error) {
        try { fs.rmSync(tmp, { force: true }) } catch { /* 忽略 */ }
        throw error
      }
    }
    const buffer = entry.origin === ORIGIN.ATTACHMENT
      ? fs.readFileSync(bytePath(entry))
      : readBlobBytes(entry.sha256)
    if (!buffer) throw failure(`文件字节缺失：${entry.ref}`, 'FILE_BLOB_MISSING')
    try {
      fs.writeFileSync(tmp, buffer)
      fs.renameSync(tmp, target)
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* 忽略 */ }
      throw error
    }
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
      const target = path.join(libraryDir, storageName(entry))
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
  function insertEntry({ name, mime, size, sha, origin, scope, workId, input }, { sync = true } = {}) {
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
    if (sync) syncLibrary(entry)
    return entry
  }

  /** 去重 + 插入在同一个 SQLite IMMEDIATE 事务里完成：同进程并发/跨进程写者都不会插出重复条目。 */
  function insertDeduped(fields) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const existing = q.byShaName.get(fields.sha, fields.name, fields.scope, fields.workId)
      if (existing) {
        db.exec('COMMIT')
        return { ...rowToEntry(existing), deduped: true }
      }
      const entry = insertEntry(fields, { sync: false })
      db.exec('COMMIT')
      syncLibrary(entry)
      return entry
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* 忽略 */ }
      throw error
    }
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

    await writeBytes(data, input.mime)
    /* await 期间（外部字节后端）另一个请求可能已插入同一条目：事务内再查一次并插入。 */
    return insertDeduped({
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

    return insertDeduped({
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
    /* 附件引用走 resolveExternal 的真实路径；中心字节走可注入的字节后端。 */
    let buffer
    if (entry.origin === ORIGIN.ATTACHMENT) {
      /* 路径解析放在 try 外面：附件不存在时 resolveExternal 抛 ATTACHMENT_NOT_FOUND，
       * 这个错误码必须原样冒给调用方（历史契约），不能被下面的读失败统一折成 FILE_BLOB_MISSING。 */
      const file = bytePath(entry)
      try {
        buffer = fs.readFileSync(file)
      } catch {
        throw failure(`文件字节缺失（可能已被 gc）：${entry.ref}`, 'FILE_BLOB_MISSING')
      }
    } else {
      buffer = readBlobBytes(entry.sha256)
      if (!buffer) throw failure(`文件字节缺失（可能已被 gc）：${entry.ref}`, 'FILE_BLOB_MISSING')
    }
    if (buffer.length !== entry.size) {
      throw failure(`文件字节与索引不一致（size ${buffer.length} != ${entry.size}）：${entry.ref}`, 'FILE_CORRUPT')
    }
    return { entry, buffer }
  }

  /** 裸字节读取（按 sha256），供「只有 asset 引用、没有具名条目」的场景复用。中心字节或外部后端。 */
  function readSha(sha) {
    const key = String(sha || '').toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(key)) throw failure(`不是合法 sha256：${sha}`, 'ARG_INVALID')
    const buffer = readBlobBytes(key)
    return buffer ? { buffer, sha256: key } : null
  }

  function stream(ref) {
    const entry = get(ref)
    if (!entry) throw failure(`文件不存在：${ref}`, 'FILE_NOT_FOUND')
    if (entry.origin === ORIGIN.ATTACHMENT) {
      const file = bytePath(entry)
      if (!fs.existsSync(file)) throw failure(`文件字节缺失：${entry.ref}`, 'FILE_BLOB_MISSING')
      return { entry, stream: fs.createReadStream(file) }
    }
    const opened = openBlobBytes(entry.sha256)
    if (!opened) throw failure(`文件字节缺失：${entry.ref}`, 'FILE_BLOB_MISSING')
    return { entry, stream: opened.stream || Readable.from(opened.data) }
  }

  /**
   * 目录里找文件：给只有本地路径可用、不会调工具/接口的消费者（browser_upload、office、present 等）。
   * 一律复制（不硬链接）：物化副本是给消费者写的，绝不能通过共享 inode 改到不可变字节。
   *
   * 两种目标目录，两种命名：
   * - 缺省（中心 tmp）：跨会话共用，必须保证唯一 → 用带 fileId 前缀的 storageName。
   * - 显式 dir：调用方自己的命名空间（交付物目录、附件目录、导入目录）→ 优先用原始文件名。
   *   调用方拿这个路径去 present / 发信 / 展示，`f_xxx__` 前缀既难看又和入库名对不上，
   *   会诱使它为了干净名字把同一份产物再导出一次。同名但内容不同则退回带前缀的名字，
   *   绝不覆盖别人的文件。
   */
  function materialize(ref, { dir } = {}) {
    const entry = get(ref)
    if (!entry) throw failure(`文件不存在：${ref}`, 'FILE_NOT_FOUND')
    const explicit = dir != null && String(dir).trim() !== ''
    const targetDir = explicit ? path.resolve(String(dir)) : tmpDir
    fs.mkdirSync(targetDir, { recursive: true })

    if (explicit) {
      const clean = path.join(targetDir, entry.name)
      if (!fs.existsSync(clean)) {
        copyEntryBytes(entry, clean)
        return { entry, path: clean, reused: false }
      }
      if (fileSha(clean) === entry.sha256) return { entry, path: clean, reused: true }
    }

    const target = path.join(targetDir, storageName(entry))
    try {
      if (fs.statSync(target).size === entry.size && fileSha(target) === entry.sha256) {
        return { entry, path: target, reused: true }
      }
    } catch { /* 不存在，复制 */ }
    copyEntryBytes(entry, target)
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
      try { fs.rmSync(path.join(libraryDir, storageName(entry)), { force: true }) } catch { /* 尽力 */ }
      try { fs.rmSync(path.join(tmpDir, storageName(entry)), { force: true }) } catch { /* 尽力 */ }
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
      /* 字节层归属：assets=交给 asset-service 的内容寻址仓库；blobs=自持（未注入后端）。 */
      bytesBackend: externalBytes ? 'assets' : 'blobs',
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

    /* 字节清理：外部后端时由 asset-service 自己负责（它知道真实引用集），
     * 这里只清派生物与索引条目，绝不猜测别人目录里的字节该不该删。 */
    if (!externalBytes) {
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
    bytesBackend: externalBytes ? 'assets' : 'blobs',
    put, link, get, open, stream, readSha, list, update, remove, materialize, stats, gc, close,
    blobPath, bytePath,
  }
}
