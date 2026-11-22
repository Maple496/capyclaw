/**
 * HTTP 小工具的唯一实现：MIME 表、HTML 转义、loopback 判定、常量时间比较。
 *
 * 这几件事原本在服务宿主、编辑器宿主、网关和若干插件里各抄了一份（MIME 表 8 份、
 * loopback 判定 7 份、escapeHtml 4 份、token 比较 4 份），抄出来的行为还不完全一致
 * （比如 .json 有的带 charset 有 的不带、loopback 有的放行 localhost 有的不放行）。
 * 统一放这里，谁要用谁 import，改一处全仓生效。
 *
 * 只依赖 node 内置模块，不 import 本包其它文件，因此不会被任何模块反向依赖成环。
 */
import path from 'node:path'
import { timingSafeEqual } from 'node:crypto'

/**
 * 扩展名 → Content-Type。取全仓并集，统一带 charset。
 * 键一律小写带点（`'.html'`），查询时也按小写处理。
 */
export const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
})

export const DEFAULT_MIME = 'application/octet-stream'

/** 按扩展名给 Content-Type；认不出来给 octet-stream（不猜内容）。 */
export function mimeFor(file) {
  return MIME_TYPES[path.extname(String(file ?? '')).toLowerCase()] || DEFAULT_MIME
}

/** 是否是 HTML：`text/html` 及其带参数的写法。 */
export function isHtmlMime(mime) {
  return /^text\/html\b/i.test(String(mime ?? ''))
}

const HTML_ENTITIES = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
})

/** 往 HTML 里插值前转义五个字符；null/undefined 变空串。 */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ENTITIES[ch])
}

const IPV4_LOOPBACK = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/

function bareHost(host) {
  return String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
}

/**
 * 判定一个「地址字面量」是不是本机回环：`127.x.x.x`、`::1`、
 * `::ffff:127.x.x.x`（IPv4-mapped），以及主机名 `localhost`。
 * 传进来的应该是 `socket.remoteAddress` 或 `url.hostname` 这类值。
 */
export function isLoopbackAddress(address) {
  const host = bareHost(address)
  if (!host) return false
  if (host === 'localhost' || host === '::1') return true
  if (host.startsWith('::ffff:')) return IPV4_LOOPBACK.test(host.slice(7))
  return IPV4_LOOPBACK.test(host)
}

/** 判定请求是否来自本机回环（看 `req.socket.remoteAddress`）。 */
export function isLoopbackRequest(req) {
  return isLoopbackAddress(req?.socket?.remoteAddress)
}

/**
 * 判定浏览器 Origin 头是否属于本机页面。
 *
 * 与 `isLoopbackAddress` 语义不同，不能互换：这里接受空 Origin（同源导航、
 * curl 这类非浏览器请求都不带 Origin），也接受 `localhost` 这种主机名。
 * `strict` 时把空 Origin 判为 false，用于「必须证明是同源页面」的写操作。
 */
export function isLoopbackOrigin(origin, { strict = false } = {}) {
  if (!origin) return !strict
  try {
    return isLoopbackAddress(new URL(String(origin)).hostname)
  } catch {
    return false
  }
}

/**
 * 常量时间比较两个字符串（token、共享密钥用）。
 * 长度不等直接 false——`timingSafeEqual` 遇到不等长会抛，这里兜住。
 */
export function timingSafeEqualText(actual, expected) {
  const left = Buffer.from(String(actual ?? ''), 'utf8')
  const right = Buffer.from(String(expected ?? ''), 'utf8')
  if (!left.length || left.length !== right.length) return false
  try {
    return timingSafeEqual(left, right)
  } catch {
    return false
  }
}
