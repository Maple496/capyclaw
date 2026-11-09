/**
 * PPT deck 的文档模型适配：把 deck-layout 生成的 `lt_*` 元素 ID 映射成
 * 「稳定 ID + 语义槽位 + 几何 + 纯文本」的通用清单。
 *
 * 之所以能 O(1) 定位，是因为 deck-layout 在生成时就写死了语义 ID：
 *   lt_cover_title_0 / lt_stat_val_0_1 / lt_stat_lab_0_1 / lt_sec_num_1 …
 * 本文件只负责把这些 ID 还原成 role，供 locate / audit 使用。
 */
import { auditModel, buildManifest, plainText } from '@capyclaw/document-workbench/model'

/** 版面网格（与 core/deck-layout.js 的 GRID 一致）。 */
export const DECK_SIZE = Object.freeze({ w: 1000, h: 562.5 })

const ROLE_RULES = [
  [/title/i, 'title'],
  [/sub(title)?/i, 'subtitle'],
  [/kicker/i, 'kicker'],
  [/quote/i, 'quote'],
  [/author/i, 'author'],
  [/foot/i, 'foot'],
  [/num/i, 'number'],
  [/val/i, 'value'],
  [/lab(el)?/i, 'label'],
  [/card/i, 'card'],
  [/bar|line/i, 'decoration'],
]

/** 从元素 ID 推断语义槽位；推断不出就按类型兜底。 */
export function roleOfElement(element) {
  const id = String((element && element.id) || '')
  for (const [pattern, role] of ROLE_RULES) {
    if (pattern.test(id)) return role
  }
  const type = element && element.type
  if (type === 'text') return 'body'
  if (type === 'shape') return 'decoration'
  if (type === 'chart') return 'chart'
  if (type === 'table') return 'table'
  if (type === 'image') return 'image'
  return null
}

/** 文本投影：PPT 元素的正文在 content（HTML）或 text 字段里。 */
export function textOfElement(element) {
  if (!element) return ''
  if (typeof element.content === 'string') return plainText(element.content)
  if (typeof element.text === 'string') return plainText(element.text)
  if (Array.isArray(element.data) && element.data[0]) return plainText(element.data[0])
  return ''
}

export const deckSchema = {
  pages: (deck) => (deck && Array.isArray(deck.slides) ? deck.slides : []),
  pageId: (slide, index) => (slide && slide.id) || `slide_${index}`,
  nodes: (slide) => (slide && Array.isArray(slide.elements) ? slide.elements : []),
  nodeId: (element) => (element && element.id) || null,
  nodeType: (element) => (element && element.type) || 'unknown',
  role: (element) => roleOfElement(element),
  box: (element) => {
    if (!element) return null
    const { left, top, width, height } = element
    if (![left, top, width, height].every((n) => Number.isFinite(n))) return null
    return { x: left, y: top, w: width, h: height }
  },
  text: (element) => textOfElement(element),
  pageSize: () => DECK_SIZE,
}

/** deck → 清单（一次读全，之后按 id/role 定位）。 */
export function deckManifest(deck) {
  return buildManifest(deck, deckSchema)
}

/**
 * 模型审计：重复/缺失 ID、空页、越界、超长文本、重复文案。
 * 结果结构与 ppt_audit 的 findings 完全一致，可直接合并。
 */
export function auditDeckModel(deck, options = {}) {
  return auditModel(deckManifest(deck), {
    pageSize: () => DECK_SIZE,
    maxChars: options.maxChars || 400,
    ...options,
  })
}

/** 一致性检查用的最小 deck：两页、语义 ID 齐全。 */
export function conformanceSample() {
  return {
    title: 'conformance',
    slides: [
      {
        id: 'slide_0',
        elements: [
          { id: 'lt_cover_title_0', type: 'text', left: 60, top: 160, width: 880, height: 120, content: '<p>标题</p>' },
        ],
      },
      {
        id: 'slide_1',
        elements: [
          { id: 'lt_stat_val_0_0', type: 'text', left: 60, top: 170, width: 277, height: 140, content: '<p>70%</p>' },
        ],
      },
    ],
  }
}
