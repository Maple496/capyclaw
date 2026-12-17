/**
 * @capyclaw/service-host —— 通用服务宿主。
 *
 * 功能插件只声明“我有哪些路由、健康字段、指标”，不再自己写：
 *   - http server / listen / 端口扫描 / strictPort
 *   - 单实例锁 / 复用探测 / discovery 文件
 *   - /healthz /metrics 标准骨架
 *   - 静态资源、路径穿越防护、优雅关闭
 *
 * 两种模式：
 *   standalone（默认）：自建 loopback server，行为与旧 relay 一致；
 *   embedded：传入 DSH 的 ctx.webServer，把同一套路由挂到 `<basePath>` 前缀。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { listen, send, sendText, readBody } from '@capyclaw/plugin-kit/service/http'
import { createServiceApi } from '@capyclaw/plugin-kit/service/api'
import { isLoopbackOrigin as sharedIsLoopbackOrigin, mimeFor } from '@capyclaw/plugin-kit/util/http'
import { safeJoin, cleanStaticPrefix, staticPrefixHit, staticRelRaw, decodeStaticRel, staticFileHit, staticHitNameType, staticBaseHeaders } from '@capyclaw/plugin-kit/service/static'
import { appendLedger, ledgerFileFor } from '@capyclaw/plugin-kit/ledger'
import { tuning } from './tuning.mjs'

function slugOf(id) {
  return String(id || 'service').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'service'
}

function pidAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

/** 浏览器跨源写请求防护：只允许本机 loopback 页面 POST（空 Origin 视为同源导航，放行）。
 *  判定按 origin 字符串缓存（loopbackOriginVerdict），热路径不再重复解析 URL。 */

/**
 * 挂载前缀之后的可选会话段：`<prefix>/s/<会话id>/…`。
 *
 * 「每个会话一个地址」不该由每个插件各自拼 query，而是基建默认行为：工作台挂到
 * `/capyclaw/ppt/` 之后，`/capyclaw/ppt/s/<sid>/` 自动可用，页面用自己的
 * pathname 就知道该在哪个会话里呈现。形状与网关 `/s/<会话id>/` 一致，sid 也只
 * 放行安全字符（与 gateway 的 SID_RE 同形），不引入路径分隔歧义。
 */
const SESSION_PATH = /^\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/

/* ── dispatch 热路径优化（2026-11-25，基准见 bench/RESULTS.md）──────────────
 * kSharedUrl：shared-host 父 dispatch 已解析的 URL 一次性传给子 dispatch，
 *   省掉每请求第二次 new URL()（profile 里 URL parse 占 ~2%）。一次性消费即删：
 *   u.pathname 会被前缀/会话段剥离改写，绝不能跨请求复用。
 * kUrlMutated：父 dispatch 若改写过 u（剥前缀/剥会话段），就不传——子 dispatch
 *   照旧重新解析 req.url，保证 publicBasePath+shared-host 等组合语义逐字节不变。
 * ORIGIN_VERDICTS：跨源写防护的 Origin 判定是纯函数（URL 解析+loopback 检查），
 *   按 origin 字符串缓存判定结果，省掉每个 POST 的重复 URL 解析。上限 64 条。 */
const kSharedUrl = Symbol('dsh.sharedUrl')
const kUrlMutated = Symbol('dsh.urlMutated')
const ORIGIN_VERDICTS = new Map()
/* 上限可调（tuning.originCacheMax，0 = 关闭缓存）。tuning() 首次调用时才读 env，
 * 所以惰性取值：不在模块初始化时固化。 */
let originCacheMaxMemo = -1
function originCacheMax() {
  if (originCacheMaxMemo < 0) originCacheMaxMemo = tuning().originCacheMax
  return originCacheMaxMemo
}
function loopbackOriginVerdict(origin) {
  if (!origin) return true /* 空 Origin 视为同源导航放行（与 isLoopbackOrigin 非 strict 语义一致） */
  const max = originCacheMax()
  if (max <= 0) return sharedIsLoopbackOrigin(origin)
  const hit = ORIGIN_VERDICTS.get(origin)
  if (hit !== undefined) return hit
  const verdict = sharedIsLoopbackOrigin(origin)
  if (ORIGIN_VERDICTS.size >= max) ORIGIN_VERDICTS.delete(ORIGIN_VERDICTS.keys().next().value)
  ORIGIN_VERDICTS.set(origin, verdict)
  return verdict
}

/**
 * 抢占实例锁。
 *
 * 判定「有没有别的实例在跑」不能只看 pid：Windows 会复用 pid，relay 崩溃后那个
 * 号码很容易落到无关进程（本机就撞上过 BaiduNetdiskUnite），于是锁永远抢不到、
 * workbench 再也起不来。所以 pid 存活只是必要条件，最终以「锁里记的端口是否还在
 * 应答本服务的健康端点」为准。
 */
