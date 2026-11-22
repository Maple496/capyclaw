// 我的作品 · Host 半边
//
//   /my-works/                    作品库页面（gallery/）
//   /my-works/api/catalog         作品清单 + 专栏（卡片、搜索、筛选都读它）
//   /my-works/api/remove          从作品库移出（POST，只删登记，不删文件）
//   /my-works/works/<id>/<file>   作品文件 —— 装了网关时 301 到 /s/my-works/f/<id>/<file>
//
// 浏览器半边由 lib/client.js 提供：侧栏「我的作品」入口 + 主区域 iframe。
//
// 地址收敛：网关（@capyclaw/gateway）可用时，作品会被登记成 `/s/my-works/f/<id>/`，
// catalog 里每份作品多一个 `gatewayUrl` 字段，老的 `/my-works/works/...` 只做 301。
// 网关是可选的：没装就完全回退到老行为，见 lib/gateway-bridge.js。
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mimeFor } from '@capyclaw/plugin-kit/util/http'
import { listWorks, removeWork } from './library.js'
import { TOOLS } from './tools.js'
import { ensureAll, ensurePublished, gatewayUrl, unpublish } from './gateway-bridge.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE = '/my-works'
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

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
  const type = mimeFor(file)
  res.writeHead(200, {
    'content-type': type,
    'content-length': statSync(file).size,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  })
  if (req.method === 'HEAD') return res.end()
  const stream = createReadStream(file)
  // stat 与读取之间文件可能消失（TOCTOU）：未处理的 'error' 会抛到进程级崩宿主。
  // 这里切断响应即可，客户端会看到连接中断而非 500 崩溃。
  stream.on('error', () => { res.destroy() })
  stream.pipe(res)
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
    let settled = false
    const finish = (fn, arg) => { if (!settled) { settled = true; fn(arg) } }
    req.on('data', (c) => {
      size += c.length
      if (size > max) {
        // 超限必须主动 reject：req.destroy() 不带 error 时 end/error 都不触发，
        // 不在这里收尾 Promise 会永挂（请求悬挂 + socket 泄漏）。
        finish(reject, Object.assign(new Error('too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        finish(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (e) {
        finish(reject, Object.assign(e, { status: 400 }))
      }
    })
    req.on('error', (e) => finish(reject, e))
    // 兜底：连接被提前关闭（客户端断开/destroy）时不让 Promise 悬挂。
    req.on('close', () => finish(reject, Object.assign(new Error('closed'), { status: 400 })))
  })
}

const fileUrl = (work, rel = work.entry) =>
  `${BASE}/works/${encodeURIComponent(work.id)}/${String(rel).split('/').map(encodeURIComponent).join('/')}`

async function catalog() {
  const works = listWorks()
  // 先把作品都登记进网关（没装网关时 ensureAll 直接返回 false，不做事）。
  // 这里 await 是为了让 gatewayUrl 字段一定有值——地址在响应里出现一次，
  // 界面就不需要自己拼路径，也就不会拼错。
  const hasGateway = await ensureAll(works)
  const byColumn = new Map()
  for (const w of works) {
    if (!w.column) continue
    if (!byColumn.has(w.column)) byColumn.set(w.column, [])
    byColumn.get(w.column).push(w)
  }
  return {
    version: VERSION,
    generatedAt: new Date().toISOString(),
    gateway: hasGateway,
    works: works.map((w) => ({
      ...w,
      // url 保持老形状：外部代码和旧测试都在按 /my-works/works/... 判断，
      // 改成网关地址会让它们全部失配。新地址单独放 gatewayUrl。
      url: fileUrl(w),
      gatewayUrl: hasGateway ? gatewayUrl(w) : '',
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
  // tools.register 返回注销 disposer：必须经 ctx.effect 跟踪，否则热重载重挂会重复注册工具
  for (const tool of TOOLS) ctx.effect(() => ctx.tools.register(tool))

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

        if (rest === '/api/catalog') return sendJson(res, 200, await catalog())
        if (rest === '/api/remove') {
          try {
            const body = await readJson(req)
            const id = String(body.id || '')
            const ok = removeWork(id)
            if (ok) await unpublish(id)
            return sendJson(res, 200, { ok })
          } catch (e) {
            return sendJson(res, e.status || 400, { ok: false, error: e.message })
          }
        }
        if (rest === '/api/health') return sendJson(res, 200, { ok: true, name, version: VERSION })

        if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res)

        let m = rest.match(/^\/works\/([\w-]+)\/(.+)$/)
        if (m) {
          const work = listWorks().find((w) => w.id === m[1])
          if (!work) return notFound(res)
          // 装了网关就把老地址 301 到网关：地址栏收敛成 /s/my-works/f/<id>/<file>。
          // 网关不可用（或登记失败）时继续用老路径发文件，绝不因为可选依赖而 404。
          if (await ensurePublished(work)) {
            const target = gatewayUrl(work, m[2])
            if (target) {
              res.writeHead(301, { location: target, 'cache-control': 'no-store' })
              return res.end()
            }
          }
          const file = safeFile(work.root, m[2])
          return file ? serveFile(req, res, file) : notFound(res)
        }

        const file = safeFile(join(ROOT, 'gallery'), rest === '/' ? 'index.html' : rest.slice(1))
        return file ? serveFile(req, res, file) : notFound(res)
      },
    }),
  )
}
