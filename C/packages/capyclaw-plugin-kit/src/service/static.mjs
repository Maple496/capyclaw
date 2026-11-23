/**
 * 静态文件服务公共核心（P2-13a）。
 *
 * service-host 与 editor-host 各有一套静态文件服务，其中「路径穿越防护 / 挂载前缀
 * 归一与命中 / 相对路径解码 / files 显式映射 / 基础响应头」这几段逻辑逐字重复。
 * 这里把它们收敛成一组纯函数作为单一真源，两个宿主都 import 本文件，不再各写一份。
 *
 * 边界（刻意不收敛的部分）：本文件只做「无 IO 的路径/头部计算」，不碰响应政策。
 * 两宿主的行为差异必须各自保留——
 *   - 畸形百分号编码：service-host 回 400，editor-host 交还路由链（return false）；
 *   - 目录入口补尾斜杠 301、ETag/gzip/304/vary：仅 editor-host；
 *   - content-type 取值：service-host 用 mimeFor(请求 rel) + explicitType，
 *     editor-host 用 mimeFor(落盘文件路径)；
 *   - 读盘策略：service-host 每次 readFileSync，editor-host 走 (size,mtime) 缓存。
 * 因此 decodeStaticRel 畸形时返回 null（而非抛错/替宿主回响应），由调用方决定 400 还是放行。
 *
 * 只依赖 node 内置（node:path），不 import 本包其它文件，不成环（与 util/http.mjs 同风格）。
 */
import path from 'node:path'

/** 路径穿越防护：只允许落在 root 内（含 root 自身），越界返回 null。两宿主共用。 */
export function safeJoin(root, rel) {
  const target = path.resolve(root, `.${path.sep}${rel}`)
  const base = path.resolve(root)
  return target === base || target.startsWith(base + path.sep) ? target : null
}

/** 挂载前缀归一：'/' → ''（挂全部）；其余去掉尾斜杠。空/缺省按 '' 处理。 */
export function cleanStaticPrefix(prefix) {
  return prefix === '/' ? '' : String(prefix || '').replace(/\/+$/, '')
}

/** 前缀命中：空前缀命中一切；非空须精确等于前缀或其子路径。 */
export function staticPrefixHit(pathname, prefix) {
  return !prefix || pathname === prefix || pathname.startsWith(prefix + '/')
}

/** 去掉挂载前缀后的原始相对路径（未解码）。 */
export function staticRelRaw(pathname, prefix) {
  return prefix ? pathname.slice(prefix.length) : pathname
}

/**
 * 解码相对路径：空/'/' 落到 index；其余去掉 leading 斜杠后 decodeURIComponent。
 * 畸形百分号编码（URIError）返回 null——由宿主决定回 400（service-host）还是
 * 交还路由链（editor-host），本核心不替宿主做响应政策。
 */
export function decodeStaticRel(relRaw, index = 'index.html') {
  try {
    return relRaw === '' || relRaw === '/' ? index : decodeURIComponent(relRaw.replace(/^\/+/, ''))
  } catch {
    return null
  }
}

/** files 显式映射查表：relRaw 为空时用 '/' 键；未命中返回 null（宿主交还路由链）。 */
export function staticFileHit(files, relRaw) {
  if (!files) return null
  return files[relRaw === '' ? '/' : relRaw] || files[relRaw] || null
}

/** 映射条目 → [文件名, 显式 content-type(可空)]。字符串条目无显式 type。 */
export function staticHitNameType(hit) {
  return Array.isArray(hit) ? [hit[0], hit[1]] : [hit, undefined]
}

/**
 * 静态 200 基础响应头：content-type/length + 安全与缓存政策（两宿主一致的五项）。
 * no-cache = 允许缓存但每次回源校验；editor-host 会在此之上追加 etag/vary。
 */
export function staticBaseHeaders(type, length) {
  return {
    'content-type': type,
    'content-length': length,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-cache',
  }
}
