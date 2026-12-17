/**
 * HTTP 面（前缀 /capyclaw/files）。
 *
 * 存在的理由：不是每个消费者都能调工具——canvas/ppt 的 relay 是独立进程，
 * GUI 面板、外部脚本、另一个 agent 的容器都可能只想发一个 HTTP 请求。
 * 工具面和 HTTP 面共用同一个 store，所以两者永远是同一份真源。
 *
 *   GET    /capyclaw/files                 列表（?q=&tag=&scope=&workId=&limit=）
 *   POST   /capyclaw/files                 JSON 入库 {name,mime,data|base64|path|attachment|url,tags,scope,workId}
 *   PUT    /capyclaw/files                 原始字节入库（?name=，content-type 当 mime）
 *   GET    /capyclaw/files/<id>            下载（?inline=1 内联）
 *   GET    /capyclaw/files/<id>/meta       条目元数据
 *   PATCH  /capyclaw/files/<id>            改名/改标签/改 meta/改 scope
 *   DELETE /capyclaw/files/<id>            软删（?purge=1 硬删）
 *   POST   /capyclaw/files/gc              清理派生物与孤儿字节
 *   GET    /capyclaw/files/stats           占用统计
 */
export const BASE = '/capyclaw/files'
const DEFAULT_JSON_LIMIT = 128 * 1024 * 1024

function bodyBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    const done = (fn, value) => { if (!settled) { settled = true; fn(value) } }
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limit) {
        chunks.length = 0
        done(reject, Object.assign(new Error(`请求体过大（>${limit} 字节）`), { code: 'FILE_TOO_LARGE' }))
        /* 不在这里 destroy：让调用方先把 413 写回去，剩余请求体由 Node 丢弃。 */
        try { req.resume() } catch { /* 忽略 */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => done(resolve, Buffer.concat(chunks)))
    req.on('error', (error) => done(reject, error))
  })
}

async function bodyJson(req, limit) {
  const buffer = await bodyBuffer(req, limit)
  if (!buffer.length) return {}
  try {
    return JSON.parse(buffer.toString('utf8'))
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { code: 'ARG_INVALID' })
  }
}

function sendJson(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function sendError(res, error) {
  const code = error?.code || 'INTERNAL'
  const status = code === 'FILE_NOT_FOUND' || code === 'ATTACHMENT_NOT_FOUND' ? 404
    : code === 'FILE_TOO_LARGE' ? 413
      : code === 'REF_UNKNOWN' || code === 'REF_INVALID' || code === 'REF_EMPTY' || code === 'ARG_INVALID' ? 400
        : code === 'FETCH_FAILED' ? 502
          : 500
  sendJson(res, status, { ok: false, code, error: String(error?.message || error) })
}

/**
 * 从 req.url 里剥掉前缀，得到 / 之后的部分并解析 query。
 *
 * 也接受 service-host 传来的已解析 URL（u）：那时前缀和会话段都被宿主剥过了，
 * 再对 req.url 做一次 strip 会把 `/s/<sid>/capyclaw/files/x` 误判成 fileId。
 */
function splitUrl(req, u) {
  if (u && typeof u.pathname === 'string') {
    const pathname = u.pathname.startsWith('/') ? u.pathname : `/${u.pathname}`
    const segments = pathname.split('/').filter(Boolean).map((s) => {
      try { return decodeURIComponent(s) } catch { return s }
    })
    return { segments, query: u.searchParams || new URLSearchParams() }
  }
  const raw = String(req.url || '/')
  const index = raw.indexOf('?')
  let pathname = index >= 0 ? raw.slice(0, index) : raw
  const query = new URLSearchParams(index >= 0 ? raw.slice(index + 1) : '')
  if (pathname.startsWith(BASE)) pathname = pathname.slice(BASE.length)
  if (!pathname.startsWith('/')) pathname = `/${pathname}`
  const segments = pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s))
  return { segments, query }
}

/**
 * @param {object} deps
 * @param {ReturnType<import('./store.mjs').createFileStore>} deps.store
 * @param {ReturnType<import('./ingest.mjs').createIngest>} deps.ingest
 */
