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
import os from 'node:os'
import { RspClient, normalizeBase, maskToken } from './client.mjs'

export const VAULT_VERSION = 2
/** 无会话上下文调用方（HTTP/MCP/GUI 默认）的桶名。 */
export const DEFAULT_BUCKET = '__default__'
/** 进程级常驻连接桶：激活即连记住的 active 目标，跨会话共享、掉线自动重试。 */
export const PERSISTENT_BUCKET = '__persistent__'
const MAX_TARGETS = 50
const MAX_SESSIONS = 200

/** 自控判定：回环地址，或就是本机主机名。 */
const SELF_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])

/**
 * 目标是不是「这台机器自己」（本机自控）。
 * 自控时用户本来就看得见自己的屏幕：实时画面/高帧率都是为人眼准备的冗余，
 * 观察只需要 JPEG 快照，所以据此把冗余管线关掉。
 */
export function isSelfLoopTarget(baseUrl) {
  try {
    const host = new URL(String(baseUrl)).hostname.toLowerCase()
    if (SELF_HOSTS.has(host)) return true
    const me = os.hostname?.().toLowerCase?.()
    return !!me && (host === me || host === `${me}.local`)
  } catch { return false }
}

/**
 * 「连接被拒」判定：被控端还没开始监听。宿主刚重启时本机 agent 往往要过几秒才起，
 * 此时紧接着 rsp_connect 会撞空——这种失败可安全重试，其它错误（鉴权/协议）不重试。
 */
export function isConnectRefused(e) {
  if (!e) return false
  const code = e.code || e.cause?.code
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return true
  // undici 的 fetch 把底层错误包成 TypeError('fetch failed')，cause 里才是真实 code
  return !e.code && /fetch failed/i.test(String(e.message || ''))
}

export function vaultEnabled() { return process.env.DSH_RSP_TARGET_VAULT !== 'false' }

/** 「为什么没连上」的探测结果缓存时长：够 UI 轮询显示，又不至于每次轮询都打一枪。 */
const DIAGNOSE_TTL_MS = 5000

/**
 * 本机被控端当前的配对令牌。agent 重装/重置后会重新生成 token，库里存的旧令牌就会 401；
 * 本机自控时令牌就在同一台机器上，读一次自动修复，用户不用重新配对。
 */
