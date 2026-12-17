/**
 * @capyclaw/service-broker 引擎：服务编排核心。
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
import { loadDiscovery, saveDiscovery, withDiscoveryLock } from './discovery.mjs'
import { marker, markerAsync, absent, receiptPath, writeReceipt, removeReceipt, receiptResolvable, waitReceiptResolvable } from './recovery.mjs'

const VAR_RE = /\$\{([^{}]+)\}/g
const IS_WIN = process.platform === 'win32'
/* 旧版本实例替换的限流窗口：窗口内超过次数就停止替换并报错，避免重启风暴。 */
const RETIRE_WINDOW_MS = 10 * 60 * 1000
const MAX_RETIRES = 3

/** 异步杀进程树（Windows）：不阻塞事件循环。POSIX 调用方直接发信号，不走这里。 */
function killTreeAsync(pid) {
  if (!IS_WIN) return Promise.resolve({ status: 1 })
  return new Promise((resolve) => {
    let settled = false
    const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      finish({ status: 1, timedOut: true })
    }, 10000)
    timer.unref?.()
    child.once('exit', (code) => finish({ status: code ?? 1 }))
    child.once('error', (error) => finish({ status: 1, error }))
  })
}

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

/** 异步版身份查询：不阻塞事件循环（Windows marker 单次约 900ms，同步会冻结整个宿主）。
 *  所有 async 路径一律用它；同步 processIdentity 仅为兼容保留。 */
