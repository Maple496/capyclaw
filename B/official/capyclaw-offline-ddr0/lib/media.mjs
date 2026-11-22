/**
 * 媒体物化 —— 把作品引用的外部/源站媒体搬进本地内容寻址资产仓，消除外部源失效风险。
 *
 * 背景（2026-11-17 取证）：mirror 快照里没有任何媒体文件，但视频/音频作品（如 2528 大雄兔、
 * 2529 风铃）的 media.url / launch.media.url / attachments[].url 指向源站相对路径
 * `/api/works/media/file/<sha>.mp4`、`/api/works-files/<sha>.wav`——离线时 mirror 只能回空载荷，
 * 这些媒体作品其实打不开。外部 http(s) 图床/视频链接同理，源站删图即挂。
 *
 * 原则（与「正文物化 + 重资产内容寻址引用」一致）：
 *  - **不取消引用、不内联**：复用 @capyclaw/asset-service 的 createFileAssetStore（sha256 去重、
 *    读时复核 hash），把媒体字节落进本地仓，引用改写成统一的本地直出路径。
 *  - **物化在适配层（sync）做**，存储层 work-store refs 保持纯（不出网）。
 *  - **离线优先**：下载失败保留原 URL + 记 mediaFailed，不阻塞作品落盘；已在本地的跳过不重下。
 *
 * 本地直出统一路径 `/api/works/media/file/<sha>.<ext>`（兼容 `/api/works-files/<sha>`、
 * `/assets/<sha>`），带 Range 分片（视频拖进度条）。plugin dispatch 先于 mirror 挂这条路由。
 */
import { createFileAssetStore } from '@capyclaw/asset-service/src'

/** 本地媒体直出路径（三种形状都认，sha256 内容寻址）。 */
const LOCAL_MEDIA_RES = [
  /^\/api\/works\/media\/file\/([a-f0-9]{64})(?:\.[a-z0-9]+)?$/i,
  /^\/api\/works-files\/([a-f0-9]{64})(?:\.[a-z0-9]+)?$/i,
  /^\/assets\/([a-f0-9]{64})$/i,
]
/** 媒体扩展名（扫描外部 URL 用）。 */
const MEDIA_EXT = 'png|jpe?g|gif|webp|svg|bmp|ico|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|aac'
/** 绝对 http(s) 媒体 URL（保守：只认带媒体扩展名的，避免误伤压缩 JS/描述文本）。 */
const ABS_MEDIA_URL = new RegExp(`https?://[^\\s"'<>\\\`]+?\\.(?:${MEDIA_EXT})(?:\\?[^\\s"'<>\\\`]*)?`, 'gi')
/** 源站相对媒体路径（文件名里已带 sha）。 */
const ORIGIN_MEDIA_PATH = /\/api\/works\/(?:media\/file|works-files)\/([a-f0-9]{64})(\.[a-z0-9]+)?/gi

const EXT_BY_MIME = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
  'image/svg+xml': '.svg', 'image/bmp': '.bmp', 'image/x-icon': '.ico',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov',
  'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a',
  'audio/flac': '.flac', 'audio/aac': '.aac',
}

/** 本地媒体资产仓（自有目录，离线优先，不依赖 ctx.assets 是否配置）。 */
export function createMediaStore({ dir }) {
  return createFileAssetStore({ dir })
}

/**
 * 媒体仓装配（套件化复用公共基建）：优先共享 ctx.assets，离线优先兜底。
 *  1) assets.store 是可用 store（has/put/get 齐全）→ 直接用共享池（跨套件 sha256 去重）；
 *  2) 否则 assets.createFileStore 是工厂 → 用共享实现开私有目录（core 默认无 dir 时走这条）；
 *  3) 都没有（无 asset-service 的离线单装）→ createMediaStore 私有仓兜底。
 * 三条路径都是同一份 createFileAssetStore 实现（内容寻址、读时复核 hash），契约不变。
 */
