/**
 * deck 净化闸：落盘前把内联 `data:image/…;base64,…` 抽进对象资产仓（assetStore），
 * deck 里只留 `<urlBase>/media/<sha256>` 引用。
 *
 * 为什么需要：稿件路径的图片早已进仓（@media→URL），但画布粘贴 / pptx 导入 /
 * 旧稿会把整张图的 base64 直接塞进 el.src，一份 deck 动辄几百 KB——违反
 * 「结构化进库、非结构化只存引用」的原则。这道闸在 writeState 落盘前兜住所有
 * 写入路径（runBatch / state 镜像都经它），把字节挪进内容寻址仓。
 *
 * URL 用 /media/<sha>：这是 deck 的规范地址（稿件 expandMediaRefs 也展开成它），
 * 物理上由统一资产仓（assets/）经 /media 别名路由直出——与稿件落盘形式一致，
 * inSync/diff 不会因为地址方案不同而误判。
 *
 * 同步约定：assetStore.put 声明 async 但函数体全同步（file/workspace 后端皆然），
 * 副作用在返回 Promise 前就写就。这里本地算 sha、调用 put 触发同步写，再用
 * has() 复核——万一某个后端真异步（has 此刻为 false），就保留原 data URI 不丢数据。
 */
import crypto from 'node:crypto'

const DATA_IMAGE = /^data:(image\/[a-z0-9.+-]+);base64,/i
/* 小于这个长度的 data URI 多是占位/图标，不值得进仓，留在原地。 */
const MIN_EXTRACT = 2048

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

/**
 * @param {{ assetStore: object, urlBase: string }} opts
 * @returns {(doc: object) => object} 同步净化器（就地改 doc.deck，返回 doc）
 */
export function makeDeckSanitizer({ assetStore, urlBase }) {
  const base = String(urlBase || '').replace(/\/+$/, '')
  return function sanitize(doc) {
    if (!assetStore || !doc || typeof doc !== 'object') return doc
    const deck = doc.deck
    if (!deck || typeof deck !== 'object') return doc
    let extracted = 0
    const walk = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { for (const item of node) walk(item); return }
      for (const key of Object.keys(node)) {
        const value = node[key]
        if (typeof value === 'string') {
          const m = DATA_IMAGE.exec(value)
          if (m && value.length >= MIN_EXTRACT) {
            try {
              const buf = Buffer.from(value.slice(m[0].length), 'base64')
              if (buf.length) {
                const id = sha256(buf)
                assetStore.put(buf, m[1].toLowerCase())
                if (assetStore.has(id)) {
                  node[key] = `${base}/media/${id}`
                  extracted += 1
                }
              }
            } catch { /* 抽取失败保留原值，不丢数据 */ }
          }
        } else if (value && typeof value === 'object') {
          walk(value)
        }
      }
    }
    walk(deck)
    if (extracted) doc.__sanitized = (doc.__sanitized | 0) + extracted
    return doc
  }
}
