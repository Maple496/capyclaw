/**
 * 单一入口：所有字节都从这里进中心。
 *
 * 套件不该各自决定「从哪读、怎么写、写哪去」——那正是各自为政。
 * 这里把五种来源收敛成同一条入库路径，产出的都是同一个具名条目形状。
 *
 *   本机文件 → putPath        远程地址 → putUrl
 *   原始字节 → putBytes       聊天附件 → putAttachment（只登记引用，不复制字节）
 *   base64   → putBase64      （data URL 也走这条）
 *
 * 为什么只有附件走「引用」：附件字节已经在宿主附件仓里存过一遍（对象名即内容 sha256），
 * 再拷进中心 blobs/ 是纯重复占用，而且两边生命周期不一致。
 * 反过来，套件自己产出的东西（PPT 导出、截图、下载物）在中心之外没有副本，才该真正落 blobs/。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import dns from 'node:dns/promises'
import { guessMime, nameFromUrl } from './refs.mjs'

const DEFAULT_MAX_BYTES = 128 * 1024 * 1024
const FETCH_TIMEOUT_MS = 60_000

function fail(message, code) {
  return Object.assign(new Error(message), { code })
}

function isPrivateIp(address) {
  const ip = String(address || '').toLowerCase()
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number)
    if (p.some((n) => !Number.isInteger(n))) return true
    const [a, b] = p
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51)
      || (a === 203 && b === 0)
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true
    if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
    if (mapped) return isPrivateIp(mapped[1])
  }
  return false
}

/** 校验远程地址不指向内网/回环/元数据地址（防 SSRF）；allowPrivate=true 时跳过。 */
async function assertPublicUrl(raw, allowPrivate) {
  if (allowPrivate) return
  let url
  try { url = new URL(raw) } catch { throw fail(`不是合法地址：${raw}`, 'ARG_INVALID') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw fail(`不是 http(s) 地址：${raw}`, 'ARG_INVALID')
  if (url.username || url.password) throw fail('地址不得携带凭据', 'ARG_INVALID')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  let addresses = []
  if (net.isIP(host)) addresses = [host]
  else {
    try {
      addresses = (await dns.lookup(host, { all: true, verbatim: true })).map((row) => row.address)
    } catch {
      throw fail(`域名解析失败：${host}`, 'FETCH_FAILED')
    }
  }
  if (!addresses.length) throw fail(`域名解析不到地址：${host}`, 'FETCH_FAILED')
  if (addresses.some(isPrivateIp)) throw fail(`拒绝访问内网/回环地址：${raw}`, 'ARG_INVALID')
}

/** 聊天附件对象仓的候选根（与 browser/ppt 侧保持一致的探测顺序）。 */
export function attachmentRoots() {
  const roots = []
  const home = process.env.DSH_HOME
  if (home) roots.push(path.join(home, 'attachments', 'v1', 'objects'))
  const explicit = process.env.DSH_ATTACHMENTS_DIR
  if (explicit) roots.push(explicit)
  const userHome = process.env.USERPROFILE || process.env.HOME || os.homedir()
  if (userHome) {
    roots.push(path.join(userHome, '.dsh', 'attachments', 'v1', 'objects'))
    roots.push(path.join(userHome, '.dsh', 'attachments'))
  }
  return [...new Set(roots.filter(Boolean))]
}

/** 附件 id → 本机路径。分片规则：<hex 前两位>/<hex>。 */
export function resolveAttachmentPath(id) {
  const hex = String(id || '').trim().toLowerCase()
  if (!/^[0-9a-f]{16,128}$/.test(hex)) throw fail(`不是合法的附件 id：${id}`, 'ARG_INVALID')
  for (const root of attachmentRoots()) {
    for (const candidate of [path.join(root, hex.slice(0, 2), hex), path.join(root, hex)]) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate
      } catch { /* 试下一个 */ }
    }
  }
  throw fail(`附件不存在：${id}`, 'ATTACHMENT_NOT_FOUND')
}

export function decodeBase64(text) {
  const value = String(text || '')
  const comma = value.startsWith('data:') ? value.indexOf(',') : -1
  const payload = comma >= 0 ? value.slice(comma + 1) : value
  try {
    return Buffer.from(payload, 'base64')
  } catch {
    throw fail('base64 内容无法解码', 'ARG_INVALID')
  }
}

function mimeFromDataUrl(text) {
  const match = /^data:([^;,]+)[;,]/.exec(String(text || ''))
  return match ? match[1] : null
}

/**
 * @param {ReturnType<import('./store.mjs').createFileStore>} store
 */
