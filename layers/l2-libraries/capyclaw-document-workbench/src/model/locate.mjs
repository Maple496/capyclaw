/**
 * 定位器（locator）：把「第 3 页那个金色大数字」这类意图，解析成稳定元素 ID。
 *
 * 支持按 ID / 路径 / 文本 / 语义槽位 / 类型 / 页码寻址，多个条件取交集：
 *   { id: 'lt_stat_val_0_1' }
 *   { path: 'p2/n3' }
 *   { page: 2, role: 'value' }
 *   { text: ['70%', '重复步骤'], page: 2 }
 *   { type: 'chart', page: 3 }
 *
 * 解析失败区分「没找到」与「不唯一」：后者把候选 ID 一起返回，
 * 让调用方（通常是模型）补一个条件，而不是自己猜。
 */

export class LocatorError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'LocatorError'
    this.code = code
    Object.assign(this, extra)
  }
}

const norm = (value) => String(value == null ? '' : value).toLowerCase()

/** 把定位器归一化成条件数组；非法输入抛 LOCATOR_INVALID。 */
export function normalizeLocator(locator) {
  if (typeof locator === 'string') {
    return { ids: [locator], text: [], roles: [], types: [], page: null, path: null, index: null }
  }
  if (!locator || typeof locator !== 'object' || Array.isArray(locator)) {
    throw new LocatorError('LOCATOR_INVALID', '定位器必须是对象或 ID 字符串')
  }
  const many = (value) => (value === undefined || value === null ? []
    : (Array.isArray(value) ? value : [value]).map(String).filter(Boolean))
  const out = {
    ids: [...many(locator.id), ...many(locator.ids)],
    text: many(locator.text),
    roles: many(locator.role).concat(many(locator.roles)),
    types: many(locator.type).concat(many(locator.types)),
    page: locator.page === undefined || locator.page === null ? null : Number(locator.page),
    path: locator.path != null ? String(locator.path) : null,
    index: locator.index === undefined || locator.index === null ? null : Number(locator.index),
  }
  if (out.page !== null && !Number.isInteger(out.page)) {
    throw new LocatorError('LOCATOR_INVALID', `page 必须是整数：${locator.page}`)
  }
  if (out.index !== null && !Number.isInteger(out.index)) {
    throw new LocatorError('LOCATOR_INVALID', `index 必须是整数：${locator.index}`)
  }
  const empty = !out.ids.length && !out.text.length && !out.roles.length && !out.types.length
    && out.page === null && !out.path && out.index === null
  if (empty) throw new LocatorError('LOCATOR_INVALID', '定位器至少需要一个条件（id/path/text/role/type/page/index）')
  return out
}

function matches(node, cond) {
  if (cond.ids.length && !cond.ids.includes(node.id)) return false
  if (cond.path && node.path !== cond.path) return false
  if (cond.page !== null && node.page !== cond.page) return false
  if (cond.index !== null && node.index !== cond.index) return false
  if (cond.roles.length && !cond.roles.includes(node.role)) return false
  if (cond.types.length && !cond.types.includes(node.type)) return false
  // 文本条件：所有片段都要命中（AND），大小写不敏感
  if (cond.text.length) {
    const hay = norm(node.text)
    for (const needle of cond.text) {
      if (!hay.includes(norm(needle))) return false
    }
  }
  return true
}

/** 返回全部命中（按 page/index 稳定排序）。 */
export function locateAll(manifest, locator) {
  const cond = normalizeLocator(locator)
  const hits = manifest.nodes.filter((node) => matches(node, cond))
  return hits.sort((a, b) => (a.page - b.page) || (a.index - b.index) || (a.depth - b.depth))
}

export function describeNode(node) {
  if (!node) return '∅'
  const text = node.text ? `「${node.text.slice(0, 24)}${node.text.length > 24 ? '…' : ''}」` : ''
  return `${node.id}（p${node.page}·${node.role || node.type}${text ? '·' + text : ''}）`
}

/**
 * 精确解析为单个节点。
 * @throws {LocatorError} LOCATOR_NOT_FOUND | LOCATOR_AMBIGUOUS
 */
export function locate(manifest, locator) {
  const hits = locateAll(manifest, locator)
  if (!hits.length) {
    const cond = normalizeLocator(locator)
    const hint = cond.roles.length
      ? `可用槽位：${[...new Set(manifest.nodes.map((n) => n.role).filter(Boolean))].slice(0, 12).join(', ')}`
      : `共 ${manifest.nodes.length} 个节点`
    throw new LocatorError('LOCATOR_NOT_FOUND', `没有匹配的元素（${hint}）`)
  }
  if (hits.length > 1) {
    throw new LocatorError(
      'LOCATOR_AMBIGUOUS',
      `定位到 ${hits.length} 个元素，请补充条件（如 page / role / index）：${hits.slice(0, 6).map(describeNode).join('、')}`,
      { candidates: hits.slice(0, 12).map((n) => ({ id: n.id, path: n.path, page: n.page, role: n.role, type: n.type })) },
    )
  }
  return hits[0]
}

/** 按 ID 取节点（O(1)）。 */
export function nodeById(manifest, id) {
  return manifest.byId.get(String(id)) || null
}

/** 按路径取节点（O(1)）。 */
export function nodeByPath(manifest, path) {
  return manifest.byPath.get(String(path)) || null
}
