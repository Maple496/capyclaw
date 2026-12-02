/**
 * 文档清单（manifest）：把任意文档树投影成「可寻址节点表」。
 *
 * 这是 PPT「一次 detailed 读 → 拿到元素 ID + 几何」那条快路径的通用形态：
 * 只要插件提供 4 个适配函数（怎么分页、怎么取子节点、ID 在哪、文本在哪），
 * 就能得到统一的清单；工具只认清单，不认具体引擎。
 *
 * schema:
 *   pages(doc)                  → 页面数组（默认 doc.pages / 数组本身 / [doc]；业务形状如
 *                                 PPT 的 deck.slides 由套件经 schema.pages 显式声明，内核不猜）
 *   pageId(page, index)         → 页面 ID（默认 page.id / 'p{index}'）
 *   nodes(page, pageIndex)      → 该页顶层节点数组（默认 page.elements / page.children / 空）
 *   children(node)              → 子节点数组（分组、表格单元格；缺省无嵌套）
 *   nodeId(node, nodeIndex, pageIndex, parentPath) → 稳定 ID
 *   nodeType(node)              → 'text' | 'shape' | 'table' | ...
 *   role(node, nodeIndex, pageIndex) → 语义槽位：title/body/card/value/label/foot ...
 *   box(node)                   → { x, y, w, h } 或 null（兼容 left/top/width/height）
 *   text(node)                  → 纯文本（兼容 content/value/HTML 片段）
 *   pageSize(page)              → { w, h }（用于越界校验；可选）
 */
import { nodePath } from './ids.mjs'

const isObj = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/** 默认分页：只认形状无关的通用信封（数组本身 / doc.pages / 单对象当一页）。
 * 业务形状（PPT 的 slides / deck.slides 等）由套件适配层经 schema.pages 显式传入，
 * 内核不再猜测——见 infrastructure-review-2026-11-23 M5。导出供 ops 复用同一语义。 */
export function defaultPages(doc) {
  if (Array.isArray(doc)) return doc
  if (!isObj(doc)) return []
  if (Array.isArray(doc.pages)) return doc.pages
  return [doc]
}

function defaultNodes(page) {
  if (!isObj(page)) return []
  if (Array.isArray(page.elements)) return page.elements
  if (Array.isArray(page.children)) return page.children
  if (Array.isArray(page.nodes)) return page.nodes
  return []
}

/** 去标签 + 压空白：适配 HTML 片段与纯文本两种内容形态。 */
export function plainText(value) {
  return String(value == null ? '' : value)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function defaultBox(node) {
  if (!isObj(node)) return null
  const x = Number(node.left ?? node.x)
  const y = Number(node.top ?? node.y)
  const w = Number(node.width ?? node.w)
  const h = Number(node.height ?? node.h)
  if ([x, y, w, h].some((n) => !Number.isFinite(n))) return null
  return { x, y, w, h }
}

/**
 * @returns {{
 *   rev: number,
 *   pages: Array<{ id: string, index: number, count: number }>,
 *   nodes: Array<object>,
 *   byId: Map<string, object>,
 *   byPath: Map<string, object>,
 * }}
 */
export function buildManifest(doc, schema = {}) {
  const pagesOf = schema.pages || defaultPages
  const nodesOf = schema.nodes || defaultNodes
  const childrenOf = typeof schema.children === 'function' ? schema.children : null
  const idOf = typeof schema.nodeId === 'function' ? schema.nodeId : (node) => (isObj(node) ? node.id : null)
  const typeOf = typeof schema.nodeType === 'function' ? schema.nodeType : (node) => (isObj(node) ? node.type || 'unknown' : 'unknown')
  const roleOf = typeof schema.role === 'function' ? schema.role : null
  const boxOf = schema.box || defaultBox
  const textOf = schema.text
    ? (node) => plainText(schema.text(node))
    : (node) => plainText(isObj(node) ? (node.text ?? node.value ?? node.content ?? '') : '')

  const pages = []
  const nodes = []
  const byId = new Map()
  const byPath = new Map()

  const pageList = pagesOf(doc) || []
  pageList.forEach((page, pageIndex) => {
    const pageIdRaw = typeof schema.pageId === 'function' ? schema.pageId(page, pageIndex) : (isObj(page) && page.id)
    const pageId = String(pageIdRaw || `p${pageIndex}`)
    const title = isObj(page) ? plainText(page.title || '') : ''
    const size = typeof schema.pageSize === 'function' ? schema.pageSize(page) : null
    const top = nodesOf(page, pageIndex) || []
    let count = 0

    const walk = (list, parentPath, depth) => {
      ;(Array.isArray(list) ? list : []).forEach((node, index) => {
        if (!isObj(node)) return
        const path = depth === 0 ? nodePath(pageIndex, index) : `${parentPath}/c${index}`
        const rawId = idOf(node, index, pageIndex, parentPath)
        /* 没有稳定 ID 时用路径派生一个「仅供寻址」的 id，并标记 derived：
         * 校验/一致性检查据此区分「真的稳定 ID」与「临时路径 id」。 */
        const derived = !rawId
        const id = String(rawId || `${pageId}_n${index}${depth ? `_${depth}` : ''}`)
        const entry = {
          id,
          derived,
          path,
          page: pageIndex,
          pageId,
          index,
          depth,
          parentPath,
          role: roleOf ? roleOf(node, index, pageIndex) || null : null,
          type: typeOf(node),
          box: boxOf(node),
          text: textOf(node),
          charCount: textOf(node).length,
        }
        nodes.push(entry)
        byPath.set(path, entry)
        if (!byId.has(id)) byId.set(id, entry)
        count += 1
        if (childrenOf) {
          const kids = childrenOf(node)
          if (Array.isArray(kids) && kids.length) walk(kids, path, depth + 1)
        }
      })
    }

    walk(top, '', 0)
    pages.push({ id: pageId, index: pageIndex, title, count, size })
  })

  return {
    rev: (isObj(doc) && (doc.rev | 0)) || 0,
    pages,
    nodes,
    byId,
    byPath,
  }
}