async function acquireLock(lockFile, { healthPath, id } = {}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true })
  const token = crypto.randomBytes(12).toString('hex')
  const { lockFreshGraceMs } = tuning()
  /** 刚拿到锁、还没 listen 成功的实例允许占位多久（秒级即可，超时视为卡死）。 */
  const startingGraceMs = Math.max(lockFreshGraceMs, 15000)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      /* 原子创建：两个进程同时启动时只有一个能拿到 'wx'。 */
      const fd = fs.openSync(lockFile, 'wx')
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, port: 0, timestamp: Date.now() }))
        try { fs.fsyncSync(fd) } catch { /* 部分文件系统不支持 */ }
      } finally {
        fs.closeSync(fd)
      }
      return { file: lockFile, token }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      let info = null
      try { info = JSON.parse(fs.readFileSync(lockFile, 'utf8')) } catch { /* 可能正在写入 */ }
      let age = 0
      try { age = Date.now() - fs.statSync(lockFile).mtimeMs } catch { /* 已被移除 */ }
      if (info && info.pid) {
        const alive = pidAlive(info.pid)
        if (alive) {
          if (Number(info.port) > 0 && healthPath) {
            const probe = await probeExisting(`http://127.0.0.1:${Number(info.port)}`, healthPath, id)
            if (probe.verdict === 'found') return null
            /* 探针不可结论（超时等）≠ 端口没人：保守拒绝抢锁，宁可本次不起，
             * 也不把可能活着的实例顶成双开（split-brain）。 */
            if (probe.verdict === 'inconclusive') return null
            /* pid 活着但锁里的端口明确拒绝连接 ⇒ pid 是被复用的号码，锁是残留。 */
          } else if (age < startingGraceMs) {
            return null
          }
        }
      } else if (age < lockFreshGraceMs) {
        return null
      }
      try { fs.rmSync(lockFile, { force: true }) } catch { /* 忽略 */ }
    }
  }
  return null
}

function writeLock(lock, port) {
  let current = null
  try { current = JSON.parse(fs.readFileSync(lock.file, 'utf8')) } catch { /* 忽略 */ }
  if (!current || current.token !== lock.token) {
    throw new Error(`锁已被其它实例接管: ${lock.file}`)
  }
  fs.writeFileSync(lock.file, JSON.stringify({
    pid: process.pid, token: lock.token, port, timestamp: Date.now(),
  }))
}

function releaseLock(lock) {
  if (!lock) return
  try {
    const data = JSON.parse(fs.readFileSync(lock.file, 'utf8'))
    if (data.token === lock.token) fs.rmSync(lock.file, { force: true })
  } catch { /* 不是自己的锁或已被删除 */ }
}

async function probeExisting(origin, healthPath, id) {
  try {
    const res = await fetch(`${origin}${healthPath}`, { signal: AbortSignal.timeout(tuning().reuseProbeTimeoutMs) })
    if (!res.ok) return { verdict: 'absent' }
    const info = await res.json()
    if (info?.service === id || info?.name === id || info?.bridge === id) return { verdict: 'found', info }
    return { verdict: 'absent' }
  } catch (error) {
    /* 只有「连接被拒绝」能证明端口上没有服务；超时/连接重置等是「不可结论」——
     * 锁持有者可能只是应答慢。把不可结论当成「没人」会回收活锁，让两个实例同时
     * 跑起来（split-brain）。调用方对 inconclusive 必须保守拒绝，而不是抢锁。 */
    const code = error?.cause?.code || error?.code
    if (code === 'ECONNREFUSED') return { verdict: 'absent' }
    return { verdict: 'inconclusive' }
  }
}

/* safeJoin 已收敛到 @capyclaw/plugin-kit/service/static（P2-13a 静态公共核心）。 */

/**
 * @param {{
 *   id: string,
 *   title?: string,
 *   version?: string,
 *   contractVersion?: string,
 *   publicBasePath?: string,
 *   health?: (() => object)|object,
 *   metrics?: (() => Array<[string, number]>|string)|Array<[string, number]>|string,
 * }} options
 */