export function createIngest(store, { maxBytes = DEFAULT_MAX_BYTES, allowPrivateNetworks = false, allowedPathRoots = null } = {}) {
  function guard(buffer, name) {
    if (!buffer || buffer.length === 0) throw fail(`内容为空：${name}`, 'ARG_INVALID')
    if (buffer.length > maxBytes) throw fail(`文件过大（${buffer.length} > ${maxBytes} 字节）：${name}`, 'FILE_TOO_LARGE')
    return buffer
  }

  async function putPath(filePath, meta = {}) {
    const abs = path.resolve(String(filePath || ''))
    if (Array.isArray(allowedPathRoots) && allowedPathRoots.length) {
      const roots = allowedPathRoots.map((root) => path.resolve(String(root)))
      const ok = roots.some((root) => abs === root || abs.startsWith(root.endsWith(path.sep) ? root : root + path.sep))
      if (!ok) throw fail(`路径不在允许的入库目录内：${filePath}`, 'ARG_INVALID')
    }
    let stat
    try {
      stat = fs.statSync(abs)
    } catch {
      throw fail(`本机文件不存在：${filePath}`, 'FILE_NOT_FOUND')
    }
    if (!stat.isFile()) throw fail(`不是普通文件：${filePath}`, 'ARG_INVALID')
    const buffer = guard(fs.readFileSync(abs), abs)
    return store.put(buffer, {
      ...meta,
      name: meta.name || path.basename(abs),
      mime: meta.mime || guessMime(abs),
    })
  }

  async function putBytes(buffer, meta = {}) {
    const data = guard(Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || ''), meta.name || 'bytes')
    const name = meta.name || 'file'
    return store.put(data, { ...meta, name, mime: meta.mime || guessMime(name) })
  }

  async function putBase64(text, meta = {}) {
    const buffer = guard(decodeBase64(text), meta.name || 'base64')
    const name = meta.name || 'file'
    return store.put(buffer, { ...meta, name, mime: meta.mime || mimeFromDataUrl(text) || guessMime(name) })
  }

  /**
   * 聊天附件：只登记引用，不复制字节。
   *
   * 附件仓的对象名就是内容 sha256（本机实测 2740 个对象全部 name===sha256），
   * 所以把附件 id 直接当 sha256 登记即可：去重、`@file/<id>`、HTTP 下载、物化全都照旧，
   * 只有读字节那一步由 store 的 resolveExternal 现场定位回附件仓。
   * 这里只 stat 拿大小，不读内容——引用的意义就是「不碰字节」。
   */
  async function putAttachment(id, meta = {}) {
    if (typeof store.link !== 'function') {
      throw fail('当前存储实现不支持外部引用（缺 store.link）', 'EXTERNAL_UNAVAILABLE')
    }
    const hex = String(id || '').trim().toLowerCase()
    const file = resolveAttachmentPath(hex) // 非法 id → ARG_INVALID；找不到 → ATTACHMENT_NOT_FOUND
    let size
    try {
      size = fs.statSync(file).size
    } catch {
      throw fail(`附件读不到：${id}`, 'ATTACHMENT_NOT_FOUND')
    }
    if (size === 0) throw fail(`内容为空：${id}`, 'ARG_INVALID')
    if (size > maxBytes) throw fail(`文件过大（${size} > ${maxBytes} 字节）：${id}`, 'FILE_TOO_LARGE')
    return store.link({
      ...meta,
      sha256: hex,
      name: meta.name || `attachment-${hex.slice(0, 8)}`,
      mime: meta.mime || guessMime(file),
      meta: { ...(meta.meta || {}), attachmentId: hex },
    })
  }

  async function putUrl(url, meta = {}) {
    const target = String(url || '')
    if (!/^https?:\/\//i.test(target)) throw fail(`不是 http(s) 地址：${url}`, 'ARG_INVALID')
    let response = null
    let current = target
    for (let hop = 0; hop <= 5; hop += 1) {
      await assertPublicUrl(current, allowPrivateNetworks)
      try {
        response = await fetch(current, {
          redirect: 'manual',
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: { 'user-agent': 'capyclaw-file-center/1' },
        })
      } catch (error) {
        throw fail(`下载失败：${error?.message || error}`, 'FETCH_FAILED')
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) break
      const location = response.headers.get('location')
      if (!location) throw fail('重定向缺少 Location', 'FETCH_FAILED')
      try { response.body?.cancel?.() } catch { /* 忽略 */ }
      try { current = new URL(location, current).href } catch { throw fail(`重定向地址非法：${location}`, 'ARG_INVALID') }
      response = null
    }
    if (!response) throw fail('重定向次数过多', 'FETCH_FAILED')
    if (!response.ok) throw fail(`下载失败：HTTP ${response.status}`, 'FETCH_FAILED')
    const declared = Number(response.headers.get('content-length') || 0)
    if (declared && declared > maxBytes) throw fail(`文件过大（${declared} > ${maxBytes} 字节）：${url}`, 'FILE_TOO_LARGE')

    const buffer = Buffer.from(await response.arrayBuffer())
    guard(buffer, target)
    const disposition = response.headers.get('content-disposition') || ''
    const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)
    const name = meta.name || (named ? decodeURIComponent(named[1]) : nameFromUrl(target))
    return store.put(buffer, {
      ...meta,
      name,
      mime: meta.mime || response.headers.get('content-type') || guessMime(name),
      meta: { ...(meta.meta || {}), sourceUrl: target },
    })
  }

  /** 统一入口：给一个引用字符串 + 可选元数据，自动选来源。 */
  async function putRef(ref, meta = {}) {
    const { parseRef } = await import('./refs.mjs')
    const parsed = parseRef(ref)
    switch (parsed.kind) {
      case 'path': return putPath(parsed.value, meta)
      case 'url': return putUrl(parsed.value, meta)
      case 'attachment': return putAttachment(parsed.value, meta)
      case 'file': {
        const entry = store.get(parsed.value)
        if (!entry) throw fail(`文件不存在：${ref}`, 'FILE_NOT_FOUND')
        return entry
      }
      case 'asset': {
        const found = store.readSha(parsed.value)
        if (!found) throw fail(`字节不存在：${ref}`, 'FILE_NOT_FOUND')
        return store.put(found.buffer, { name: meta.name || `${parsed.value.slice(0, 12)}`, ...meta })
      }
      default:
        throw fail(`无法入库的引用：${ref}`, 'REF_UNKNOWN')
    }
  }

  return { putPath, putBytes, putBase64, putAttachment, putUrl, putRef, maxBytes }
}
