/**
 * dsh-service-broker 引擎：服务编排核心。
 *
 * 职责边界（对应服务解耦标准）：
 *   - 接收「结构化命令」（清单或外部投递），把每个服务作为**独立进程**拉起；
 *   - 服务之间不互相感知、不互相带动；跨端口组织只发生在这里；
 *   - 复用优先：目标端口已有健康实例（/healthz 且带 pid）则收编不重启；
 *   - keepAlive 守护：进程死亡自动按原端口重启（限次）；
 *   - 运行事实写入 discovery 注册表（discovery.mjs），供 UI/侧栏/外部查询。
 *
 * 引擎不 import 任何 dsh 代码：embedded（cordis 插件壳）与 standalone
 * （server.mjs）两种形态共用这一份逻辑。
 */
import fs from 'node:fs'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadDiscovery, saveDiscovery } from './discovery.mjs'
import { marker, markerAsync, absent, receiptPath, writeReceipt, removeReceipt, receiptResolvable, waitReceiptResolvable } from './recovery.mjs'

const VAR_RE = /\$\{([^{}]+)\}/g
const IS_WIN = process.platform === 'win32'
/* 旧版本实例替换的限流窗口：窗口内超过次数就停止替换并报错，避免重启风暴。 */
const RETIRE_WINDOW_MS = 10 * 60 * 1000
const MAX_RETIRES = 3

/* ------------------------------------------------------------------ *
 * 基础探测原语（与 @capyclaw/suite-kit/src/runtime.mjs 同口径）
 * ------------------------------------------------------------------ */

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' }
}

// OS creation identity, not a health endpoint's self-reported PID. Unsupported or
// inaccessible platforms deliberately return null and cannot authorize a kill.
export function processIdentity(pid) {
  return marker(pid)
}

export function canConnect(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    const done = (ok) => { try { socket.destroy() } catch { /* 已销毁 */ } resolve(ok) }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/** bind :0 取一个当前空闲端口（分配后立刻释放，存在理论竞争，和 works_runtime 同口径）。 */
export function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

export async function probeHttp(url, timeoutMs = 1500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    return { ok: res.ok, status: res.status, body: await res.text() }
  } catch {
    return { ok: false, status: 0, body: '' }
  }
}

/** 健康探测并尽力取回对端自报的 pid（服务标准：/healthz 带 pid 字段）。
 *  返回：null=不健康；-1=健康但无 pid；>0=健康且自报 pid。 */
export async function healthzPid(url, timeoutMs = 1500) {
  const hit = await probeHttp(url, timeoutMs)
  if (!hit.ok) return null
  try {
    const parsed = JSON.parse(hit.body)
    return Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : -1
  } catch {
    return -1
  }
}

/* ------------------------------------------------------------------ *
 * 规格规范化与 ${VAR} 展开（与桌面后端 works_services 契约对齐）
 * ------------------------------------------------------------------ */

export function normalizeSpec(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('service spec 必须是对象')
  const spec = { ...raw }
  if (typeof spec.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(spec.id)) {
    throw new Error(`service spec.id 非法: ${JSON.stringify(spec?.id)}`)
  }
  if (spec.cmd !== undefined) {
    if (!Array.isArray(spec.cmd) || !spec.cmd.length || !spec.cmd.every((a) => typeof a === 'string')) {
      throw new Error(`service ${spec.id}: cmd 必须是非空字符串数组`)
    }
  }
  if (spec.requires !== undefined && !Array.isArray(spec.requires)) {
    throw new Error(`service ${spec.id}: requires 必须是数组`)
  }
  return {
    cmd: undefined,
    env: {},
    cwd: undefined,
    ports: {},
    url: undefined,
    healthPath: '/healthz',
    keepAlive: true,
    requires: [],
    logFile: undefined,
    ...spec,
  }
}

export function specHash(spec) {
  const pick = (({ cmd, env, cwd, ports, url, healthPath }) =>
    JSON.stringify({ cmd, env, cwd, ports, url, healthPath }))(spec)
  return Buffer.from(pick).toString('base64url')
}

/** ${VAR} 展开：ctx 缺失的变量 → 空串（诚实降级，与桌面后端同口径）。 */
export function expandVars(value, ctx) {
  return String(value).replace(VAR_RE, (_, name) => (name in ctx ? String(ctx[name]) : ''))
}

export function expandSpec(spec, ctx) {
  const out = { ...spec, env: { ...spec.env } }
  if (Array.isArray(out.cmd)) out.cmd = out.cmd.map((a) => expandVars(a, ctx))
  for (const key of ['url', 'cwd', 'logFile']) {
    if (typeof out[key] === 'string') out[key] = expandVars(out[key], ctx)
  }
  for (const [k, v] of Object.entries(out.env)) out.env[k] = expandVars(v, ctx)
  return out
}

/* ------------------------------------------------------------------ *
 * 引擎
 * ------------------------------------------------------------------ */

export class ServiceEngine {
  /**
   * @param {{
   *   discoveryPath?: string,   // discovery 注册表落点，缺省 ~/.dsh/services.json
   *   logDir?: string,          // 预留：服务日志落点，缺省 <discovery 目录>/logs
   *   log?: (msg: string) => void,
   *   defaultWaitMs?: number,
   * }} options
   */
  constructor(options = {}) {
    // discovery 是用户级事实表：固定 ~/.dsh/services.json（DSH_DISCOVERY_FILE
    // 可覆盖）。不随 DSH_HOME 走——broker 可能由网关拉起（无 DSH_HOME），
    // 而 dsh 内的消费者（侧栏等）带着自己的 DSH_HOME，两边必须指向同一张表。
    const discoveryPath = options.discoveryPath
      || process.env.DSH_DISCOVERY_FILE
      || path.join(os.homedir(), '.dsh', 'services.json')
    this.discoveryPath = discoveryPath
    this.logDir = options.logDir || path.join(path.dirname(discoveryPath), 'logs')
    this.log = options.log || ((msg) => console.log(`[service-broker] ${msg}`))
    this.defaultWaitMs = options.defaultWaitMs ?? 20000
    this._guardTimer = null
    this._guardFailures = new Map()   // id → 连续重启次数
    this._lastSpecs = new Map()       // id → 最近一次 up 的原始 spec（守护重启用）
    /* 规格落盘：宿主重启后即使清单暂时读不到（BOM/路径变化/开机竞态），
     * 守护仍知道怎么把 keepAlive 服务拉回来。持久化只存 JSON 化的 spec。 */
    this._specsPath = options.specsPath || `${discoveryPath}.specs.json`
    this._restoreSpecs()
    this._upLocks = new Map()         // id → 启动互斥尾（同 id 并发 up 排队）
    this._regLock = null              // 注册表读-改-写互斥尾
    this._stopping = false
    this._owned = new Map() // per-engine authority, never restored from discovery
    // 替换旧版本实例的限流表：id → 最近替换时间戳。
    this._retires = new Map()
    // 自愈监督：id → 连续不健康次数（进程活着但服务不可用）。
    this._unhealthy = new Map()
    // 深探节流：id → 上次健康/工具探测时间。
    this._lastProbe = new Map()
    // broker 自身的创建身份在本进程生命周期内不变；Windows 上 marker() 约 900ms，
    // 每次 up 重算会白烧近 1 秒。null 时不缓存（瞬时查询失败可重试）。
    this._brokerMarker = null
    // 服务日志按大小轮转，避免长期运行把磁盘写满。
    this.maxLogBytes = Number(options.maxLogBytes) || 8 * 1024 * 1024
  }

