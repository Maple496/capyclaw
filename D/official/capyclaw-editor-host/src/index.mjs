/**
 * @capyclaw/editor-host —— 通用浏览器编辑器宿主。
 *
 * 功能插件只提供 editor/ 静态目录，不再自己写：
 *   - 静态文件路由 / content-type / 404
 *   - “显示即连接”的租约仲裁（后打开者抢占，旧窗口静默待命）
 *   - claim / release / status / heartbeat 端点
 *   - 连接状态供 /healthz 使用
 *
 * 浏览器端可直接使用 @capyclaw/plugin-kit 的 editor/lease.mjs（无 Node 依赖）。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { createEditorLease } from '@capyclaw/plugin-kit/editor/lease'
import { send, readBody } from '@capyclaw/plugin-kit/service/http'
import { createServiceApi } from '@capyclaw/plugin-kit/service/api'
import { mimeFor } from '@capyclaw/plugin-kit/util/http'

function safeJoin(root, rel) {
  const target = path.resolve(root, `.${path.sep}${rel}`)
  const base = path.resolve(root)
  return target === base || target.startsWith(base + path.sep) ? target : null
}

const contentType = mimeFor

/**
 * @param {{ id: string, dir: string, basePath?: string, index?: string, files?: Record<string,string|string[]> }} options
 */
export function createEditorHost({ id, dir, basePath = '', index = 'index.html', files = null } = {}) {
  if (!id) throw new Error('createEditorHost: id 必填')
  const prefix = basePath === '/' ? '' : String(basePath || '').replace(/\/+$/, '')
  const lease = createEditorLease()

  /* 编辑器主包 4.6MB，且每次打开窗口都会重新下载。按 (size, mtime) 做 ETag +
   * 文本资源 gzip 后缓存：第一次请求仍然读盘+压缩，之后命中内存，304 更省。
   * 上限 64 个文件，避免长时间运行时无界增长。 */
  const assetCache = new Map()
  const CACHE_LIMIT = 64

  function readAsset(file) {
    const stat = fs.statSync(file)
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`
    const hit = assetCache.get(file)
    if (hit && hit.etag === etag) return hit
    const data = fs.readFileSync(file)
    const type = contentType(file)
    const compressible = /^(text\/|application\/(javascript|json|xml)|image\/svg)/.test(type) && data.length > 1024
    const entry = { etag, data, type, gzip: compressible ? zlib.gzipSync(data) : null, size: data.length }
    if (assetCache.size >= CACHE_LIMIT) assetCache.delete(assetCache.keys().next().value)
    assetCache.set(file, entry)
    return entry
  }

  const staticRoutes = async function editorStatic(req, res, u) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false
    if (prefix && u.pathname !== prefix && !u.pathname.startsWith(prefix + '/')) return false
    /* 目录式入口必须带尾斜杠，否则整页白：页面里的 `./app-v*.js` 按 document.baseURI
     * 解析，`/capyclaw/ppt` 的 baseURI 是 `/capyclaw/`，脚本会去要
     * `/capyclaw/app-v*.js` → 404，只剩顶栏 + 「正在装载编辑器…」。
     * my-works 早就踩过同一个坑（B/official/capyclaw-my-works/lib/index.js:151）。 */
    if (prefix && u.pathname === prefix) {
      res.writeHead(301, { location: `${prefix}/${u.search || ''}`, 'cache-control': 'no-store' })
      res.end()
      return true
    }
    const relRaw = prefix ? u.pathname.slice(prefix.length) : u.pathname
    let rel
    try {
      rel = relRaw === '' || relRaw === '/' ? index : decodeURIComponent(relRaw.replace(/^\/+/, ''))
    } catch {
      /* 百分号编码坏了只该是 400 级别的路径问题，不该让整个静态面抛异常。 */
      return false
    }
    let file = null
    if (files) {
      const hit = files[relRaw === '' ? '/' : relRaw] || files[relRaw]
      if (!hit) return false
      const name = Array.isArray(hit) ? hit[0] : hit
      file = safeJoin(dir, name)
    } else {
      file = safeJoin(dir, rel)
    }
    if (!file) return false
    try {
      const asset = readAsset(file)
      const inm = String(req.headers['if-none-match'] || '')
      if (inm && inm.split(',').some((one) => one.trim() === asset.etag)) {
        res.writeHead(304, { etag: asset.etag, 'cache-control': 'no-cache' })
        res.end()
        return true
      }
      const wantsGzip = Boolean(asset.gzip) && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))
      const body = wantsGzip ? asset.gzip : asset.data
      const headers = {
        'content-type': asset.type,
        'content-length': body.length,
        etag: asset.etag,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        /* no-cache = 允许缓存但每次都带 ETag 回来校验；304 时不重下 4.6MB。 */
        'cache-control': 'no-cache',
        vary: 'accept-encoding',
      }
      if (wantsGzip) headers['content-encoding'] = 'gzip'
      res.writeHead(200, headers)
      res.end(req.method === 'HEAD' ? undefined : body)
      return true
    } catch {
      return false
    }
  }

  const leaseRoutes = async function editorLeaseRoutes(req, res, u) {
    const claimPath = `${prefix}/claim`
    const releasePath = `${prefix}/release`
    const statusPath = `${prefix}/status`
    if (u.pathname === claimPath && req.method === 'POST') {
      const body = await readBody(req)
      const clientId = String(body.id || '')
      /* 空 id 不得认领：否则多个匿名窗口互相覆盖租约，仲裁失去意义。 */
      if (!clientId) { send(req, res, 400, { ok: false, error: 'claim 需要非空 id' }); return true }
      const result = lease.claim(clientId, !!body.force)
      send(req, res, result.ok ? 200 : 409, result)
      return true
    }
    if (u.pathname === releasePath && req.method === 'POST') {
      const body = await readBody(req)
      send(req, res, 200, lease.release(String(body.id || '')))
      return true
    }
    if (u.pathname === statusPath && req.method === 'GET') {
      send(req, res, 200, { ok: true, connected: lease.isLive(), lease: lease.status() })
      return true
    }
    return false
  }

  return {
    id,
    lease,
    routes() {
      return [staticRoutes, leaseRoutes]
    },
    staticRoutes,
    leaseRoutes,
    status() {
      return { connected: lease.isLive(), lease: lease.status() }
    },
  }
}

export function createEditorHostService(config = {}) {
  return {
    /* 能力如实申报：只声明真正实现的端点。旧实现含 'heartbeat' 但根本没有
     * /heartbeat 端点（心跳走 document-workbench 桥），属虚标，移除。 */
    api: createServiceApi('editorHost', '1.0.0', ['static', 'lease', 'status']),
    version: '0.1.0',
    createEditorHost,
    createLease: createEditorLease,
    defaultHost: config.dir ? createEditorHost({ id: config.id || 'editor', ...config }) : null,
  }
}
