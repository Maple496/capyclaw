/**
 * 主站远程客户端 —— 同步功能的传输层（lib/sync.mjs 消费）。
 *
 * 与 scripts/capture-mirror.mjs 同一套「直连源站」姿势：
 *   ddr0.com 的 CDN 到期后一律 512，但源站还活着。用 SNI=originHost + Host 头
 *   直连源站 IP 绕开 CDN。这是**唯一**会出网的模块，且只在用户显式触发同步时调用
 *   （离线优先：serving 永远走 mirror/work-store，不依赖这里）。
 *
 * 可测试性：request 可注入（测试给 mock，不打真网络）；默认实现用 node:https。
 * 返回 { status, headers, body:Buffer, error? }；status=0 表示网络层失败。
 */
import https from 'node:https'
import http from 'node:http'

export const DEFAULT_ORIGIN_IP = '162.251.95.51'
export const DEFAULT_ORIGIN_HOST = 'ddr0.com'

/**
 * @param {object} opts
 * @param {string} [opts.originIp]   源站 IP（env DDR0_ORIGIN_IP 覆盖）
 * @param {string} [opts.originHost] SNI/Host（env DDR0_ORIGIN_HOST 覆盖）
 * @param {string} [opts.token]      x-session-token（env DSH_DDR0_SESSION；公开读可空）
 * @param {number} [opts.timeoutMs]  单请求超时（缺省 60s，与 capture 一致）
 * @param {Function} [opts.request]  注入传输 (pathWithSearch, method) => Promise<{status,headers,body,error?}>
 * @param {object} [opts.log]
 */
export function createRemoteClient({
  originIp = DEFAULT_ORIGIN_IP,
  originHost = DEFAULT_ORIGIN_HOST,
  token = '',
  timeoutMs = 60000,
  request: injectedRequest,
  log,
} = {}) {
  const IP = String(originIp || DEFAULT_ORIGIN_IP)
  const HOST = String(originHost || DEFAULT_ORIGIN_HOST)
  const TOKEN = String(token || '')

  /** 默认传输：直连源站 IP，SNI/Host=originHost，跟随重定向 ≤4。 */
  function defaultRequest(pathWithSearch, method = 'GET', redirects = 0) {
    return new Promise((resolve) => {
      const req = https.request(
        {
          host: IP,
          servername: HOST,
          port: 443,
          path: pathWithSearch,
          method,
          rejectUnauthorized: false,
          headers: {
            Host: HOST,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ddr0-offline-sync/1.0',
            Accept: '*/*',
            ...(TOKEN ? { 'x-session-token': TOKEN } : {}),
          },
        },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            const body = Buffer.concat(chunks)
            const loc = res.headers.location
            if (res.statusCode >= 300 && res.statusCode < 400 && loc && redirects < 4) {
              let next = loc
              if (loc.startsWith('http')) {
                try { const u = new URL(loc); next = u.pathname + u.search } catch { /* 保留 loc */ }
              }
              return resolve(defaultRequest(next, method, redirects + 1))
            }
            resolve({ status: res.statusCode, headers: res.headers, body })
          })
        },
      )
      req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')))
      req.on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), error: e.message }))
      req.end()
    })
  }

  const request = typeof injectedRequest === 'function' ? injectedRequest : defaultRequest

  /** GET 一个路径，返回 {status,headers,body,error?}。 */
  async function get(pathWithSearch) {
    return request(pathWithSearch, 'GET')
  }

  /** GET 并解析 JSON；非 200 或解析失败返回 null（调用方据此判失败）。 */
  async function getJson(pathWithSearch) {
    const r = await get(pathWithSearch)
    if (r.status !== 200) return null
    try { return JSON.parse(r.body.toString('utf8')) } catch (err) {
      log?.warn?.(`[remote] JSON 解析失败 ${pathWithSearch}: ${err?.message || err}`)
      return null
    }
  }

  /**
   * GET 一个**绝对外部 URL**（媒体物化用：图床/视频外链不在源站上，不能走直连源站姿势）。
   * 普通 http(s) 请求到 URL 自己的 host，跟随重定向 ≤4（可跨 host）。
   * 注入 request 的 mock 客户端：fetchUrl 也走注入（测试统一 mock，不打真网络）。
   */
  function defaultFetchUrl(url, redirects = 0) {
    return new Promise((resolve) => {
      let u
      try { u = new URL(String(url)) } catch (e) {
        return resolve({ status: 0, headers: {}, body: Buffer.alloc(0), error: `非法 URL: ${e.message}` })
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return resolve({ status: 0, headers: {}, body: Buffer.alloc(0), error: `不支持的协议: ${u.protocol}` })
      }
      const mod = u.protocol === 'http:' ? http : https
      const req = mod.request(
        {
          host: u.hostname,
          port: u.port || (u.protocol === 'http:' ? 80 : 443),
          servername: u.hostname,
          path: u.pathname + u.search,
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ddr0-offline-sync/1.0',
            Accept: '*/*',
          },
        },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            const body = Buffer.concat(chunks)
            const loc = res.headers.location
            if (res.statusCode >= 300 && res.statusCode < 400 && loc && redirects < 4) {
              let next = loc
              try { next = new URL(loc, u).toString() } catch { /* 保留 loc */ }
              return resolve(defaultFetchUrl(next, redirects + 1))
            }
            resolve({ status: res.statusCode, headers: res.headers, body })
          })
        },
      )
      req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')))
      req.on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), error: e.message }))
      req.end()
    })
  }

  async function fetchUrl(url) {
    if (typeof injectedRequest === 'function') return injectedRequest(String(url), 'GET')
    return defaultFetchUrl(url)
  }

  return {
    get,
    getJson,
    fetchUrl,
    get originHost() { return HOST },
    get originIp() { return IP },
    get hasToken() { return Boolean(TOKEN) },
  }
}