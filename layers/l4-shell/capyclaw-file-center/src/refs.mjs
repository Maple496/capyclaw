/**
 * 引用语法（唯一一套，全机器同义）。
 *
 *   @file/<fileId>        具名条目（主用法，文件中心签发）
 *   file:<fileId>         file/<fileId>         f_xxxxxxxx        三个等价别名，便于手写
 *   @asset/<sha256>       sha256:<hex>          asset:<hex>       裸字节（内容寻址，无名字）
 *   attachment:<hex>      @attachment/<hex>    聊天附件（DSH 附件对象仓里的原始 id）
 *   https://...            远程地址（由中心抓取后入库，套件不自己下载）
 *   C:\dir\a.txt          绝对本地路径（只作输入来源，不作为跨会话传递手段）
 *
 * 解析只做分类，不做 I/O——这样套件可以先把用户的字符串丢进来问「这是什么」。
 */
import path from 'node:path'
import { mimeFor, DEFAULT_MIME } from '@capyclaw/plugin-kit/util/http'

/**
 * 扩展名 → MIME 的唯一正主是 `@capyclaw/plugin-kit/util/http` 的 `mimeFor()`；
 * 这里只补它尚未收录的办公文档/压缩/音视频格式（`.pptx` 这类正是文件中心的主要负载）。
 * 查表路径只有一条：先补丁表，再回落到正主；不要再在别处抄第二份全量表。
 * 待上游把这些键并进 `MIME_TYPES` 后，本表可直接删掉。
 */
const EXTRA_MIME = Object.freeze({
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.bmp': 'image/bmp',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.m4a': 'audio/mp4',
  '.mov': 'video/quicktime',
})

const HEX64 = /^[0-9a-f]{64}$/i
const ATTACHMENT_ID = /^[0-9a-f]{16,128}$/i

export function guessMime(name, fallback = DEFAULT_MIME) {
  const ext = path.extname(String(name || '')).toLowerCase()
  return EXTRA_MIME[ext] || mimeFor(name) || fallback
}

export function isSha256(value) {
  return HEX64.test(String(value || ''))
}

/** 从名字推断一个人类可读的文件名（URL 场景用）。 */
export function nameFromUrl(input) {
  try {
    const url = new URL(String(input))
    const base = path.posix.basename(url.pathname)
    return base && base !== '/' ? decodeURIComponent(base) : 'download'
  } catch {
    return 'download'
  }
}

/**
 * @returns {{kind:'file'|'asset'|'attachment'|'url'|'path', value:string, ref?:string}}
 * @throws {Error} code=REF_UNKNOWN
 */
export function parseRef(input) {
  const raw = String(input == null ? '' : input).trim()
  if (!raw) throw Object.assign(new Error('引用为空'), { code: 'REF_EMPTY' })

  let match = /^@?file[/:](.+)$/.exec(raw)
  if (match) {
    const id = match[1].trim()
    return { kind: 'file', value: id, ref: `@file/${id}` }
  }
  if (/^f_[a-z0-9]+$/i.test(raw)) return { kind: 'file', value: raw, ref: `@file/${raw}` }

  match = /^(?:@?asset[/:]|sha256:)(.+)$/.exec(raw)
  if (match && isSha256(match[1].trim())) {
    const sha = match[1].trim().toLowerCase()
    return { kind: 'asset', value: sha, ref: `@asset/${sha}` }
  }
  if (HEX64.test(raw)) return { kind: 'asset', value: raw.toLowerCase(), ref: `@asset/${raw.toLowerCase()}` }

  match = /^@?attachment[/:](.+)$/.exec(raw)
  if (match) {
    const id = match[1].trim()
    if (!ATTACHMENT_ID.test(id)) throw Object.assign(new Error(`不是合法的附件 id：${id}`), { code: 'REF_INVALID' })
    return { kind: 'attachment', value: id.toLowerCase(), ref: `attachment:${id.toLowerCase()}` }
  }

  if (/^https?:\/\//i.test(raw)) return { kind: 'url', value: raw }
  if (path.isAbsolute(raw)) return { kind: 'path', value: raw }

  throw Object.assign(new Error(`无法识别的引用：${raw}（支持 @file/<id>、@asset/<sha256>、attachment:<id>、http(s)://、绝对路径）`), { code: 'REF_UNKNOWN' })
}