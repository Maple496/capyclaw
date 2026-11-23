/**
 * 会话级 store：**每个会话一份独立 deck**。
 *
 * 之前 `ctx.store` 是一个 `BridgeStore` 单例，于是两个会话打开工作台看到的是
 * 同一份稿子——地址按会话分了也没用，内容还是同一份。这里把「哪份稿子」变成
 * 请求期属性：
 *
 *   - 请求带会话（`/s/<会话id>/…` 被 service-host 剥掉后落在 `req.sessionId`）
 *     → 用该会话的 store；
 *   - 请求不带会话（MCP 工具）→ 用「最近聚焦的那个窗口」的会话，也就是用户此刻
 *     正在看的会话；
 *   - 都没有 → `default` 那份，保证升级前就存在的稿子还在。
 *
 * **存储形态对齐 DSH 会话**：一个会话一个目录，目录名就是 DSH 的会话 id。
 * 在 DSH 里落在 `$DSH_HOME/ppt-sessions/<会话id>/`（默认 `~/.dsh/ppt-sessions/`），
 * 里面是 `deck.json`（当前状态快照）+ `journal.jsonl`（append-only 追加日志）+
 * `checkpoints/`——和 `~/.dsh/sessions/<workspace>/<会话id>/session.v4.jsonl.zstd`
 * 一一对应，人能直接翻，删一个目录就清掉一个会话的稿子。
 *
 * 不写进 DSH 自己的 `sessions/` 目录：那个目录归 DSH 管（清理/迁移会话都在动它），
 * 插件往里写不在 ABI 承诺里，容易在 DSH 升级时被一起带走。
 *
 * 旧数据迁移（只做一次，`<sessionsHome>/.seeded` 标记）：
 *   1. 上一版的 `<sessionsHome>/<会话id>/state.json`；
 *   2. 再上一版 work store 里的 `sessions/<会话id>/state.json`；
 *   3. 拆库前的全局 `state.json`（文件 `<hostDir>/state.json` 或 work 里的 `state.json`）。
 *
 * 租约天然隔离：每份 store 有自己的 doc（`documentKey: 'deck'` 不变），owner 写在
 * 各自的 doc 里，两个会话可以同时各有一个活着的编辑器。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BridgeStore } from './index.mjs'
import { projectPptCheckpoint } from './shape.mjs'
import { currentSession, sessionContext } from '../session-context.mjs'
import { isOwnerLive, isShadowOwner } from '@capyclaw/document-workbench/session'

export const DEFAULT_SESSION = 'default'
export const DECK_FILE = 'deck.json'

/* 空闲 TTL 驱逐：store 常驻整份内存 deck（含 base64 图时可能很大），旧实现缓存只增不减，
 * 内存随会话数无界。这里周期性驱逐「空闲足够久」的实例，但驱逐前排空写队列并 fsync 落盘，
 * 驱逐后保留 metadata-only 快照，让 sessions() 列表与影子对账仍看得到该会话（不复活实例）。
 * 活跃保护：有 pending 写或挂着长轮询 watcher 的实例永不驱逐；单实例由「flush 后才删」保证。 */
export const IDLE_TTL_MS = 5 * 60 * 1000
export const EVICT_INTERVAL_MS = 60 * 1000

/** 会话目录的根：DSH 里是 `$DSH_HOME/ppt-sessions`，独立运行是 `<hostDir>/sessions`。 */
export function sessionsHomeFor({ hostDir, embedded = false, env = process.env } = {}) {
  const explicit = String(env.PPT_SESSIONS_HOME || '').trim()
  if (explicit) return path.resolve(explicit)
  if (embedded) return path.join(path.resolve(env.DSH_HOME || path.join(os.homedir(), '.dsh')), 'ppt-sessions')
  return path.join(path.resolve(hostDir || '.'), 'sessions')
}
/* 与 gateway / service-host 的会话段同一形状，避免目录穿越。 */
const SID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/

export function normalizeSessionId(value) {
  const sid = String(value || '').trim()
  return SID_RE.test(sid) ? sid : ''
}

/* (workId, key, …) 形态的方法：只把这些的键前缀化，别的照原样绑定，
 * 免得把 `ensureWork(workId, options)` 的 options 当成键。 */
