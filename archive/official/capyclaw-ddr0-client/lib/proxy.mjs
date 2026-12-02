/**
 * ddr0 API 代理：把 /api/* 与 /config.json 转发到后端。
 *
 * 这是业务实现，不接触 Cordis ctx；由 http-router 的 routes() 挂到共享宿主。
 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

// 请求体上限：/api/* 都是 JSON 业务请求（登录/发帖/评论/设置），正常体量 KB 级；
// 16 MiB 给大内容提交留足余量，同时封死无上限累积撑爆内存的路。
// 量级与仓库其它插件一致（launchpad JSON 体 256 KiB、安装包 64 MiB）。
export const MAX_BODY_BYTES = 16 * 1024 * 1024

// 上游超时：本代理是单次转发、无重试，上游 hang 住时请求会永挂并占住 socket。
// 120s 对交互式 API 足够宽裕，又能保证挂死请求最终走 502 错误路径收尾。
export const BACKEND_TIMEOUT_MS = 120_000

function bodyTooLarge(limit) {
  return Object.assign(new Error(`Request body exceeds ${limit} bytes`), { status: 413 })
}

// 带上限读请求体。超限必须先 reject 再 destroy：
// req.destroy() 不带 error 时 end/error 都不触发，顺序反了 Promise 会永挂
// （请求悬挂 + socket 泄漏，my-works 修过的同款坑）。
export function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, arg) => { if (!settled) { settled = true; fn(arg) } }
    // 声明的 Content-Length 已超限：不必读体，直接收尾。
    const declared = req.headers['content-length']
    if (declared !== undefined && /^\d+$/.test(String(declared)) && Number(declared) > limit) {
      finish(reject, bodyTooLarge(limit))
      req.destroy()
      return
    }
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        finish(reject, bodyTooLarge(limit))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')))
    req.on('error', (error) => finish(reject, error))
    // 兜底：连接被提前关闭（客户端断开/destroy）时不让 Promise 悬挂。
    req.on('close', () => finish(reject, Object.assign(new Error('closed'), { status: 400 })))
  })
}

export function createProxyHandler({
  backendUrl,
  log,
  maxBodyBytes = MAX_BODY_BYTES,
  backendTimeoutMs = BACKEND_TIMEOUT_MS,
}) {
  const backend = String(backendUrl || 'https://ddr0.com').replace(/\/+$/, '')

  return async function proxy(req, res, url) {
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/config.json') return false

    try {
      const targetUrl = `${backend}${url.pathname}${url.search}`
      const headers = {}
      if (req.headers.cookie) headers.Cookie = req.headers.cookie
      if (req.headers['x-session-token']) headers['X-Session-Token'] = req.headers['x-session-token']
      if (req.headers.authorization) headers.Authorization = req.headers.authorization

      let body = ''
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
        body = await readBody(req, maxBodyBytes)
        headers['Content-Type'] = req.headers['content-type'] || 'application/json'
        headers['Content-Length'] = Buffer.byteLength(body)
      }

      const target = new URL(targetUrl)
      const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest
      await new Promise((resolve) => {
        let timer = null
        const stopTimer = () => { if (timer) { clearTimeout(timer); timer = null } }
        const backendReq = requestFn(target, { method: req.method, headers }, (backendRes) => {
          for (const [key, value] of Object.entries(backendRes.headers)) {
            if (key.toLowerCase() !== 'content-encoding') res.setHeader(key, value)
          }
          res.writeHead(backendRes.statusCode)
          backendRes.pipe(res)
          backendRes.on('end', () => { stopTimer(); resolve() })
          backendRes.on('error', () => { stopTimer(); resolve() })
        })
        // 上游 hang 兜底：超时带 error destroy → 触发 'error' → 走下方现有 502 路径，
        // socket 随之关闭，不留半挂连接；裸 destroy() 不带 error 会半挂。
        timer = setTimeout(() => {
          backendReq.destroy(new Error(`ddr0 backend timeout (${backendTimeoutMs}ms)`))
        }, backendTimeoutMs)
        backendReq.on('error', (error) => {
          stopTimer()
          log?.error?.(`ddr0 代理请求失败: ${error.message}`)
          if (!res.headersSent) res.writeHead(502)
          res.end(JSON.stringify({ error: 'Backend request failed' }))
          resolve()
        })
        if (body) backendReq.write(body)
        backendReq.end()
      })
    } catch (error) {
      log?.error?.(`ddr0 API 代理错误: ${error.message}`)
      if (!res.headersSent) res.writeHead(error.status || 500)
      res.end(JSON.stringify({ error: error.message }))
    }
    return true
  }
}
