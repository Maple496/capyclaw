/**
 * WorkStoreRepository —— LocalWorkRepository 契约的 work-store（SQLite）实现。
 *
 * Phase 2：把本地作品从 JSON 文件库迁到 @capyclaw/work-store 唯一真源。
 * 装配层（plugin.mjs）面向 repository.mjs 的同一份契约编程，JSON↔work-store 切换零改。
 *
 * 数据映射（docs/STORAGE-MIGRATION.md §3）：
 *   - suite 固定 'ddr0-local'（区别预装 'ddr0' 与 PPT 'ppt'，桥接层据此分流不重复计数）。
 *   - 显式 id = ddr0-local:<kind>:<N>，kind=session|work，N 为对外数字 id（900000+ 段）。
 *     会话型也用数字 N 而非 sessionId：sessionId 可空/可重，作自然键会撞键（文档已注明修订）。
 *   - meta.ddr0 = 完整 wire item（localWire 产物）：list/get 直接回它，保证 exportAll 逐字节兼容。
 *   - meta.ddr0_id = N：数字 id 冗余存一份，供 nextId 扫描与桥接分流。
 *   - doc = {title, code, session}：code 为当前码（live），session 为会话消息体。
 *   - 版本 k payload = {code}（第 k 版当时的当前码）；current_version == meta.ddr0.latest_version。
 *     add→saveVersion 得 v1；update(新码)→saveVersion 升版（旧当前码自动成归档版）；
 *     addMessages 只重写 live code 不升版（与 JSON 语义一致）。
 *   - highWater → work_meta 'ddr0.highWater'（id 单调不回用，与作品同事务提交不会滞后）。
 *   - 摄入幂等台账 → work_journal type:'ingest'（V2-6）；addLocked 有 ingest_key 即记账，
 *     importAll/importInbox 据此去重，迁移时回填历史件。
 *   - remove → purgeWork（硬删 + tombstone）；highWater 不回落，id 永不回用。
 *
 * 并发与原子性：所有组合写走 store.tx（单事务，V2-2）；SQLite WAL + busy_timeout 兜底跨进程。
 * 错误约定与 JSON 版一致：E_NO_CODE→400；写失败向上抛（tx 回滚），绝不静默。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { wrapHtml, wrapSession, defaultContinueUrl } from './render.mjs'
import { localWire } from './wire.mjs'
import { inboxCandidates, parseInboxFile, archiveInbox } from './inbox.mjs'

const SUITE = 'ddr0-local'
const SCHEMA = 2
const ID_BASE = 900000
const nowIso = () => new Date().toISOString()
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const tagsArr = (item) => String((item && item.tags) || '').split(/[,，\s]+/).filter(Boolean)
const workIdOf = (kind, num) => `${SUITE}:${kind}:${num}`

/**
 * @param {{ store: object, dir: string, log?: object }} opts
 *   store = ctx.workStore 服务（assertServiceApi 校验后的 work-store API）；
 *   dir   = profile 级 plugin-data/offline-ddr0（inbox/done/endpoint.json 仍落这里）。
 */