  /**
   * 打开服务日志并写一行 spawn 头，返回 fd；失败返回 null（退化为丢弃输出，
   * 但绝不影响拉起）。
   */
  _openServiceLog(logFile, cmd) {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      let size = 0
      try { size = fs.statSync(logFile).size } catch { /* 不存在 */ }
      if (size > this.maxLogBytes) {
        try { fs.renameSync(logFile, `${logFile}.1`) } catch { /* 轮转失败不致命 */ }
      }
      const fd = fs.openSync(logFile, 'a')
      fs.writeSync(fd, `\n===== ${new Date().toISOString()} spawn: ${cmd.join(' ')} =====\n`)
      return fd
    } catch {
      return null
    }
  }

  /* ---------- discovery / 状态 ---------- */

  /** 注册表读-改-写互斥：并发的 adopt/stop/守护标记在同一把进程内锁里排队，
   *  保证后写者基于前写者的结果（否则并发拉起会互相覆盖丢行）。 */
  _locked(fn) {
    const run = (this._regLock = this._regLock || Promise.resolve()).then(fn, fn)
    this._regLock = run.then(() => {}, () => {})
    return run
  }

  async _loadRegistry() {
    const reg = await loadDiscovery(this.discoveryPath)
    return reg?.services && typeof reg.services === 'object' ? reg.services : {}
  }

  async _saveRegistry(services) {
    await saveDiscovery(this.discoveryPath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      services,
    })
  }

  async list() {
    const services = await this._loadRegistry()
    return Object.values(services).map((row) => ({
      ...row,
      running: row.state === 'running' && pidAlive(row.pid),
    }))
  }

  async statusOf(id) {
    const row = (await this._loadRegistry())[id]
    return row ? { ...row, running: row.state === 'running' && pidAlive(row.pid) } : null
  }

  async doctor(id) {
    const row = await this.statusOf(id)
    if (!row) return { id, state: 'unknown', issues: ['discovery 无此服务记录'] }
    const issues = []
    if (!pidAlive(row.pid)) issues.push(`pid ${row.pid ?? '-'} 不存活`)
    const health = row.url ? await healthzPid(this._healthUrl(row)) : null
    if (health === null) issues.push('健康端点无响应')
    return { ...row, issues, healthy: issues.length === 0 }
  }

  /** 健康端点完整地址（discovery 行带自己当初的 healthPath）。 */
  _healthUrl(row) {
    return row.url + (row.healthPath || '/healthz')
  }

  /* ---------- 端口与占位符 ---------- */

  async _resolvePorts(spec) {
    const ports = {}
    const declared = spec.ports && typeof spec.ports === 'object' ? spec.ports : {}
    const names = Object.keys(declared)
    if (!names.includes('main')) names.push('main')
    for (const name of names) {
      const want = declared[name]
      if (want === 'auto' || want === undefined || want === null || want === '') {
        ports[name] = await allocatePort()
        continue
      }
      const num = Number(want)
      if (!Number.isInteger(num) || num <= 0) throw new Error(`service ${spec.id}: 端口 ${name}=${want} 非法`)
      ports[name] = num
    }
    return ports
  }

  _placeholderCtx(ports) {
    const ctx = {}
    for (const [name, port] of Object.entries(ports || {})) {
      ctx[name === 'main' ? 'PORT' : `PORT_${name.toUpperCase()}`] = String(port)
    }
    return ctx
  }

  _urlFor(spec, ports) {
    const main = ports.main
    if (!main) throw new Error(`service ${spec.id}: 缺少主端口`)
    return spec.url
      ? expandVars(spec.url, this._placeholderCtx(ports)).replace(/\/$/, '')
      : `http://127.0.0.1:${main}`
  }

  /* ---------- 拉起 / 复用 ---------- */

  /** 同一服务的并发 up 必须排队：首个执行拉起，其余落到复用路径。
   *  否则竞态下会各自分配端口各自 spawn，制造出 N 个"同名服务"。
   *  锁表按 id 保留（服务数量有限，不做清理）。 */
  up(rawSpec, { waitMs } = {}) {
    const id = rawSpec && rawSpec.id
    const prev = this._upLocks.get(id) || Promise.resolve()
    const run = prev.catch(() => {}).then(() => this._upOnce(rawSpec, { waitMs }))
    this._upLocks.set(id, run.catch(() => {}))
    return run
  }

  async _upOnce(rawSpec, { waitMs } = {}) {
    const spec = normalizeSpec(rawSpec)
    const id = spec.id
    const wait = waitMs ?? this.defaultWaitMs
    const deadline = Date.now() + wait

    // A previous broker's unresolved spawn cannot be made safe by a healthy
    // endpoint. Only this engine's own verified process may bypass the receipt.
    const prev = (await this._loadRegistry())[id]
    if (existsSync(receiptPath(this.discoveryPath, id))) {
      let existing
      try { existing = JSON.parse(readFileSync(receiptPath(this.discoveryPath, id), 'utf8')) } catch {}
      const owned = this._owned.get(id)
      const local = existing?.state === 'spawned' && existing.brokerPid === process.pid && existing.pid === owned?.pid && existing.identity === owned?.identity && owned?.identity && processIdentity(owned.pid) === owned.identity
      const liveOwner = existing?.id === id && existing.state === 'spawned' && existing.brokerMarker && marker(existing.brokerPid) === existing.brokerMarker && prev?.state === 'running' && prev.ownership === 'owned' && prev.pid === existing.pid && existing.identity && processIdentity(existing.pid) === existing.identity
      if (!local && !liveOwner) {
        /* 跨进程重启：上一代 broker 已经不在了，但它拉起的 keepAlive 服务还活着
         * （detached + 独立端口正是设计意图）。此时收据不是"未解决的 spawn"，
         * 而是一份可验证的归属证据：进程身份仍与收据记录一致、健康端点也响应。
         * 这种形态必须接管，否则每次 DSH 重启都会被自己的收据挡死。 */
        const adoptable = existing?.state === 'spawned'
          && Number.isInteger(existing.pid) && existing.pid > 0
          && existing.identity
          && processIdentity(existing.pid) === existing.identity
        if (adoptable) {
          const port = existing.ports?.main
          if (Number.isInteger(port) && port > 0) {
            const url = (spec.url ? expandVars(spec.url, this._placeholderCtx({ main: port })) : `http://127.0.0.1:${port}`).replace(/\/$/, '')
            const pid = await healthzPid(url + (spec.healthPath || '/healthz'))
            if (pid !== null) {
              this._guardFailures.delete(id)
              this.log(`✓ ${id} 接管上一代 broker 留下的存活实例 ${url}（pid ${pid > 0 ? pid : '未知'}）`)
              this._lastSpecs.set(id, spec)
              removeReceipt(this.discoveryPath, id)
              return this._adopt(id, spec, url, pid, existing.ports || { main: port }, true)
            }
          }
        }
        // A dead root whose declared ports are all free left nothing of this
        // service behind; keeping the receipt would block the product forever.
        if (await receiptResolvable(existing, prev?.ports)) removeReceipt(this.discoveryPath, id)
        else throw new Error(`service ${id}: 存在未解决的归属记录，拒绝启动或收编`)
      }
    }

    // 1) 套件升级后残留的旧版本实例：先替换，再走正常的复用/拉起。
    //    keepAlive 让旧 relay 在插件卸载后继续占着固定端口，而 relay 的复用校验
    //    是「同版本才复用」，于是新版本要么被旧版本顶住、要么直接启动失败。
    //    这里在拉起前把"我们自己留下的旧版本"换掉，避免升级必然要求人工杀进程。
    {
      const probePort = prev?.ports?.main ?? (Number.isInteger(spec.ports?.main) ? spec.ports.main : null)
      if (probePort) await this._retireStaleInstance(id, spec, probePort)
    }

    // 2) 复用优先：discovery 有存活记录且健康端点有响应 → 收编，不重启
    if (prev?.url && prev.state === 'running') {
      const pid = await healthzPid(this._healthUrl(prev))
      if (pid !== null) {
        this._guardFailures.delete(id)
        this.log(`✓ ${id} 复用已运行实例 ${prev.url}（pid ${pid > 0 ? pid : '未知'}）`)
        this._lastSpecs.set(id, spec)
        return this._adopt(id, spec, prev.url, pid, prev.ports, true)
      }
    }

    // 2) 按声明解析端口 → 展开占位符 → 校验 → spawn
    const ports = await this._resolvePorts(spec)
    const ctx = { ...process.env, ...spec.env, ...this._placeholderCtx(ports) }
    const expanded = expandSpec(spec, ctx)
    if (!Array.isArray(expanded.cmd) || !expanded.cmd.length) {
      throw new Error(`service ${id}: 缺少 cmd，无法拉起`)
    }
    const exe = expanded.cmd[0]
    // 绝对路径不存在 → 诚实报错（${VAR} 展开失败最常见的样子）；
    // 裸命令名（node/npx…）交给 PATH 解析，spawn 失败会在下面捕获。
    if (/^([a-z]:\\|\/)/i.test(exe) && !existsSync(exe)) {
      throw new Error(`service ${id}: cmd 可执行文件不存在: ${exe}`)
    }
    const url = this._urlFor(expanded, ports)
    const healthUrl = url + (expanded.healthPath || '/healthz')

    // 目标端口已被占但非本服务（健康端点无响应）→ 不抢，诚实失败
    if (await canConnect(ports.main)) {
      const pid = await healthzPid(healthUrl)
      if (pid === null) throw new Error(`service ${id}: 端口 ${ports.main} 已被其他进程占用`)
      /* 健康≠是我们的：端口上可能跑着别的服务。收编前必须核对自报身份，否则
       * 会把别人的进程记成自己的服务，后续 stop/重启都会打在错误目标上。 */
      const body = await this._healthBody(healthUrl)
      if (!this._isOwnHealth(id, body)) {
        throw new Error(
          `service ${id}: 端口 ${ports.main} 被另一个服务占用（自报 ${body?.service || body?.bridge || '未知'}）；拒绝收编`,
        )
      }
      // 健康但 discovery 无记录（比如 broker 换了 discovery 文件）→ 收编
      this.log(`✓ ${id} 端口上发现健康实例，收编 ${url}`)
      this._lastSpecs.set(id, spec)
      return this._adopt(id, spec, url, pid, ports, true)
    }

    // Never overwrite an unresolved receipt, including a crash in the spawn window.
    if (existsSync(receiptPath(this.discoveryPath, id))) throw new Error(`service ${id}: 存在未解决的归属记录，拒绝启动`)
    const brokerMarker = this._brokerMarker ?? (this._brokerMarker = marker(process.pid))
    if (!brokerMarker) throw new Error(`service ${id}: 无法验证 broker 身份，拒绝启动`)
    const receipt = { id, brokerPid: process.pid, brokerMarker, ports, state: 'pending' }
    writeReceipt(this.discoveryPath, id, receipt)
    const logFile = expanded.logFile || path.join(this.logDir, `service-${id}.log`)
    this.log(`⏏ 拉起 ${id}: ${expanded.cmd.join(' ')}（日志 ${logFile}）`)
    /* 子进程输出必须落盘：历史上 stdio:'ignore' 把「为什么起不来」一起丢掉，
     * 报错信息里写着日志路径、那个文件却永远不存在——故障不可取证。 */
    const logFd = this._openServiceLog(logFile, expanded.cmd)
    let child
    try {
      child = spawn(expanded.cmd[0], expanded.cmd.slice(1), {
        cwd: expanded.cwd || undefined,
        env: ctx,
        detached: true,
        /* 用文件 fd 而不是管道：管道在受限环境下会被拒绝（EPERM），
         * 且父进程退出后子进程写管道会 EPIPE。 */
        stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
        windowsHide: true,
      })
    } catch (err) {
      if (logFd !== null) { try { fs.closeSync(logFd) } catch { /* 已关闭 */ } }
      removeReceipt(this.discoveryPath, id)
      throw new Error(`service ${id}: spawn 失败: ${err.message}`)
    }
    if (logFd !== null) { try { fs.closeSync(logFd) } catch { /* 子进程已持副本 */ } }
    // Wait for the definitive spawn outcome before interpreting a missing PID.
    // An asynchronous ENOENT has created no process and cannot leave descendants.
    const spawnError = await new Promise((resolve) => {
      child.once('spawn', () => resolve(null))
      child.once('error', resolve)
    })
    // Retain an error listener after startup as ChildProcess may emit later errors.
    child.on('error', () => {})
    if (spawnError) {
      if (!child.pid) removeReceipt(this.discoveryPath, id)
      throw new Error(`service ${id}: spawn 失败: ${spawnError.message}`)
    }
    child.unref()
    const childIdentity = await markerAsync(child.pid)
    if (child.pid && childIdentity) writeReceipt(this.discoveryPath, id, { ...receipt, state: 'spawned', pid: child.pid, identity: childIdentity })
    else if (!child.pid) removeReceipt(this.discoveryPath, id)

    // 超时/早退时回收刚拉起的进程树——执行器不生产孤儿
    const reapChild = () => {
      if (!childIdentity || processIdentity(child.pid) !== childIdentity) return false
      if (IS_WIN) {
        const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        return result.status === 0
      }
      try { process.kill(child.pid, 'SIGTERM'); return true } catch { return false }
    }

    // 3) 等健康
    while (Date.now() < deadline) {
      if (!pidAlive(child.pid)) {
        /* 子进程退出 ≠ 服务失败：两种真实形态都要收编——
         *   a) allowReuse 服务发现端口上已有健康实例 → 直接返回并退出（relay reused 路径）；
         *   b) 子进程派生/守护了真正的服务进程后自己退出（detached 孙进程还在启动）。
         * 给一个短宽限窗持续探测健康端点，健康即收编，而不是把日志留成 error。
         * （2026-11-02 稳定性测试实测；宽限窗上限 3s，避免病态服务拖长失败时间） */
        const graceDeadline = Date.now() + Math.min(3000, Math.max(0, deadline - Date.now()))
        for (;;) {
          const adopted = await healthzPid(healthUrl)
          if (adopted !== null) {
            const body = await this._healthBody(healthUrl)
            if (!this._isOwnHealth(id, body)) break   // 端口上是别人的服务，别收编
            this._guardFailures.delete(id)
            this.log(`✓ ${id} 子进程退出但端口上已有健康实例，收编 ${url}`)
            this._lastSpecs.set(id, spec)
            // Adopted as borrowed: no receipt, because this engine never gains
            // authority to stop the healthy instance it did not spawn.
            removeReceipt(this.discoveryPath, id)
            return this._adopt(id, spec, url, adopted, ports, true)
          }
          if (Date.now() >= graceDeadline) break
          await new Promise((r) => setTimeout(r, 200))
        }
        // An exited wrapper may have left a daemon behind. Keep the receipt
        // only while one of its declared ports is still occupied.
        if (!(await receiptResolvable({ ...receipt, pid: child.pid, identity: childIdentity }, ports))) removeReceipt(this.discoveryPath, id)
        else writeReceipt(this.discoveryPath, id, { ...receipt, state: 'unverified' })
        throw new Error(`service ${id}: 进程在健康检查通过前退出（pid ${child.pid}，日志 ${logFile}）`)
      }
      const pid = await healthzPid(healthUrl)
      if (pid !== null) {
        /* 拉起后自报版本必须与 expect 一致。不一致说明生成器写错了 expect
         * （例如套件版本与 workbench 包版本脱钩），此时如果放行，下一轮 up 又会
         * 把它判成"旧版本"替换掉——变成重启死循环。这里一次性失败，别让它循环。 */
        if (spec.expect?.version) {
          const body = await this._healthBody(healthUrl)
          if (body?.version && body.version !== spec.expect.version) {
            /* 拉起成功但版本不对：立即回收这个进程，别让它占着端口继续骗人
             * （否则下一轮会把它当"旧版本"再替换一次，形成重启风暴）。 */
            reapChild()
            for (let i = 0; i < 30 && pidAlive(child.pid); i++) await new Promise((r) => setTimeout(r, 100))
            if (child.pid && absent(child.pid)) removeReceipt(this.discoveryPath, id)
            throw new Error(
              `service ${id}: 拉起后自报版本 ${body.version} 与 expect.version ${spec.expect.version} 不一致；` +
              `这是 services.json 生成错误（套件版本与 workbench 包版本脱钩），请修构建而不是重启`,
            )
          }
        }
        this._guardFailures.delete(id)
        this.log(`✓ ${id} 就绪 ${url}（pid ${pid > 0 ? pid : '未知'}）`)
        this._lastSpecs.set(id, spec)
        const owned = pid === child.pid && childIdentity && processIdentity(child.pid) === childIdentity
        return this._adopt(id, spec, url, pid, ports, !owned, child.pid, owned ? childIdentity : null)
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    /* 超时前最后一探：若健康端点已可用（服务慢启动/自治子进程），收编不杀。 */
    const latePid = await healthzPid(healthUrl)
    if (latePid !== null) {
      this._guardFailures.delete(id)
      this.log(`✓ ${id} 超时窗口后已就绪，收编 ${url}`)
      this._lastSpecs.set(id, spec)
      // Borrowed adoption: the healthy endpoint was not proven to be our child.
      removeReceipt(this.discoveryPath, id)
      return this._adopt(id, spec, url, latePid, ports, true)
    }
    const reaped = reapChild()
    // Sending a signal, or even observing the root exit, does not verify its
    // descendants. Retain the original receipt and identity across restarts.
    throw new Error(`service ${id}: ${Math.round(wait / 1000)}s 内未通过健康检查（${healthUrl}，日志 ${logFile}）；${reaped ? '已发送停止请求，但子进程清理未验证' : '未能安全回收启动进程'}`)
  }

  /** /healthz 自报的服务身份是否就是本服务（防止把别人的端口误收编成自己的）。 */
  _isOwnHealth(id, body) {
    if (!body || typeof body !== 'object') return false
    if (typeof body.service === 'string' && body.service !== id) return false
    if (typeof body.bridge === 'string' && body.bridge !== id) return false
    return true
  }

  /** 读一次 /healthz 的 JSON 体；不可用或非 JSON 返回 null。 */
  async _healthBody(url) {
    const hit = await probeHttp(url)
    if (!hit.ok) return null
    try { return JSON.parse(hit.body) } catch { return null }
  }

  /**
   * 替换套件升级后残留的旧版本实例。
   *
   * keepAlive + 固定端口 + "同版本才复用" 组合起来，会让每次套件升级都要求人工
   * 杀进程：旧 relay 还占着端口，新 relay 要么拒绝启动、要么被旧实例顶成假启动。
   * 这里在拉起前识别并替换——但**只在能证明该进程由本套件拉起时**（收据里的 pid
   * 与进程身份都吻合）。证明不了一律拒绝，绝不杀掉一个来历不明的进程。
   *
   * 另外带替换限流：如果 expect.version 写错了，无限制替换会变成重启风暴，
   * 三次之后必须停下来报错，而不是把机器拖垮。
   */
  async _retireStaleInstance(id, spec, port) {
    const expectVersion = spec.expect?.version
    if (!expectVersion) return { acted: false }
    const base = (spec.url
      ? expandVars(spec.url, this._placeholderCtx({ main: port }))
      : `http://127.0.0.1:${port}`).replace(/\/$/, '')
    const body = await this._healthBody(base + (spec.healthPath || '/healthz'))
    if (!body || !this._isOwnHealth(id, body)) return { acted: false }
    const runningVersion = body.version
    if (!runningVersion || runningVersion === expectVersion) return { acted: false }

    const pid = Number(body.pid)
    let receipt = null
    try { receipt = JSON.parse(readFileSync(receiptPath(this.discoveryPath, id), 'utf8')) } catch { receipt = null }
    const provable = Number.isInteger(pid) && pid > 0
      && receipt?.pid === pid && receipt?.identity
      && processIdentity(pid) === receipt.identity
    if (!provable) {
      throw new Error(
        `service ${id}: 端口 ${port} 上是旧版本实例（pid ${Number.isInteger(pid) ? pid : '未知'}，` +
        `version ${runningVersion}，期望 ${expectVersion}），但无法证明它由本套件拉起；` +
        `拒绝杀掉外部进程，请手动结束后重试`,
      )
    }

    const now = Date.now()
    const recent = (this._retires.get(id) || []).filter((at) => now - at < RETIRE_WINDOW_MS)
    if (recent.length >= MAX_RETIRES) {
      throw new Error(
        `service ${id}: ${Math.round(RETIRE_WINDOW_MS / 60000)} 分钟内已替换旧版本实例 ${recent.length} 次，` +
        `仍报告 version ${runningVersion}（期望 ${expectVersion}）；` +
        `疑似 services.json 的 expect.version 写错，已停止替换以免重启风暴`,
      )
    }
    recent.push(now)
    this._retires.set(id, recent)

    this.log(`⟳ ${id} 端口 ${port} 上是旧版本 ${runningVersion}（期望 ${expectVersion}），替换旧进程 pid ${pid}`)
    if (IS_WIN) {
      const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 })
      if (r.status !== 0 && pidAlive(pid)) throw new Error(`service ${id}: 无法停止旧版本实例（pid ${pid}）`)
    } else {
      try { process.kill(pid, 'SIGTERM') } catch (err) {
        if (err.code !== 'ESRCH') throw new Error(`service ${id}: 无法停止旧版本实例: ${err.message}`)
      }
    }
    for (let i = 0; i < 50 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100))
    removeReceipt(this.discoveryPath, id)
    // 端口释放可能滞后于进程退出，给一段有界等待，避免紧接着的 spawn 撞端口。
    for (let i = 0; i < 30; i++) {
      if (!(await canConnect(port))) break
      await new Promise((r) => setTimeout(r, 100))
    }
    return { acted: true, from: runningVersion, to: expectVersion, pid }
  }

  /* ---------- 端口活动（基建能力，业务插件零代码） ---------- */

  /**
   * 把自己的服务记进「端口活动台账」——**不开窗**。
   *
   * 窗口已经不在自动流程里了：DSH 界面右下角有个浮动图标（@capyclaw/portal-hud），
   * 显示最近被操作过的端口和次数（99+ 封顶），用户点哪个端口才开哪扇窗。
   * 这里只保证「基建拉起来的服务」在台账里露过脸，计数靠后续每次调用累加。
   */
  _maybeMarkActivity(id, spec, url, ownedKey) {
    if (!spec?.window || !ownedKey) return
    Promise.resolve()
      .then(async () => {
        const { recordActivity } = await import('@capyclaw/portal')
        recordActivity({
          id,
          url: String(url || '').replace(/\/(healthz|health)\/?$/, ''),
          title: spec.window?.title || spec.title || id,
          window: spec.window,
          kind: 'service',
        })
      })
      .catch((error) => {
        this.log(`! ${id} 记账失败（服务不受影响）：${error?.message || error}`)
      })
  }

  _maybeCloseWindow(id) {
    Promise.resolve()
      .then(async () => {
        const { closeServiceWindow } = await import('@capyclaw/portal')
        await closeServiceWindow(id)
      })
      .catch(() => { /* 窗口关不掉不影响停止 */ })
  }

  async _adopt(id, spec, url, healthPid, ports, reused, spawnPid, identity = null) {
    const pid = healthPid && healthPid > 0 ? healthPid : (spawnPid ?? null)
    const previous = this._owned.get(id)
    // A wrapper/daemon or an unrelated endpoint cannot transfer authority.
    // Borrowed adoptions must not leave a receipt behind: otherwise every
    // later stop would report an ownership record it can never resolve.
    if (reused && spawnPid && existsSync(receiptPath(this.discoveryPath, id))) {
      removeReceipt(this.discoveryPath, id)
    }
    const ownedIdentity = identity || (previous?.pid === pid && processIdentity(pid) === previous.identity ? previous.identity : null)
    if (ownedIdentity) this._owned.set(id, { pid, identity: ownedIdentity })
    else this._owned.delete(id)
    this._maybeMarkActivity(id, spec, url, ownedIdentity)
    const row = {
      id,
      state: 'running',
      url,
      healthPath: spec.healthPath || '/healthz',
      pid,
      ports,
      specHash: specHash(spec),
      keepAlive: !!spec.keepAlive,
      reused: ownedIdentity ? false : !!reused,
      ownership: ownedIdentity ? 'owned' : 'borrowed',
      startedAt: new Date().toISOString(),
    }
    return this._locked(async () => {
      const services = await this._loadRegistry()
      /* A health response is not proof of ownership. In particular, another
       * engine reusing this endpoint must not erase the owning engine's record.
       * 但"记录里的 owner 早已死掉"是另一回事：那种残留行正是"注册表说
       * running、实际没有进程"的来源，必须用当前事实覆盖，否则消费者会一直
       * 对着死端口握手（历史故障：mcp 行 active 但 0 个工具）。 */
      const current = services[id]
      const otherOwnerAlive = current?.ownership === 'owned' && current?.state === 'running'
        && current.pid !== pid && current.pid > 0 && pidAlive(current.pid)
      if (!ownedIdentity && otherOwnerAlive) {
        return { ...row, running: true }
      }
      services[id] = row
      await this._saveRegistry(services)
      return { ...row, reused: !!reused, running: true }
    })
  }

  /* ---------- 停止 / 守护 ---------- */

  stop(id, _options = {}) {
    const prev = this._upLocks.get(id) || Promise.resolve()
    const run = prev.catch(() => {}).then(() => this._stopOnce(id))
    this._upLocks.set(id, run.catch(() => {}))
    return run
  }

  /** 校验 pid 仍是启动时那个进程；查询不可用时重试，区分"查不到"与"不一样"。 */
  async _verifyIdentity(pid, identity, attempts = 3) {
    if (!identity) {
      return { ok: false, reason: '缺少启动时的进程身份记录，无法排除 pid 复用，拒绝停止' }
    }
    for (let i = 0; i < attempts; i++) {
      const current = processIdentity(pid)
      if (current === identity) return { ok: true }
      if (current !== null) return { ok: false, reason: `进程身份已变化（pid ${pid} 可能被复用），拒绝停止` }
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 200))
    }
    return {
      ok: false,
      reason: `进程身份查询连续 ${attempts} 次不可用（PowerShell 超时或被策略拦截），拒绝停止 pid ${pid}；请重试或手动结束`,
    }
  }

  async _stopOnce(id) {
    const row = (await this._loadRegistry())[id]
    if (!row) return { id, state: 'unknown', stopped: false }
    if (row.state === 'stopped') return { id, state: 'stopped', stopped: true }
    const owned = this._owned.get(id)
    if (!owned || owned.pid !== row.pid) {
      return { id, state: row.state, stopped: false, reason: 'borrowed' }
    }
    const { pid, identity } = owned
    if (!pidAlive(pid)) {
      // Root already gone. Only clear the record when nothing listens on the
      // declared ports; otherwise a detached descendant may still own them.
      if (!(await waitReceiptResolvable({ pid, ports: row.ports }, row.ports))) {
        throw new Error(`service ${id}: 根进程已退出且声明端口仍被占用，拒绝清除归属记录`)
      }
    } else {
      /* 身份校验要区分两种失败：
       *   - 查到了但不一样 → pid 被复用，绝对不能杀；
       *   - 查不到（PowerShell 超时/被策略拦）→ 拒绝杀，但错误文案要能指导人。
       * 另外给重试：身份查询在机器繁忙时偶发超时，一次失败就拒绝会让 stop 变成
       * 随机失败，进而把 keepAlive 服务漏成僵尸。 */
      const verified = await this._verifyIdentity(pid, identity)
      if (!verified.ok) throw new Error(`service ${id}: ${verified.reason}`)
      if (IS_WIN) {
        const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
        if (result.status !== 0 && pidAlive(pid)) throw new Error(`service ${id}: taskkill 失败: ${result.error?.message || result.stderr || result.status}`)
      } else {
        try { process.kill(pid, 'SIGTERM') } catch (err) {
          if (err.code !== 'ESRCH') throw new Error(`service ${id}: 停止失败: ${err.message}`)
        }
      }
      /* 只等 pid 消失：再查身份既慢（Windows 上每次约 1s）又无意义——
       * 进程已经不在，身份查询只会拿到 null。 */
      for (let i = 0; i < 50 && pidAlive(pid); i++) {
        await new Promise((r) => setTimeout(r, 100))
      }
      if (pidAlive(pid)) throw new Error(`service ${id}: 停止超时，进程 ${pid} 仍存活`)
    }
    await this._locked(async () => {
      const services = await this._loadRegistry()
      if (!services[id] || services[id].pid !== pid || services[id].startedAt !== row.startedAt) {
        throw new Error(`service ${id}: 停止期间记录已变更`)
      }
      services[id] = { ...services[id], state: 'stopped', pid: null, stoppedAt: new Date().toISOString() }
      await this._saveRegistry(services)
    })
    if (absent(pid)) removeReceipt(this.discoveryPath, id)
    this._owned.delete(id)
    this._maybeCloseWindow(id)
    this.log(`■ ${id} 已停止（pid ${pid}）`)
    return { id, state: 'stopped', stopped: true }
  }

  /** 记录各服务最近一次 up 的原始 spec，供守护按原样重启。 */
  rememberSpec(spec) {
    this._lastSpecs.set(spec.id, normalizeSpec(spec))
    this._persistSpecs()
  }

  /* ---------- 规格持久化 ---------- */

  _persistSpecs() {
    try {
      fs.mkdirSync(path.dirname(this._specsPath), { recursive: true })
      const data = {}
      for (const [id, spec] of this._lastSpecs) data[id] = spec
      const tmp = `${this._specsPath}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), specs: data }, null, 2))
      fs.renameSync(tmp, this._specsPath)
    } catch { /* 落盘失败不影响内存里的守护能力 */ }
  }

  _restoreSpecs() {
    let data = null
    try { data = JSON.parse(fs.readFileSync(this._specsPath, 'utf8')) } catch { return }
    for (const [id, spec] of Object.entries(data?.specs || {})) {
      if (!spec || !Array.isArray(spec.cmd) || !spec.cmd.length) continue
      /* 套件升级/移动后旧路径会失效：命令里带路径且已不存在就丢弃，
       * 免得守护拿死路径反复失败把服务标成 error。 */
      const missing = spec.cmd.slice(1).some((arg) => typeof arg === 'string'
        && /[\\/]/.test(arg) && !arg.startsWith('-') && !/\$\{/.test(arg) && !existsSync(arg))
      if (missing) continue
      this._lastSpecs.set(id, spec)
    }
  }

  /**
   * 自愈监督器。
   *
   * 只盯"进程还活着"是不够的——真实故障形态里，进程活着但服务已经不能用更常见：
   *   - 端口被别的进程接手（pid 还在但端点换了）
   *   - relay 卡死，/healthz 超时
   *   - relay 起来了但工具没注册（构建产物缺失），会话里"没有工具"
   * 这三种都不该等人重启，也不该让同一个 broker 里的其他服务跟着坏掉。
   *
   * 每轮并行探测所有 keepAlive 服务：健康端点 + （bridge 服务）tools/list。
   * 连续 maxUnhealthy 次不健康 → 杀掉自愈重启；单个服务失败只影响它自己。
   */
  startGuard({
    intervalMs = 2000,
    maxConsecutive = 3,
    maxUnhealthy = 3,
    requireTools = true,
    probeEveryMs = 15000,
  } = {}) {
    if (this._guardTimer) return
    this._guardConfig = { maxConsecutive, maxUnhealthy, requireTools, probeEveryMs }
    this._guardTimer = setInterval(() => {
      if (this._stopping || this._sweeping) return
      this._sweeping = true
      this._sweepOnce(maxConsecutive).finally(() => { this._sweeping = false })
    }, intervalMs)
    this._guardTimer.unref?.()
  }

  /** 探测一次服务是否"真的可用"：进程/健康端点/工具清单三层。 */
  async _probeService(row) {
    const cfg = this._guardConfig || {}
    const healthUrl = row.url ? row.url + (row.healthPath || '/healthz') : null
    if (!healthUrl) return { ok: false, reason: '注册表缺少 url' }
    let body
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) })
      if (!res.ok) return { ok: false, reason: `健康端点 HTTP ${res.status}` }
      body = await res.json()
    } catch (error) {
      return { ok: false, reason: `健康端点无响应（${error.name === 'TimeoutError' ? '超时' : error.message}）` }
    }
    if (body && body.ok === false) return { ok: false, reason: '健康端点自报不健康' }
    if (row.id && body?.service && body.service !== row.id) {
      return { ok: false, reason: `端口上换成了别的服务（自报 ${body.service}）` }
    }
    /* 工具为空 = 会话里"没有工具"，比进程挂掉更难发现，必须当成不健康。 */
    if (cfg.requireTools !== false && body?.bridge) {
      const tools = await this._probeTools(row.url)
      if (!tools.ok) return { ok: false, reason: `MCP 不可用（${tools.reason || 'initialize 失败'}）` }
      if (tools.count === 0) return { ok: false, reason: 'MCP 工具列表为空（构建产物可能缺 tools）' }
    }
    return { ok: true }
  }

  /** initialize + tools/list，返回工具数量；失败带原因。 */
  async _probeTools(baseUrl, timeoutMs = 4000) {
    const url = String(baseUrl).replace(/\/$/, '') + '/mcp'
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    const post = async (payload) => {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` }
      const sid = res.headers.get('mcp-session-id')
      if (sid) headers['mcp-session-id'] = sid
      const text = await res.text()
      let parsed = null
      try { parsed = JSON.parse(text) } catch {
        for (const line of text.split(/\r?\n/)) {
          const data = line.startsWith('data:') ? line.slice(5).trim() : line.trim()
          if (!data.startsWith('{')) continue
          try { parsed = JSON.parse(data); break } catch { /* 下一行 */ }
        }
      }
      return { ok: true, message: parsed }
    }
    try {
      const init = await post({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dsh-broker', version: '1' } },
      })
      if (!init.ok) return init
      const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      if (!list.ok) return list
      const tools = list.message?.result?.tools
      return { ok: true, count: Array.isArray(tools) ? tools.length : 0 }
    } catch (error) {
      return { ok: false, reason: error.name === 'TimeoutError' ? '超时' : error.message }
    }
  }

  async _markError(row, message) {
    await this._locked(async () => {
      const cur = await this._loadRegistry()
      const current = cur[row.id]
      if (!current || current.state !== 'running' || current.pid !== row.pid || current.startedAt !== row.startedAt) return
      cur[row.id] = { ...current, state: 'error', error: message }
      await this._saveRegistry(cur)
    })
    this.log(`✗ ${row.id} ${message}`)
  }

  async _sweepOnce(maxConsecutive) {
    try {
      const services = await this._loadRegistry()
      /* 监督范围 = 自己拉起的（_owned）+ 有重启规格的（_lastSpecs，含上个宿主留下的
       * 孤儿行）。只看 _owned 是历史故障的根因：服务被外部杀掉后行还在、_owned 里
       * 没有它，于是 2s 一轮的守护永远跳过它，注册表一直写着 running 的假状态。 */
      const rows = Object.values(services).filter((row) =>
        row.keepAlive && row.state === 'running'
        && (this._owned.has(row.id) || this._lastSpecs.has(row.id)))
      /* 并行探测：一个服务探测慢/超时不能拖住其他服务的巡检。 */
      await Promise.all(rows.map((row) => this._sweepOne(row, maxConsecutive).catch(() => {})))
    } catch { /* 巡检一轮失败不致命，下轮再来 */ }
  }

  async _sweepOne(row, maxConsecutive) {
    if (pidAlive(row.pid)) {
      this._guardFailures.delete(row.id)
      /* 分两档节奏：
       *   - 存活检查每一轮都做（默认 2s 一轮）→ 进程一死，2s 内就重启；
       *   - 健康/工具深探按 probeEveryMs（默认 15s）做一次，避免频繁打 HTTP。
       * 只有深探失败才计入"不健康"，不会因为探测太频繁而误杀。 */
      const probeEvery = this._guardConfig?.probeEveryMs ?? 15000
      const last = this._lastProbe.get(row.id) || 0
      if (Date.now() - last < probeEvery) return
      this._lastProbe.set(row.id, Date.now())
      const probe = await this._probeService(row)
      if (probe.ok) {
        this._unhealthy.delete(row.id)
        /* "连续"重启次数：稳定跑过一分钟才算翻篇，避免“起-死-起”抖动
         * 每次都把计数清零，最后无限重试。 */
        const startedAt = Date.parse(row.startedAt || '') || 0
        if (startedAt && Date.now() - startedAt > 60_000) this._guardFailures.delete(row.id)
        return
      }
      const count = (this._unhealthy.get(row.id) || 0) + 1
      const limit = this._guardConfig?.maxUnhealthy ?? 3
      this._unhealthy.set(row.id, count)
      if (count < limit) {
        this.log(`… ${row.id} 不健康（${probe.reason}）${count}/${limit}`)
        return
      }
      this._unhealthy.delete(row.id)
      this.log(`⟲ ${row.id} 连续 ${count} 次不健康（${probe.reason}），自愈重启`)
      await this._withServiceLock(row.id, async () => {
        if (this._stopping) return
        const owned = this._owned.get(row.id)
        if (!owned || owned.pid !== row.pid) return
        try {
          await this._stopOnce(row.id)
        } catch (err) {
          await this._markError(row, `自愈停止失败: ${err.message}`)
          return
        }
        const spec = this._lastSpecs.get(row.id)
        if (!spec) { await this._markError(row, '缺少重启规格，拒绝自动重启'); return }
        try {
          await this._upOnce(spec, {})
          this.log(`↻ ${row.id} 已自愈重启`)
        } catch (err) {
          await this._markError(row, `自愈重启失败: ${err.message}`)
        }
      })
      return
    }

    // Root death alone is not proof its descendants are gone. Serialize the
    // decision with up/stop, then require the declared ports to be free
    // before dropping the receipt or starting a replacement.
    await this._withServiceLock(row.id, async () => {
      if (this._stopping) return
      const owned = this._owned.get(row.id)
      /* 不是自己拉起的行（上个宿主的孤儿 / 桥拉起后被接管）也允许重启：
       * 这时没有归属记录可核对，只要 pid 确实不在了就按规格重来。 */
      if (owned && owned.pid !== row.pid) return
      if (owned && !absent(owned.pid)) return
      if (owned) {
        if (!(await waitReceiptResolvable({ pid: owned.pid, ports: row.ports }, row.ports))) {
          await this._markError(row, '进程已退出但声明端口仍被占用，拒绝自动重启')
          return
        }
        removeReceipt(this.discoveryPath, row.id)
        this._owned.delete(row.id)
      }
      const failures = this._guardFailures.get(row.id) || 0
      const spec = this._lastSpecs.get(row.id)
      if (!spec) { await this._markError(row, '缺少重启规格，拒绝自动重启'); return }
      if (failures >= maxConsecutive) { await this._markError(row, '连续重启次数超限，停止自动重启'); return }
      this._guardFailures.set(row.id, failures + 1)
      try {
        await this._upOnce(spec, {})
        this.log(`↻ ${row.id} 已自动重启`)
      } catch (err) {
        await this._markError(row, `自动重启失败: ${err.message}`)
      }
    })
  }

  /** 与服务级启动锁串行，避免与并发的 up/stop 交叉执行。 */
  _withServiceLock(id, fn) {
    const prev = this._upLocks.get(id) || Promise.resolve()
    const run = prev.catch(() => {}).then(fn)
    this._upLocks.set(id, run.catch(() => {}))
    return run
  }

  async shutdown({ stopAll = false } = {}) {
    this._stopping = true
    if (this._guardTimer) { clearInterval(this._guardTimer); this._guardTimer = null }
    if (!stopAll) return { ok: true, services: [], errors: [] }
    const services = await this._loadRegistry()
    const results = [], errors = []
    for (const row of Object.values(services)) {
      if (row.state === 'running') {
        try {
          const result = await this.stop(row.id)
          results.push(result)
          if (!result.stopped) errors.push({ id: row.id, error: result.reason || 'not stopped' })
        } catch (err) {
          errors.push({ id: row.id, error: err.message })
          this.log(`✗ 停止 ${row.id} 失败: ${err.message}`)
        }
      }
    }
    return { ok: errors.length === 0, services: results, errors }
  }

  /* ---------- 结构化命令投递 ---------- */

  /**
   * commands: [{op:'up', service:{...spec}} | {op:'stop', id}]
   * up 按 requires 闭包拓扑排序；已健康的服务幂等跳过。
   */
  async apply(commands, { waitMs } = {}) {
    if (!Array.isArray(commands)) throw new Error('apply: commands 必须是数组')
    const bad = commands.filter((c) => !c || !['up', 'stop'].includes(c.op))
    if (bad.length) throw new Error(`apply: 未知命令 op: ${bad.map((c) => c?.op).join(', ')}`)

    const byId = new Map()
    for (const c of commands) {
      if (c.op !== 'up') continue
      const spec = normalizeSpec(c.service)
      byId.set(spec.id, spec)
    }

    // 拓扑排序（requires 闭包；指向本批之外的服务视为已由别处管理，跳过）
    const ordered = []
    const visiting = new Set()
    const done = new Set()
    const visit = (id, chain = []) => {
      if (done.has(id)) return
      if (visiting.has(id)) throw new Error(`apply: requires 成环: ${[...chain, id].join(' → ')}`)
      const spec = byId.get(id)
      if (!spec) return
      visiting.add(id)
      for (const dep of spec.requires || []) visit(dep, [...chain, id])
      visiting.delete(id)
      done.add(id)
      ordered.push(spec)
    }
    for (const id of byId.keys()) visit(id)

    const results = []
    const errors = []
    for (const spec of ordered) {
      this.rememberSpec(spec)
      try {
        results.push(await this.up(spec, { waitMs }))
      } catch (err) {
        errors.push({ id: spec.id, error: err.message })
      }
    }
    for (const cmd of commands.filter((c) => c.op === 'stop')) {
      try {
        const result = await this.stop(cmd.id)
        results.push(result)
        if (!result.stopped) errors.push({ id: cmd.id, error: result.reason || 'unknown service' })
      } catch (err) {
        errors.push({ id: cmd.id, error: err.message })
      }
    }
    return { ok: errors.length === 0, services: results, errors }
  }
}
