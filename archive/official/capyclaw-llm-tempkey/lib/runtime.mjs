/**
 * llm-tempkey 纯运行时：不接触 Cordis ctx。
 *
 * - own-server 负责 loopback 中转的监听/关闭；
 * - service-provider 暴露 status/refresh；
 * - 定时轮换在 own-server 的 start/stop 钩子里。
 */
import http from 'node:http'
import https from 'node:https'
import { resolveConfig } from '@capyclaw/plugin-kit/config'

import * as ddr0 from './ddr0.mjs'
import { tuning } from './tuning.mjs'
import { decide, shouldForceRefreshOn401 } from './rotation-policy.mjs'

/** 注入 dsh 的凭据引用名（必须与 cordis.patch.yml 里 pi-ai 路由的 apiKeyEnv 一致）。 */
export const CREDENTIAL_REF = 'DSH_TEMPKEY_LLM_KEY'

const clamp = (n, lo, hi, dflt) => {
  const v = Number(n)
  if (!Number.isFinite(v)) return dflt
  return Math.min(hi, Math.max(lo, v))
}

export function resolveTempkeyConfig(config = {}) {
  const T = tuning()
  const { value: cfg, issues } = resolveConfig(config, {
    envPrefix: 'DSH_TEMPKEY',
    defaults: {
      serverBase: 'https://ddr0.com/apps/port/8217',
      tokenEnv: 'DDR0_SESSION_TOKEN',
      apiKeyEnvRef: CREDENTIAL_REF,
      relayPort: 39610,
      upstreamBase: 'https://qianfan.baidubce.com/v2',
    },
    fields: {
      serverBase: { env: 'SERVER_BASE', type: 'url' },
      tokenEnv: { env: 'TOKEN_ENV' },
      apiKeyEnvRef: { env: 'API_KEY_ENV_REF' },
      relayPort: { env: 'RELAY_PORT', type: 'port' },
      upstreamBase: { env: 'UPSTREAM_BASE', type: 'url' },
    },
  })
  const ttl = clamp(config.ttlSeconds ?? T.ttlSeconds, 300, 3600, T.ttlSeconds)
  const margin = clamp(config.refreshMarginSeconds ?? T.refreshMarginSeconds, 15, Math.floor(ttl / 2), T.refreshMarginSeconds)
  const tickMs = clamp(config.tickMs ?? T.tickMs, 5000, 300000, T.tickMs)
  const propagationMs = clamp(config.propagationMs ?? T.propagationMs, 5000, 600000, T.propagationMs)
  const upstreamTimeoutMs = clamp(config.upstreamTimeoutMs ?? T.upstreamTimeoutMs, 15000, 600000, T.upstreamTimeoutMs)
  const issueBackoffBaseMs = clamp(T.issueBackoffBaseMs, 500, 60000, 2000)
  const issueBackoffMaxMs = clamp(T.issueBackoffMaxMs, 30000, 600000, 300000)
  const relayPort = clamp(cfg.relayPort, 1024, 65535, 39610)
  return {
    T,
    cfg,
    issues,
    ttl,
    margin,
    tickMs,
    propagationMs,
    upstreamTimeoutMs,
    issueBackoffBaseMs,
    issueBackoffMaxMs,
    relayPort,
    serverBase: String(cfg.serverBase),
    tokenEnv: String(cfg.tokenEnv),
    ref: String(cfg.apiKeyEnvRef),
    tokenUrl: String(config.tokenUrl || ''),
  }
}

