/**
 * 本地作品库 —— 基于 capyclaw 基建的「作品统一管理 / 唯一持久化地基」。
 *
 * 目录（profile 级 plugin-data，升级插件不丢数据）：
 *   <plugin-data>/offline-ddr0/
 *     works.json        作品索引（数组，最新在前）
 *     works.json.bak    上一份完好索引（损坏时自动回退）
 *     meta.json         {schema, highWater}（id 单调不回用）
 *     code/<id>.js      当前作品代码（HTML/会话 包成 work-v1 契约）
 *     code/<id>.v<n>.js 历史版本（update 时留存）
 *     sessions/<id>.json 会话型作品的消息体
 *     inbox/ inbox/done/  投递口 / 已处理（失败件 .bad；.part 后缀 = 投递未完成，不读）
 *     endpoint.json     跨会话发现：API 地址 + inbox 绝对路径
 *     .lock/            跨进程互斥目录（holder.json 记 pid/token；死进程锁自动清理）
 *
 * 稳定性设计（Phase 0 加固，见 docs/STORAGE-MIGRATION.md）：
 *   - 所有写操作在跨进程锁内「重读 → 修改 → 原子写」；拿不到锁 fail-closed 抛
 *     E_LOCK_BUSY（绝不无锁执行），存活持有者的锁永不被抢占。
 *   - 原子写统一走 lib/atomic.mjs（tmp + fsync + rename + 目录 fsync），失败向上抛。
 *   - 索引保留 .bak，损坏时回退 .bak，再不行从 code/ 重建。
 *   - id 单调（highWater），删除后不回用；删除先记 meta.deleted 墓碑再落索引，
 *     崩溃最多留下「可重试的删除」，不会复活已删作品（reconcile 跳过墓碑 id）。
 *   - inbox 摄入幂等：内容 sha256（或显式 idempotency_key） stamped 到 item.ingest_key，
 *     重复投递只归档不入库；半截文件（.part）永不读取。
 *
 * 入库方式（等价）：inbox 丢文件（.json/.html/.htm/.js）或 POST /api/local/works。
 * 会话型：input.session={messages,model,sessionId,title,continueUrl} → 生成会话查看器，
 *   点击即可打开该段会话，并可跳回 DSH 继续与 AI 对话。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { writeFileAtomic, writeJsonAtomic } from './atomic.mjs'
import { wrapHtml, wrapSession, defaultContinueUrl } from './render.mjs'
import { localWire, launchRuntime } from './wire.mjs'
import { inboxCandidates, parseInboxFile, archiveInbox } from './inbox.mjs'

const CODE_EXT = '.js'
const SCHEMA = 2
// 无 holder 的残留锁（旧版本/写入中断）按目录 mtime 判 stale；有 holder 的锁只按
// 持有进程生死判定——存活进程的锁永不抢占， contention 超时 fail-closed。
const LOCK_STALE_MS = 30000
const LOCK_TIMEOUT_MS = 3000
const HOLDER_FILE = 'holder.json'

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    /* 某些环境不支持：退化为空转 */
  }
}

