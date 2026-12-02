/**
 * 稿件里的图片一律**引用**，不内联。
 *
 * 为什么：data URL 一旦进入稿件文本，模型每次读稿/改稿都要吞吐几十 KB 的 base64
 * （一张 60KB 的图 ≈ 2 万 token），而且 replace 要求模型把整串重抄一遍——抄错一个字符
 * 图就坏了。所以这里只做两件事：
 *
 *   1. 把附件 / 本地路径 / 外链统一读成字节，算出 sha256，交给调用方存进媒体仓；
 *   2. 把稿件文本里的图片改写成一个短引用 `![说明](@media/<sha256>)`。
 *
 * 字节只在三个时刻出现：写入时（进仓）、渲染时（由 /media/<sha> 端点按需吐）、导出时
 * （再内联进 pptx）。稿件文本和模型视野里永远只有那个短引用。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { downloadImage, describeImageFailure } from './remote-image.mjs'
import { imageMime, resolveAttachmentFile } from './image.mjs'

const MAX_BYTES = 6 * 1024 * 1024
const IMG_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g
const MEDIA_RE = /^@media\/[a-f0-9]{8,}$/i
const MEDIA_URL_RE = /\/media\/[a-f0-9]{8,}\/?$/i
const ASSET_RE = /^\/assets\/[a-f0-9]{8,}/i
const DATA_RE = /^data:image\//i
const LOCAL_RE = /^(?:[a-zA-Z]:[\\/]|\.{0,2}[\\/])/

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/** 读出一张图的实际字节：附件、本地路径、外链（外链的 TLS 兜底走宿主进程端口）。 */
async function loadBytes(ref, ctx) {
  if (/^attachment:/i.test(ref)) {
    const id = ref.replace(/^attachment:/i, '').replace(/^sha256:/i, '')
    const file = await resolveAttachmentFile(id)
    if (!file) throw new Error('附件不存在或已过期（附件只在本会话可读）')
    return readFileSync(file)
  }
  if (LOCAL_RE.test(ref)) return readFileSync(ref)
  if (/^https?:\/\//i.test(ref)) return (await downloadImage(ref, { spawn: ctx?.process?.spawn })).buf
  throw new Error('地址认不出来（要 attachment:…、本地路径或 http(s) 链接）')
}

const reasonOf = (error, ref) => {
  /* 本地路径读不到时别说成「远程图片不可用」——会把排查引到网络上去。 */
  if (!/^https?:\/\//i.test(String(ref)) && !/^attachment:/i.test(String(ref))) {
    return `本地文件读不到：${String(error && error.message || error)}`
  }
  try { return describeImageFailure(error, ref) } catch { /* 退回原始消息 */ }
  return String(error && error.message || error)
}

/**
 * 把一段文本里的图片引用化。
 * @returns {{text:string, media:Object<string,{mime:string,data:string}>, landed:number, failed:number}}
 */
export async function landImages(text, ctx, findings = []) {
  const out = []
  const media = {}
  const failures = []
  let landed = 0
  let failed = 0
  let last = 0

  for (const m of String(text || '').matchAll(IMG_RE)) {
    const [whole, alt, ref] = m
    out.push(text.slice(last, m.index))
    last = m.index + whole.length

    // 已经是引用（或历史遗留的对象仓库地址）：原样保留，不再读字节
    if (MEDIA_RE.test(ref) || MEDIA_URL_RE.test(ref) || ASSET_RE.test(ref) || DATA_RE.test(ref)) {
      out.push(whole)
      continue
    }

    try {
      const buf = await loadBytes(ref, ctx)
      if (buf.length > MAX_BYTES) {
        throw new Error(`图片太大（${Math.round(buf.length / 1024)}KB，上限 ${MAX_BYTES / 1024 / 1024}MB）`)
      }
      const mime = imageMime(buf)
      if (!mime) throw new Error('不是可用的图片（仅 PNG / JPEG / GIF / WebP / AVIF）')
      const sha = sha256(buf)
      media[sha] = { mime, data: buf.toString('base64') }
      out.push(`![${alt}](@media/${sha})`)
      landed += 1
    } catch (error) {
      failed += 1
      const reason = reasonOf(error, ref)
      /* 失败必须能被上层原样报给使用者：只给一个计数，模型会当成「小事」跳过。 */
      failures.push({ field: alt || '图片', ref: String(ref).slice(0, 200), reason })
      findings.push({
        level: 'warn',
        kind: 'image-failed',
        field: alt ? `图片「${alt}」` : '图片',
        message: `没能落地（${reason}），已从这一块移除：${String(ref).slice(0, 80)}`,
      })
    }
  }

  out.push(String(text || '').slice(last))
  return { text: out.join(''), media, landed, failed, failures }
}

/** 整稿：ppt_write / ppt_check。 */
export async function landImagesInSource(src, ctx, findings = []) {
  return landImages(src, ctx, findings)
}

/** 块级操作：只改 op.text，其它字段原样透传。 */
export async function landImagesInOps(ops, ctx, findings = []) {
  const out = []
  const media = {}
  const failures = []
  let landed = 0
  let failed = 0
  for (const op of Array.isArray(ops) ? ops : []) {
    if (typeof op?.text === 'string' && op.text.includes('![')) {
      const r = await landImages(op.text, ctx, findings)
      out.push({ ...op, text: r.text })
      Object.assign(media, r.media)
      landed += r.landed
      failed += r.failed
      failures.push(...r.failures)
    } else {
      out.push(op)
    }
  }
  return { ops: out, media, landed, failed, failures }
}

/** 把 deck 里的 `@media/<sha>` 展开成可加载的地址（写盘前调用）。
 *  base 形如 `/api/desktop/works/ppt-bridge`，最终给编辑器的是 `<base>/media/<sha>`。
 *  **返回的是「展开了几处」（数字），不是 deck**——它就地改传入对象。
 *  要一份改好的副本请用 expandDeckMediaRefs()。 */
export function expandMediaRefs(deck, basePath) {
  let count = 0
  for (const slide of deck?.slides || []) {
    for (const el of slide.elements || []) {
      const src = String(el?.src || '')
      if (!MEDIA_RE.test(src)) continue
      el.src = `${basePath}/media/${src.slice('@media/'.length)}`
      count += 1
    }
  }
  return count
}

/**
 * 返回「展开后的 deck 副本」，原对象不动。
 *
 * 为什么要有这个：`inSync` 判断曾经写成 `expandMediaRefs(clone(deck), base)`——
 * 拿到的是数字 0，于是「稿件的期望 deck」变成空，`sameText` 永远不相等：
 * 每次读稿都报 `inSync:false / drift: expected 0`，每次写入都挂一条
 * `deck-rebased` 警告（说画布改动被丢了，其实没丢）。这种假警报会直接带偏模型。
 */
export function expandDeckMediaRefs(deck, basePath) {
  const copy = structuredClone(deck)
  expandMediaRefs(copy, basePath)
  return copy
}
