/**
 * 每会话一份 Canvas 文档（F1b：会话间内容隔离）。
 *
 * 为什么需要它：以前全进程只有一个 BridgeStore，所有会话的编辑器/工具共用同一份
 * doc——会话 A 的写入会落到「最近聚焦的窗口」那份，跨会话串写。现在每个会话各持
 * 一份 store，请求/工具调用发生时按「当前会话」现场解析（门面 Proxy），互不相干。
 *
 * 会话身份的唯一真源是 @capyclaw/document-workbench/session-context 的 AsyncLocalStorage：
 *   - HTTP 请求：createSessionDispatch 从 URL 的 /s/<sid> 段缝入；
 *   - 工具调用：bindToolsToCallerSession 从 exec.agent.session.id 缝入。
 * 解析顺序：当前会话（ALS）→ 最近聚焦的窗口（active）→ default。无会话身份时
 * （standalone 开发态）落 default，行为与旧单 store 一致。
 *
 * 存储后端两种，接口一致（BridgeStore）：
 *   - 通用作品底座 @capyclaw/work-store（宿主 provide ctx.workStore 时）：每会话一个
 *     work（suite:'canvas', kind:'doc', sessionId），文档落 SQLite 作品库；
 *   - 文件后端（standalone/无底座）：sessionsHome/<sid>/state.json。
 * 旧单 store 的数据只读迁移给「第一个会话」，不丢稿。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { currentSession, sessionContext } from '@capyclaw/document-workbench/session-context'
import { isOwnerLive, isShadowOwner } from '@capyclaw/document-workbench/session'
import { BridgeStore } from '../store.mjs'
import { projectCanvasCheckpoint } from './shape.mjs'

const DEFAULT_SESSION = 'default'
const DOC_FILE = 'state.json'

/* 空闲 TTL 驱逐（同 ppt）：store 常驻整份内存 doc，旧缓存只增不减→内存随会话数无界。
 * 周期驱逐空闲实例，驱逐前排空写队列并落盘，驱逐后留 metadata-only 快照，让 sessions()
 * 与影子对账仍看得到该会话（不复活实例）。有 pending 写或挂 watcher 的实例永不驱逐；
 * 单实例由「flush 后才删」保证。 */
export const IDLE_TTL_MS = 5 * 60 * 1000
export const EVICT_INTERVAL_MS = 60 * 1000
/* 会话 id 只允许安全字符（要当目录名/作品键），与 service-host 的 SESSION_PATH 同口径。 */
const SID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/

export function normalizeSessionId(value) {
  const sid = String(value == null ? '' : value).trim()
  return SID_RE.test(sid) ? sid : ''
}