const KEYED_METHODS = new Set(['put', 'putJson', 'get', 'getJson', 'append', 'delete', 'tail'])

/**
 * 给 workspace 客户端套一层会话前缀。现在只用来**读旧数据**：上一版把每个会话的
 * deck 存在 work 里的 `sessions/<会话id>/state.json` 键上，迁移时按同样的前缀取回来。
 */
export function scopedWorkspaceClient(client, prefix) {
  return new Proxy(client, {
    get(target, prop) {
      if (prop === 'list') {
        /* checkpoint 列表要过滤，否则一个会话会看到所有会话的检查点。 */
        return (workId, ...rest) => target.list(workId, ...rest)
          .filter((item) => item && typeof item.key === 'string' && item.key.startsWith(prefix))
          .map((item) => ({ ...item, key: item.key.slice(prefix.length) }))
      }
      const value = target[prop]
      if (typeof value !== 'function') return value
      if (!KEYED_METHODS.has(prop)) return value.bind(target)
      return (workId, key, ...rest) => value.call(target, workId, prefix + key, ...rest)
    },
  })
}

export class SessionStores {
  constructor({ hostDir, backend = null, sessionsHome = '', getWorkStore = null,
    idleTtlMs = IDLE_TTL_MS, evictIntervalMs = EVICT_INTERVAL_MS, autoEvict = true } = {}) {
    if (!hostDir) throw new Error('SessionStores 需要 hostDir')
    this.hostDir = hostDir
    /* 真机形态下 DSH 会塞一个 workspace 后端进来。它现在只当「旧数据的来源」用：
     * 新数据一律写本地会话目录，形态才和 DSH 会话一致、也能直接翻。 */
    this.backend = backend || null
    /* embedded 只认真实 workspace 后端（带 client）：测试注入的内存后端不是
     * 宿主内嵌形态，必须留在 hostDir/sessions 里，否则多个测试 relay 会共用
     * $DSH_HOME/ppt-sessions 的全局 default 文档，互相串写。 */
    this.sessionsHome = sessionsHome
      ? path.resolve(sessionsHome)
      : sessionsHomeFor({ hostDir, embedded: !!(backend && backend.client) })
    this.active = ''
    this.cache = new Map()
    /* 通用作品底座（@capyclaw/work-store）的懒解析器：宿主 provide 了 ctx.workStore
     * 就由 relay 的 prepare 钩子塞进来。解析成功 ⇒ deck 落 SQLite 作品库；解析不到
     * （独立运行 / 底座未装载 / 版本不符）⇒ 优雅降级回文件后端，行为与从前完全一致。 */
    this.getWorkStore = getWorkStore
    this._workStore = null
    this.sanitizer = null
    /* 空闲驱逐跟踪：_lastUsed 记每键最近一次 forSession 访问；_known 是 metadata-only 注册表
     * （永不缩，sessions() 由它派生）；_meta 存被驱逐会话的轻量快照（内容计数 + owner），
     * 供影子对账在不复活实例的前提下仍能看到该会话。 */
    this.idleTtlMs = Number.isFinite(idleTtlMs) ? idleTtlMs : IDLE_TTL_MS
    this.evictIntervalMs = Number.isFinite(evictIntervalMs) ? evictIntervalMs : EVICT_INTERVAL_MS
    this._lastUsed = new Map()
    this._known = new Set()
    this._meta = new Map()
    this._evicting = false
    this._disposed = false
    this._evictTimer = null
    if (autoEvict && this.idleTtlMs > 0 && this.evictIntervalMs > 0) {
      this._evictTimer = setInterval(() => { this.evictIdleNow().catch(() => {}) }, this.evictIntervalMs)
      this._evictTimer.unref?.()
    }
  }

  /** relay prepare 钩子在 createStore 之后、首个请求之前塞入懒解析器。 */
  setWorkStore(getter) {
    this.getWorkStore = getter || null
    this._workStore = null
    /* 解析器换了，旧句柄绑定的每会话 store 一律作废，下次访问重建。 */
    this._snapshotAllToMeta()
    this.cache.clear()
    this._lastUsed.clear()
  }