export function createServiceApp(options = {}) {
  if (!options.id) throw new Error('createServiceApp: id 必填')
  const id = String(options.id)
  const title = options.title || id
  const version = options.version || '0.0.0'
  const contractVersion = options.contractVersion || '1.0.0'
  const slug = slugOf(options.slug || id)
  const startedAt = Date.now()
  /* 热路径用到的调优值在 app 创建时固化一次（tuning() 含对象展开，不能每请求调）：
   * urlParseReuse = shared-host 父 dispatch 已解析 URL 的复用开关。 */
  const HOST_TUNING = tuning()
  const routes = []
  let healthExtra = options.health || null
  let metricsExtra = options.metrics || null
  let server = null
  let embeddedDispose = null
  /* 前缀被别的实例（通常是正在 dispose 的旧 fiber）占着时的降级标记：
   * 非空表示「listen 成功但没真挂上」，由后台补挂清掉。见 listen() 的 embedded 分支。 */
  let mountDeferred = null
  let basePath = options.publicBasePath || ''
  let listeningPort = 0
  let url = ''
  let closed = false
  let workdir = ''

  /* 统一台账（2026-11-25）：服务生命周期/运行时错误追加到 profile 台账，best-effort
   * 绝不反噬服务；listenOptions.ledgerFile 可覆盖（suite-kit 传自己解析的路径）。 */
  const defaultLedgerFile = ledgerFileFor(process.env.DSH_PROFILE_DIR || null)
  const record = (action, ok, extra = {}, file = defaultLedgerFile) => appendLedger({ source: 'service-host', name: id, version, phase: 'runtime', action, ok, ...extra }, { file })

  const app = {
    id,
    title,
    version,
    contractVersion,
    slug,
    get port() { return listeningPort },
    get url() { return url },
    get running() { return !!server || !!embeddedDispose },

    /** 注册一个中间件式路由：返回 true 表示已处理。 */
    use(handler) {
      if (typeof handler !== 'function') throw new Error('service-host: route handler 必须是函数')
      routes.push(handler)
      return () => {
        const index = routes.indexOf(handler)
        if (index >= 0) routes.splice(index, 1)
      }
    },

    get(pathname, handler) {
      return app.use((req, res, u) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return false
        if (u.pathname !== pathname) return false
        /* 同步 handler 直接返回 true，不再包 Promise.resolve().then()（每请求省 2 个微任务）；
         * async handler 仍走 .then(()=>true)，拒绝/抛错传播与原实现一致。 */
        const result = handler(req, res, u)
        return result && typeof result.then === 'function' ? result.then(() => true) : true
      })
    },

    post(pathname, handler) {
      return app.use((req, res, u) => {
        if (req.method !== 'POST' || u.pathname !== pathname) return false
        const result = handler(req, res, u)
        return result && typeof result.then === 'function' ? result.then(() => true) : true
      })
    },

    /** 静态目录挂载。files 可给显式映射：{ '/': ['index.html','text/html'] }。
     * 路径/头部计算走 @capyclaw/plugin-kit/service/static 公共核心（P2-13a）；
     * 本宿主保留自己的响应政策：畸形编码回 400、content-type 取 mimeFor(请求 rel)。
     * 读盘策略（性能优化 2026-11-25）：(size,mtime) 校验的 LRU 读缓存——每请求 stat
     * 一次，命中即免读盘（原实现每请求 readFileSync，profile 里 read+open 占 ~12%）。
     * 与 editor-host 静态缓存同一信任模型（plugin-kit/service/static.mjs 注释先例）；
     * 文件被改写/截断 ⇒ mtime/size 变化 ⇒ 立即重读。响应头仍走 staticBaseHeaders，
     * cache-control: no-cache 政策不变。每挂载上限 16MB / 64 条，防内存无界。 */
    static(prefix, dir, { files = null, index = 'index.html' } = {}) {
      const cleanPrefix = cleanStaticPrefix(prefix)
      /* 读盘策略在挂载时固化（strategy 语义见 tuning.mjs::TUNING_SPACE）：
       *   validate —— 每请求 stat，(size,mtime) 命中免读盘（生产默认）
       *   ttl      —— 完全不做 stat，按 TTL 复用缓存（最快，最多 stale TTL 毫秒）
       *   off      —— 不缓存，每请求读盘（永远最新，零缓存内存） */
      const T = tuning()
      const MODE = T.staticCacheMode
      const TTL = T.staticCacheTTLms
      const CACHE_MAX_BYTES = T.staticCacheMaxBytes
      const CACHE_MAX_ENTRIES = T.staticCacheMaxEntries
      const readCache = new Map() /* file → { size, mtimeMs, at, data }，插入序即 LRU 序 */
      let cacheBytes = 0
      const evict = (need) => {
        while (readCache.size > 0 && (readCache.size >= CACHE_MAX_ENTRIES || cacheBytes + need > CACHE_MAX_BYTES)) {
          const oldest = readCache.keys().next().value
          if (oldest === undefined) break
          cacheBytes -= readCache.get(oldest).data.length
          readCache.delete(oldest)
        }
      }
      return app.use((req, res, u) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return false
        if (!staticPrefixHit(u.pathname, cleanPrefix)) return false
        const relRaw = staticRelRaw(u.pathname, cleanPrefix)
        const rel = decodeStaticRel(relRaw, index)
        if (rel === null) {
          /* 畸形百分号编码 → URIError，不包会冒成 500；客户端错误回 400。 */
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(req.method === 'HEAD' ? undefined : 'malformed path encoding')
          return true
        }
        let file = null
        let type = mimeFor(rel)
        if (files) {
          const hit = staticFileHit(files, relRaw)
          if (!hit) return false
          const [name, explicitType] = staticHitNameType(hit)
          file = safeJoin(dir, name)
          type = explicitType || type
        } else {
          file = safeJoin(dir, rel)
        }
        if (!file) return false
        try {
          /* ttl：不 stat，直接看缓存是否在新鲜窗口内 */
          if (MODE === 'ttl') {
            const entry = readCache.get(file)
            if (entry && (Date.now() - entry.at) < TTL) {
              readCache.delete(file)
              readCache.set(file, entry) /* LRU 刷新 */
              res.writeHead(200, staticBaseHeaders(type, entry.data.length))
              res.end(req.method === 'HEAD' ? undefined : entry.data)
              return true
            }
          }
          let st = null
          if (MODE !== 'ttl') {
            st = fs.statSync(file)
            if (!st.isFile()) return false /* 目录等不可读对象：与原 readFileSync 抛错回落一致 */
          }
          if (MODE === 'validate') {
            const entry = readCache.get(file)
            if (entry && entry.size === st.size && entry.mtimeMs === st.mtimeMs) {
              readCache.delete(file)
              readCache.set(file, entry) /* LRU 刷新 */
              res.writeHead(200, staticBaseHeaders(type, entry.size))
              res.end(req.method === 'HEAD' ? undefined : entry.data)
              return true
            }
          }
          const data = fs.readFileSync(file)
          if (MODE !== 'off' && CACHE_MAX_ENTRIES > 0 && data.length <= CACHE_MAX_BYTES) {
            /* 覆盖已有 key 时必须先扣掉旧条目字节，否则 cacheBytes 单调膨胀，
             * 超过上限后每次写入都先把整表清空，缓存永久失效。 */
            const old = readCache.get(file)
            if (old) {
              readCache.delete(file)
              cacheBytes -= old.data.length
            }
            evict(data.length)
            readCache.set(file, { size: st ? st.size : data.length, mtimeMs: st ? st.mtimeMs : 0, at: Date.now(), data })
            cacheBytes += data.length
          }
          res.writeHead(200, staticBaseHeaders(type, data.length))
          res.end(req.method === 'HEAD' ? undefined : data)
          return true
        } catch {
          return false
        }
      })
    },

    setHealth(fn) { healthExtra = fn; return app },
    setMetrics(fn) { metricsExtra = fn; return app },

    async health() {
      const extra = typeof healthExtra === 'function' ? await healthExtra() : (healthExtra || {})
      return {
        ...extra,
        ok: true,
        service: id,
        name: id,
        title,
        version,
        contractVersion,
        pid: process.pid,
        port: listeningPort,
        ...(workdir ? { workdir } : {}),
        /* 降级挂载要看得见：healthz 里直接暴露原因，别让「listen 成功但页面 404」静默。 */
        ...(mountDeferred ? { mountDeferred: { mountPath: mountDeferred.mountPath, reason: mountDeferred.reason, since: mountDeferred.since } } : {}),
        uptimeSec: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
      }
    },

    async metricsText() {
      const uptime = Math.max(0, Math.round((Date.now() - startedAt) / 1000))
      const lines = [
        `# HELP ${slug}_up 服务是否在线`,
        `# TYPE ${slug}_up gauge`,
        `${slug}_up 1`,
        `# HELP ${slug}_uptime_seconds 服务运行秒数`,
        `# TYPE ${slug}_uptime_seconds gauge`,
        `${slug}_uptime_seconds ${uptime}`,
        `# HELP ${slug}_port 实际监听端口`,
        `# TYPE ${slug}_port gauge`,
        `${slug}_port ${listeningPort}`,
      ]
      const extra = typeof metricsExtra === 'function' ? await metricsExtra() : metricsExtra
      if (typeof extra === 'string' && extra) lines.push(extra.replace(/\s+$/, ''))
      else if (Array.isArray(extra)) {
        for (const row of extra) {
          if (!Array.isArray(row)) continue
          const [name, value] = row
          if (name) lines.push(`${name} ${Number(value) || 0}`)
        }
      }
      return lines.join('\n') + '\n'
    },

    async dispatch(req, res, stripPrefix = '') {
      try {
        /* 畸形请求行（如 absolute-form URL）不能让整个宿主进程崩溃。 */
        let u
        const shared = HOST_TUNING.urlParseReuse ? req[kSharedUrl] : null
        if (shared && shared.raw === req.url) {
          /* shared-host 父 dispatch 已解析过同一 req.url 且未改写：直接复用，省第二次 URL 解析。 */
          u = shared.u
          delete req[kSharedUrl] /* 一次性消费：pathname 即将被剥离改写，不得跨请求复用 */
        } else {
          u = new URL(req.url || '/', 'http://127.0.0.1')
        }
        if (req.method !== 'GET' && req.method !== 'HEAD' && !loopbackOriginVerdict(req.headers.origin)) {
          return send(req, res, 403, { ok: false, error: 'cross-origin write blocked' })
        }
        if (stripPrefix && (u.pathname === stripPrefix || u.pathname.startsWith(stripPrefix + '/'))) {
          u.pathname = u.pathname.slice(stripPrefix.length) || '/'
          u[kUrlMutated] = true
        }
        /* 挂载前缀之后再允许一层会话段：`<prefix>/s/<会话id>/…`。
         * 剥掉它再交给工作台自己的路由，相对资源和相对 API 因此一行都不用改；
         * 会话 id 同时挂在 `u.sessionId` / `req.sessionId` 上，需要区分的路由直接读。
         * startsWith 守卫：绝大多数路径不以 '/s/' 开头，省掉锚定正则的无谓 exec。 */
        const session = u.pathname.startsWith('/s/') ? SESSION_PATH.exec(u.pathname) : null
        if (session) {
          const sid = session[1]
          const rest = u.pathname.slice(session[0].length)
          if (!rest) {
            /* `<prefix>/s/<sid>` 少了尾斜杠：相对地址会被解析成 `<prefix>/s/<文件>`，
             * 页面里的 ./app.js 直接 404。和静态宿主一样 301 补齐。 */
            const location = `${stripPrefix || ''}${u.pathname}/${u.search || ''}`
            try {
              res.writeHead(301, { location, 'cache-control': 'no-store' })
              res.end()
            } catch { res.destroy() }
            return
          }
          u.sessionId = sid
          req.sessionId = sid
          u.pathname = rest
          u[kUrlMutated] = true
        }
        if (u.pathname === '/healthz') {
          return send(req, res, 200, await app.health())
        }
        if (u.pathname === '/metrics') {
          return sendText(req, res, 200, await app.metricsText(), 'text/plain; version=0.0.4; charset=utf-8')
        }
        for (const handler of routes) {
          /* 同步路由快路径：返回 true/false 不再过 await（省每路由一个微任务）；
           * promise 仍 await，truthy 判定语义与原 `if (await handler(...))` 完全一致。 */
          const handled = handler(req, res, u)
          if (handled === true) return
          if (handled && typeof handled.then === 'function') { if (await handled) return; continue }
          if (handled) return
        }
        return send(req, res, 404, { ok: false, error: 'not found', path: u.pathname })
      } catch (error) {
        const status = error?.code === 'BODY_TOO_LARGE'
          ? 413
          : error?.code === 'BAD_JSON' || error?.code === 'ERR_INVALID_URL'
            ? 400
            : 500
        if (!res.headersSent) send(req, res, status, { ok: false, error: String((error && error.message) || error) })
        else res.destroy()
      }
    },

    /**
     * @param {{
     *   port?: number, host?: string, strictPort?: boolean, allowReuse?: boolean,
     *   scanLimit?: number, lockFile?: string, hostDir?: string,
     *   discoveryFile?: string, discovery?: object, publicBasePath?: string,
     *   webServer?: object, basePath?: string,
     * }} listenOptions
     */
    async listen(listenOptions = {}) {
      if (app.running) throw new Error(`service-host ${id}: 已经在运行`)
      /* close 之后允许再次 listen：复位 closed，否则第二次 close 变空操作，
       * 注册/锁/discovery 全部泄漏（历史故障形态）。 */
      closed = false
      const host = listenOptions.host || '127.0.0.1'
      const port = Number(listenOptions.port ?? 0)
      const strictPort = !!listenOptions.strictPort
      const allowReuse = listenOptions.allowReuse !== false
      const scanLimit = Number(listenOptions.scanLimit ?? tuning().portScanLimit)
      basePath = listenOptions.publicBasePath ?? listenOptions.basePath ?? basePath ?? ''
      if (basePath === '/') basePath = ''

      const webServer = listenOptions.webServer
      if (webServer && typeof webServer.register === 'function') {
        const prefix = basePath || `/plugins/${id}`
        const registerPrefix = () => webServer.register({
          kind: 'prefix',
          path: prefix,
          /* DSH 0.2.2-rc.2 起 webServer 路由默认 `auth: 'required'`：没有桌面会话 cookie
           * （桌面端是 `dsh-desktop-session`，只存在于浏览器，AI 侧桥客户端是纯 Node fetch）
           * 的请求会被 401 拒掉——2026-12-14 所有 ppt/canvas 工具就是这么坏掉的
           * （DSH 0.3.0-rc.1 桌面端内嵌宿主端口，此前用的是独立 relay 端口不受这条策略约束）。
           * 工作台面是本地 app 面，按 DSH 的迁移指引显式声明 anonymous；需要凭据的管理面
           * 各自在 handler 里做来源校验（见 plugin-drop 的 isLocalCaller）。 */
          auth: 'anonymous',
          handler: (req, res) => Promise.resolve(app.dispatch(req, res, prefix)).catch((error) => {
            record('dispatch-error', false, { code: 'dispatch-error', message: String((error && error.message) || error), stackTop: (error && error.stack) || null, url: req.url }, listenOptions.ledgerFile)
            try {
              if (!res.headersSent) send(req, res, 500, { ok: false, error: String((error && error.message) || error) })
              else res.destroy()
            } catch { /* 连接已断开 */ }
          }),
        })
        /* 「前缀已被另一个 route 占用」是**可恢复的时序问题**，不是配置错误。
         *
         * DSH 热切换 bundle 会整图重组：旧 fiber 的 async dispose 还没把前缀放掉，新实例
         * 就来注册同一个 mountPath，webServer.register 抛 `duplicate prefix route`。以前这里
         * 直接 throw，cordis 把它升级成 `dsh: fatal load failure: webserver: duplicate prefix
         * route` —— **整个宿主进程退出**（2026-11-27 桌面端实测：canvas-suite 热启用后，任何
         * 一次 bundle 热切换都在重组时崩机，profile 随后被 DSH 降级成只剩 base）。
         *
         * 所以：先阶梯重试（给旧 fiber 释放的机会），仍被占就**降级挂载**——旧实例继续服务
         * 同一前缀（页面不会 404），本实例记 mount-deferred、后台补挂。宿主绝不再因这个时序
         * 问题致命；降级状态在 /healthz 的 mountDeferred 字段里可见，不静默。 */
        const isDuplicatePrefix = (error) => {
          const message = String((error && error.message) || error)
          /* 认结构而不只认一种措辞：DSH 换文案时不能让这条保护静默失效（失效 = 宿主又被杀）。 */
          if (/duplicate prefix route/i.test(message)) return true
          return /prefix/i.test(message) && /(already|duplicate|conflict|registered)/i.test(message)
        }
        const MOUNT_RETRY_WAITS = [0, 60, 180, 420, 900]
        let mountError = null
        for (let attempt = 0; attempt < MOUNT_RETRY_WAITS.length; attempt += 1) {
          const wait = MOUNT_RETRY_WAITS[attempt]
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
          try {
            embeddedDispose = registerPrefix()
            mountError = null
            break
          } catch (error) {
            if (!isDuplicatePrefix(error)) {
              record('listen-error', false, { code: 'register-conflict', message: String((error && error.message) || error), stackTop: (error && error.stack) || null, mountPath: prefix }, listenOptions.ledgerFile)
              throw error
            }
            mountError = error
            record('listen-retry', false, { code: 'prefix-held', attempt: attempt + 1, message: String((error && error.message) || error), mountPath: prefix }, listenOptions.ledgerFile)
          }
        }
        if (mountError) {
          mountDeferred = { mountPath: prefix, reason: String((mountError && mountError.message) || mountError), since: Date.now() }
          /* degraded:true 是给上层看的信号：这不是「配置错了」，而是「本次没挂上、旧代码还在服务」。
           * capyclaw 的健康摘要（summarizeLedger）把 degraded 单独计数并显示，用户能看出
           * 「工作台在用、但跑的是旧实例，需要重启」，而不是只看到一条普通 error。 */
          record('mount-deferred', false, {
            code: 'prefix-held',
            degraded: true,
            message: mountDeferred.reason,
            mountPath: prefix,
            hint: '旧实例仍持有该前缀；本次降级挂载（旧实例继续服务），后台继续补挂，宿主不再 fatal；新代码需重启 DSH 后才会挂上',
          }, listenOptions.ledgerFile)
          /* running 的语义是「listen 成功、句柄归我」：放个空 dispose 让 close() 仍幂等。 */
          embeddedDispose = () => {}
          /* 宿主日志也留一行：这时页面看着「正常」（旧实例在服务），只有日志/台账能说明
           * 为什么新代码没生效，不带这行就无从追。 */
          try {
            console.warn(`[service-host] ${id}: 前缀 ${prefix} 被占用（旧实例未释放），已降级挂载，后台补挂中`)
          } catch { /* 日志失败不影响挂载 */ }
          /* 后台补挂：旧 fiber 释放通常是毫秒级，极端情况（旧实例卡住）靠这几次兜底。
           * closed 之后绝不再注册，否则 dispose 完又冒出路由。 */
          const MOUNT_RECOVERY_WAITS = [1500, 3000, 6000]
          void (async () => {
            for (const wait of MOUNT_RECOVERY_WAITS) {
              await new Promise((resolve) => setTimeout(resolve, wait))
              if (closed || !mountDeferred) return
              try {
                embeddedDispose = registerPrefix()
                record('mount-recovered', true, { mountPath: prefix, waitedMs: Date.now() - mountDeferred.since }, listenOptions.ledgerFile)
                mountDeferred = null
                return
              } catch (error) {
                if (!isDuplicatePrefix(error)) {
                  mountDeferred.lastError = String((error && error.message) || error)
                  record('mount-recovery-failed', false, { code: 'register-conflict', message: mountDeferred.lastError, mountPath: prefix }, listenOptions.ledgerFile)
                  return
                }
              }
            }
          })()
        }
        listeningPort = Number(webServer.port) || 0
        url = `http://127.0.0.1:${listeningPort}${prefix}`
        record('listen', true, { mode: 'embedded', url, mountPath: prefix, ...(mountDeferred ? { deferred: true } : {}) }, listenOptions.ledgerFile)
        return { url, port: listeningPort, reused: false, mode: 'embedded', ...(mountDeferred ? { deferred: true, deferredReason: mountDeferred.reason } : {}), stop: app.close }
      }

      const hostDir = listenOptions.hostDir || path.join(os.tmpdir(), `dsh-${id}`)
      workdir = path.resolve(hostDir)
      const lockFile = listenOptions.lockFile || path.join(hostDir, 'service.lock')
      const publicBasePath = basePath
      const healthPath = `${publicBasePath}/healthz` || '/healthz'

      if (allowReuse && port > 0) {
        const probe = await probeExisting(`http://127.0.0.1:${port}`, healthPath, id)
        const existing = probe.verdict === 'found' ? probe.info : null
        /* 复用必须“同身份”：契约版本相同只说明协议兼容，不代表跑的是当前代码。
         * 历史故障：套件升级到 0.2.1 后，9 小时前的 0.2.0 进程因 contractVersion
         * 同为 1.0.0 被复用，新代码根本没跑起来。身份 = 包版本 + 契约版本 + 数据目录。
         * workdir 不同 = 同版本但指向另一份数据，静默复用会把请求打进错实例。 */
        const sameContract = !!existing?.contractVersion && existing.contractVersion === contractVersion
        const sameVersion = !existing?.version || existing.version === version
        const sameWorkdir = !existing?.workdir || path.resolve(existing.workdir) === workdir
        if (existing && sameContract && sameVersion && sameWorkdir) {
          listeningPort = port
          url = `http://127.0.0.1:${port}${publicBasePath}`
          record('listen', true, { mode: 'standalone', reused: true, url, port }, listenOptions.ledgerFile)
          return { url, port, reused: true, mode: 'standalone', stop: async () => {} }
        }
        if (existing && !(sameContract && sameVersion && sameWorkdir)) {
          const old = `pid ${existing.pid || '?'}，version ${existing.version || '?'}，contract ${existing.contractVersion || '?'}，workdir ${existing.workdir || '?'}`
          record('listen-error', false, { code: 'identity-conflict', message: `端口 ${port} 被不同身份实例占用（${old}）`, mountPath: publicBasePath }, listenOptions.ledgerFile)
          throw new Error(
            `${id} 端口 ${port} 被不同身份的实例占用（${old}；当前 ${version} / ${contractVersion} / ${workdir}）。` +
            `为避免“新套件 + 旧进程”或“同版本 + 错数据目录”的假启动，已拒绝复用：请结束 ${existing.pid || '该'} 进程或重启 DSH 后再启动。`,
          )
        }
      }

      const lock = await acquireLock(lockFile, { healthPath, id })
      if (!lock) {
        record('listen-error', false, { code: 'lock-held', message: `已有另一个实例在运行: ${lockFile}` }, listenOptions.ledgerFile)
        throw new Error(`${id} 已有另一个实例在运行；如确认没有，请删除锁文件: ${lockFile}`)
      }

      let actualPort = port
      let lastError = null
      const requestTimeoutMs = Number(listenOptions.requestTimeoutMs) || 30000
      const headersTimeoutMs = Number(listenOptions.headersTimeoutMs) || 10000
      const keepAliveTimeoutMs = Number(listenOptions.keepAliveTimeoutMs) || 5000
      for (let attempt = 0; attempt <= (strictPort ? 0 : scanLimit); attempt++) {
        const tryPort = port === 0 ? 0 : port + attempt
        try {
          server = await listen(tryPort, { host, requestTimeoutMs, headersTimeoutMs, keepAliveTimeoutMs })
          actualPort = server.address().port
          break
        } catch (error) {
          lastError = error
          if (port === 0 || strictPort || attempt === scanLimit) {
            releaseLock(lock)
            record('listen-error', false, { code: 'port-unavailable', message: `端口 ${tryPort} 不可用: ${(error && error.message) || error}` }, listenOptions.ledgerFile)
            throw new Error(`端口 ${tryPort} 不可用${strictPort ? '（strictPort）' : ''}: ${(error && error.message) || error}`)
          }
        }
      }
      if (!server) {
        releaseLock(lock)
        record('listen-error', false, { code: 'port-unavailable', message: String((lastError && lastError.message) || lastError || '无法监听端口') }, listenOptions.ledgerFile)
        throw lastError || new Error('无法监听端口')
      }

      try {
        writeLock(lock, actualPort)
      } catch (error) {
        try { server.close() } catch { /* 忽略 */ }
        server = null
        releaseLock(lock)
        record('listen-error', false, { code: 'write-lock-failed', message: String((error && error.message) || error), stackTop: (error && error.stack) || null }, listenOptions.ledgerFile)
        throw error
      }
      listeningPort = actualPort
      url = `http://127.0.0.1:${actualPort}${publicBasePath}`

      server.on('request', (req, res) => {
        Promise.resolve(app.dispatch(req, res, publicBasePath)).catch((error) => {
          record('dispatch-error', false, { code: 'dispatch-error', message: String((error && error.message) || error), stackTop: (error && error.stack) || null, url: req.url })
          try {
            if (!res.headersSent) send(req, res, 500, { ok: false, error: String((error && error.message) || error) })
            else res.destroy()
          } catch { /* 连接已断开 */ }
        })
      })
      const discoveryFile = listenOptions.discoveryFile
        || (listenOptions.hostDir ? path.join(hostDir, 'discovery.json') : '')
      if (discoveryFile) {
        try {
          fs.mkdirSync(path.dirname(discoveryFile), { recursive: true })
          fs.writeFileSync(discoveryFile, JSON.stringify({
            service: id,
            ...(listenOptions.discovery || {}),
            url, port: actualPort, pid: process.pid, updated: new Date().toISOString(),
          }, null, 2))
        } catch { /* discovery 写失败不影响服务 */ }
      }

      app._lock = lock
      app._discoveryFile = discoveryFile
      record('listen', true, { mode: 'standalone', url, port: actualPort }, listenOptions.ledgerFile)
      return { url, port: actualPort, reused: false, mode: 'standalone', stop: app.close }
    },

    async close() {
      if (closed) return
      closed = true
      record('closed', true, { phase: 'dispose', mode: embeddedDispose ? 'embedded' : 'standalone' })
      if (embeddedDispose) {
        try { embeddedDispose() } catch { /* 忽略 */ }
        embeddedDispose = null
        mountDeferred = null /* 关掉后后台补挂循环会因 closed 退出，这里顺手清标记 */
        return
      }
      if (!server) return
      const srv = server
      server = null
      await new Promise((resolve) => {
        const { closeGraceMs, closeForceMs } = tuning()
        let done = false
        const finish = () => { if (done) return; done = true; resolve() }
        srv.close(finish)
        setTimeout(() => srv.closeAllConnections?.(), closeGraceMs).unref?.()
        setTimeout(finish, closeForceMs).unref?.()
      })
      if (app._discoveryFile) {
        try {
          const data = JSON.parse(fs.readFileSync(app._discoveryFile, 'utf8'))
          if (data.pid === process.pid) fs.rmSync(app._discoveryFile, { force: true })
        } catch { /* 忽略 */ }
      }
      if (app._lock) releaseLock(app._lock)
    },
  }

  return app
}

