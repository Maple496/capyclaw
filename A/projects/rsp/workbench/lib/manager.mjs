/**
 * RSP 连接管理器：每会话独立 RspClient ＋ 跨会话共享的「目标保险库」。
 * 范式对齐 browser-suite 的 login-vault / session-engines：
 *   - 共享的是「记住的连接信息」（别名/基址/令牌，可复制可合并），不是连接本身；
 *     一个被控端同一时刻可被多个会话各自连一条通道，互不抢画面。
 *   - 每个会话（调用者 session id）持有自己的 client；无会话上下文的调用方
 *     （HTTP/MCP/查看器）落在 DEFAULT_BUCKET，互不干扰。
 *   - 保险库落盘 hostDir/targets.json：带版本、原子写（tmp+rename）、合并而非覆盖、
 *     v1 单目标格式自动迁移；会话首次动作时按其记住的目标懒自动重连（如同登录态注入）。
 *
 * 安全边界：令牌与 browser login-vault 的 cookie 同级明文落盘（hostDir 为用户本机目录），
 * 不扩大暴露面但也不应同步到任何共享位置；DSH_RSP_TARGET_VAULT=false 可整机关闭持久化。
 * 无 cordis 依赖。
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs'
import path from 'node:path'
import { RspClient, normalizeBase, maskToken } from './client.mjs'

export const VAULT_VERSION = 2
/** 无会话上下文调用方（HTTP/MCP/GUI 默认）的桶名。 */
export const DEFAULT_BUCKET = '__default__'
/** 进程级常驻连接桶：激活即连记住的 active 目标，跨会话共享、掉线自动重试。 */
export const PERSISTENT_BUCKET = '__persistent__'
const MAX_TARGETS = 50
const MAX_SESSIONS = 200

export function vaultEnabled() { return process.env.DSH_RSP_TARGET_VAULT !== 'false' }

/** 读保险库；缺失/损坏/版本不符都收敛成空库或迁移结果，绝不抛。 */
export function loadVault(file) {
  const empty = { version: VAULT_VERSION, targets: {}, sessions: {}, active: null, updatedAt: null }
  if (!file || !existsSync(file)) return empty
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (!data || typeof data !== 'object') return empty
    if (data.version === VAULT_VERSION) {
      return {
        version: VAULT_VERSION,
        targets: data.targets && typeof data.targets === 'object' ? data.targets : {},
        sessions: data.sessions && typeof data.sessions === 'object' ? data.sessions : {},
        active: typeof data.active === 'string' ? data.active : null,
        updatedAt: data.updatedAt || null,
      }
    }
    // v1：{active:{name,baseUrl,token},updatedAt} → 迁移成单目标库（落盘留给下次 persist）
    if (data.active && data.active.baseUrl && data.active.token) {
      const at = data.updatedAt || new Date().toISOString()
      const t = { name: data.active.name || data.active.baseUrl, baseUrl: data.active.baseUrl, token: data.active.token, savedAt: at, lastUsedAt: at }
      return { version: VAULT_VERSION, targets: { [t.name]: t }, sessions: {}, active: t.name, updatedAt: data.updatedAt || null }
    }
    return empty
  } catch { return empty }
}

/** 原子写（tmp+rename）；关闭持久化或无 hostDir 时静默跳过。 */
export function saveVault(file, vault) {
  if (!file || !vaultEnabled()) return false
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify({ ...vault, version: VAULT_VERSION, updatedAt: new Date().toISOString() }, null, 2))
    renameSync(tmp, file)
    return true
  } catch { return false }
}

function pruneVault(v) {
  const names = Object.keys(v.targets)
  if (names.length > MAX_TARGETS) {
    const referenced = new Set([...Object.values(v.sessions), v.active])
    const drop = names
      .filter((n) => !referenced.has(n))
      .sort((a, b) => String(v.targets[a].lastUsedAt || '').localeCompare(String(v.targets[b].lastUsedAt || '')))
    for (const n of drop.slice(0, names.length - MAX_TARGETS)) delete v.targets[n]
  }
  const sids = Object.keys(v.sessions)
  if (sids.length > MAX_SESSIONS) for (const s of sids.slice(0, sids.length - MAX_SESSIONS)) delete v.sessions[s]
}

