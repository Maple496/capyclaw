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
import { safeJoin, cleanStaticPrefix, staticPrefixHit, staticRelRaw, decodeStaticRel, staticFileHit, staticHitNameType, staticBaseHeaders } from '@capyclaw/plugin-kit/service/static'

/* safeJoin 已收敛到 @capyclaw/plugin-kit/service/static（P2-13a 静态公共核心）。 */
const contentType = mimeFor

/**
 * @param {{ id: string, dir: string, basePath?: string, index?: string, files?: Record<string,string|string[]> }} options
 */
export function createEditorHost({ id, dir, basePath = '', index = 'index.html', files = null } = {}) {
  if (!id) throw new Error('createEditorHost: id 必填')
  const prefix = cleanStaticPrefix(basePath)
  const lease = createEditorLease()

  /* 编辑器主包 4.6MB，且每次打开窗口都会重新下载。按 (size, mtime) 做 ETag +
   * 文本资源 gzip 后缓存：第一次请求仍然读盘+压缩，之后命中内存，304 更省。
   * 上限 64 个文件，避免长时间运行时无界增长。 */
  const assetCache = new Map()
  const CACHE_LIMIT = 64
  /* 字节上限：64 个条目没有字节约束时，最坏是 64 × (原始 + gzip) 的大包常驻内存。 */
  const CACHE_MAX_BYTES = 128 * 1024 * 1024
  let cacheBytes = 0
  const entryBytes = (entry) => (entry.data?.length || 0) + (entry.gzip?.length || 0)
  const dropAsset = (key) => {
    const old = assetCache.get(key)
    if (!old) return
    cacheBytes -= entryBytes(old)
    assetCache.delete(key)
  }

  function readAsset(file) {
    const stat = fs.statSync(file)
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`
    const hit = assetCache.get(file)
    if (hit && hit.etag === etag) return hit
    const data = fs.readFileSync(file)
    const type = contentType(file)
    const compressible = /^(text\/|application\/(javascript|json|xml)|image\/svg)/.test(type) && data.length > 1024
    const entry = { etag, data, type, gzip: null, compressible, size: data.length }
    /* gzip 延迟到真的有人要 gzip 时再做，且受字节上限约束。 */
    dropAsset(file)
    while (assetCache.size > 0 && (assetCache.size >= CACHE_LIMIT || cacheBytes + entryBytes(entry) > CACHE_MAX_BYTES)) {
      const oldest = assetCache.keys().next().value
      if (oldest === undefined) break
      dropAsset(oldest)
    }
    assetCache.set(file, entry)
    cacheBytes += entryBytes(entry)
    return entry
  }

  function gzipOf(asset) {
    if (asset.gzip) return asset.gzip
    if (!asset.compressible) return null
    const gz = zlib.gzipSync(asset.data)
    asset.gzip = gz
    cacheBytes += gz.length
    return gz
  }

  const staticRoutes = async function editorStatic(req, res, u) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false
    if (!staticPrefixHit(u.pathname, prefix)) return false
    /* 目录式入口必须带尾斜杠，否则整页白：页面里的 `./app-v*.js` 按 document.baseURI
     * 解析，`/capyclaw/ppt` 的 baseURI 是 `/capyclaw/`，脚本会去要
     * `/capyclaw/app-v*.js` → 404，只剩顶栏 + 「正在装载编辑器…」。
     * my-works 早就踩过同一个坑（archive/official/capyclaw-my-works/lib/index.js:151）。 */
    if (prefix && u.pathname === prefix) {
      res.writeHead(301, { location: `${prefix}/${u.search || ''}`, 'cache-control': 'no-store' })
      res.end()
      return true
    }
    const relRaw = staticRelRaw(u.pathname, prefix)
    const rel = decodeStaticRel(relRaw, index)
    if (rel === null) {
      /* 百分号编码坏了只该是 400 级别的路径问题，不该让整个静态面抛异常。 */
      return false
    }
    let file = null
    if (files) {
      const hit = staticFileHit(files, relRaw)
      if (!hit) return false
      const [name] = staticHitNameType(hit)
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
      const wantsGzip = asset.compressible && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))
      const body = wantsGzip ? gzipOf(asset) : asset.data
      /* 基础五项头走公共核心；本宿主在其上追加 etag/vary。
       * no-cache = 允许缓存但每次都带 ETag 回来校验；304 时不重下 4.6MB。 */
      const headers = {
        ...staticBaseHeaders(asset.type, body.length),
        etag: asset.etag,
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
