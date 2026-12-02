/**
 * Canvas 文档的模型适配：把「三区元素流」投影成通用清单。
 *
 * 与 PPT 的关键差异：Canvas 内核不保存未知字段，元素上**没有稳定 ID**
 * （实测：appendElementList 带 id 写进去，读回时 id 已被丢弃）。
 * 因此这里不伪造 ID，而是让清单只提供 path（p0/n3）与语义槽位，
 * 定位/编辑都按 path 走；需要 id 时由调用方显式生成并承担失效风险。
 */
import { auditModel, buildManifest } from '@capyclaw/document-workbench/model'

export const ZONES = Object.freeze(['header', 'main', 'footer'])

const zoneOf = (zone) => (Array.isArray(zone) ? zone : (zone && Array.isArray(zone.elementList) ? zone.elementList : []))

/** title 元素的正文在 valueList 里，其余在 value。 */
export function textOfElement(element) {
  if (!element) return ''
  if (Array.isArray(element.valueList) && element.valueList.length) {
    return element.valueList.map((item) => String((item && item.value) || '')).join('').trim()
  }
  return String(element.value == null ? '' : element.value).trim()
}

/** 语义槽位：标题按层级，空行单独标出，其余按类型。 */
export function roleOfElement(element) {
  if (!element || typeof element !== 'object') return null
  if (element.type === 'title') return element.level === 'first' ? 'title' : 'heading'
  const text = String(element.value == null ? '' : element.value)
  if (!text.trim()) return 'blank'
  if (element.type && element.type !== 'text') return element.type
  return 'body'
}

/** 每个区当作一“页”，页 ID 就是区名（header/main/footer）。 */
export const docSchema = {
  pages: (doc) => ZONES.map((name) => ({ id: name, elements: zoneOf(doc && doc[name]) })),
  pageId: (page) => page.id,
  nodes: (page) => page.elements,
  nodeId: (element) => (element && element.id) || null,
  nodeType: (element) => (element && element.type) || 'text',
  role: (element) => roleOfElement(element),
  box: () => null,
  text: (element) => textOfElement(element),
  pageSize: () => null,
}

export function docManifest(doc) {
  return buildManifest(doc, docSchema)
}

/**
 * 模型审计：Canvas 只有「重复文案」这条通用检查真正有价值——
 * 空区是常态（header/footer 天然为空），越界由编辑器排版负责，所以都关掉。
 */
export function auditDocModel(doc, options = {}) {
  return auditModel(docManifest(doc), {
    pageEmpty: false,
    duplicateText: true,
    duplicateTextMinChars: options.duplicateTextMinChars || 20,
    ...options,
  })
}

/** 一致性检查用的最小文档：三区各有一些元素，元素无 ID（按 path 寻址）。 */
export function conformanceSample() {
  return {
    header: [],
    main: [
      { value: '', type: 'title', level: 'first', valueList: [{ value: '标题' }] },
      { value: '\n正文' },
    ],
    footer: [],
  }
}