export class RspManager {
  constructor({ hostDir, logger, fetchImpl, WebSocketImpl, clientFactory } = {}) {
    this.hostDir = hostDir || null
    this.log = logger || (() => {})
    this.fetchImpl = fetchImpl
    this.WebSocketImpl = WebSocketImpl
    this.clientFactory = clientFactory || ((opts) => new RspClient(opts))
    this.clients = new Map()     // bucket(session id) -> RspClient
    this.bindings = new Map()    // bucket -> {name,baseUrl,token}（内存真源，与 vault.sessions 同步）
    this.paused = new Set()      // 本进程内显式 disconnect 过的桶：不懒自动重连，直到再次 connect
    this.activeSession = DEFAULT_BUCKET
    this._persistentWanted = false
    this._persistentTimer = null
    this._persistentRetry = 0
    this.vault = loadVault(this._file())
    for (const [sid, name] of Object.entries(this.vault.sessions)) {
      const t = this.vault.targets[name]
      if (t) this.bindings.set(sid, { name: t.name, baseUrl: t.baseUrl, token: t.token })
    }
  }

  _file() { return this.hostDir ? path.join(this.hostDir, 'targets.json') : null }

  /** 兼容旧读法：当前活动会话「自己的」连接/目标（不含常驻回落，disconnect 语义保持）。 */
  get client() { return this.clients.get(this.activeSession) || null }
  get target() {
    const t = this.bindings.get(this.activeSession)
    if (t) return t
    return this.vault.active ? this.vault.targets[this.vault.active] || null : null
  }
  get connected() { const c = this.client; return !!c && !c.closed && c.screenState === 'open' }

  /** 查看器/路由取某会话的 client；本会话无活连接时回落常驻连接（持久化连接态）。只读。 */
  clientFor(sid) { return this.clients.get(sid || DEFAULT_BUCKET) || this.clients.get(PERSISTENT_BUCKET) || null }

  /**
   * 连接目标。解析顺序：显式 url/host(+token，缺省复用同基址的记忆令牌) →
   * 记忆别名 name → 本会话记住的目标 → 库 active。无参=重连本会话上次目标。
   * 只断开/替换本会话桶的旧连接，绝不动其它会话。返回 {info,status}。
   */
  async connect(args = {}, sidRaw) {
    const sid = sidRaw || DEFAULT_BUCKET
    const v = this.vault
    let baseUrl, token, name
    if (args.url || args.host) {
      baseUrl = normalizeBase({ url: args.url, host: args.host, port: args.port })
      const known = Object.values(v.targets).find((t) => t.baseUrl === baseUrl)
      token = args.token || (known && known.token)
      if (!token) { const e = new Error('新目标必须提供 token（或改用已记住的别名 name）'); e.code = 'bad_event'; throw e }
      name = args.name || (known && known.name) || baseUrl
    } else if (args.name) {
      const t = v.targets[args.name]
      if (!t) { const e = new Error(`没有记住名为 ${args.name} 的目标；可用 rsp_status 查看 remembered.targets`); e.code = 'no_target'; throw e }
      baseUrl = t.baseUrl; name = t.name; token = args.token || t.token
    } else {
      const t = this.bindings.get(sid) || (v.active && v.targets[v.active]) || null
      if (!t) { const e = new Error('未配置目标：请提供 url/host + token，或 name 选用已记住目标'); e.code = 'no_target'; throw e }
      baseUrl = t.baseUrl; name = t.name; token = args.token || t.token
    }

    const old = this.clients.get(sid)
    if (old) { try { await old.disconnect() } catch { /* ignore */ } this.clients.delete(sid) }

    const client = this.clientFactory({ baseUrl, token, fetchImpl: this.fetchImpl, WebSocketImpl: this.WebSocketImpl, logger: this.log })
    client.on('auth-error', (d) => this.log('鉴权失败：' + JSON.stringify(d)))
    client.on('error', (e) => this.log('client error：' + (e.message || JSON.stringify(e))))
    const info = await client.connect()
    this.clients.set(sid, client)
    this.bindings.set(sid, { name, baseUrl, token })
    this.paused.delete(sid)
    this.activeSession = sid
    if (args.persist !== false) {
      const prev = v.targets[name]
      const now = new Date().toISOString()
      v.targets[name] = { name, baseUrl, token, savedAt: (prev && prev.savedAt) || now, lastUsedAt: now }
      v.sessions[sid] = name
      v.active = name
      pruneVault(v)
      if (!saveVault(this._file(), v)) this.log('targets.json 未写入（无 hostDir 或持久化已关闭）')
    }
    if (this._persistentWanted) void this._tickPersistent() // active 目标可能变化，常驻连接跟随
    return { info, status: this.status(sid) }
  }

