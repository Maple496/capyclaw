/**
 * 离线镜像：把 2026-11-15 从 ddr0.com 真源站（162.251.95.51）抓下来的
 * 「接口快照 + 作品代码」直接由宿主半直出，**不再有任何上游请求**。
 *
 * 目录结构（抓取脚本 .scratch/build-mirror.mjs 产出）：
 *   mirror/manifest.json  条目表：{ key:'GET /api/x?y=1', method, path, status, contentType, file, size }
 *   mirror/files/NNNNN.ext  原始响应体
 *
 * 清单索引/文件读取统一走 lib/mirror-index.mjs（与 workstore 桥共读同一份 manifest）。
 * 查找顺序（全部命中即返回，未命中给温和空载荷，绝不 502/404 打断前端）：
 *   1. 精确 `METHOD path?search`
 *   2. 同 pathname 的 GET（参数不同，例如 limit/offset 变了）
 *   3. 同作品的任意版本产物 `/api/works/works/{id}/version/{v}/{js,decorator.js,...}`
 *   4. 空载荷
 */
import { offlinePatch, PATCHED_PATHS } from './proxy.mjs'
import { sendCached } from './http-cache.mjs'
import { createMirrorIndex } from './mirror-index.mjs'

const LISTISH = /^\/api\/(community\/category\/|my\/favorites|worklist|search|works\b)/

function emptyPayload(pathname) {
  if (LISTISH.test(pathname)) {
    return { status: 'ok', items: [], total: 0, has_more: false, offset: 0, offline: true }
  }
  if (/\/mine$/.test(pathname)) return { status: 'ok', mine: null, offline: true }
  return { status: 'ok', ok: true, offline: true }
}

export function createMirror(dir, { log, transform, index } = {}) {
  // 宿主半注入共享索引时整份 manifest 只解析一次；未注入则自建（行为一致）。
  const idx = index || createMirrorIndex(dir, { log })

  function header(res, status, type, length, extra = {}) {
    res.writeHead(status, {
      'content-type': type,
      'content-length': length,
      'x-offline-mirror': '1',
      ...extra,
    })
  }

  function sendJson(req, res, status, value, extra) {
    const body = Buffer.from(JSON.stringify(value), 'utf8')
    header(res, status, 'application/json; charset=utf-8', body.length, extra)
    res.end(req.method === 'HEAD' ? undefined : body)
    return true
  }

  function sendEntry(req, res, s, entry, { pathname, search, mount }) {
    let body = idx.readFile(entry, s)
    if (!body) return sendJson(req, res, 200, emptyPayload(pathname))
    // 与反代回程同一套修补：config.json 的 apiBaseUrl 改成本次请求的公共前缀，
    // gate/bootstrap/me 补 community.read（根会话快照本来就带，属幂等）。
    const bare = pathname.split('?')[0]
    if (PATCHED_PATHS.has(bare) && entry.contentType.includes('json')) {
      body = offlinePatch(body, mount, bare)
    }
    // 宿主半的合并钩子：把本地作品库塞进列表/收藏等 JSON 响应（只读改写，失败不影响直出）。
    if (typeof transform === 'function' && entry.contentType.includes('json') && req.method === 'GET') {
      try {
        const parsed = JSON.parse(body.toString('utf8'))
        const merged = transform(bare, parsed, search)
        if (merged && merged !== parsed) body = Buffer.from(JSON.stringify(merged), 'utf8')
      } catch { /* 非 JSON 或钩子出错：原样直出 */ }
    }
    const type = entry.contentType.includes('charset')
      ? entry.contentType
      : `${entry.contentType}; charset=utf-8`
    const immutable = /javascript|image|font/.test(entry.contentType)
    return sendCached(req, res, {
      buf: body,
      type,
      cacheControl: immutable ? 'public, max-age=86400' : 'no-cache',
      extra: { 'x-offline-mirror': '1', 'content-location': `${pathname}${search}` },
    })
  }

  /**
   * 返回 true 表示「已经处理完，不要再走反代」；返回 false 只在镜像目录不存在时，
   * 那时保持旧行为（反代上游）。
   */
  function serve(req, res, { pathname = '/', search = '', mount = '' } = {}) {
    const s = idx.load()
    if (!s || !s.enabled) return false

    const method = String(req.method || 'GET').toUpperCase()
    const bare = pathname

    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(req, res, 200, { status: 'ok', ok: true, offline: true })
    }

    let entry = s.exact.get(`GET ${bare}${search}`)
    if (!entry) {
      const offset = /[?&]offset=(\d+)/.exec(search || '')
      const pageMiss = offset && Number(offset[1]) > 0
      const byPath = s.byPath.get(bare)
      if (byPath && !pageMiss) entry = byPath
      // 深翻页没有快照：给空页，别把第一页重复端出去（否则前端无限滚动死循环）。
      if (!entry && pageMiss && byPath) {
        return sendJson(req, res, 200, { ...emptyPayload(bare), offset: Number(offset[1]) })
      }
    }
    if (!entry) {
      const m = /^\/api\/works\/works\/(\d+)\/version\/\d+\/([a-z.]+)$/.exec(bare)
      if (m) entry = s.bundles.get(`${m[1]}/${m[2]}`)
    }
    if (entry) return sendEntry(req, res, s, entry, { pathname: bare, search, mount })
    return sendJson(req, res, 200, emptyPayload(bare))
  }

  return {
    serve,
    /** 镜像是否存在（浏览器半据此显示「离线」标记）。 */
    get enabled() {
      return idx.enabled
    },
    stats() {
      return idx.stats()
    },
  }
}