export function createServiceHost(config = {}) {
  return {
    api: createServiceApi('serviceHost', '1.0.0', ['http', 'static', 'health', 'metrics', 'lock', 'reuse', 'discovery', 'shared-host']),
    version: '0.1.0',
    createApp(options = {}) {
      return createServiceApp({ ...config, ...options })
    },
    createSharedHost(options = {}) {
      return createSharedHost({ ...config, ...options })
    },
    readBody,
  }
}

/**
 * 共享宿主：多个功能插件挂到同一个 HTTP server / 同一个端口。
 *
 *   const host = ctx.serviceHost.createSharedHost({ id: 'dsh-app' })
 *   host.mount('/plugins/ppt', pptApp)
 *   host.mount('/plugins/canvas', canvasApp)
 *   await host.listen({ port: 3080 })
 *
 * 每个子 app 仍由 createServiceApp 创建；共享宿主只负责前缀分发和统一生命周期。
 * @param {{ id?: string, title?: string, version?: string, contractVersion?: string, health?: Function|object }} options
 */
export function createSharedHost(options = {}) {
  const mounts = new Map()
  const id = options.id || 'dsh-shared-host'
  const app = createServiceApp({
    ...options,
    id,
    title: options.title || 'DSH Shared Host',
    version: options.version || '0.1.0',
    contractVersion: options.contractVersion || '1.0.0',
    health: options.health || (() => ({ children: [...mounts.keys()] })),
  })

  const mount = (prefix, child) => {
    const clean = String(prefix || '').replace(/\/+$/, '') || '/'
    if (clean === '/') throw new Error('shared-host: 子插件必须使用非根前缀')
    if (mounts.has(clean)) throw new Error(`shared-host: 前缀已挂载: ${clean}`)
    if (!child || typeof child.dispatch !== 'function') throw new Error(`shared-host: ${clean} 的子 app 必须提供 dispatch()`)
    const cleanSlash = clean + '/'
    const dispose = app.use((req, res, u) => {
      if (u.pathname !== clean && !u.pathname.startsWith(cleanSlash)) return false
      /* 父 dispatch 未改写过 u 时，把已解析的 URL 一次性传给子 dispatch（省第二次解析）；
       * 改写过（publicBasePath/会话段剥离）则不传，子 dispatch 照旧重解析 req.url，语义不变。 */
      if (!u[kUrlMutated]) req[kSharedUrl] = { raw: req.url, u }
      return child.dispatch(req, res, clean).then(() => true)
    })
    mounts.set(clean, { child, dispose })
    return () => {
      dispose()
      mounts.delete(clean)
    }
  }

  return {
    id,
    app,
    api: createServiceApi('serviceHost', '1.0.0', ['shared-host']),
    mount,
    children() { return [...mounts.keys()] },
    listen(listenOptions = {}) {
      return app.listen(listenOptions)
    },
    close() {
      return app.close()
    },
  }
}

export { send, sendText, readBody }