/* 会话存储根：显式 env 优先；embedded 落 $DSH_HOME/canvas-sessions；否则 hostDir/sessions。 */
export function sessionsHomeFor({ hostDir, embedded, env = process.env }) {
  if (env.CANVAS_SESSIONS_HOME) return path.resolve(env.CANVAS_SESSIONS_HOME)
  if (embedded) {
    const home = env.DSH_HOME || path.join(os.homedir(), '.dsh')
    return path.join(home, 'canvas-sessions')
  }
  return path.join(hostDir, 'sessions')
}

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export class SessionStores {
  constructor({ hostDir, backend = null, sessionsHome = null, getWorkStore = null,
    idleTtlMs = IDLE_TTL_MS, evictIntervalMs = EVICT_INTERVAL_MS, autoEvict = true }) {
    this.hostDir = hostDir
    this.backend = backend
    /* embedded 只认真实 workspace 后端（带 client）：测试注入的内存后端不是
     * 宿主内嵌形态，必须留在 hostDir/sessions 里，否则多个测试 relay 会共用
     * $DSH_HOME/canvas-sessions 的全局 default 文档，互相串写/串心跳。 */
    this.embedded = !!(backend && backend.client)
    this.sessionsHome = sessionsHome || sessionsHomeFor({ hostDir, embedded: this.embedded })
    this.getWorkStore = getWorkStore
    this.cache = new Map()
    this.active = ''
    this.workId = backend?.workId || 'main'
    /* 空闲驱逐跟踪（同 ppt）：_lastUsed 最近访问；_known metadata-only 注册表（sessions() 派生）；
     * _meta 被驱逐会话的轻量快照（内容计数 + owner）。_created 单调计数「已创建过几个会话」，
     * 供 readSeed 判定首个会话（不受空闲驱逐清空 cache 影响）。 */
    this.idleTtlMs = Number.isFinite(idleTtlMs) ? idleTtlMs : IDLE_TTL_MS
    this.evictIntervalMs = Number.isFinite(evictIntervalMs) ? evictIntervalMs : EVICT_INTERVAL_MS
    this._lastUsed = new Map()
    this._known = new Set()
    this._meta = new Map()
    this._created = 0
    this._evicting = false
    this._disposed = false
    this._evictTimer = null
    if (autoEvict && this.idleTtlMs > 0 && this.evictIntervalMs > 0) {
      this._evictTimer = setInterval(() => { this.evictIdleNow().catch(() => {}) }, this.evictIntervalMs)
      this._evictTimer.unref?.()
    }
  }

  setWorkStore(getter) { this.getWorkStore = getter }

  resolveWorkStore() {
    try {
      const ws = typeof this.getWorkStore === 'function' ? this.getWorkStore() : this.getWorkStore
      if (ws && ws.api?.name === 'workStore' && typeof ws.backendFor === 'function') return ws
    } catch { /* 底座缺席 → 文件后端 */ }
    return null
  }

  /* 由 _known 注册表派生：实例被空闲驱逐后会话仍列得出（metadata-only），不静默消失。 */
  sessions() { return [...this._known] }
  activeSession() { return this.active }
  setActive(value) {
    const sid = normalizeSessionId(value)
    if (sid) this.active = sid
    return this.active
  }

  currentKey() {
    return normalizeSessionId(currentSession()) || normalizeSessionId(this.active) || DEFAULT_SESSION
  }

  sessionDir(key) { return path.join(this.sessionsHome, key) }

  forSession(value) {
    const key = normalizeSessionId(value) || DEFAULT_SESSION
    if (!this.cache.has(key)) {
      this.cache.set(key, this.create(key))
      /* create 完成后才计数：readSeed 用它判「首个会话」（单调，不受驱逐影响）。
       * 活实例接管：丢弃驱逐期快照，对账改读实时 doc。 */
      this._created += 1
      this._meta.delete(key)
    }
    this._known.add(key)
    this._lastUsed.set(key, Date.now())
    return this.cache.get(key)
  }

  current() { return this.forSession(this.currentKey()) }

  create(key) {
    const ws = this.resolveWorkStore()
    if (ws) {
      const backend = ws.backendFor({ suite: 'canvas', kind: 'doc', sessionId: key, project: projectCanvasCheckpoint })
      this.seedIntoDb(key, backend)
      return new BridgeStore({ backend })
    }
    const dir = this.sessionDir(key)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, DOC_FILE)
    this.seed(key, file)
    return new BridgeStore(file)
  }

  /* 作品库：已有状态不动；否则把旧文件/旧单 store 的种子写进去（只读迁移）。 */
  seedIntoDb(key, backend) {
    try {
      if (backend.readState() != null) return
      const seed = this.readSeed(key)
      if (seed) backend.writeState(seed)
    } catch { /* 种子失败不阻塞新会话 */ }
  }

  seed(key, file) {
    if (fs.existsSync(file)) return
    const seed = this.readSeed(key)
    if (seed) { try { fs.writeFileSync(file, JSON.stringify(seed)) } catch { /* ignore */ } }
  }

  /* 旧数据只读迁移：①本会话旧布局 ②workspace 旧 sessions/<key> ③全局单 store（仅首个会话）。 */
  readSeed(key) {
    const local = readJson(path.join(this.sessionDir(key), DOC_FILE))
    if (local) return local
    if (this.backend?.client) {
      const scoped = this.backend.client.getJson?.(this.workId, `sessions/${key}/${DOC_FILE}`)
      if (scoped) return scoped
    }
    if (this._created === 0) {
      const globalFile = readJson(path.join(this.hostDir, DOC_FILE))
      if (globalFile) return globalFile
      if (this.backend?.client) {
        const global = this.backend.client.getJson?.(this.workId, DOC_FILE)
        if (global) return global
      }
    }
    return null
  }

  /* ---- 空闲 TTL 驱逐（同 ppt）---- */

  /** 是否挂着长轮询 watcher（有则永不驱逐，避免 watcher 成孤儿/收到旧实例通知）。 */
  _hasWaiters(store) {
    return !!(store && store._waiters && store._waiters.size > 0)
  }

  /** 驱逐时的轻量元数据快照：只留内容计数 + owner，释放整份内存 doc。 */
  _metaOf(doc) {
    return {
      contentCount: (doc && doc.doc && Array.isArray(doc.doc.main)) ? doc.doc.main.length : 0,
      owner: doc && doc.owner ? { ...doc.owner } : null,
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
        hasContent: !!(doc && doc.doc && Array.isArray(doc.doc.main) && doc.doc.main.length),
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
     * 有界轮数：期间持续被写说明会话活跃，放弃本轮驱逐。 */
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
    try { if (typeof store.backend?.flush === 'function') store.backend.flush() } catch { /* ignore */ }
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

/**
 * 会话门面：对外是一个 store，对内在每次访问时按「当前会话」解析到真正的 store。
 * 路由/工具/健康检查拿到的都是它，无需各自知道会话机制（单一真源）。
 */
export function createSessionStoreFacade(stores) {
  /* 请求内钉住：首次访问解析一次并挂到会话上下文，整个请求复用，避免请求中途
   * active 被 /activate 翻转后后续写入改向到另一个会话（跨会话写）。 */
  const resolveStore = () => {
    const ctx = sessionContext()
    if (ctx) {
      if (!ctx.pinned) ctx.pinned = stores.current()
      return ctx.pinned
    }
    return stores.current()
  }
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === '__stores') return stores
      if (typeof prop === 'symbol' || prop === 'then' || prop === 'toJSON') return Reflect.get(resolveStore(), prop)
      const store = resolveStore()
      const value = store[prop]
      return typeof value === 'function' ? value.bind(store) : value
    },
    set(_t, prop, value) { resolveStore()[prop] = value; return true },
    has(_t, prop) { return prop in resolveStore() },
  })
}