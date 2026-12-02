/** 本机服务的最小 HTTP 收发：JSON 响应、body 上限、断连防护。 */

export const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store, no-cache, must-revalidate",
}

function dead(res) {
  return res.destroyed || res.writableEnded
}

export function send(req, res, code, body, extraHeaders = {}) {
  if (dead(res)) return
  const text = body === undefined ? "" : JSON.stringify(body)
  try {
    res.writeHead(code, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(text),
      ...SECURITY_HEADERS,
      ...extraHeaders,
    })
    res.end(req.method === "HEAD" ? undefined : text)
  } catch {
    /* 客户端已断开 */
  }
}

export function sendText(req, res, code, text, contentType = "text/plain; charset=utf-8", extraHeaders = {}) {
  if (dead(res)) return
  const body = text === undefined || text === null ? "" : String(text)
  try {
    res.writeHead(code, {
      "content-type": contentType,
      "content-length": Buffer.byteLength(body),
      ...SECURITY_HEADERS,
      ...extraHeaders,
    })
    res.end(req.method === "HEAD" ? undefined : body)
  } catch {
    /* 客户端已断开 */
  }
}

export function sendBytes(req, res, code, buffer, contentType, extraHeaders = {}) {
  if (dead(res)) return
  try {
    res.writeHead(code, {
      "content-type": contentType,
      "content-length": buffer.length,
      ...SECURITY_HEADERS,
      ...extraHeaders,
    })
    res.end(req.method === "HEAD" ? undefined : buffer)
  } catch {
    /* 客户端已断开 */
  }
}

export function readBody(req, limit = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on("data", (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        const error = new Error("body too large")
        error.code = "BODY_TOO_LARGE"
        fail(error)
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString("utf8")
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        const error = new Error("bad json")
        error.code = "BAD_JSON"
        reject(error)
      }
    })
    req.on("error", (error) => fail(error))
    req.on("close", () => {
      if (!req.readableEnded) {
        const error = new Error("client aborted")
        error.code = "CLIENT_ABORTED"
        fail(error)
      }
    })
  })
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
