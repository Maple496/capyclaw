/**
 * 稳定元素 ID：文档模型的最小地基。
 *
 * 规则（与 PPT 的 `lt_cover_title_0` 同源）：
 *   - ID 由「位置语义」派生：`<slot>_<page>` 或 `<slot>_<page>_<index>`；
 *   - 一旦写入文档就不再变（移动/改样式不改 ID），因此可以按 ID 精确改写；
 *   - 允许调用方给自定义 ID（如 `lt_stat_value_0_1`），本模块只负责生成与校验。
 */

const SAFE = /^[A-Za-z0-9._:-]{1,96}$/

/** 把任意片段压成 ID 安全字符。 */
export function slug(part) {
  return String(part == null ? '' : part)
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._:-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

/** 生成确定性 ID：slotId('cover', 'title', 0) → 'cover_title_0'。 */
export function slotId(...parts) {
  const out = parts
    .flat()
    .filter((part) => part !== null && part !== undefined && part !== '')
    .map(slug)
    .filter(Boolean)
    .join('_')
  return out || 'item'
}

/** 路径地址：p0/n3 或 p0/n3/c1（page / node / child）。 */
export function nodePath(pageIndex, nodeIndex, childIndex) {
  const base = `p${pageIndex}/n${nodeIndex}`
  return childIndex === undefined || childIndex === null ? base : `${base}/c${childIndex}`
}

/** 校验 ID 是否可用于寻址（长度、字符集、非空）。 */
export function isStableId(id) {
  return typeof id === 'string' && SAFE.test(id)
}

/**
 * 给缺失 ID 的节点补 ID（原地不修改，返回新数组）。
 * 已有 ID 保留；缺失的按 `slot` + 路径生成，保证同一文档多次调用结果一致。
 */
export function ensureIds(nodes, { pageIndex = 0, slot = 'n', prefix = '' } = {}) {
  return (Array.isArray(nodes) ? nodes : []).map((node, index) => {
    if (!node || typeof node !== 'object') return node
    const existing = typeof node.id === 'string' && node.id ? node.id : null
    if (existing) return node
    const generated = slotId(prefix ? `${prefix}${slot}` : slot, pageIndex, index)
    return { ...node, id: generated }
  })
}