export function createRoutes({ store, ingest, jsonLimit = DEFAULT_JSON_LIMIT, log }) {
  async function handler(req, res, u) {
    try {
      /* 跨站写防护：浏览器带 Origin 的写请求必须与宿主同源（脚本/curl 无 Origin 不受影响）。 */
      const method0 = String(req.method || 'GET').toUpperCase()
      if (method0 !== 'GET' && method0 !== 'HEAD') {
        const origin = String(req.headers?.origin || '')
        if (origin) {
          let same = false
          try {
            const o = new URL(origin)
            const host = String(req.headers?.host || '')
            same = !!host && o.host === host
          } catch { same = false }
          if (!same) return sendJson(res, 403, { ok: false, code: 'FORBIDDEN', error: '跨站写请求被拒绝' })
        }
      }
      const { segments, query } = splitUrl(req, u)
      const method = String(req.method || 'GET').toUpperCase()
      const [head, second] = segments

      if (!head) {
        if (method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            root: store.root,
            entries: store.list({
              q: query.get('q') || undefined,
              tag: query.get('tag') || undefined,
              scope: query.get('scope') || undefined,
              workId: query.get('workId') || undefined,
              sessionId: query.get('sessionId') || undefined,
              limit: query.get('limit') || undefined,
            }),
          })
        }
        if (method === 'POST') {
          const body = await bodyJson(req, jsonLimit)
          const meta = {
            name: body.name, mime: body.mime, tags: body.tags, scope: body.scope,
            workId: body.workId, sessionId: body.sessionId, producer: body.producer, meta: body.meta,
          }
          const entry = body.data
            ? await ingest.putBase64(body.data, meta)
            : body.base64
              ? await ingest.putBase64(body.base64, meta)
              : body.path
                ? await ingest.putPath(body.path, meta)
                : body.attachment
                  ? await ingest.putAttachment(body.attachment, meta)
                  : body.url
                    ? await ingest.putUrl(body.url, meta)
                    : null
          if (!entry) {
            return sendJson(res, 400, { ok: false, code: 'ARG_INVALID', error: '需要 data/base64/path/attachment/url 之一' })
          }
          return sendJson(res, 201, { ok: true, entry })
        }
        if (method === 'PUT') {
          const name = query.get('name') || req.headers['x-file-name'] || 'upload.bin'
          const buffer = await bodyBuffer(req, jsonLimit)
          const entry = await ingest.putBytes(buffer, {
            name,
            mime: req.headers['content-type'] || undefined,
            tags: query.get('tags') ? String(query.get('tags')).split(',').filter(Boolean) : undefined,
            scope: query.get('scope') || undefined,
            workId: query.get('workId') || undefined,
            sessionId: query.get('sessionId') || undefined,
          })
          return sendJson(res, 201, { ok: true, entry })
        }
        return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: `${method} 不支持` })
      }

      if (head === 'stats' && method === 'GET') return sendJson(res, 200, { ok: true, ...store.stats() })
      if (head === 'gc' && method === 'POST') {
        const body = await bodyJson(req, 64 * 1024)
        return sendJson(res, 200, { ok: true, ...store.gc(body || {}) })
      }

      if (!second) {
        if (method === 'GET') return sendJson(res, 200, { ok: true, entry: store.get(head) })
        if (method === 'PATCH') {
          const body = await bodyJson(req, 256 * 1024)
          return sendJson(res, 200, { ok: true, entry: store.update(head, body) })
        }
        if (method === 'DELETE') {
          const purged = store.remove(head, { purge: query.get('purge') === '1' })
          return sendJson(res, purged ? 200 : 404, { ok: purged })
        }
        return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: `${method} 不支持` })
      }

      if (second === 'meta' && method === 'GET') {
        const entry = store.get(head)
        if (!entry) return sendJson(res, 404, { ok: false, code: 'FILE_NOT_FOUND', error: `文件不存在：${head}` })
        return sendJson(res, 200, { ok: true, entry })
      }

      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `无此端点：${segments.join('/')}` })
    } catch (error) {
      log?.warn?.(`capyclaw-file-center 路由失败：${error?.message || error}`)
      sendError(res, error)
    }
  }

  /**
   * 下载单独一个处理函数：要写二进制并支持 Range 之外的简单场景，
   * 保持和 JSON 路由分开，避免把 res 的写入模式搞混。
   */
  async function download(req, res, u) {
    try {
      const { segments, query } = splitUrl(req, u)
      const [head, second] = segments
      if (!head || second || String(req.method || '').toUpperCase() !== 'GET') {
        return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '下载路径应形如 /capyclaw/files/<id>' })
      }
      const { entry, stream } = store.stream(head)
      const inline = query.get('inline') === '1'
      const encoded = encodeURIComponent(entry.name)
      res.writeHead(200, {
        'content-type': entry.mime,
        'content-length': String(entry.size),
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${encoded}"; filename*=UTF-8''${encoded}`,
        'x-file-id': entry.fileId,
        'x-file-sha256': entry.sha256,
        'cache-control': 'private, max-age=0, must-revalidate',
      })
      stream.on('error', () => { try { res.destroy() } catch { /* 已断 */ } })
      stream.pipe(res)
    } catch (error) {
      sendError(res, error)
    }
  }

  return { handler, download }
}

/** 保留字：这些首段是管理端点，不能被当成 fileId 走下载分支。 */
const RESERVED = new Set(['stats', 'gc'])

export function isDownloadRequest(req, u) {
  const { segments } = splitUrl(req, u)
  return segments.length === 1
    && !RESERVED.has(segments[0])
    && String(req.method || '').toUpperCase() === 'GET'
}
