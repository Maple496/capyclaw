/**
 * 引用标准：结构化正文里只写 `@asset/<sha256>`，字节在内容寻址 blob 仓，
 * 读时展开成可加载地址。`@media/<sha>` 是 PPT 历史别名，一视同仁地解析。
 *
 * 两个纯工具，套件无关：
 *   extractDataUris(value, putAsset)  写入闸：把内联 data: URI 抽进 blob 仓换引用
 *   resolveRefs(value, urlBase)       读取展开：@asset/@media → <urlBase>/assets/<sha>
 *   collectRefs(value)                收集正文里引用的全部 blob id（供 work_assets 索引）
 */

const ASSET_REF = /@asset\/([a-f0-9]{64})/gi
const MEDIA_REF = /@media\/([a-f0-9]{8,64})/gi
const DATA_URI = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/

/** 内联字节超过这个阈值才抽进 blob 仓（小图标留着无妨）。 */
export const EXTRACT_THRESHOLD = 2048

export function isAssetRef(text) {
  return typeof text === 'string' && (ASSET_REF.test(text) || MEDIA_REF.test(text))
}

/** 收集一个 JSON 值里引用的全部 blob id（去重）。 */
export function collectRefs(value) {
  const found = new Set()
  const walk = (node) => {
    if (typeof node === 'string') {
      for (const re of [ASSET_REF, MEDIA_REF]) {
        re.lastIndex = 0
        let m
        while ((m = re.exec(node))) found.add(m[1].toLowerCase())
      }
    } else if (Array.isArray(node)) {
      node.forEach(walk)
    } else if (node && typeof node === 'object') {
      Object.values(node).forEach(walk)
    }
  }
  walk(value)
  return [...found]
}

/**
 * 读取展开：把 @asset/<sha> 与 @media/<sha> 换成 `<urlBase>/assets/<sha>`。
 * 返回**新副本**，不改原值（与 PPT 的就地 expand 不同，底座要纯）。
 */
export function resolveRefs(value, urlBase) {
  const base = String(urlBase || '').replace(/\/$/, '')
  const sub = (text) => text
    .replace(ASSET_REF, (_m, sha) => `${base}/assets/${sha.toLowerCase()}`)
    .replace(MEDIA_REF, (_m, sha) => `${base}/assets/${sha.toLowerCase()}`)
  const walk = (node) => {
    if (typeof node === 'string') return sub(node)
    if (Array.isArray(node)) return node.map(walk)
    if (node && typeof node === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(node)) out[k] = walk(v)
      return out
    }
    return node
  }
  return walk(value)
}

/**
 * 写入闸：递归扫描，把超阈值的内联 data: URI 抽进 blob 仓，换成 @asset/<sha>。
 * putAsset(buffer, contentType) → { id }（通常接 ctx.assets 的 put）。
 * 返回 { value, extracted:[{ id, mime, size }] }。value 是新副本。
 */
export async function extractDataUris(value, putAsset, options = {}) {
  const threshold = Number(options.threshold ?? EXTRACT_THRESHOLD)
  const extracted = []
  const walk = async (node) => {
    if (typeof node === 'string') {
      const m = DATA_URI.exec(node)
      if (!m) return node
      const mime = m[1]
      const buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64')
      if (!buf.length || buf.length < threshold) return node
      const asset = await putAsset(buf, mime)
      const id = String(asset?.id || '').toLowerCase()
      if (!/^[a-f0-9]{64}$/.test(id)) return node
      extracted.push({ id, mime, size: buf.length })
      return `@asset/${id}`
    }
    if (Array.isArray(node)) {
      const out = []
      for (const item of node) out.push(await walk(item))
      return out
    }
    if (node && typeof node === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(node)) out[k] = await walk(v)
      return out
    }
    return node
  }
  const next = await walk(value)
  return { value: next, extracted }
}
