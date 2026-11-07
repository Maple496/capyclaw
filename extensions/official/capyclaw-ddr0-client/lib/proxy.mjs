/**
 * ddr0 API 代理：把 /api/* 与 /config.json 转发到后端。
 *
 * 这是业务实现，不接触 Cordis ctx；由 http-router 的 routes() 挂到共享宿主。
 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => { data += chunk })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

export function createProxyHandler({ backendUrl, log }) {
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
        body = await readBody(req)
        headers['Content-Type'] = req.headers['content-type'] || 'application/json'
        headers['Content-Length'] = Buffer.byteLength(body)
      }

      const target = new URL(targetUrl)
      const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest
      await new Promise((resolve) => {
        const backendReq = requestFn(target, { method: req.method, headers }, (backendRes) => {
          for (const [key, value] of Object.entries(backendRes.headers)) {
            if (key.toLowerCase() !== 'content-encoding') res.setHeader(key, value)
          }
          res.writeHead(backendRes.statusCode)
          backendRes.pipe(res)
          backendRes.on('end', resolve)
          backendRes.on('error', resolve)
        })
        backendReq.on('error', (error) => {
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
      if (!res.headersSent) res.writeHead(500)
      res.end(JSON.stringify({ error: error.message }))
    }
    return true
  }
}
