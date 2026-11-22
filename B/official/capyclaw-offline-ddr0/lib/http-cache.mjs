/**
 * 极简 HTTP 缓存协商（参考 ddr0 服务端 versions.py / media.py 的做法，本地简化版）：
 *  - ETag + If-None-Match → 304：重复打开/切分区不再重传正文（装饰器 ~1MB、首页 ~750KB、
 *    收藏列表 ~300KB），也不再重复 gzip。服务端教训：版本化代码用 `private, no-cache`
 *    每次复验（ETag 变即拿新码），**不用 immutable 长缓存**（曾把错误内容钉死一年）。
 *  - 内容寻址的媒体/快照才配 immutable（本插件镜像 js 快照真不可变，保留 max-age）。
 * ETag 用 crc32+长度（弱校验足够协商），按 Buffer 身份 WeakMap 记忆，避免对同一份
 * 缓存正文反复算哈希。
 */
import { crc32 } from 'node:zlib'

const etagMemo = new WeakMap()

export function etagOf(buf) {
  let e = etagMemo.get(buf)
  if (!e) {
    e = `W/"${crc32(buf).toString(16)}-${buf.length}"`
    etagMemo.set(buf, e)
  }
  return e
}

/**
 * 带协商的直出。命中 If-None-Match 回 304（无正文）；否则 200 + ETag + Cache-Control。
 * extra 透传额外头（content-location / nosniff 等）。
 */
export function sendCached(req, res, { buf, type, cacheControl = 'private, no-cache', extra = {} }) {
  const etag = etagOf(buf)
  const headers = { etag, 'cache-control': cacheControl, ...extra }
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers)
    res.end()
    return true
  }
  res.writeHead(200, {
    'content-type': type,
    'content-length': buf.length,
    ...headers,
  })
  res.end(req.method === 'HEAD' ? undefined : buf)
  return true
}
