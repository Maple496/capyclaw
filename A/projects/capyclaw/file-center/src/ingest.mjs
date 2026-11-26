/**
 * 单一入口：所有字节都从这里进中心。
 *
 * 套件不该各自决定「从哪读、怎么写、写哪去」——那正是各自为政。
 * 这里把五种来源收敛成同一条入库路径，产出的都是同一个具名条目形状。
 *
 *   本机文件 → putPath        远程地址 → putUrl
 *   原始字节 → putBytes       聊天附件 → putAttachment
 *   base64   → putBase64      （data URL 也走这条）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { guessMime, nameFromUrl } from './refs.mjs'

const DEFAULT_MAX_BYTES = 128 * 1024 * 1024
const FETCH_TIMEOUT_MS = 60_000

function fail(message, code) {
  return Object.assign(new Error(message), { code })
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
export function createIngest(store, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  function guard(buffer, name) {
    if (!buffer || buffer.length === 0) throw fail(`内容为空：${name}`, 'ARG_INVALID')
    if (buffer.length > maxBytes) throw fail(`文件过大（${buffer.length} > ${maxBytes} 字节）：${name}`, 'FILE_TOO_LARGE')
    return buffer
  }

  async function putPath(filePath, meta = {}) {
    const abs = path.resolve(String(filePath || ''))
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

  async function putAttachment(id, meta = {}) {
    const file = resolveAttachmentPath(id)
    const buffer = guard(fs.readFileSync(file), file)
    return store.put(buffer, {
      ...meta,
      name: meta.name || `attachment-${String(id).slice(0, 8)}`,
      mime: meta.mime || guessMime(file),
      meta: { ...(meta.meta || {}), attachmentId: String(id) },
    })
  }

  async function putUrl(url, meta = {}) {
    const target = String(url || '')
    if (!/^https?:\/\//i.test(target)) throw fail(`不是 http(s) 地址：${url}`, 'ARG_INVALID')
    let response
    try {
      response = await fetch(target, {
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { 'user-agent': 'capyclaw-file-center/1' },
      })
    } catch (error) {
      throw fail(`下载失败：${error?.message || error}`, 'FETCH_FAILED')
    }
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