export function createStore({ dir, log } = {}) {
  const worksFile = path.join(dir, 'works.json')
  const bakFile = `${worksFile}.bak`
  const metaFile = path.join(dir, 'meta.json')
  const codeDir = path.join(dir, 'code')
  const sessionDir = path.join(dir, 'sessions')
  const inboxDir = path.join(dir, 'inbox')
  const doneDir = path.join(inboxDir, 'done')
  const lockDir = path.join(dir, '.lock')
  for (const d of [codeDir, sessionDir, doneDir]) {
    try {
      fs.mkdirSync(d, { recursive: true })
    } catch (error) {
      log?.warn?.(`offline-ddr0: 本地库目录创建失败 ${d}: ${error.message}`)
    }
  }

  // ---- 跨进程锁（fail-closed：拿不到锁抛 E_LOCK_BUSY，绝不无锁执行） ----
  const holderFile = path.join(lockDir, HOLDER_FILE)

  function readHolder() {
    try {
      return JSON.parse(fs.readFileSync(holderFile, 'utf8'))
    } catch {
      return null
    }
  }

  function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return error.code === 'EPERM' // 进程存在但无权限发信号
    }
  }

  function lockIsStale() {
    const holder = readHolder()
    if (holder && Number.isInteger(holder.pid)) {
      // 新格式锁：持有进程已死才可抢占；活进程（哪怕写得慢）一律等待。
      return !pidAlive(holder.pid)
    }
    // 无 holder（旧版本锁 / mkdir 后写 holder 前崩溃）：按目录 mtime 判定。
    try {
      return Date.now() - fs.statSync(lockDir).mtimeMs > LOCK_STALE_MS
    } catch {
      return false
    }
  }

  function withLock(fn) {
    const start = Date.now()
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    for (;;) {
      let created = false
      try {
        fs.mkdirSync(lockDir)
        created = true
      } catch { /* 已存在 */ }
      if (created) {
        try {
          fs.writeFileSync(holderFile, JSON.stringify({ pid: process.pid, ts: Date.now(), token }), 'utf8')
        } catch (error) {
          // 连 holder 都写不下：磁盘故障，清掉自己的空锁并立即失败。
          try { fs.rmSync(lockDir, { recursive: true, force: true }) } catch { /* ignore */ }
          throw error
        }
        break
      }
      if (lockIsStale() && lockIsStale()) {
        // 双重校验缩小竞态窗口后清理死锁。残余竞态（校验与删除之间恰好有新持有者）
        // 只在「死进程锁/30s 无主锁」路径上存在，窗口微秒级；finally 的 token 校验
        // 保证不会误删别人的锁。
        try { fs.rmSync(lockDir, { recursive: true, force: true }) } catch { /* 别人先清了 */ }
        continue
      }
      if (Date.now() - start > LOCK_TIMEOUT_MS) {
        const error = new Error('本地库锁竞争超时，请稍后重试')
        error.code = 'E_LOCK_BUSY'
        throw error
      }
      sleepSync(25)
    }
    try {
      return fn()
    } finally {
      // 只删自己仍持有的锁（token 校验），防止误删抢占后的新持有者。
      try {
        const holder = readHolder()
        if (!holder || holder.token === token) {
          fs.rmSync(lockDir, { recursive: true, force: true })
        }
      } catch { /* ignore */ }
    }
  }

  // ---- 索引读取 / 损坏恢复 ----
  function parseIndex(text) {
    const value = JSON.parse(text)
    return Array.isArray(value) ? value.filter((x) => x && typeof x === 'object') : null
  }

  function rebuildFromCode() {
    const items = []
    let files = []
    try {
      files = fs.readdirSync(codeDir)
    } catch {
      return items
    }
    for (const name of files) {
      const m = /^(\d+)\.js$/.exec(name)
      if (!m) continue
      const id = Number(m[1])
      items.push(minimalItem(id))
    }
    items.sort((a, b) => b.id - a.id)
    log?.warn?.(`offline-ddr0: 索引损坏，已从 code/ 重建 ${items.length} 条`)
    return items
  }

  function minimalItem(id) {
    return {
      id,
      ref: `LOCAL-${id}`,
      name: `本地作品 ${id}`,
      tags: '本地',
      emoji: '📦',
      status: 3,
      author: '本地会话',
      author_id: 0,
      description: '',
      brief: '',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      latest_version: 1,
      default_version: 1,
      code_url: `/api/local/works/${id}/code`,
      has_code: true,
      view: { kind: 'code' },
      launch: launchRuntime({ workRef: `LOCAL-${id}`, codeUrl: `/api/local/works/${id}/code` }),
      item_type: 'works',
      is_favorited: true,
      local: true,
    }
  }

  function codeIds() {
    const set = new Set()
    try {
      for (const name of fs.readdirSync(codeDir)) {
        const m = /^(\d+)\.js$/.exec(name)
        if (m) set.add(Number(m[1]))
      }
    } catch { /* ignore */ }
    return set
  }

  // code/ 补齐索引：add 先写 code 再落索引，崩溃时已提交的作品不丢。
  // 墓碑（meta.deleted）里的 id 永不补齐——删除先记墓碑再落索引，
  // 残留的孤儿码文件由启动清扫处理，不会复活已删作品。
  function reconcile(items) {
    const deleted = new Set(readMeta().deleted)
    const have = new Set(items.map((x) => Number(x.id)))
    let added = false
    for (const id of codeIds()) {
      if (!have.has(id) && !deleted.has(id)) {
        items.push(minimalItem(id))
        added = true
      }
    }
    if (added) {
      items.sort((a, b) => b.id - a.id)
      log?.warn?.('offline-ddr0: 索引与 code/ 不一致，已补齐丢失条目')
    }
    return items
  }

  function loadIndex() {
    // 1) 主索引
    try {
      const v = parseIndex(fs.readFileSync(worksFile, 'utf8'))
      if (v) return reconcile(v)
    } catch { /* fallthrough */ }
    // 2) 备份
    try {
      const v = parseIndex(fs.readFileSync(bakFile, 'utf8'))
      if (v) {
        log?.warn?.('offline-ddr0: 主索引损坏，已回退 works.json.bak')
        return reconcile(v)
      }
    } catch { /* fallthrough */ }
    // 3) 从代码重建
    return rebuildFromCode()
  }

  function readMeta() {
    try {
      const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
      return {
        schema: SCHEMA,
        highWater: Number(m.highWater) || 900000,
        deleted: Array.isArray(m.deleted) ? m.deleted.map(Number).filter(Number.isInteger) : [],
      }
    } catch {
      return { schema: SCHEMA, highWater: 900000, deleted: [] }
    }
  }

  function writeMeta(meta) {
    // 原子写 + 失败向上抛：meta 丢失会导致 id 回用/墓碑丢失，绝不静默。
    writeJsonAtomic(metaFile, { schema: SCHEMA, highWater: meta.highWater, deleted: meta.deleted || [] })
  }

  // 内存缓存 + mtime 校验：读多写少，跨进程改动也能及时看到。
  let cache = { mtime: -1, items: loadIndex() }

  // 启动自愈：清扫墓碑对应的孤儿文件 + 过滤索引中残留的墓碑条目。
  // 覆盖 remove 的两类崩溃窗口（墓碑已落但索引未落 / 索引已落但文件未清）。
  // 文件确认清干净后墓碑本身也回收，meta.deleted 不会无限增长。
  // 锁被别的活进程持有（E_LOCK_BUSY）时跳过本轮，下次启动再扫。
  try {
    withLock(() => {
      const meta = readMeta()
      if (!meta.deleted.length) return
      const deleted = new Set(meta.deleted)
      const items = loadIndex()
      const filtered = items.filter((x) => !deleted.has(Number(x.id)))
      for (const num of meta.deleted) sweepFiles(num)
      if (filtered.length !== items.length) persist(filtered)
      const remaining = meta.deleted.filter((num) => !tombstoneClean(num))
      if (remaining.length !== meta.deleted.length) writeMeta({ ...meta, deleted: remaining })
    })
  } catch (error) {
    log?.warn?.(`offline-ddr0: 启动清扫未完成（${error.code || error.message}），下次启动重试`)
  }

  function refresh() {
    let mtime = -1
    try {
      mtime = fs.statSync(worksFile).mtimeMs
    } catch { /* 不存在 */ }
    if (mtime !== cache.mtime) {
      cache = { mtime, items: loadIndex() }
    }
    return cache.items
  }

  function persist(items) {
    // 留一份上一份完好索引，供损坏回退（best-effort：备份失败不阻塞主写入）。
    try {
      if (fs.existsSync(worksFile)) fs.copyFileSync(worksFile, bakFile)
    } catch { /* ignore */ }
    // 原子写 + 失败向上抛：调用方（HTTP 层）据此报错，绝不假装成功。
    writeJsonAtomic(worksFile, items)
    cache = { mtime: fs.statSync(worksFile).mtimeMs, items }
  }

  function now() {
    return new Date().toISOString()
  }

  function nextId(items) {
    const meta = readMeta()
    const maxId = items.reduce((m, it) => Math.max(m, Number(it.id) || 0), 900000)
    const id = Math.max(meta.highWater, maxId) + 1
    // 先落 highWater 再写作品：崩溃最多留下 id 空洞（id 永不回用），不会撞号。
    writeMeta({ ...meta, highWater: id })
    return id
  }

  // ---- 包装器 / wire 映射：已抽层 ----
  // wrapHtml / wrapSession / defaultContinueUrl → lib/render.mjs（表现层）；
  // buildItem → lib/wire.mjs 的 localWire（ddr0 wire 契约单一真源）。
  // 存储层只把渲染产物当字节落盘，不再内嵌 HTML/CSS/JS 模板与字段映射。

  function readSession(id) {
    try {
      return JSON.parse(fs.readFileSync(path.join(sessionDir, `${id}.json`), 'utf8'))
    } catch {
      return null
    }
  }

  function writeSession(id, session) {
    writeJsonAtomic(path.join(sessionDir, `${id}.json`), session)
  }

  // ---- 写操作（锁内重读→修改→原子写） ----
  // addLocked 是锁内实现，供 add / importInbox / importAll 复用（避免嵌套锁）。
  function addLocked(input = {}) {
    const items = loadIndex()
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
    const id = nextId(items)
    const item = localWire(input, id, now())
    writeFileAtomic(path.join(codeDir, id + CODE_EXT), code)
    if (session) writeSession(id, session)
    items.unshift(item)
    persist(items)
    log?.info?.(`offline-ddr0: 本地作品入库 ${item.ref}「${item.name}」`)
    return item
  }

  function add(input = {}) {
    return withLock(() => addLocked(input))
  }

  function update(id, patch = {}) {
    return withLock(() => {
      const items = loadIndex()
      const num = Number(id)
      const item = items.find((x) => Number(x.id) === num)
      if (!item) return null
      for (const key of ['name', 'description', 'tags', 'emoji', 'author']) {
        if (typeof patch[key] === 'string') item[key] = patch[key]
      }
      item.brief = String(item.description || '').replace(/\s+/g, ' ').slice(0, 80)
      const newCode = typeof patch.code === 'string' ? patch.code : (typeof patch.html === 'string' ? wrapHtml(patch.html) : '')
      if (newCode.trim()) {
        // 留存旧版本（两步各自原子；跨文件间隙崩溃最多留下一个孤儿版本文件，
        // 不丢数据——Phase 2 迁入 work-store 事务后彻底关闭该窗口）。
        try {
          const old = fs.readFileSync(path.join(codeDir, num + CODE_EXT), 'utf8')
          writeFileAtomic(path.join(codeDir, `${num}.v${item.latest_version}${CODE_EXT}`), old)
        } catch { /* 旧码读不到就不留版本 */ }
        writeFileAtomic(path.join(codeDir, num + CODE_EXT), newCode)
        item.latest_version += 1
        item.default_version = item.latest_version
      }
      item.updated_at = now()
      persist(items)
      return item
    })
  }

  function addMessages(id, messages) {
    return withLock(() => {
      const items = loadIndex()
      const num = Number(id)
      const item = items.find((x) => Number(x.id) === num)
      if (!item) return null
      const session = readSession(num) || { messages: [] }
      session.messages = [...(session.messages || []), ...(Array.isArray(messages) ? messages : [])]
      session.continueUrl = defaultContinueUrl(session)
      writeSession(num, session)
      writeFileAtomic(path.join(codeDir, num + CODE_EXT), wrapSession(session))
      item.updated_at = now()
      persist(items)
      return item
    })
  }

  // 删除某作品的所有落盘文件（best-effort：残留由下次启动清扫兜底）。
  function sweepFiles(num) {
    try { fs.unlinkSync(path.join(codeDir, num + CODE_EXT)) } catch { /* ignore */ }
    try {
      for (const name of fs.readdirSync(codeDir)) {
        if (name.startsWith(`${num}.v`)) {
          try { fs.unlinkSync(path.join(codeDir, name)) } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    try { fs.unlinkSync(path.join(sessionDir, `${num}.json`)) } catch { /* ignore */ }
  }

  // 墓碑是否已无任何残留文件（可安全回收墓碑本身）。
  function tombstoneClean(num) {
    if (fs.existsSync(path.join(codeDir, num + CODE_EXT))) return false
    if (fs.existsSync(path.join(sessionDir, `${num}.json`))) return false
    try {
      for (const name of fs.readdirSync(codeDir)) {
        if (name.startsWith(`${num}.v`)) return false
      }
    } catch {
      return false // 目录读不到时保守保留墓碑
    }
    return true
  }

  // 墓碑序：先记 meta.deleted（原子），再落索引，最后清文件。
  // 任意一步崩溃都只留下「可重试的删除」：reconcile/启动清扫跳过墓碑 id，
  // 已删作品绝不复活；highWater 保证 id 也不回用。
  function remove(id) {
    return withLock(() => {
      const items = loadIndex()
      const num = Number(id)
      const next = items.filter((x) => Number(x.id) !== num)
      if (next.length === items.length) return false
      const meta = readMeta()
      if (!meta.deleted.includes(num)) meta.deleted.push(num)
      writeMeta(meta) // 墓碑先落盘：此后任何崩溃都不会把该 id 补回索引
      persist(next)
      sweepFiles(num)
      return true
    })
  }

  // ---- 读操作 ----
  function get(id) {
    const num = Number(id)
    return refresh().find((x) => Number(x.id) === num) || null
  }

  function list() {
    return refresh()
  }

  function search(q) {
    const needle = String(q || '').trim().toLowerCase()
    if (!needle) return refresh()
    return refresh().filter((x) =>
      [x.name, x.description, x.tags, x.ref].join(' ').toLowerCase().includes(needle))
  }

  function code(id, version) {
    const num = Number(id)
    const item = get(num)
    const ver = Number(version) || 0
    const file = item && ver && ver < item.latest_version
      ? path.join(codeDir, `${num}.v${ver}${CODE_EXT}`)
      : path.join(codeDir, num + CODE_EXT)
    try {
      return fs.readFileSync(file)
    } catch {
      return null
    }
  }

  function versions(id) {
    const num = Number(id)
    const item = get(num)
    if (!item) return []
    const out = [{ version: item.latest_version, current: true }]
    try {
      for (const name of fs.readdirSync(codeDir)) {
        const m = new RegExp(`^${num}\\.v(\\d+)\\.js$`).exec(name)
        if (m) out.push({ version: Number(m[1]), current: false })
      }
    } catch { /* ignore */ }
    return out.sort((a, b) => b.version - a.version)
  }

  function exportAll() {
    return {
      schema: SCHEMA,
      exported_at: now(),
      works: refresh().map((it) => ({
        ...it,
        code: (code(it.id) || Buffer.from('')).toString('utf8'),
        session: readSession(it.id),
      })),
    }
  }

  // 批量导入：整批一把锁，ingest_key 去重（与 inbox 同一幂等语义），
  // 重复导入同一份导出文件不会翻倍。单条坏件跳过不阻塞整批。
  function importAll(data) {
    const works = Array.isArray(data?.works) ? data.works : []
    if (!works.length) return 0
    return withLock(() => {
      const items = loadIndex()
      const keys = new Set(items.map((x) => String(x.ingest_key || '')).filter(Boolean))
      let n = 0
      for (const w of works) {
        try {
          const codeText = typeof w.code === 'string' ? w.code : ''
          // 无显式键的旧导出按内容寻址兜底，保证同一份导出重复导入不翻倍。
          const key = String(w.idempotency_key || w.ingest_key
            || createHash('sha256').update(codeText || JSON.stringify(w.session || {})).digest('hex'))
          if (keys.has(key)) continue
          const item = addLocked({
            name: w.name,
            description: w.description,
            tags: w.tags,
            emoji: w.emoji,
            author: w.author,
            code: codeText,
            session: w.session || undefined,
            ingest_key: key,
          })
          keys.add(key)
          n += 1
        } catch { /* 单条坏件跳过 */ }
      }
      return n
    })
  }

  // inbox 摄入协议（V2-6）：
  //   - 投递方先写 <name>.part 再 rename 成 <name>；.part 与隐藏文件永不读取，
  //     半截文件不会入库。
  //   - 幂等键 = 显式 idempotency_key（.json 内）或文件内容 sha256；
  //     键已存在 → 只归档不入库（add 成功但 rename 失败的重复投递也安全）。
  //   - 入库与归档在同一把锁内；坏件 rename 成 .bad，不留原地反复重试。
  function importInbox() {
    let imported = 0
    // 协议（候选过滤 / 解析 / 幂等键 / 归档）在 lib/inbox.mjs；
    // 「查重 → 入库 → 归档」的原子提交留在存储层同一把锁内。
    for (const { name, full } of inboxCandidates(inboxDir)) {
      try {
        const { input, key } = parseInboxFile(full, name)
        withLock(() => {
          const items = loadIndex()
          const dup = items.some((x) => String(x.ingest_key || '') === key)
          if (!dup) {
            addLocked({ ...input, ingest_key: key })
            imported += 1
          }
          // 入库成功（或已存在）才归档；rename 失败下轮凭 ingest_key 去重后重试归档。
          archiveInbox(doneDir, full, name)
        })
      } catch (error) {
        log?.warn?.(`offline-ddr0: inbox 入库失败 ${name}: ${error.message}`)
        try {
          archiveInbox(doneDir, full, name, { bad: true })
        } catch { /* 留着下次再试 */ }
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
      return refresh().length
    },
  }
}