  /** 取本会话 client；没有活连接时优先复用进程级常驻连接（持久化连接态），
   *  本会话记了不同目标才单独建连。本进程内显式 disconnect 过的桶不自动重连。 */
  async requireClient(sidRaw) {
    const sid = sidRaw || DEFAULT_BUCKET
    const c = this.clients.get(sid)
    if (c && !c.closed) { this.activeSession = sid; return c }
    if (c) this.clients.delete(sid)
    if (this.paused.has(sid)) { const e = new Error('本会话已断开：调用 rsp_connect 重连（可无参）'); e.code = 'not_connected'; throw e }
    const b = this.bindings.get(sid) || null
    const p = this.clients.get(PERSISTENT_BUCKET) || null
    const pb = this.bindings.get(PERSISTENT_BUCKET) || null
    // 本会话记住的目标与常驻连接相同（或本会话无绑定）→ 直接复用常驻连接，不重复建通道
    if (p && !p.closed && (!b || (pb && pb.baseUrl === b.baseUrl))) { this.activeSession = sid; return p }
    if (b) {
      await this.connect({ url: b.baseUrl, token: b.token, name: b.name }, sid)
      return this.clients.get(sid)
    }
    if (!this._persistentWanted) this.startPersistent()
    if (!this._persistentTarget() && !this.clients.get(PERSISTENT_BUCKET)) {
      const e = new Error('尚未连接：请先调用 rsp_connect（提供 url/host + token，或 name 选已记住目标）')
      e.code = 'not_connected'
      throw e
    }
    const ready = await this._waitPersistent(6000)
    if (ready) { this.activeSession = sid; return ready }
    const e = new Error('尚未连接：请先调用 rsp_connect（提供 url/host + token，或 name 选已记住目标）')
    e.code = 'not_connected'
    throw e
  }

  // ---- 进程级常驻连接（持久化连接态） ----
  /** 激活时调用：立即连记住的 active 目标；离线/掉线按退避自动重试，跨会话共享。 */
  startPersistent() {
    if (!vaultEnabled()) return
    this._persistentWanted = true
    this._persistentRetry = 0
    void this._tickPersistent()
  }

  stopPersistent() {
    this._persistentWanted = false
    if (this._persistentTimer) { clearTimeout(this._persistentTimer); this._persistentTimer = null }
    const c = this.clients.get(PERSISTENT_BUCKET)
    if (c) { try { c.disconnect() } catch { /* ignore */ } this.clients.delete(PERSISTENT_BUCKET) }
    this.bindings.delete(PERSISTENT_BUCKET)
  }

  _persistentTarget() { return this.vault.active ? (this.vault.targets[this.vault.active] || null) : null }

  _schedulePersistent(delay) {
    if (!this._persistentWanted) return
    if (this._persistentTimer) clearTimeout(this._persistentTimer)
    this._persistentTimer = setTimeout(() => { this._persistentTimer = null; void this._tickPersistent() }, delay)
  }

  async _tickPersistent() {
    if (!this._persistentWanted) return
    const t = this._persistentTarget()
    if (!t) { this._schedulePersistent(5000); return }
    const existing = this.clients.get(PERSISTENT_BUCKET)
    if (existing && !existing.closed) {
      const b = this.bindings.get(PERSISTENT_BUCKET)
      // 同目标且未鉴权失败：活着或正在自愈（client 自带退避重连），不重建
      if (b && b.baseUrl === t.baseUrl && !existing._authFailed) return
      try { await existing.disconnect() } catch { /* ignore */ }
      this.clients.delete(PERSISTENT_BUCKET)
    }
    const client = this.clientFactory({ baseUrl: t.baseUrl, token: t.token, fetchImpl: this.fetchImpl, WebSocketImpl: this.WebSocketImpl, logger: this.log })
    client.on('auth-error', (d) => this.log('常驻连接鉴权失败：' + JSON.stringify(d)))
    client.on('error', (e) => this.log('常驻连接 error：' + (e.message || JSON.stringify(e))))
    try {
      await client.connect()
    } catch (e) {
      try { await client.disconnect() } catch { /* ignore */ }
      const permanent = e.code === 'unauthorized' || e.code === 'protocol_mismatch' || e.code === 'unsupported_format'
      if (permanent) { this._persistentWanted = false; this.log('常驻连接停止（永久错误）：' + e.message); return }
      this._schedulePersistent(Math.min(30000, 1000 * Math.pow(2, this._persistentRetry++)))
      return
    }
    this._persistentRetry = 0
    this.clients.set(PERSISTENT_BUCKET, client)
    this.bindings.set(PERSISTENT_BUCKET, { name: t.name, baseUrl: t.baseUrl, token: t.token })
  }