export function resolveMediaStore({ assets, dir, log }) {
  const usable = (s) => s && typeof s.put === 'function' && typeof s.get === 'function' && typeof s.has === 'function'
  if (usable(assets?.store)) {
    log?.info?.('[media] 媒体仓接共享 ctx.assets.store')
    return assets.store
  }
  if (typeof assets?.createFileStore === 'function') {
    log?.info?.('[media] 媒体仓用共享 asset-service createFileStore 工厂（私有目录）')
    return assets.createFileStore({ dir })
  }
  return createMediaStore({ dir })
}

/** 从一段文本（代码 / view_source / JSON）里扫外部媒体 URL（绝对 http(s) + 源站相对路径）。 */
export function scanMediaUrls(text) {
  const s = String(text || '')
  const found = new Set()
  for (const m of s.matchAll(ABS_MEDIA_URL)) found.add(m[0])
  for (const m of s.matchAll(ORIGIN_MEDIA_PATH)) found.add(m[0])
  return [...found]
}

/** 从结构化 item 字段收集媒体 URL（media / launch.media / attachments / view.source）。 */
export function itemMediaUrls(it) {
  const urls = new Set()
  const add = (u) => { if (typeof u === 'string' && u) urls.add(u) }
  if (!it || typeof it !== 'object') return []
  add(it.media && it.media.url)
  add(it.launch && it.launch.media && it.launch.media.url)
  if (Array.isArray(it.attachments)) for (const a of it.attachments) add(a && a.url)
  // view.source 形如 "<sha>.mp4"（媒体作品）时也收。
  const vs = it.view && it.view.source
  if (typeof vs === 'string' && /^[a-f0-9]{64}\.[a-z0-9]+$/i.test(vs)) {
    add(`/api/works/media/file/${vs}`)
  }
  return [...urls]
}

/** 判断一个 URL 是否已是本地媒体路径（且 sha 已知）。 */
export function localMediaSha(url) {
  for (const re of LOCAL_MEDIA_RES) {
    const m = re.exec(String(url || ''))
    if (m) return m[1].toLowerCase()
  }
  // 源站相对路径文件名里带 sha（未落本地仓前也算「可识别 sha」）。
  const m = /\/api\/works\/(?:media\/file|works-files)\/([a-f0-9]{64})(?:\.[a-z0-9]+)?/i.exec(String(url || ''))
  return m ? m[1].toLowerCase() : null
}

function extOfUrl(url, contentType) {
  const m = /\.([a-z0-9]{1,5})(?:\?|$)/i.exec(String(url || ''))
  if (m) return `.${m[1].toLowerCase()}`
  const base = String(contentType || '').split(';')[0].trim().toLowerCase()
  return EXT_BY_MIME[base] || ''
}

/**
 * 物化一组媒体 URL：下载 → 落本地仓 → 返回 url→本地路径 映射。
 * 已在本地的（sha 命中 store.has）跳过不重下；失败保留原 URL（不进映射）+ 记 failed。
 * @returns {Promise<{map:Object, fetched:Array, failed:Array, bytes:number}>}
 */