export function localAgentToken(file = path.join(os.homedir(), '.dsh-rsp-agent', 'agent.json')) {
  try { return JSON.parse(readFileSync(file, 'utf8')).token || null } catch { return null }
}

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
  constructor({ hostDir, logger, fetchImpl, WebSocketImpl, clientFactory, selfLoopJpegFps, selfLoopLiveJpegFps, selfLoopTune, selfLoopConnectWaitMs, agentTokenFile } = {}) {
    this.hostDir = hostDir || null
    this.log = logger || (() => {})
    this.fetchImpl = fetchImpl
    this.WebSocketImpl = WebSocketImpl
    // 自控调优：无人看时把 JPEG 通道压到快照够用的帧率；人眼看时才回到流畅帧率。
    // selfLoopTune=false 可整机关掉（纯手调 quality 的场景）。
    this.selfLoopJpegFps = Number.isFinite(selfLoopJpegFps) ? selfLoopJpegFps : 12
    this.selfLoopLiveJpegFps = Number.isFinite(selfLoopLiveJpegFps) ? selfLoopLiveJpegFps : 30
    this.selfLoopTune = selfLoopTune !== false
    // 自控建连等待：宿主刚重启时本机 agent 还没监听，连接被拒会在这段时间里重试，
    // 而不是把一次「时序撞空」甩给模型当失败。远端目标从不重试（0）。
    this.selfLoopConnectWaitMs = Number.isFinite(selfLoopConnectWaitMs) ? Math.max(0, selfLoopConnectWaitMs) : 15000
    this.agentTokenFile = agentTokenFile || undefined  // 测试可指向临时令牌文件
    this._liveViewers = new WeakMap()  // client -> 人眼查看器路数（UI 的 MJPEG/H.264）
    this.clientFactory = clientFactory || ((opts) => new RspClient(opts))
    this.clients = new Map()     // bucket(session id) -> RspClient
    this.bindings = new Map()    // bucket -> {name,baseUrl,token}（内存真源，与 vault.sessions 同步）
    this.paused = new Set()      // 本进程内显式 disconnect 过的桶：不懒自动重连，直到再次 connect
    this.activeSession = DEFAULT_BUCKET
    this._persistentWanted = false
    this._persistentTimer = null
    this._persistentRetry = 0
    this._diag = new Map()       // bucket -> {at,result}：未连接原因的缓存（诊断探测结果）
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

    let client = this.clientFactory({ baseUrl, token, fetchImpl: this.fetchImpl, WebSocketImpl: this.WebSocketImpl, logger: this.log })
    const bind = (c) => {
      c.on('auth-error', (d) => this.log('鉴权失败：' + JSON.stringify(d)))
      c.on('error', (e) => this.log('client error：' + (e.message || JSON.stringify(e))))
      return c
    }
    bind(client)
    let info
    try {
      info = await this._connectClient(client, baseUrl)
    } catch (e) {
      try { await client.disconnect() } catch { /* 半开连接一并收掉 */ }
      // 本机自控 + 401：agent 重装换过令牌。直接读本机令牌重试一次并记住，
      // 而不是让用户面对「未连接 / 令牌被拒」自己找原因。
      if (e.code === 'unauthorized' && isSelfLoopTarget(baseUrl)) {
        const fresh = await this._healLocalToken(baseUrl, token)
        if (fresh) {
          const retry = bind(this.clientFactory({ baseUrl, token: fresh, fetchImpl: this.fetchImpl, WebSocketImpl: this.WebSocketImpl, logger: this.log }))
          try {
            info = await this._connectClient(retry, baseUrl)
            token = fresh
            client = retry
          } catch (e2) {
            try { await retry.disconnect() } catch { /* ignore */ }
            throw e
          }
        } else throw e
      } else throw e
    }
    client.selfLoop = isSelfLoopTarget(baseUrl)
    this.clients.set(sid, client)
    this._diag.delete(sid) // 连上了，「为什么没连上」的旧诊断作废
    // 自控：人眼看自己屏幕，实时管线是冗余 → 先把 JPEG 通道压到快照帧率。
    if (client.selfLoop) await this.tuneSelfLoop(client)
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

  /**
   * 建连（自控目标带「等 agent 起来」的重试）。宿主重启后本机 agent 要几秒才监听，
   * 这段时间里 connect 会吃 ECONNREFUSED；重试到 selfLoopConnectWaitMs 为止，
   * 仍失败则换成可行动的错误，而不是把裸 fetch failed 甩给模型。
   */
  async _connectClient(client, baseUrl) {
    const selfLoop = isSelfLoopTarget(baseUrl)
    const deadline = Date.now() + (selfLoop ? this.selfLoopConnectWaitMs : 0)
    let last
    for (;;) {
      try { return await client.connect() } catch (e) {
        last = e
        if (!selfLoop || !isConnectRefused(e) || Date.now() >= deadline) break
        await new Promise((r) => setTimeout(r, Math.min(500, Math.max(50, deadline - Date.now()))))
      }
    }
    if (selfLoop && isConnectRefused(last)) {
      const e = new Error(`本机被控端 agent 还没开始监听（${baseUrl}）`)
      e.code = 'agent_starting'
      e.cause = last
      throw e
    }
    throw last
  }

  /**
   * 「为什么没连上」——未连接时探一次目标，把「不可达」分类成可行动的原因。
   * 只读（GET /info，1.5s 超时），结果缓存 DIAGNOSE_TTL_MS，供 status / UI / 工具展示。
   * 用户安装后最常见的「未连接」其实就是被控端 agent 根本没在监听——面板不能只说未连接。
   */
  async diagnose(sidRaw) {
    const view = sidRaw || DEFAULT_BUCKET
    const prev = this._diag.get(view)
    if (prev && Date.now() - prev.at < DIAGNOSE_TTL_MS) return prev.result
    const target = this.bindings.get(view) || (this.vault.active && this.vault.targets[this.vault.active]) || null
    let result
    if (!target) {
      result = { code: 'no_target', message: '还没有配置被控端目标', hint: '用 rsp_connect 传 url + token（或记住的 name）先配对一次。' }
    } else {
      const base = normalizeBase({ url: target.baseUrl })
      try {
        const f = this.fetchImpl || fetch
        const res = await f(base + '/info?token=' + encodeURIComponent(target.token || ''), {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(1500),
        })
        if (res.status === 401) {
          result = { code: 'unauthorized', message: `目标在监听，但令牌被拒（401）：${base}`, hint: '令牌不匹配：用被控端当前的 token 重新配对（rsp_connect 传新 token，或重新 remember 目标）。' }
        } else if (!res.ok) {
          result = { code: 'engine_unavailable', message: `目标返回 HTTP ${res.status}：${base}`, hint: '被控端在监听但没准备好：看被控端日志（ffmpeg / 输入 helper / capture），必要时重启被控端。' }
        } else {
          const info = await res.json().catch(() => null)
          result = info?.engine?.ready === false
            ? { code: 'engine_unavailable', message: '被控端在监听，但画面引擎未就绪', hint: '检查被控端采集：桌面会话是否可见、显示器是否休眠、ffmpeg 是否可用；这些都会导致「没有画面」。' }
            : { code: 'screen_closed', message: '被控端在监听，但本会话的屏幕通道没建立', hint: '点「重连画面」或再 rsp_connect 一次重建通道。' }
        }
      } catch (e) {
        const host = base.replace(/^https?:\/\//, '')
        result = isConnectRefused(e)
          ? { code: 'agent_not_listening', message: `${host} 上没有 agent 在监听`, hint: '被控端 agent 没启动/没加载：本机自控确认 @local/rsp-agent-win 已挂载（profile 的 patch 层，不是 bundles）并重启宿主；远端确认 agent 进程在跑、端口一致、防火墙放行。' }
          : { code: 'agent_unreachable', message: `连不上 ${host}（${e?.cause?.code || e?.code || e?.message || '网络错误'}）`, hint: '检查地址/端口/网络/防火墙；地址写错时也会走到这里。' }
      }
    }
    this._diag.set(view, { at: Date.now(), result })
    return result
  }

  /**
   * 自控目标 401 时尝试用本机 agent 的当前令牌自愈。必须先用它探一次 /info：
   * 只有真的能通过鉴权才写回库，避免拿错文件/错机器时把库改坏。
   */
  async _healLocalToken(baseUrl, currentToken) {
    if (!isSelfLoopTarget(baseUrl)) return null
    const fresh = localAgentToken(this.agentTokenFile)
    if (!fresh || fresh === currentToken) return null
    try {
      const res = await (this.fetchImpl || fetch)(normalizeBase({ url: baseUrl }) + '/info?token=' + encodeURIComponent(fresh), {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(1500),
      })
      return res.ok ? fresh : null
    } catch { return null }
  }

  /**
   * 自控调优：把 JPEG 通道帧率压到「AI 观察够用」的档（默认 12fps）。
   * 只降不升；被控端不支持运行时调参时安静跳过。结果记在 client.selfLoopTuned 供 status 展示。
   */
  async tuneSelfLoop(client) {
    if (!client || client.closed) return null
    const cap = this.selfLoopJpegFps
    if (!this.selfLoopTune) { client.selfLoopTuned = { applied: false, reason: 'disabled' }; return client.selfLoopTuned }
    if (!client.info?.features?.quality) { client.selfLoopTuned = { applied: false, reason: 'unsupported' }; return client.selfLoopTuned }
    const cur = client.info?.quality?.jpegFps
    if (typeof cur === 'number' && cur <= cap) {
      client.selfLoopTuned = { applied: false, jpegFps: cur, reason: 'already-low' }
      return client.selfLoopTuned
    }
    try {
      const r = await client.setQuality({ jpegFps: cap })
      client.selfLoopTuned = { applied: true, jpegFps: r?.quality?.jpegFps ?? cap, baselineJpegFps: typeof cur === 'number' ? cur : null }
    } catch (e) {
      client.selfLoopTuned = { applied: false, reason: e?.code || 'error', message: e?.message || String(e) }
    }
    return client.selfLoopTuned
  }

  /**
   * 人眼查看器接入/离开（UI 打开的实时画面）。自控下只有真的有人在看时
   * 才把 JPEG 通道提到流畅帧率，避免 AI 干活期间空转 60fps 编码。
   */
  noteLiveViewers(client, delta) {
    if (!client || client.closed || !Number.isFinite(delta)) return 0
    const n = Math.max(0, (this._liveViewers.get(client) || 0) + delta)
    if (n === 0) this._liveViewers.delete(client)
    else this._liveViewers.set(client, n)
    if (client.selfLoop && n !== client._liveViewerCount) {
      const wasLive = (client._liveViewerCount || 0) > 0
      client._liveViewerCount = n
      const live = n > 0
      if (live !== wasLive) {
        const fps = live ? this.selfLoopLiveJpegFps : this.selfLoopJpegFps
        client.setQuality({ jpegFps: fps }).catch((e) => this.log('自控帧率切换失败：' + (e?.message || e)))
      }
    }
    return n
  }

  liveViewerCount(client) { return client ? (this._liveViewers.get(client) || 0) : 0 }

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
    let client = null
    let usedToken = t.token
    let lastErr = null
    for (let pass = 0; pass < 2; pass++) {
      const c = this.clientFactory({ baseUrl: t.baseUrl, token: usedToken, fetchImpl: this.fetchImpl, WebSocketImpl: this.WebSocketImpl, logger: this.log })
      c.on('auth-error', (d) => this.log('常驻连接鉴权失败：' + JSON.stringify(d)))
      c.on('error', (e) => this.log('常驻连接 error：' + (e.message || JSON.stringify(e))))
      try {
        await this._connectClient(c, t.baseUrl)
        client = c
        break
      } catch (e) {
        lastErr = e
        try { await c.disconnect() } catch { /* ignore */ }
        // 自控目标 401：本机 agent 重装后换过令牌。用本机令牌再试一次，
        // 成功才写回库；仍 401 就走永久错误分支，不反复换令牌。
        if (pass === 0 && e.code === 'unauthorized' && isSelfLoopTarget(t.baseUrl)) {
          const fresh = await this._healLocalToken(t.baseUrl, usedToken)
          if (fresh) { usedToken = fresh; continue }
        }
        break
      }
    }
    if (!client) {
      const e = lastErr
      const permanent = e.code === 'unauthorized' || e.code === 'protocol_mismatch' || e.code === 'unsupported_format'
      if (permanent) { this._persistentWanted = false; this.log('常驻连接停止（永久错误）：' + e.message); return }
      this._schedulePersistent(Math.min(30000, 1000 * Math.pow(2, this._persistentRetry++)))
      return
    }
    if (usedToken !== t.token) {
      t.token = usedToken
      if (!saveVault(this._file(), this.vault)) this.log('targets.json 未写入（无 hostDir 或持久化已关闭）')
      this.log('本机 agent 令牌已更新，常驻通道已用新令牌连上')
    }
    // 常驻桶同样要认自控：UI 的查看器/clientFor 走的就是这条连接，
    // 漏掉这里会让面板在自控时仍按「远端目标」铺整块实时舞台。
    client.selfLoop = isSelfLoopTarget(t.baseUrl)
    if (client.selfLoop) await this.tuneSelfLoop(client)
    this._persistentRetry = 0
    this.clients.set(PERSISTENT_BUCKET, client)
    this._diag.delete(PERSISTENT_BUCKET)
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
    const connected = !!client && !client.closed && client.screenState === 'open'
    // 未连接时「为什么」比「未连接」重要：后台节流探一次目标，下一次轮询就能显示原因。
    // 连上了就必须忘掉旧诊断：connect() 只清当前 sid，走常驻复用（viaPersistent）的会话
    // 不经过 connect()，旧条目会一直挂在 status 上变成假警报（2026-11-27 实测）。
    if (connected) this._diag.delete(view)
    else void this.diagnose(view)
    return {
      configured: !!target,
      target: target ? { name: target.name, baseUrl: target.baseUrl, token: maskToken(target.token) } : null,
      connected,
      // 已连接时 diagnosis 恒为 null：「为什么没连上」在连上那一刻就作废。
      // 不能指望 DIAGNOSE_TTL 兜底——TTL 只在 diagnose() 内部检查，连接期间根本不会再调用它。
      diagnosis: connected ? null : (this._diag.get(view)?.result || null),
      client: client ? client.status() : null,
      session: sidRaw || null,
      // 本机自控：查看器默认不渲染实时画面（用户自己就看得见这块屏），
      // 观察走 JPEG 快照；需要人眼看时才手动开「实时画面」。
      selfLoop: client ? !!client.selfLoop : (target ? isSelfLoopTarget(target.baseUrl) : false),
      selfLoopTuned: client ? (client.selfLoopTuned || null) : null,
      liveViewers: this.liveViewerCount(client),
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
