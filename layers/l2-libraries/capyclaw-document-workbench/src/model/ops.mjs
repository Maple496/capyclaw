/**
 * 编辑计划：定位器 + 补丁 → 规范化 op 列表（id/path 都已解析）。
 *
 * 分层原则：
 *   - 本模块只产出「要改哪个节点、改什么」，不假设引擎命令名；
 *   - 插件可以拿 plan 去映射自己的 exec 命令（setValue / updateById / patchElement…），
 *     也可以直接用 applyPlan 做纯树改写（工具侧无引擎也能跑，便于测试）。
 */
import { locate } from './locate.mjs'
import { defaultPages } from './manifest.mjs'

const isObj = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

function parsePath(path) {
  const m = /^p(\d+)\/n(\d+)((?:\/c\d+)*)$/.exec(String(path || ''))
  if (!m) return null
  const children = (m[3] || '').split('/').filter(Boolean).map((seg) => Number(seg.slice(1)))
  return { page: Number(m[1]), node: Number(m[2]), children }
}

function targetOf(manifest, locator) {
  const hit = locate(manifest, locator)
  return { id: hit.id, path: hit.path, page: hit.page, index: hit.index, role: hit.role, type: hit.type }
}

/**
 * @param {object} manifest buildManifest 的结果
 * @param {Array<{
 *   op?: 'update'|'remove'|'move'|'insert',
 *   locate?: object|string,
 *   patch?: object,
 *   page?: number,
 *   index?: number,
 *   node?: object,
 * }>} edits
 */
export function planEdit(manifest, edits) {
  const list = Array.isArray(edits) ? edits : [edits]
  return list.map((edit, i) => {
    if (!isObj(edit)) throw new Error(`第 ${i} 条编辑不是对象`)
    const op = edit.op || 'update'
    if (op === 'insert') {
      if (!Number.isInteger(edit.page)) throw new Error(`第 ${i} 条 insert 缺少 page`)
      return { op, page: edit.page, index: Number.isInteger(edit.index) ? edit.index : null, node: edit.node || {} }
    }
    const target = targetOf(manifest, edit.locate ?? edit.target ?? edit.id)
    if (op === 'update') {
      if (!isObj(edit.patch) || !Object.keys(edit.patch).length) throw new Error(`第 ${i} 条 update 缺少 patch`)
      return { op, target, patch: edit.patch }
    }
    if (op === 'remove') return { op, target }
    if (op === 'move') {
      if (!Number.isInteger(edit.page)) throw new Error(`第 ${i} 条 move 缺少目标 page`)
      return { op, target, page: edit.page, index: Number.isInteger(edit.index) ? edit.index : null }
    }
    throw new Error(`第 ${i} 条编辑的 op 不支持：${op}`)
  })
}

function listAt(doc, schema, path) {
  const parsed = parsePath(path)
  if (!parsed) return null
  /* 默认分页与 buildManifest 同一语义（通用信封，不猜业务形状）；
   * PPT 的 slides/deck.slides 解释由套件经 schema.pages 显式传入。 */
  const pagesOf = schema.pages || defaultPages
  const nodesOf = schema.nodes || ((p) => (Array.isArray(p?.elements) ? p.elements : Array.isArray(p?.children) ? p.children : []))
  const childrenOf = typeof schema.children === 'function' ? schema.children : () => null
  const page = pagesOf(doc)?.[parsed.page]
  if (!page) return null
  let list = nodesOf(page, parsed.page)
  let node = list?.[parsed.node]
  for (const childIndex of parsed.children) {
    if (!node) return null
    list = childrenOf(node)
    node = list?.[childIndex]
  }
  return { list, node, page, parsed }
}

function setText(node, text, schema) {
  if (typeof schema.setText === 'function') {
    schema.setText(node, text)
    return
  }
  if ('value' in node && !('content' in node)) node.value = text
  else if ('content' in node) node.content = text
  else node.text = text
}

function setBox(node, box) {
  if (!isObj(box)) return
  const { x, y, w, h } = box
  if ('left' in node || 'top' in node) {
    if (Number.isFinite(x)) node.left = x
    if (Number.isFinite(y)) node.top = y
    if (Number.isFinite(w)) node.width = w
    if (Number.isFinite(h)) node.height = h
    return
  }
  if (Number.isFinite(x)) node.x = x
  if (Number.isFinite(y)) node.y = y
  if (Number.isFinite(w)) node.w = w
  if (Number.isFinite(h)) node.h = h
}

function applyPatch(node, patch, schema) {
  if (patch.text !== undefined) setText(node, patch.text, schema)
  if (patch.box !== undefined) setBox(node, patch.box)
  if (isObj(patch.style)) Object.assign(node, patch.style)
  if (isObj(patch.attrs)) Object.assign(node, patch.attrs)
}

/**
 * 纯树改写：不抛“找不到”（默认记 skipped），便于批量编辑一次返回全部问题。
 * @returns {{ doc: object, applied: Array, skipped: Array }}
 */
export function applyPlan(doc, plan, schema = {}) {
  const next = structuredClone(doc)
  const applied = []
  const skipped = []
  for (const op of plan) {
    if (op.op === 'insert') {
      /* 与 listAt/buildManifest 共用 defaultPages（含 [doc] 兜底）：
       * 单对象文档（无 pages 包裹）的 insert 也能落到默认页。 */
      const pagesOf = schema.pages || defaultPages
      const nodesOf = schema.nodes || ((p) => (Array.isArray(p?.elements) ? p.elements : p.children || []))
      const page = pagesOf(next)?.[op.page]
      if (!page) { skipped.push({ op, reason: 'NO_PAGE' }); continue }
      const list = nodesOf(page, op.page)
      if (!Array.isArray(list)) { skipped.push({ op, reason: 'NO_NODE_LIST' }); continue }
      const at = op.index === null || op.index === undefined ? list.length : Math.max(0, Math.min(op.index, list.length))
      list.splice(at, 0, structuredClone(op.node))
      applied.push(op)
      continue
    }
    const hit = listAt(next, schema, op.target.path)
    if (!hit || !hit.node) { skipped.push({ op, reason: 'NOT_FOUND' }); continue }
    if (op.op === 'update') {
      applyPatch(hit.node, op.patch, schema)
      applied.push(op)
    } else if (op.op === 'remove') {
      hit.list.splice(hit.parsed.children.length ? hit.list.indexOf(hit.node) : hit.parsed.node, 1)
      applied.push(op)
    } else if (op.op === 'move') {
      const raw = hit.list.splice(hit.parsed.children.length ? hit.list.indexOf(hit.node) : hit.parsed.node, 1)[0]
      const dest = listAt(next, schema, `p${op.page}/n0`)
      if (!dest || !Array.isArray(dest.list)) { skipped.push({ op, reason: 'NO_PAGE' }); continue }
      const at = op.index === null || op.index === undefined ? dest.list.length : Math.max(0, Math.min(op.index, dest.list.length))
      dest.list.splice(at, 0, raw)
      applied.push(op)
    }
  }
  if (isObj(next)) next.rev = (next.rev | 0) + (applied.length ? 1 : 0)
  return { doc: next, applied, skipped }
}

/** 便利：一次「定位 + 打补丁」（最常用的编辑形态）。 */
export function patchAt(manifest, locator, patch) {
  const hit = locate(manifest, locator)
  return {
    op: 'update',
    target: { id: hit.id, path: hit.path, page: hit.page, index: hit.index, role: hit.role, type: hit.type },
    patch,
  }
}