export async function processIdentityAsync(pid) {
  return markerAsync(pid)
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
    /* 正在后台执行的自愈/恢复（不阻塞巡检轮次，也避免同一服务被重复排入）。 */
    this._restarting = new Set()
    this._sweepTask = null
    // 深探节流：id → 上次健康/工具探测时间。
    this._lastProbe = new Map()
    // 重启退避：id → 上次自动重启尝试时间（崩溃循环不再每 2s 硬拉一次）。
    this._lastRestart = new Map()
    // error 态恢复：id → { count, lastAt }（冷却指数翻倍，不再永久移出扫描）。
    this._errorRetries = new Map()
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
   *  保证后写者基于前写者的结果（否则并发拉起会互相覆盖丢行）。
   *  进程内锁之外再套跨进程文件锁：embedded + standalone / 双 profile 共享同一
   *  services.json 时，读-改-写整体原子，杜绝跨进程 lost update（P1-2）。 */
  _locked(fn) {
    const runLocked = () => withDiscoveryLock(this.discoveryPath, fn)
    const run = (this._regLock = this._regLock || Promise.resolve()).then(runLocked, runLocked)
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

  /** 最近一次 up/收编用过的规格（内存），供控制面按 id 重放启动。注册表行不含 cmd，
   *  死行要重启只能靠这里或开机清单（P1-5）。 */
  specOf(id) {
    return this._lastSpecs.get(id) || null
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
    if (this._stopping) throw new Error('service broker 正在卸载，拒绝启动新服务')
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
      const local = existing?.state === 'spawned' && existing.brokerPid === process.pid && existing.pid === owned?.pid && existing.identity === owned?.identity && owned?.identity && (await processIdentityAsync(owned.pid)) === owned.identity
      const liveOwner = existing?.id === id && existing.state === 'spawned' && existing.brokerMarker && (await markerAsync(existing.brokerPid)) === existing.brokerMarker && prev?.state === 'running' && prev.ownership === 'owned' && prev.pid === existing.pid && existing.identity && (await processIdentityAsync(existing.pid)) === existing.identity
      if (!local && !liveOwner) {
        /* 跨进程重启：上一代 broker 已经不在了，但它拉起的 keepAlive 服务还活着
         * （detached + 独立端口正是设计意图）。此时收据不是"未解决的 spawn"，
         * 而是一份可验证的归属证据：进程身份仍与收据记录一致、健康端点也响应。
         * 这种形态必须接管，否则每次 DSH 重启都会被自己的收据挡死。 */
        const adoptable = existing?.state === 'spawned'
          && Number.isInteger(existing.pid) && existing.pid > 0
          && existing.identity
          && (await processIdentityAsync(existing.pid)) === existing.identity
        /* 收编前必须先核版本：上一代留下的可能是旧版本实例。若 expect.version 不符，
         * 不能静默收编（那会绕过升级、且删掉收据后永远无法证明归属→停不掉也升不了）。
         * 收据此时仍可证明归属（adoptable 已核验 identity），交给 _retireStaleInstance
         * 替换后再走正常拉起。retireHandled 用于跳过下方「死根收据作废」分支。 */
        let retireHandled = false
        if (adoptable) {
          const port = existing.ports?.main
          if (Number.isInteger(port) && port > 0) {
            const url = (spec.url ? expandVars(spec.url, this._placeholderCtx({ main: port })) : `http://127.0.0.1:${port}`).replace(/\/$/, '')
            const healthUrl = url + (spec.healthPath || '/healthz')
            const pid = await healthzPid(healthUrl)
            if (pid !== null) {
              const body = await this._healthBody(healthUrl)
              const expectVersion = spec.expect?.version
              const staleVersion = !!expectVersion && !!body && this._isOwnHealth(id, body)
                && !!body.version && body.version !== expectVersion
              if (staleVersion) {
                this.log(`⟳ ${id} 接管发现旧版本 ${body.version}（期望 ${expectVersion}），保留收据先替换再拉起`)
                await this._retireStaleInstance(id, spec, port)
                retireHandled = true
                /* retire 成功已删收据并释放端口；不 return，落到下方正常 spawn。 */
              } else {
                this._guardFailures.delete(id)
                this.log(`✓ ${id} 接管上一代 broker 留下的存活实例 ${url}（pid ${pid > 0 ? pid : '未知'}）`)
                this._lastSpecs.set(id, spec)
                /* 收据身份已核验且 healthz 自报 pid 吻合 → 恢复 owned 权威（而非 borrowed），
                 * 否则重启后服务停不掉、shutdown stopAll 也停不掉（P1-1）。 */
                const adoptedIdentity = pid === existing.pid ? existing.identity : null
                if (adoptedIdentity) {
                  /* 收据是跨重启的唯一归属证明，owned 接管绝不能删它——否则下一次重启
                   * 就没有收据、退化成 registry-reuse 的 borrowed（owned 只活一次重启）。
                   * 把收据刷新到当前 broker 名下，让归属无限次跨重启延续。 */
                  const brokerMarker = this._brokerMarker ?? (this._brokerMarker = await markerAsync(process.pid))
                  writeReceipt(this.discoveryPath, id, {
                    id, brokerPid: process.pid, brokerMarker, ports: existing.ports || { main: port },
                    state: 'spawned', pid: existing.pid, identity: adoptedIdentity,
                  })
                } else {
                  /* healthz 自报 pid 与收据不符：证明不了归属，按 borrowed 收编并清收据。 */
                  removeReceipt(this.discoveryPath, id)
                }
                return this._adopt(id, spec, url, pid, existing.ports || { main: port }, true, undefined, adoptedIdentity)
              }
            }
          }
        }
        // A dead root whose declared ports are all free left nothing of this
        // service behind; keeping the receipt would block the product forever.
        if (!retireHandled) {
          if (await receiptResolvable(existing, prev?.ports)) removeReceipt(this.discoveryPath, id)
          else throw new Error(`service ${id}: 存在未解决的归属记录，拒绝启动或收编`)
        }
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
        /* ${PACKAGE_DIR} 是清单级变量：loadManifest 开机时已展开成绝对路径，引擎无法
         * 复现该展开。若传入的仍是含 ${PACKAGE_DIR} 的原始模板，与已展开的 prev.specHash
         * 哈希基线不同，比较会假阳性（把同一配置误判成变更）。此时跳过比较按原样复用；
         * 真正改配置（展开后的 cmd/env 不同）仍会被检出。 */
        const incomingHasPkgDir = Array.isArray(spec.cmd) && spec.cmd.some((a) => String(a).includes('${PACKAGE_DIR}'))
        const configChanged = !incomingHasPkgDir && !!prev.specHash && prev.specHash !== specHash(spec)
        if (!configChanged) {
          this._guardFailures.delete(id)
          this.log(`✓ ${id} 复用已运行实例 ${prev.url}（pid ${pid > 0 ? pid : '未知'}）`)
          this._lastSpecs.set(id, spec)
          return this._adopt(id, spec, prev.url, pid, prev.ports, true)
        }
        /* 配置已变更（cmd/env/ports/url/healthPath）：绝不静默复用旧进程冒充新配置（P1-4）。
         * 能证明归属就替换后重新拉起；证明不了就诚实标记 staleConfig，绝不谎报成功。 */
        this.log(`⟳ ${id} 运行中实例配置已变更（specHash 不符），尝试替换旧进程 pid ${pid}`)
        const replaced = await this._replaceIfProvable(id, pid)
        if (!replaced) {
          this.log(`! ${id} 配置已变更但无法证明旧实例归属，保留运行并标记 staleConfig`)
          this._lastSpecs.set(id, spec)
          /* 保留旧配置的 specHash：下一次 up 仍能看到「配置已变更」，继续尝试替换，
           * 不会因为这次警告被静默吞掉。 */
          const row = await this._adopt(id, spec, prev.url, pid, prev.ports, true, undefined, null, prev.specHash)
          return { ...row, staleConfig: true }
        }
        this._guardFailures.delete(id)
        /* 替换成功 → 落到下方正常 spawn 拉起新配置。 */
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
    /* 卸载竞态：boot/控制请求的在途 up 可能在 dispose 之后才走到 spawn；这里再查一次，
     * 避免宿主已卸载却又拉起一个没人管的新服务（P1-10）。 */
    if (this._stopping) throw new Error('service broker 正在卸载，拒绝启动新服务')
    if (!this._brokerMarker) this._brokerMarker = await markerAsync(process.pid)
    const brokerMarker = this._brokerMarker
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
    const reapChild = async () => {
      if (!childIdentity || (await processIdentityAsync(child.pid)) !== childIdentity) return false
      if (IS_WIN) {
        const result = await killTreeAsync(child.pid)
        return result.status === 0
      }
      /* detached 子进程自成进程组：杀整组而非只杀根，避免孙进程泄漏。
       * 回收是中止语境，直接 SIGKILL 组；组不存在（ESRCH）退化为杀根。 */
      try { process.kill(-child.pid, 'SIGKILL'); return true } catch {
        try { process.kill(child.pid, 'SIGKILL'); return true } catch { return false }
      }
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
            await reapChild()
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
        /* 刚拉起的进程：身份查询可能瞬时失败（Windows PowerShell 超时）。不能因一次
         * 瞬时失败就把 owned 降级成 borrowed——那会让收据被删、之后永远停不掉也自愈不了。
         * 只要 pid 是我们的子进程且拿到过 childIdentity，就保留 owned；真正发信号前
         * 再按 identity 校验。 */
        const owned = pid === child.pid && !!childIdentity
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
    const reaped = await reapChild()
    if (!reaped) {
      /* 身份不可验证 → 没杀成：僵尸可能仍占着端口。把收据降级 unverified 并写一条
       * error 行，让 doctor/list/控制面看得见、可定位回收，而不是收据永久堵死后续
       * 所有 up 却无人知晓（P1-9）。operator 手动结束僵尸后端口释放，下次 up 即可作废收据。 */
      writeReceipt(this.discoveryPath, id, { ...receipt, state: 'unverified', pid: child.pid, identity: childIdentity })
      await this._locked(async () => {
        const services = await this._loadRegistry()
        services[id] = {
          id, state: 'error', url, pid: child.pid, ports, keepAlive: !!spec.keepAlive,
          error: `健康检查超时且无法证明归属（pid ${child.pid}），未能安全回收；请手动结束该进程后重试`,
          startedAt: new Date().toISOString(),
        }
        await this._saveRegistry(services)
      })
    }
    // Sending a signal, or even observing the root exit, does not verify its
    // descendants. Retain the original receipt and identity across restarts.
    throw new Error(`service ${id}: ${Math.round(wait / 1000)}s 内未通过健康检查（${healthUrl}，日志 ${logFile}）；${reaped ? '已发送停止请求，但子进程清理未验证' : '未能安全回收启动进程（已记 error 行，可见可回收）'}`)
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
      && (await processIdentityAsync(pid)) === receipt.identity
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
      const r = await killTreeAsync(pid)
      if (r.status !== 0 && pidAlive(pid)) throw new Error(`service ${id}: 无法停止旧版本实例（pid ${pid}）`)
    } else {
      try { process.kill(pid, 'SIGTERM') } catch (err) {
        if (err.code !== 'ESRCH') throw new Error(`service ${id}: 无法停止旧版本实例: ${err.message}`)
      }
    }
    for (let i = 0; i < 50 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100))
    if (pidAlive(pid)) {
      /* POSIX：SIGTERM 没杀死 → 升级 SIGKILL 进程组（detached 自成组，杀整组防孙进程）。
       * 仍不死则**保留收据**并报错——绝不删收据，否则旧实例会被下一轮静默重新收编（P1-8）。 */
      if (!IS_WIN) {
        try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* ESRCH */ } }
        for (let i = 0; i < 30 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100))
      }
      if (pidAlive(pid)) throw new Error(`service ${id}: 无法停止旧版本实例（pid ${pid}），已保留归属收据，请手动结束后重试`)
    }
    removeReceipt(this.discoveryPath, id)
    // 端口释放可能滞后于进程退出，给一段有界等待，避免紧接着的 spawn 撞端口。
    for (let i = 0; i < 30; i++) {
      if (!(await canConnect(port))) break
      await new Promise((r) => setTimeout(r, 100))
    }
    return { acted: true, from: runningVersion, to: expectVersion, pid }
  }

  /** 配置变更时替换旧实例：只在能证明归属（_owned 或收据身份吻合）时杀，杀整组防孙进程。
   *  证明不了 / 杀不死 → 返回 false（调用方据此降级 staleConfig 告警，绝不冒充新配置）。 */
  async _replaceIfProvable(id, pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false
    const owned = this._owned.get(id)
    let identity = owned?.pid === pid ? owned.identity : null
    if (!identity) {
      try {
        const r = JSON.parse(readFileSync(receiptPath(this.discoveryPath, id), 'utf8'))
        if (r?.pid === pid) identity = r.identity
      } catch { /* 无收据 */ }
    }
    if (!identity || (await processIdentityAsync(pid)) !== identity) return false
    if (IS_WIN) {
      const r = await killTreeAsync(pid)
      if (r.status !== 0 && pidAlive(pid)) return false
    } else {
      try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* ESRCH */ } }
    }
    for (let i = 0; i < 50 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100))
    if (pidAlive(pid)) return false
    removeReceipt(this.discoveryPath, id)
    this._owned.delete(id)
    return true
  }

  /* ---------- 端口活动（基建能力，业务插件零代码） ----------
   * 分层例外：broker 是独立进程、没有 ctx 可注入 portal，记账/关窗用动态 import；
   * 已登记在 meta/architecture.json 的 exceptions（until P1 平台服务改造）。 */

  /**
   * 把自己的服务记进「端口活动台账」——**不开窗**。
   *
   * 窗口不在自动流程里：台账只供主区舞台（@capyclaw/portal-hud）补标题/最近使用
   * 时间，开不开窗由舞台的内容闸与链接拦截决定。这里只保证「基建拉起来的服务」
   * 在台账里露过脸，计数靠后续每次调用累加。仅对 services.json 里声明了 window
   * 的服务生效（workbench 走进程内 cordis 行，不经此路径）。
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

  async _adopt(id, spec, url, healthPid, ports, reused, spawnPid, identity = null, preserveSpecHash = null) {
    const pid = healthPid && healthPid > 0 ? healthPid : (spawnPid ?? null)
    const previous = this._owned.get(id)
    // A wrapper/daemon or an unrelated endpoint cannot transfer authority.
    // Borrowed adoptions must not leave a receipt behind: otherwise every
    // later stop would report an ownership record it can never resolve.
    if (reused && spawnPid && existsSync(receiptPath(this.discoveryPath, id))) {
      removeReceipt(this.discoveryPath, id)
    }
    const ownedIdentity = identity || (previous?.pid === pid && (await processIdentityAsync(pid)) === previous.identity ? previous.identity : null)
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
      specHash: preserveSpecHash || specHash(spec),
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
      const current = await processIdentityAsync(pid)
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
        const result = await killTreeAsync(pid)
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
      if (pidAlive(pid) && !IS_WIN) {
        /* SIGTERM 宽限期满仍存活 → 升级 SIGKILL 进程组（detached 自成组），
         * 避免只杀根留下孙进程占端口（P1-7）。 */
        try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* ESRCH */ } }
        for (let i = 0; i < 30 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100))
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
    errorRetryMs = 300000,
  } = {}) {
    if (this._guardTimer) return
    this._guardConfig = { maxConsecutive, maxUnhealthy, requireTools, probeEveryMs, errorRetryMs }
    this._guardTimer = setInterval(() => {
      if (this._stopping || this._sweeping) return
      this._sweeping = true
      this._sweepTask = this._sweepOnce(maxConsecutive).finally(() => { this._sweeping = false })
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
    /* 冷却从「进入 error 态」起算，而不是从恢复尝试起算：否则 breaker 触发前的
     * 最后一次重启时间会被当成冷却起点，errorRetryMs 短于崩溃循环时长时，
     * 行刚变 error 就立刻被重试，冷却形同虚设。仅状态真的翻转时登记。 */
    const after = (await this._loadRegistry())[row.id]
    if (after?.state === 'error' && after.pid === row.pid && after.startedAt === row.startedAt) {
      this._errorRetries.set(row.id, { count: 0, lastAt: Date.now() })
    }
    this.log(`✗ ${row.id} ${message}`)
  }

  async _sweepOnce(maxConsecutive) {
    try {
      const services = await this._loadRegistry()
      /* 监督范围 = 自己拉起的（_owned）+ 有重启规格的（_lastSpecs，含上个宿主留下的
       * 孤儿行）。只看 _owned 是历史故障的根因：服务被外部杀掉后行还在、_owned 里
       * 没有它，于是 2s 一轮的守护永远跳过它，注册表一直写着 running 的假状态。 */
      const rows = Object.values(services).filter((row) =>
        row.keepAlive && (row.state === 'running' || row.state === 'error')
        && (this._owned.has(row.id) || this._lastSpecs.has(row.id)))
      /* 并行探测：一个服务探测慢/超时不能拖住其他服务的巡检。 */
      await Promise.all(rows.map((row) => this._sweepOne(row, maxConsecutive).catch(() => {})))
    } catch { /* 巡检一轮失败不致命，下轮再来 */ }
  }

  async _sweepOne(row, maxConsecutive) {
    /* error 态不是终点：带冷却地重试（见 _recoverError），不再永久移出扫描。 */
    if (row.state === 'error') { void this._recoverError(row).catch(() => {}); return }
    if (pidAlive(row.pid)) {
      /* 注意：这里**不能**无条件清 _guardFailures——进程只要活过一个巡检间隔
       * 就把计数清零，「起-死-起」崩溃循环（活得比巡检间隔长）永远打不满熔断，
       * 变成无限重试。计数只在下方「稳定跑过一分钟」或手动 up 成功时翻篇。 */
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
        if (startedAt && Date.now() - startedAt > 60_000) {
          this._guardFailures.delete(row.id)
          this._errorRetries.delete(row.id)
          this._lastRestart.delete(row.id)
        }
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
      /* 重启放后台：慢重启（默认等健康 20s）不再拖住本轮其它服务的巡检。 */
      this._backgroundRestart(row.id, async () => {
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
    this._backgroundRestart(row.id, async () => {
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
      if (failures >= maxConsecutive) { await this._markError(row, '连续重启次数超限，进入冷却（稍后自动重试）'); return }
      /* 重启退避：崩溃循环不能每 2s 硬拉一次，间隔随失败次数翻倍（2s→4s→8s…上限 60s）。 */
      const backoff = Math.min(2000 * 2 ** failures, 60_000)
      const lastRestart = this._lastRestart.get(row.id) || 0
      if (Date.now() - lastRestart < backoff) return
      this._lastRestart.set(row.id, Date.now())
      try {
        await this._upOnce(spec, {})
        /* 计数必须在重启**成功后**累加：_upOnce 的健康拉起路径会清 _guardFailures
         * （手动 up 语义=翻篇），守护重启若先加后清，崩溃循环永远打不满熔断。
         * 只有「稳定跑过 60s」或手动 up 才真正翻篇（见 _sweepOne）。 */
        this._guardFailures.set(row.id, failures + 1)
        this.log(`↻ ${row.id} 已自动重启`)
      } catch (err) {
        await this._markError(row, `自动重启失败: ${err.message}`)
      }
    })
  }

  /** error 态恢复：冷却指数翻倍（默认 5min→10min→20min…上限 30min）后按规格重试。
   * _upOnce 自带仲裁——端口上已有健康实例就复用，不会双开；成功即回到 running，
   * 稳定跑过 60s 后冷却计数清零（见 _sweepOne）。没有重启规格的行无法自愈，留给手动 up。 */
  async _recoverError(row) {
    const cfg = this._guardConfig || {}
    const base = cfg.errorRetryMs ?? 300_000
    const retry = this._errorRetries.get(row.id) || { count: 0, lastAt: 0 }
    const cooldown = Math.min(base * 2 ** retry.count, 1_800_000)
    if (Date.now() - retry.lastAt < cooldown) return
    const spec = this._lastSpecs.get(row.id)
    if (!spec) return
    this._backgroundRestart(row.id, async () => {
      if (this._stopping) return
      this._errorRetries.set(row.id, { count: retry.count + 1, lastAt: Date.now() })
      /* error 恢复是新一轮：不背旧的连续重启计数。 */
      this._guardFailures.delete(row.id)
      this._unhealthy.delete(row.id)
      try {
        await this._upOnce(spec, {})
        this.log(`↻ ${row.id} 已从 error 态恢复（第 ${retry.count + 1} 次尝试）`)
      } catch (err) {
        this.log(`… ${row.id} error 恢复失败（第 ${retry.count + 1} 次尝试）：${err.message}，冷却后再试`)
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

  /** 后台执行自愈/恢复（取服务级锁，但不阻塞本轮巡检：慢重启不拖住其它服务）。 */
  _backgroundRestart(id, fn) {
    if (this._restarting.has(id)) return
    this._restarting.add(id)
    void this._withServiceLock(id, fn)
      .catch(() => {})
      .finally(() => { this._restarting.delete(id) })
  }

  async shutdown({ stopAll = false } = {}) {
    this._stopping = true
    if (this._guardTimer) { clearInterval(this._guardTimer); this._guardTimer = null }
    if (!stopAll) return { ok: true, services: [], errors: [] }
    /* 等在途巡检与在途 up 落定后再扫注册表：否则 shutdown 扫完之后才 spawn 的服务
     * 会变成孤儿进程（P2 竞态）。 */
    if (this._sweepTask) { try { await this._sweepTask } catch { /* 巡检自吞错误 */ } }
    const pending = [...this._upLocks.values()]
    if (pending.length) await Promise.allSettled(pending)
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