export async function materializeMedia({ urls, remote, store, log }) {
  const map = {}
  const fetched = []
  const failed = []
  let bytes = 0
  for (const url of [...new Set(urls || [])]) {
    try {
      const knownSha = localMediaSha(url)
      // 已是本地路径且仓里有 → 幂等跳过（引用保持/规整为统一本地形状）。
      if (knownSha && store.has(knownSha)) {
        const ext = extOfUrl(url, '')
        map[url] = `/api/works/media/file/${knownSha}${ext}`
        continue
      }
      // 下载：源站相对路径走 remote.get（直连源站），绝对外部 URL 走 remote.fetchUrl。
      const res = String(url).startsWith('/')
        ? await remote.get(url)
        : await remote.fetchUrl(url)
      if (!res || res.status !== 200 || !res.body || !res.body.length) {
        failed.push({ url, reason: `非200或空响应（status=${res ? res.status : 0}）` })
        continue
      }
      const contentType = (res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || 'application/octet-stream'
      const asset = await store.put(res.body, String(contentType).split(';')[0].trim())
      const ext = extOfUrl(url, contentType)
      const localPath = `/api/works/media/file/${asset.id}${ext}`
      map[url] = localPath
      fetched.push({ url, id: asset.id, size: asset.size, contentType, localPath })
      bytes += asset.size
    } catch (err) {
      failed.push({ url, reason: err?.message || String(err) })
      log?.warn?.(`[media] 物化失败 ${url}: ${err?.message || err}`)
    }
  }
  return { map, fetched, failed, bytes }
}

/** 用映射改写文本里的媒体 URL（只替换命中的，其余原样）。 */
export function rewriteMedia(text, map) {
  let s = String(text || '')
  for (const [url, local] of Object.entries(map || {})) {
    if (url === local) continue
    s = s.split(url).join(local)
  }
  return s
}

/** 用映射改写 item 的结构化媒体字段（返回新副本，不改原 item）。 */
export function rewriteItemMedia(it, map) {
  if (!it || typeof it !== 'object' || !map || !Object.keys(map).length) return it
  const rw = (u) => (typeof u === 'string' && map[u]) ? map[u] : u
  const out = { ...it }
  if (it.media && it.media.url) out.media = { ...it.media, url: rw(it.media.url) }
  if (it.launch && it.launch.media && it.launch.media.url) {
    out.launch = { ...it.launch, media: { ...it.launch.media, url: rw(it.launch.media.url) } }
  }
  if (Array.isArray(it.attachments)) {
    out.attachments = it.attachments.map((a) => (a && a.url ? { ...a, url: rw(a.url) } : a))
  }
  if (it.view && typeof it.view.source === 'string') {
    const vs = it.view.source
    const asPath = `/api/works/media/file/${vs}`
    if (map[asPath]) out.view = { ...it.view, source: map[asPath].split('/').pop() }
  }
  return out
}

/** 防止 text/html / svg 在 loopback 同源执行脚本（与 asset-service 一致）。 */
function safeContentType(type) {
  const base = String(type || '').split(';')[0].trim().toLowerCase() || 'application/octet-stream'
  if (base === 'text/html' || base === 'application/xhtml+xml' || base === 'image/svg+xml') {
    return 'text/plain; charset=utf-8'
  }
  return base
}

/**
 * 本地媒体直出路由（GET/HEAD，带 Range 分片）。命中返回 true，未命中返回 false（交给 mirror）。
 * 认三种路径形状：/api/works/media/file/<sha>.<ext>、/api/works-files/<sha>.<ext>、/assets/<sha>。
 */
export function createMediaHandler({ store, log }) {
  return function mediaHandler(req, res, rest) {
    const method = String(req.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return false
    let sha = null
    for (const re of LOCAL_MEDIA_RES) {
      const m = re.exec(rest || '')
      if (m) { sha = m[1].toLowerCase(); break }
    }
    if (!sha) return false
    const asset = store.get(sha)
    if (!asset) return false // 仓里没有 → 交回 mirror/反代（不拦截）
    const total = asset.data.length
    const type = safeContentType(asset.contentType)
    const baseHeaders = {
      'content-type': type,
      'accept-ranges': 'bytes',
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'x-offline-media': '1',
    }
    // Range 分片（视频/音频拖进度条）：只处理单段 bytes=start-end。
    const range = req.headers && req.headers.range
    const rm = range && /^bytes=(\d*)-(\d*)$/.exec(String(range).trim())
    if (rm && (rm[1] || rm[2])) {
      let start = rm[1] ? Number(rm[1]) : NaN
      let end = rm[2] ? Number(rm[2]) : NaN
      if (Number.isNaN(start)) { start = Math.max(0, total - end); end = total - 1 } // suffix bytes=-N
      else if (Number.isNaN(end)) { end = total - 1 }
      if (start >= total || start > end) {
        res.writeHead(416, { 'content-range': `bytes */${total}` })
        res.end()
        return true
      }
      end = Math.min(end, total - 1)
      const chunk = asset.data.subarray(start, end + 1)
      res.writeHead(206, {
        ...baseHeaders,
        'content-range': `bytes ${start}-${end}/${total}`,
        'content-length': chunk.length,
      })
      res.end(method === 'HEAD' ? undefined : chunk)
      return true
    }
    res.writeHead(200, { ...baseHeaders, 'content-length': total })
    res.end(method === 'HEAD' ? undefined : asset.data)
    return true
  }
}