  /** 落盘净化器（base64 闸）：由 relay prepare 注入，绑定 assetStore + urlBase。 */
  setDeckSanitizer(fn) {
    this.sanitizer = typeof fn === 'function' ? fn : null
  }

  /**
   * 现取并校验底座服务（major 1）。**不缓存死句柄**：work-store 被宿主重载
   * （disable→enable）后是一个全新实例，旧实例的 SQLite statements 已 finalize，
   * 拿着旧句柄只会一直撞 "statement has been finalized"。所以每次现取当前服务，
   * 与上次比对身份——拿到不同的有效实例（首次解析 或 宿主重载）就清空每会话缓存，
   * 让下一次 create 用新底座重建 backend。暂取不到（null / 重载窗口）时保留旧缓存，
   * 避免抖动；未就绪下次再试。
   */
  resolveWorkStore() {
    let ws = null
    try {
      const cur = typeof this.getWorkStore === 'function' ? this.getWorkStore() : this.getWorkStore
      if (cur && cur.api && cur.api.name === 'workStore' && typeof cur.backendFor === 'function'
        && String(cur.api.version || '1.0.0').split('.')[0] === '1') {
        ws = cur
      }
    } catch { /* 解析失败就当没有底座，降级文件 */ }
    if (ws && ws !== this._workStore) {
      this._workStore = ws
      this._snapshotAllToMeta()
      this.cache.clear()
      this._lastUsed.clear()
    }
    return this._workStore || null
  }

  /** 已经出现过的会话（不含 fallback）。由 _known 注册表派生：实例被空闲驱逐后
   * 会话仍列得出（metadata-only），不会从列表里静默消失。 */
  sessions() {
    return [...this._known].filter((key) => key !== DEFAULT_SESSION)
  }

  /** 拆库前那份全局稿子归了哪个会话（没迁过就是空串）。 */
  legacySeedOwner() {
    try {
      return fs.readFileSync(path.join(this.sessionsHome, '.seeded'), 'utf8').trim()
    } catch { return '' }
  }

  /** 当前请求解析到的会话键（不带 store）。 */
  currentKey() {
    return normalizeSessionId(currentSession()) || normalizeSessionId(this.active) || DEFAULT_SESSION
  }

  activeSession() {
    return this.active
  }

  /** 记下「用户现在在看哪个会话的窗口」。 */
  setActive(value) {
    const sid = normalizeSessionId(value)
    if (sid) this.active = sid
    return this.active
  }

  forSession(value) {
    const key = normalizeSessionId(value) || DEFAULT_SESSION
    /* 命中缓存也要先验底座新鲜度：缓存里的 store 绑的是解析时的 backend，
     * 底座重载后必须作废重建，否则一直撞 finalized statements。 */
    this.resolveWorkStore()
    let store = this.cache.get(key)
    if (!store) {
      store = this.create(key)
      this.cache.set(key, store)
      /* 活实例接管：丢弃驱逐期的元数据快照，对账改读实时 doc。 */
      this._meta.delete(key)
    }
    this._known.add(key)
    this._lastUsed.set(key, Date.now())
    return store
  }

  /** 会话目录：`<sessionsHome>/<会话id>/`，和 DSH 的会话目录一一对应。 */
  sessionDir(key) {
    return path.join(this.sessionsHome, key)
  }

  create(key) {
    const dir = this.sessionDir(key)
    const file = path.join(dir, DECK_FILE)
    const ws = this.resolveWorkStore()
    if (ws) {
      /* 底座形态：deck 落 SQLite 作品库（自然键 ppt:deck:<会话id>）。
       * 旧文件数据在首次访问时一次性导入（只读种子，不覆盖已有库数据），
       * 旧 deck.json 保留作备份。文件专属的崩溃安全由 SQLite WAL 接管。 */
      const backend = ws.backendFor({ suite: 'ppt', kind: 'deck', sessionId: key, transform: this.sanitizer, project: projectPptCheckpoint })
      this.seedIntoDb(key, file, backend)
      return new BridgeStore({ backend })
    }
    this.seed(key, file)
    return new BridgeStore(file)
  }

