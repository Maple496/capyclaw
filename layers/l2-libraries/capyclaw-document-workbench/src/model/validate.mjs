/**
 * 模型校验：把「能不能安全地按 ID 编辑」变成机器可判定的检查。
 *
 * 检查项（与 generate-then-edit 的工作流直接相关）：
 *   ID_DUPLICATE   同一 ID 出现两次 → 寻址会指错元素
 *   ID_MISSING     节点没有 ID → 只能按路径改，移动后就断
 *   PAGE_EMPTY     空页 → 通常是生成失败
 *   BOX_OUT_OF_PAGE 元素越界 → 排版问题（需要 pageSize）
 *   TEXT_TOO_LONG  单节点文本超限 → 版面溢出
 */

const isObj = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * @param {ReturnType<import('./manifest.mjs').buildManifest>} manifest
 * @param {{ pageSize?: (pageIndex:number)=> {w:number,h:number}|null, maxChars?: number, allowMissingIds?: boolean }} options
 */
export function validateManifest(manifest, options = {}) {
  const issues = []
  const seen = new Map()
  const maxChars = Number(options.maxChars) || 0
  const checkPageEmpty = options.pageEmpty !== false

  for (const node of manifest.nodes) {
    if (!node.id) {
      if (!options.allowMissingIds) issues.push({ code: 'ID_MISSING', path: node.path, message: '元素缺少稳定 ID' })
      continue
    }
    if (seen.has(node.id)) {
      issues.push({ code: 'ID_DUPLICATE', path: node.path, message: `ID 重复：${node.id}（另一处 ${seen.get(node.id)}）` })
    } else {
      seen.set(node.id, node.path)
    }
    if (maxChars && node.charCount > maxChars) {
      issues.push({ code: 'TEXT_TOO_LONG', path: node.path, message: `${node.id} 文本 ${node.charCount} 字，超过 ${maxChars}` })
    }
  }

  if (typeof options.pageSize === 'function') {
    for (const page of manifest.pages) {
      const size = options.pageSize(page.index)
      if (!size || !Number.isFinite(size.w) || !Number.isFinite(size.h)) continue
      for (const node of manifest.nodes.filter((n) => n.page === page.index)) {
        if (!node.box) continue
        const { x, y, w, h } = node.box
        if (x < -1 || y < -1 || x + w > size.w + 1 || y + h > size.h + 1) {
          issues.push({
            code: 'BOX_OUT_OF_PAGE',
            path: node.path,
            message: `${node.id} 越界：(${x},${y}) ${w}×${h} 超出页面 ${size.w}×${size.h}`,
          })
        }
      }
    }
  }

  for (const page of manifest.pages) {
    if (checkPageEmpty && !page.count) {
      issues.push({ code: 'PAGE_EMPTY', path: `p${page.index}`, message: `第 ${page.index} 页没有任何元素` })
    }
  }

  return { ok: issues.length === 0, issues }
}

/** 把校验结果压成给模型看的一行摘要。 */
export function describeIssues(result, limit = 6) {
  if (result.ok) return '模型校验通过'
  const head = result.issues.slice(0, limit).map((issue) => `${issue.code} ${issue.path}：${issue.message}`)
  const more = result.issues.length > limit ? `…（共 ${result.issues.length} 条）` : ''
  return head.join('\n') + (more ? '\n' + more : '')
}