export function createWorkStoreRepository({ store, dir, log } = {}) {
  if (!store || typeof store.tx !== 'function') throw new Error('createWorkStoreRepository 需要 work-store 服务（含 tx）')
  const inboxDir = path.join(dir, 'inbox')
  const doneDir = path.join(inboxDir, 'done')
  for (const d of [inboxDir, doneDir]) {
    try { fs.mkdirSync(d, { recursive: true }) } catch (error) {
      log?.warn?.(`offline-ddr0: 目录创建失败 ${d}: ${error.message}`)
    }
  }

  /* ---- 目录读取 ---- */

  // 分页取全量（listWorks 单页上限 500）；上限 200 页防失控。
  function allWorks() {
    const out = []
    const PAGE = 500
    for (let page = 0; page < 200; page += 1) {
      const res = store.listWorks({ suite: SUITE, limit: PAGE, offset: page * PAGE, sort: 'created' })
      const batch = (res && res.items) || []
      out.push(...batch)
      const total = Number(res && res.total)
      if (batch.length < PAGE || (Number.isFinite(total) && out.length >= total)) break
    }
    return out
  }

  // 数字 id → works 行：kind 未知，work/session 两个显式 id 各点查一次（N 全局唯一，仅一存在）。
  function resolve(id) {
    const n = Number(id)
    if (!Number.isFinite(n)) return null
    const w = store.getWork(workIdOf('work', n)) || store.getWork(workIdOf('session', n))
    if (!w || w.deletedAt) return null
    return w
  }

  function nextId() {
    const hw = Number(store.getMeta('ddr0.highWater', ID_BASE)) || ID_BASE
    let maxId = ID_BASE
    for (const w of allWorks()) maxId = Math.max(maxId, Number(w.meta && w.meta.ddr0_id) || 0)
    const id = Math.max(hw, maxId) + 1
    // 先落 highWater 再写作品（同事务）：崩溃最多留 id 空洞，绝不撞号/回用。
    store.setMeta('ddr0.highWater', id)
    return id
  }

  /* ---- 写操作（tx 内重读→修改→原子提交） ---- */

  // tx 内实现，供 add / importAll / importInbox 复用（避免嵌套 tx）。
  function addLocked(input = {}) {
    let code = typeof input.code === 'string' ? input.code : ''
    const html = typeof input.html === 'string' ? input.html : ''
    const session = input.session && typeof input.session === 'object' ? input.session : null
    if (session) {
      session.continueUrl = defaultContinueUrl(session)
      code = wrapSession(session)
    } else if (!code && html) {
      code = wrapHtml(html)
    }
    if (!code.trim()) {
      const error = new Error('需要 code / html / session 之一')
      error.code = 'E_NO_CODE'
      throw error
    }
    const num = nextId()
    const kind = session ? 'session' : 'work'
    const id = workIdOf(kind, num)
    const item = localWire(input, num, nowIso())
    store.ensureWork({
      id, suite: SUITE, kind, sessionId: String(num),
      title: item.name, brief: item.brief, tags: tagsArr(item), status: 3,
      meta: { ddr0: item, ddr0_id: num },
    })
    store.writeState(id, { title: item.name, code, session: session || undefined })
    const v = store.saveVersion(id, { code })
    item.latest_version = v.version
    item.default_version = v.version
    store.updateWork(id, { meta: { ddr0: item, ddr0_id: num } })
    if (item.ingest_key) store.appendJournal(id, { type: 'ingest', ingest_key: item.ingest_key })
    log?.info?.(`offline-ddr0: 本地作品入库 ${item.ref}「${item.name}」`)
    return item
  }

  function add(input = {}) {
    return store.tx(() => addLocked(input))
  }

  function update(id, patch = {}) {
    return store.tx(() => {
      const work = resolve(id)
      if (!work) return null
      const item = { ...work.meta.ddr0 }
      for (const key of ['name', 'description', 'tags', 'emoji', 'author']) {
        if (typeof patch[key] === 'string') item[key] = patch[key]
      }
      item.brief = String(item.description || '').replace(/\s+/g, ' ').slice(0, 80)
      const newCode = typeof patch.code === 'string' ? patch.code : (typeof patch.html === 'string' ? wrapHtml(patch.html) : '')
      if (newCode.trim()) {
        const doc = store.readState(work.id) || {}
        store.writeState(work.id, { ...doc, title: item.name, code: newCode })
        // 旧当前码已是上一版快照；saveVersion 升版并把指针挪过去（单事务，无跨文件崩溃窗口）。
        const v = store.saveVersion(work.id, { code: newCode })
        item.latest_version = v.version
        item.default_version = v.version
      }
      item.updated_at = nowIso()
      store.updateWork(work.id, { title: item.name, brief: item.brief, tags: tagsArr(item), meta: { ...work.meta, ddr0: item } })
      return item
    })
  }

  function addMessages(id, messages) {
    return store.tx(() => {
      const work = resolve(id)
      if (!work) return null
      const item = { ...work.meta.ddr0 }
      const doc = store.readState(work.id) || {}
      const session = doc.session || { messages: [] }
      session.messages = [...(session.messages || []), ...(Array.isArray(messages) ? messages : [])]
      session.continueUrl = defaultContinueUrl(session)
      const code = wrapSession(session)
      store.writeState(work.id, { ...doc, title: item.name, code, session })
      item.updated_at = nowIso()
      store.updateWork(work.id, { meta: { ...work.meta, ddr0: item } })
      return item
    })
  }

  function remove(id) {
    return store.tx(() => {
      const work = resolve(id)
      if (!work) return false
      // 硬删 + tombstone；highWater 不回落，id 不回用。无 code/ 目录，故无「复活」问题。
      store.purgeWork(work.id)
      return true
    })
  }

  /* ---- 读操作 ---- */

  function get(id) {
    const work = resolve(id)
    return (work && work.meta && work.meta.ddr0) || null
  }

  function list() {
    return allWorks()
      .map((w) => w.meta && w.meta.ddr0)
      .filter(Boolean)
      .sort((a, b) => Number(b.id) - Number(a.id))
  }

  function search(q) {
    const needle = String(q || '').trim().toLowerCase()
    if (!needle) return list()
    return list().filter((x) =>
      [x.name, x.description, x.tags, x.ref].join(' ').toLowerCase().includes(needle))
  }

  function code(id, version) {
    const work = resolve(id)
    if (!work) return null
    const ver = Number(version) || 0
    if (ver && ver < work.currentVersion) {
      const v = store.getVersion(work.id, ver)
      const c = v && v.payload && v.payload.code
      return typeof c === 'string' ? Buffer.from(c, 'utf8') : null
    }
    const doc = store.readState(work.id)
    const c = doc && doc.code
    return typeof c === 'string' ? Buffer.from(c, 'utf8') : null
  }

  function versions(id) {
    const work = resolve(id)
    if (!work) return []
    return store.listVersions(work.id).map((v) => ({ version: v.version, current: v.version === work.currentVersion }))
  }

  function readSession(id) {
    const work = resolve(id)
    if (!work) return null
    const doc = store.readState(work.id)
    return (doc && doc.session) || null
  }

  /* ---- 批量 / 摄入 ---- */

  function exportAll() {
    return {
      schema: SCHEMA,
      exported_at: nowIso(),
      works: list().map((it) => ({
        ...it,
        code: (code(it.id) || Buffer.from('')).toString('utf8'),
        session: readSession(it.id),
      })),
    }
  }

  // 批量导入：整批一个 tx，ingest_key 去重（与 inbox 同一幂等语义），单条坏件跳过。
  function importAll(data) {
    const works = Array.isArray(data && data.works) ? data.works : []
    if (!works.length) return 0
    return store.tx(() => {
      const keys = new Set(allWorks().map((w) => String((w.meta && w.meta.ddr0 && w.meta.ddr0.ingest_key) || '')).filter(Boolean))
      let n = 0
      for (const w of works) {
        try {
          const codeText = typeof w.code === 'string' ? w.code : ''
          const key = String(w.idempotency_key || w.ingest_key
            || sha256(codeText || JSON.stringify(w.session || {})))
          if (keys.has(key)) continue
          addLocked({
            name: w.name, description: w.description, tags: w.tags, emoji: w.emoji, author: w.author,
            code: codeText, session: w.session || undefined, ingest_key: key,
          })
          keys.add(key)
          n += 1
        } catch { /* 单条坏件跳过 */ }
      }
      return n
    })
  }

  // inbox 摄入协议（V2-6）：协议在 lib/inbox.mjs；「查重→入库→归档」原子提交在一个 tx 内。
  function importInbox() {
    let imported = 0
    const keys = new Set(allWorks().map((w) => String((w.meta && w.meta.ddr0 && w.meta.ddr0.ingest_key) || '')).filter(Boolean))
    for (const { name, full } of inboxCandidates(inboxDir)) {
      try {
        const { input, key } = parseInboxFile(full, name)
        store.tx(() => {
          const needle = `"ingest_key":${JSON.stringify(key)}`
          const dup = keys.has(key) || store.findJournal('ingest', needle, 1).length > 0
          if (!dup) {
            addLocked({ ...input, ingest_key: key })
            keys.add(key)
            imported += 1
          }
          archiveInbox(doneDir, full, name)
        })
      } catch (error) {
        log?.warn?.(`offline-ddr0: inbox 入库失败 ${name}: ${error.message}`)
        try { archiveInbox(doneDir, full, name, { bad: true }) } catch { /* 留着下次再试 */ }
      }
    }
    return imported
  }

  return {
    dir,
    inboxDir,
    add,
    update,
    addMessages,
    get,
    remove,
    code,
    versions,
    list,
    search,
    exportAll,
    importAll,
    importInbox,
    readSession,
    get count() {
      return store.listWorks({ suite: SUITE, limit: 1 }).total
    },
  }
}

export { SUITE as LOCAL_SUITE }