  /** 把旧文件/三级 seed 数据导入 SQLite（仅当库里还没有这份作品时）。 */
  seedIntoDb(key, file, backend) {
    try {
      if (backend.readState() != null) return
      const state = readJson(file) || this.readSeed(key)
      if (!state) return
      backend.writeState(state)
    } catch { /* 导入失败就当新会话，不能因此起不来 */ }
  }

  /**
   * 升级迁移：把旧位置的稿子搬到新的会话目录。
   * 顺序是「越新越优先」——上一版已经按会话分过，那份最准；全局 state.json 只在
   * 第一次出现会话时给一次，免得每个新会话都抄一遍别人的稿子。
   */
  seed(key, file) {
    try {
      if (fs.existsSync(file)) return
      const state = this.readSeed(key)
      if (!state) return
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(state), 'utf8')
    } catch { /* 迁移失败就当新会话，不能因此起不来 */ }
  }

  readSeed(key) {
    /* 1) 上一版的文件布局：<sessionsHome>/<会话id>/state.json */
    const previous = path.join(this.sessionDir(key), 'state.json')
    const fromFile = readJson(previous)
    if (fromFile) return fromFile

    /* 2) 更早一版：work store 里按会话前缀的键。 */
    const backend = this.backend
    if (backend && typeof backend.client?.getJson === 'function') {
      try {
        const scoped = scopedWorkspaceClient(backend.client, `sessions/${key}/`)
        const scopedState = scoped.getJson(backend.workId, 'state.json', null)
        if (scopedState) return scopedState
      } catch { /* 读不到就当没有 */ }
    }

    /* 3) 拆库前的全局稿子：只给第一个出现的会话，写 .seeded 记住。 */
    const marker = path.join(this.sessionsHome, '.seeded')
    if (fs.existsSync(marker)) return null
    const legacyFile = readJson(path.join(this.hostDir, 'state.json'))
    let legacy = legacyFile
    if (!legacy && backend && typeof backend.client?.getJson === 'function') {
      try { legacy = backend.client.getJson(backend.workId, 'state.json', null) } catch { legacy = null }
    }
    if (!legacy) return null
    writeMarker(marker, key)
    return legacy
  }

  /** 当前请求该用哪一份：请求里的会话 → 最近聚焦的窗口 → 默认那份。 */
  current() {
    return this.forSession(this.currentKey())
  }

  /* ---- 空闲 TTL 驱逐 ---- */

  /** 是否挂着长轮询 watcher（有则永不驱逐，避免 watcher 成孤儿/收到旧实例通知）。 */
  _hasWaiters(store) {
    return !!(store && store._waiters && store._waiters.size > 0)
  }

  /** 驱逐/清缓存时的轻量元数据快照：只留内容计数 + owner，释放整份内存 deck。 */
  _metaOf(doc) {
    return {
      contentCount: (doc && doc.deck && Array.isArray(doc.deck.slides)) ? doc.deck.slides.length : 0,
      owner: doc && doc.owner ? { ...doc.owner } : null,
    }
  }

  /** 底座重载清缓存前，把活实例快照成元数据，保证对账在重建前仍看得到每个会话。 */
  _snapshotAllToMeta() {
    for (const [key, store] of this.cache) {
      try { this._meta.set(key, this._metaOf(store.get())) } catch { /* ignore */ }
    }
  }

  /** 影子对账投影：不复活实例、不刷新 idle 钟。活实例从实时 doc 算；被驱逐会话从
   * 元数据快照算（owner 存活按时间现算，随 TTL 自然 stale）。无该会话则回 null。 */
  reconcileInfo(sid) {
    const key = normalizeSessionId(sid) || DEFAULT_SESSION
    const store = this.cache.get(key)
    if (store) {
      const doc = store.get()
      return {
        hasContent: !!(doc && doc.deck && Array.isArray(doc.deck.slides) && doc.deck.slides.length),
        ownerLive: isOwnerLive(doc),
        ownerShadow: isShadowOwner(doc),
      }
    }
    const meta = this._meta.get(key)
    if (!meta) return null
    const ownerDoc = { owner: meta.owner }
    return {
      hasContent: meta.contentCount > 0,
      ownerLive: isOwnerLive(ownerDoc),
      ownerShadow: isShadowOwner(ownerDoc),
    }
  }

  /** 驱逐单键：排空写队列 → 重验 → 快照元数据 → fsync 落盘 → 才从缓存移除。
   * store 全程留在 cache，forSession 不会建第二实例 → 同一 id 任何时刻只有一个活实例。 */
  async _evict(key) {
    const store = this.cache.get(key)
    if (!store) return false
    if (this._hasWaiters(store)) return false
    /* 排空串行写队列：基类 _tail 恒 resolve（错误被吞），循环等到链尾不再增长。
     * 有界轮数：期间持续被写说明会话活跃，放弃本轮驱逐（下一轮再试）。 */
    let drained = false
    for (let pass = 0; pass < 8; pass += 1) {
      const tail = store._tail
      await tail
      if (store._tail === tail) { drained = true; break }
    }
    if (!drained) return false
    /* await 之后重新校验：实例没被换、没挂上 watch、确实空闲够久（期间被复用则放弃）。 */
    if (this.cache.get(key) !== store) return false
    if (this._hasWaiters(store)) return false
    const last = this._lastUsed.get(key) || 0
    if (Date.now() - last < this.idleTtlMs) return false
    this._meta.set(key, this._metaOf(store.get()))
    /* fsync 落盘（文件后端有 flush()；SQLite 底座 WAL 已持久，无 flush 则跳过）。 */
    try { if (typeof store.backend?.flush === 'function') store.backend.flush() } catch { /* fsync 失败不阻塞驱逐 */ }
    this.cache.delete(key)
    this._lastUsed.delete(key)
    return true
  }

  /** 一轮驱逐巡检（重入守卫）。定时器周期驱动；测试可手动调用。返回驱逐数量。 */
  async evictIdleNow() {
    if (this._evicting || this._disposed) return 0
    this._evicting = true
    let removed = 0
    try {
      const now = Date.now()
      const candidates = []
      for (const [key, store] of this.cache) {
        if (this._hasWaiters(store)) continue
        const last = this._lastUsed.get(key) || 0
        if (now - last >= this.idleTtlMs) candidates.push(key)
      }
      for (const key of candidates) {
        if (await this._evict(key)) removed += 1
      }
    } finally {
      this._evicting = false
    }
    return removed
  }

  /** 卸载：清驱逐定时器（relay beforeStop 调用）。不影响已落盘数据。 */
  dispose() {
    this._disposed = true
    if (this._evictTimer) { clearInterval(this._evictTimer); this._evictTimer = null }
  }
}

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch { return null }
}

