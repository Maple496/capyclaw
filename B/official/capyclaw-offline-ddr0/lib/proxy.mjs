/**
 * 反代：把挂载点内的后端请求转到离线镜像（默认 https://ddr0.com/apps/works/3904）。
 *
 * 除透传外只做两处回程修补（都是「离线包」与「在线主站」的差异，不透传就会坏）：
 * 1. `/config.json` 的 `apiBaseUrl` 改成挂载点——离线站前端会用它覆盖
 *    `window.__apiBaseUrl`，不改就会被拉回主站的 `/apps/works/3904` 前缀；
 * 2. `/api/gate`、`/api/bootstrap` 的 `viewer_caps` 补 `community.read`——新版前端
 *    用 `Caps.requireCommunityRead()` 闸住社区浏览，而主站游客快照里没有这个能力，
 *    零登录的离线站会整页显示「登录后可浏览内容」。后端没有对应的服务端校验，
 *    数据本来就是公开快照，所以补能力只放开界面。
 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function collect(upstream) {
  return new Promise((resolve, reject) => {
    const chunks = []
    upstream.on('data', (chunk) => chunks.push(chunk))
    upstream.on('end', () => resolve(Buffer.concat(chunks)))
    upstream.on('error', reject)
  })
}

/** 给一个带 viewer_caps 的对象补上 community.read；没有该字段就当作不用改。 */
function grantCommunityRead(container) {
  if (!container || typeof container !== 'object') return false
  const caps = container.viewer_caps
  if (!Array.isArray(caps) || caps.includes('community.read')) return false
  caps.push('community.read')
  return true
}

/** 回程 JSON 修补：解析失败或无需改动时原样返回。镜像直出时复用同一套规则。 */
export function offlinePatch(payload, mount, rest) {
  let body
  try {
    body = JSON.parse(payload.toString('utf8'))
  } catch {
    return payload
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return payload

  if (rest === '/config.json') {
    body.apiBaseUrl = mount || '/'
    return Buffer.from(JSON.stringify(body), 'utf8')
  }

  let changed = false
  if (rest === '/api/gate' || rest === '/api/auth/me') {
    changed = grantCommunityRead(body)
  } else if (rest === '/api/bootstrap') {
    const gateChanged = grantCommunityRead(body.gate)
    const meChanged = grantCommunityRead(body.me)
    changed = gateChanged || meChanged
  }
  return changed ? Buffer.from(JSON.stringify(body), 'utf8') : payload
}

/** 需要回程修补的路径（镜像直出与反代共用单一定义，见 offlinePatch）。 */
export const PATCHED_PATHS = new Set(['/config.json', '/api/gate', '/api/auth/me', '/api/bootstrap'])

export function createProxyHandler({ backendUrl, mount = '', log } = {}) {
  const backend = String(backendUrl || '').replace(/\/+$/, '')
  const defaultPrefix = String(mount || '').replace(/\/+$/, '')

  // 挂载点内的路径由调用方算好传进来（plugin.mjs 的 splitMount）：宿主可能已经剥掉
  // 前缀，也可能把整条路径原样递下来，这里不做二次猜测。
  return async function proxy(req, res, url, options = {}) {
    const prefix = String(options.mount ?? defaultPrefix).replace(/\/+$/, '')
    const rest = options.pathname ?? url.pathname ?? '/'

    let target
    try {
      target = new URL(`${backend}${rest}${url.search || ''}`)
    } catch (error) {
      log?.error?.(`offline-ddr0: 后端地址非法 ${backend}: ${error.message}`)
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'backend misconfigured' }))
      return true
    }

    const headers = {}
    for (const [key, value] of Object.entries(req.headers)) {
      const name = key.toLowerCase()
      if (HOP_BY_HOP.has(name) || name === 'host' || name === 'content-length') continue
      if (value !== undefined) headers[name] = value
    }
    headers.host = target.host
    // 不让后端压缩回程，/config.json 需要明文改写。
    headers['accept-encoding'] = 'identity'

    let body
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        body = await readBody(req)
      } catch (error) {
        log?.error?.(`offline-ddr0: 读取请求体失败: ${error.message}`)
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'request body unreadable' }))
        return true
      }
      headers['content-length'] = String(body.length)
    }

    const sendRequest = target.protocol === 'https:' ? httpsRequest : httpRequest
    const retryable = req.method === 'GET' || req.method === 'HEAD'

    // 镜像链路偶发 TLS/连接抖动，读请求失败时重试一次再报 502。
    function attempt(tries) {
      const upstreamReq = sendRequest(target, { method: req.method, headers })

      upstreamReq.setTimeout(20000, () => {
        upstreamReq.destroy(new Error('upstream timeout'))
      })

      upstreamReq.on('response', async (upstream) => {
        const responseHeaders = {}
        for (const [key, value] of Object.entries(upstream.headers)) {
          const name = key.toLowerCase()
          if (HOP_BY_HOP.has(name) || name === 'content-encoding' || name === 'content-length') continue
          if (value !== undefined) responseHeaders[name] = value
        }

        if (PATCHED_PATHS.has(rest)) {
          try {
            const payload = offlinePatch(await collect(upstream), prefix, rest)
            responseHeaders['content-length'] = String(payload.length)
            res.writeHead(upstream.statusCode || 200, responseHeaders)
            res.end(payload)
          } catch (error) {
            log?.error?.(`offline-ddr0: 改写 ${rest} 失败: ${error.message}`)
            if (!res.headersSent) {
              res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: false, error: 'config rewrite failed' }))
            } else {
              res.destroy()
            }
          }
          return
        }

        res.writeHead(upstream.statusCode || 200, responseHeaders)
        upstream.pipe(res)
      })

      upstreamReq.on('error', (error) => {
        if (retryable && tries < 2 && !res.headersSent) {
          log?.warn?.(`offline-ddr0: 反代 ${target.pathname} 失败，重试一次: ${error.message}`)
          attempt(tries + 1)
          return
        }
        log?.warn?.(`offline-ddr0: 反代 ${target.pathname} 失败: ${error.message}`)
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'backend request failed' }))
        } else {
          res.destroy()
        }
      })

      if (body && body.length) upstreamReq.write(body)
      upstreamReq.end()
    }

    attempt(1)
    return true
  }
}