  /** 轮询等待常驻连接就绪（screen open）；超时返回 null。 */
  async _waitPersistent(ms) {
    const deadline = Date.now() + ms
    for (;;) {
      const c = this.clients.get(PERSISTENT_BUCKET)
      if (c && !c.closed && c.screenState === 'open') return c
      if (Date.now() >= deadline) return null
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  async disconnect({ forget = false } = {}, sidRaw) {
    const sid = sidRaw || DEFAULT_BUCKET
    if (sid === PERSISTENT_BUCKET) { this.stopPersistent(); return { ok: true, status: this.status(sid) } }
    const c = this.clients.get(sid)
    if (c) { try { await c.disconnect() } catch { /* ignore */ } this.clients.delete(sid) }
    this.paused.add(sid)
    if (forget) {
      const t = this.bindings.get(sid)
      this.bindings.delete(sid)
      delete this.vault.sessions[sid]
      if (t) {
        const stillUsed = Object.values(this.vault.sessions).includes(t.name) || [...this.bindings.values()].some((x) => x.name === t.name)
        if (!stillUsed) delete this.vault.targets[t.name]
        if (this.vault.active === t.name) this.vault.active = stillUsed ? t.name : (Object.keys(this.vault.targets)[0] || null)
      }
      saveVault(this._file(), this.vault)
    }
    if (this._persistentWanted) void this._tickPersistent() // forget 可能改变 active 目标
    return { ok: true, status: this.status(sid) }
  }

  /** 记忆面（令牌掩码）：供 rsp_status / 查看器下拉使用。 */
  remembered() {
    return {
      active: this.vault.active,
      targets: Object.values(this.vault.targets).map((t) => ({ name: t.name, baseUrl: t.baseUrl, token: maskToken(t.token), savedAt: t.savedAt || null, lastUsedAt: t.lastUsedAt || null })),
      sessions: { ...this.vault.sessions },
    }
  }

  /** 活连接清单：供查看器选择观看哪个会话。 */
  sessions() {
    return [...this.clients.entries()].map(([sid, c]) => {
      const t = this.bindings.get(sid) || null
      return {
        session: sid,
        target: t ? t.name : null,
        baseUrl: t ? t.baseUrl : null,
        connected: !c.closed && c.screenState === 'open',
        lastFrame: c.lastFrame ? { width: c.lastFrame.width, height: c.lastFrame.height, at: c.lastFrame.at } : null,
      }
    })
  }

  status(sidRaw) {
    const view = sidRaw || DEFAULT_BUCKET
    let client = this.clients.get(view) || null
    let viaPersistent = false
    if (!client && !this.paused.has(view)) {
      const p = this.clients.get(PERSISTENT_BUCKET)
      if (p && !p.closed) { client = p; viaPersistent = true }
    }
    const target = this.bindings.get(view) || (viaPersistent ? this.bindings.get(PERSISTENT_BUCKET) : null) || (this.vault.active && this.vault.targets[this.vault.active]) || null
    const pc = this.clients.get(PERSISTENT_BUCKET) || null
    return {
      configured: !!target,
      target: target ? { name: target.name, baseUrl: target.baseUrl, token: maskToken(target.token) } : null,
      connected: !!client && !client.closed && client.screenState === 'open',
      client: client ? client.status() : null,
      session: sidRaw || null,
      activeSession: this.activeSession,
      viaPersistent,
      persistent: { wanted: this._persistentWanted, connected: !!pc && !pc.closed && pc.screenState === 'open' },
      remembered: this.remembered(),
    }
  }

  async close() {
    this.stopPersistent()
    for (const [sid, c] of [...this.clients.entries()]) {
      try { await c.disconnect() } catch { /* ignore */ }
      this.clients.delete(sid)
    }
  }
}