function writeMarker(file, key) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, String(key), 'utf8')
  } catch { /* 标记失败最多多重一次迁移 */ }
}

/**
 * 给路由用的 store 门面：每次属性访问/方法调用都现场解析成当前会话的 store。
 * 路由闭包在装配时就拿到了它，所以整个请求链（bridge/manuscript/import/jsonP）
 * 都不需要知道会话是怎么来的。
 */
export function createSessionStoreFacade(stores) {
  const target = { __stores: stores }
  /* 请求内钉住：首次访问解析一次当前会话的 store 并挂到会话上下文，整个请求复用。
   * 否则每次属性访问都重解析 current()，一旦请求中途 active 被别的窗口 /activate
   * 翻转（且 ALS 会话为空，如 MCP 工具），同一请求的后续写入会改向到另一个会话。 */
  const resolveStore = () => {
    const ctx = sessionContext()
    if (ctx) {
      if (!ctx.pinned) ctx.pinned = stores.current()
      return ctx.pinned
    }
    return stores.current()
  }
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === '__stores') return stores
      /* 别把 then/toJSON 之类转成 store 上的方法，否则会被当成 thenable。 */
      if (typeof prop === 'symbol' || prop === 'then' || prop === 'toJSON') {
        return Reflect.get(t, prop, receiver)
      }
      const store = resolveStore()
      const value = store[prop]
      return typeof value === 'function' ? value.bind(store) : value
    },
    set(t, prop, value) {
      if (prop === '__stores') return true
      resolveStore()[prop] = value
      return true
    },
    has(t, prop) {
      return prop === '__stores' || prop in resolveStore()
    },
  })
}