export function createTempkeyRuntime({ config = {}, log } = {}) {
  const resolved = resolveTempkeyConfig(config)
  const {
    ttl, margin, tickMs, propagationMs,
    relayPort, serverBase, tokenEnv, ref, tokenUrl,
  } = resolved

  const info = (...args) => log?.info?.(`[dsh-llm-tempkey] ${args.join(' ')}`)
  const warn = (...args) => log?.warn?.(`[dsh-llm-tempkey] ${args.join(' ')}`)
  for (const issue of resolved.issues) warn(`配置: ${issue}`)

  const state = {
    login: 'unknown',
    tokenSource: 'unknown',
    userId: null,
    balance: null,
    keyPrefix: null,
    apiKey: null,
    expiresAt: 0,
    lastError: null,
    lastIssueAt: 0,
    relayRequests: 0,
    upstreamBase: String(config.upstreamBase || 'https://qianfan.baidubce.com/v2').replace(/\/+$/, ''),
    upstreamSource: 'config',
    platformModels: null,
  }

  let timer = null
  let stopped = false
  let llmConfigWarned = false
  /* start/stop 世代号：stop 或再次 start 会让仍在途的旧 boot 异步链失效，
   * 避免旧链在 stop 之后装回定时器、或双 start 装出两个 interval。 */
  let startGeneration = 0

  /* 串行化签发：tick / 手动 refresh / relay-401 强制换新可能同时触发，
   * 并发签发会各自生成新幂等键 → 服务端不去重 → 双倍预扣积分。
   * 排队执行（而非并发）保证同一时刻只有一个 ensureKey 在跑。 */
  let ensureChain = Promise.resolve()
  function ensureKey(reason, force = false) {
    const run = ensureChain.then(() => {
      /* 自动触发（boot/tick/relay-401）在 stop 之后不再签发；手动 refresh 保留。 */
      if (stopped && reason !== 'manual') return false
      return ensureKeyOnce(reason, force)
    })
    ensureChain = run.then(() => {}, () => {})
    return run
  }

  async function ensureKeyOnce(reason, force = false) {
    let token = typeof config.sessionToken === 'string' ? config.sessionToken.trim() : ''
    let source = token ? 'config' : ''
    if (!token && tokenUrl) {
      const discovered = await ddr0.discoverToken(tokenUrl)
      if (discovered.ok && discovered.data && typeof discovered.data.token === 'string' && discovered.data.token) {
        token = discovered.data.token
        source = 'discovery'
      } else {
        source = 'discovery-empty'
      }
    }
    if (!token) {
      token = process.env[tokenEnv] || ''
      if (token) source = 'env'
    }
    state.tokenSource = source
    if (!token) {
      state.login = 'no-token'
      state.lastError = source === 'discovery-empty'
        ? `登录态发现端点未返回 token（网关未登录或不可达）：${tokenUrl}`
        : `未配置会话 token（config.sessionToken / config.tokenUrl / 环境变量 ${tokenEnv}）`
      return false
    }

    const me = await ddr0.me(serverBase, token)
    if (!me.ok) {
      state.login = me.status === 403 ? 'invalid' : 'unknown'
      state.lastError = `登录态校验失败（${reason}）: HTTP ${me.status}`
      if (me.status === 403) {
        state.apiKey = null
        state.expiresAt = 0
        warn(`登录态无效（HTTP 403），已停止签发。请更新 ${tokenEnv} 后等待自动恢复`)
      }
      return false
    }
    state.login = 'valid'
    state.userId = me.data && me.data.user_id
    state.balance = ddr0.balanceOf(me.data)

    await refreshLlmConfig(token)
    if (!force && decide({ apiKey: state.apiKey, expiresAt: state.expiresAt, now: Date.now() }, Date.now(), { ttlSeconds: ttl, refreshMarginSeconds: margin }) === 'reuse') return true

    const idem = ddr0.newIdempotencyKey()
    const issued = await ddr0.issue(serverBase, token, { ttlSeconds: ttl, idempotencyKey: idem })
    if (!issued.ok) {
      state.lastError = `签发失败（${reason}）: HTTP ${issued.status}`
      if (issued.status === 403) state.login = 'invalid'
      warn(state.lastError, issued.data && issued.data.detail ? `— ${issued.data.detail}` : '')
      return false
    }
    const data = issued.data || {}
    if (!data.api_key) {
      state.lastError = '签发响应缺 api_key（服务端已保证冲正）'
      warn(state.lastError)
      return false
    }
    state.apiKey = data.api_key
    state.keyPrefix = String(data.key_prefix || '')
    state.expiresAt = Number(data.expires_at || 0) * 1000
    state.lastIssueAt = Date.now()
    info(`临时Key已签发 prefix=${state.keyPrefix}*** 到期=${new Date(state.expiresAt).toLocaleString('zh-CN')} 预扣=${data.held_points}积分 TTL=${ttl}s（ref=${idem.slice(0, 18)}…）`)
    return true
  }

  async function refreshLlmConfig(token) {
    const result = await ddr0.llmConfig(serverBase, token)
    if (result.ok && result.data && typeof result.data.base_url === 'string' && result.data.base_url) {
      const next = String(result.data.base_url).replace(/\/+$/, '')
      if (next !== state.upstreamBase) {
        info(`平台下发 LLM 上游: ${state.upstreamBase} → ${next}`)
        state.upstreamBase = next
      }
      state.platformModels = Array.isArray(result.data.models)
        ? result.data.models.filter((item) => item && typeof item.id === 'string')
        : []
      state.upstreamSource = 'platform'
      llmConfigWarned = false
      const declared = Array.isArray(config.models) ? config.models.map(String) : null
      if (declared) {
        const platformIds = state.platformModels.map((item) => item.id)
        for (const id of declared) {
          if (!platformIds.includes(id)) {
            warn(`静态声明的模型 ${id} 不在平台下发列表（[${platformIds.join(', ') || '空'}]），该模型请求可能被上游拒绝`)
          }
        }
      }
      return true
    }
    state.upstreamSource = 'config'
    state.platformModels = null
    if (!llmConfigWarned) {
      llmConfigWarned = true
      if (result.status === 404) info(`平台未提供 /api/llm/config（404），使用静态上游 ${state.upstreamBase}`)
      else warn(`平台 LLM 配置获取失败（HTTP ${result.status}），回退静态上游 ${state.upstreamBase}`)
    }
    return false
  }

  /**
   * 转发到上游。
   * @param {string} [urlPath] 已裁掉挂载前缀的请求路径（挂宿主前缀时 req.url 带前缀，
   *   直接拿它拼上游会变成 /plugins/llm-tempkey-relay/v2/...）。
   */
  function proxyToUpstream(req, res, attempt = 0, urlPath = req.url) {
    try {
      state.relayRequests += 1
      if (!state.apiKey) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'temp key not ready', login: state.login, lastError: state.lastError }))
        return
      }
      const upstream = new URL(state.upstreamBase + String(urlPath || '/').replace(/^\/v2/, ''))
      const transport = upstream.protocol === 'https:' ? https : http
      const headers = { ...req.headers }
      delete headers.host
      headers.authorization = `Bearer ${state.apiKey}`
      let upstreamReq
      try {
        info(`forward → ${req.method} ${upstream.href} (attempt ${attempt})`)
        upstreamReq = transport.request(upstream, { method: req.method, headers }, (upstreamRes) => {
          info(`← upstream ${upstreamRes.statusCode} (${urlPath})`)
          if (upstreamRes.statusCode === 401 && attempt === 0) {
            upstreamRes.resume()
            if (!shouldForceRefreshOn401(state.lastIssueAt, Date.now(), propagationMs)) {
              const keyAge = state.lastIssueAt ? Date.now() - state.lastIssueAt : 0
              warn(`上游 401 但 Key 仅签发 ${Math.round(keyAge / 1000)}s（宽限内），回 401 给调用方`)
              res.writeHead(401, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ error: 'upstream rejected temp key (grace period)', hint: '等 Key 传播或检查服务端 IAM 配置' }))
              return
            }
            void ensureKey('relay-401', true).then((ok) => {
              if (ok) proxyToUpstream(req, res, 1, urlPath)
              else {
                res.writeHead(502, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ error: 'upstream 401 and re-issue failed', login: state.login }))
              }
            }).catch((error) => {
              if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ error: 're-issue crashed', message: String(error).slice(0, 120) }))
            })
            return
          }
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
          upstreamRes.pipe(res)
        })
      } catch (error) {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'upstream request create failed', message: String(error).slice(0, 120) }))
        return
      }
      upstreamReq.on('error', (error) => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'upstream request failed', message: String(error).slice(0, 120) }))
      })
      req.on('error', () => upstreamReq.destroy())
      req.pipe(upstreamReq)
    } catch (error) {
      try {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'relay internal error', message: String(error).slice(0, 120) }))
      } catch { /* 连接已断 */ }
    }
  }

  function handler(req, res, api) {
    try {
      /* 宿主（service-host）已经把挂载前缀裁掉了，用裁过的 URL；没给就用原始 req.url
       * （独立 origin 形态下本来就等于完整路径）。 */
      const mounted = api && api.url instanceof URL ? api.url : null
      const pathname = mounted ? mounted.pathname : String(req.url || '/').split('?')[0]
      if (pathname === '/__status') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(status()))
        return
      }
      if (!pathname.startsWith('/v2/')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
        return
      }
      proxyToUpstream(req, res, 0, mounted ? mounted.pathname + (mounted.search || '') : req.url)
    } catch (error) {
      try {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'relay internal error', message: String(error).slice(0, 120) }))
      } catch { /* 连接已断 */ }
    }
  }

  /** 对外可用的中转地址：挂宿主前缀时是宿主给的绝对 URL，否则是自己的 loopback origin。 */
  let relayUrl = `http://127.0.0.1:${relayPort}`

  function status() {
    return {
      login: state.login,
      tokenSource: state.tokenSource || 'unknown',
      tokenUrl: tokenUrl || null,
      userId: state.userId,
      balance: state.balance,
      keyPrefix: state.keyPrefix,
      expiresAt: state.expiresAt,
      secondsLeft: state.expiresAt ? Math.max(0, Math.round((state.expiresAt - Date.now()) / 1000)) : 0,
      lastError: state.lastError,
      credentialRef: ref,
      serverBase,
      ttlSeconds: ttl,
      relayUrl,
      relayPort,
      upstreamBase: state.upstreamBase,
      upstreamSource: state.upstreamSource,
      platformModels: state.platformModels,
      relayRequests: state.relayRequests,
    }
  }

  const service = {
    status,
    refresh: () => ensureKey('manual'),
  }

  process.env[ref] = process.env[ref] || 'relay-local'

  return {
    handler,
    service,
    status,
    state,
    config: resolved,
    /** 当前中转地址（own-server start 后由宿主填入）。 */
    get relayUrl() {
      return relayUrl
    },
    async start(api) {
      /* 宿主（own-server）在 start 时把实际地址交过来：挂前缀时是
       * http://127.0.0.1:<宿主端口>/plugins/llm-tempkey-relay。 */
      if (api && api.info && typeof api.info.url === 'string' && api.info.url) {
        relayUrl = api.info.url.replace(/\/+$/, '')
      }
      /* 重挂幂等：own-server 每次挂载都会再调 start()，而 runtime 按 config 对象
       * 缓存复用——必须复位 stopped、清掉旧定时器，否则 stop 后重启轮换永久失效。 */
      stopped = false
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      const generation = ++startGeneration
      void (async () => {
        await ensureKey('boot').catch((error) => {
          state.lastError = String(error)
          warn('启动签发异常:', String(error).slice(0, 100))
        })
        /* boot 期间可能已 stop 或再次 start：旧世代不得装定时器。 */
        if (stopped || generation !== startGeneration) return
        timer = setInterval(() => {
          if (stopped) return
          void ensureKey('tick').catch((error) => {
            warn('周期检查异常:', String(error).slice(0, 100))
          })
        }, tickMs)
        if (typeof timer.unref === 'function') timer.unref()
      })()
      info(`客户端就绪 server=${serverBase} ttl=${ttl}s margin=${margin}s ref=${ref} 中转=${relayUrl} 登录态=${state.login}`)
    },
    stop() {
      stopped = true
      /* 让在途 boot 链失效，防止 stop 之后它把定时器装回来。 */
      startGeneration += 1
      if (timer !== null) clearInterval(timer)
      timer = null
    },
  }
}

