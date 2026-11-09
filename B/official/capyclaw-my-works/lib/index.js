// 我的作品 · Host 半边
//
//   /my-works/                    作品库页面（gallery/）
//   /my-works/api/catalog         作品清单 + 专栏（卡片、搜索、筛选都读它）
//   /my-works/api/remove          从作品库移出（POST，只删登记，不删文件）
//   /my-works/works/<id>/<file>   作品文件（只放行登记过的目录）
//
// 浏览器半边由 lib/client.js 提供：侧栏「我的作品」入口 + 主区域 iframe。
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listWorks, removeWork } from './library.js'
import { TOOLS } from './tools.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE = '/my-works'
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
}

export const name = 'my-works'
export const inject = ['webServer', 'tools']

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('not found')
}

// 只在 dir 里面找文件：拒绝 ..、点文件和目录外的符号链接
function safeFile(dir, rel) {
  if (!dir || !rel || rel.split(/[\\/]/).some((p) => p.startsWith('.'))) return null
  let base
  try {
    base = realpathSync(dir)
  } catch {
    return null
  }
  const file = normalize(join(base, rel))
  if (!file.startsWith(base + sep) || !existsSync(file)) return null
  try {
    const real = realpathSync(file)
    return real.startsWith(base + sep) && statSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

function serveFile(req, res, file) {
  const type = MIME[extname(file).toLowerCase()] || 'application/octet-stream'
  res.writeHead(200, {
    'content-type': type,
    'content-length': statSync(file).size,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  })
  if (req.method === 'HEAD') return res.end()
  createReadStream(file).pipe(res)
}

// 只接受同源页面发来的 JSON
function readJson(req, max = 16 * 1024) {
  return new Promise((resolve, reject) => {
    if (req.method !== 'POST') return reject(Object.assign(new Error('method'), { status: 405 }))
    if (!/^application\/json\b/.test(req.headers['content-type'] || '')) {
      return reject(Object.assign(new Error('type'), { status: 415 }))
    }
    const origin = req.headers.origin
    if (origin && origin.replace(/^https?:\/\//, '') !== req.headers.host) {
      return reject(Object.assign(new Error('origin'), { status: 403 }))
    }
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > max) req.destroy()
      else chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (e) {
        reject(Object.assign(e, { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

const fileUrl = (work, rel = work.entry) =>
  `${BASE}/works/${encodeURIComponent(work.id)}/${String(rel).split('/').map(encodeURIComponent).join('/')}`

function catalog() {
  const works = listWorks()
  const byColumn = new Map()
  for (const w of works) {
    if (!w.column) continue
    if (!byColumn.has(w.column)) byColumn.set(w.column, [])
    byColumn.get(w.column).push(w)
  }
  return {
    version: VERSION,
    generatedAt: new Date().toISOString(),
    works: works.map((w) => ({
      ...w,
      url: fileUrl(w),
      path: join(w.root, w.entry),
      files: (w.files || []).map((f) => fileUrl(w, f)),
    })),
    columns: [...byColumn].map(([column, list]) => {
      const latest = list.reduce((a, b) => (String(b.updatedAt).localeCompare(String(a.updatedAt)) > 0 ? b : a))
      return { name: column, count: list.length, latest: { id: latest.id, title: latest.title, updatedAt: latest.updatedAt } }
    }),
  }
}

export function apply(ctx) {
  for (const tool of TOOLS) ctx.tools.register(tool)

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: BASE,
      async handler(req, res) {
        const url = new URL(req.url || '/', 'http://x')
        // 页面里的静态资源是相对路径，少了结尾斜杠会解析到根上
        if (url.pathname === BASE) {
          res.writeHead(301, { location: `${BASE}/` })
          return res.end()
        }
        let rest = '/'
        try {
          rest = decodeURIComponent(url.pathname.slice(BASE.length)) || '/'
        } catch {
          return sendJson(res, 400, { ok: false, error: 'bad path' })
        }

        if (rest === '/api/catalog') return sendJson(res, 200, catalog())
        if (rest === '/api/remove') {
          try {
            const body = await readJson(req)
            return sendJson(res, 200, { ok: removeWork(String(body.id || '')) })
          } catch (e) {
            return sendJson(res, e.status || 400, { ok: false, error: e.message })
          }
        }
        if (rest === '/api/health') return sendJson(res, 200, { ok: true, name, version: VERSION })

        if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res)

        let m = rest.match(/^\/works\/([\w-]+)\/(.+)$/)
        if (m) {
          const work = listWorks().find((w) => w.id === m[1])
          const file = work && safeFile(work.root, m[2])
          return file ? serveFile(req, res, file) : notFound(res)
        }

        const file = safeFile(join(ROOT, 'gallery'), rest === '/' ? 'index.html' : rest.slice(1))
        return file ? serveFile(req, res, file) : notFound(res)
      },
    }),
  )
}
