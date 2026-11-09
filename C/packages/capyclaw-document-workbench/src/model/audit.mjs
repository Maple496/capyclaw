/**
 * 模型审计：把清单/校验结果翻译成与各工作台 audit 一致的 finding 结构。
 *
 * 各 suite 的 audit 只需要：
 *   const { findings } = auditModel(manifest, { pageSize, maxChars })
 *   findings.push(...)
 * 就获得了「重复 ID / 缺 ID / 空页 / 越界 / 超长文本 / 重复文案」这六条通用检查，
 * 不必每个工作台各写一遍。
 */
import { validateManifest } from './validate.mjs'

const LEVEL_OF = {
  ID_DUPLICATE: 'blocking',
  PAGE_EMPTY: 'blocking',
  ID_MISSING: 'warn',
  BOX_OUT_OF_PAGE: 'warn',
  TEXT_TOO_LONG: 'warn',
}

const RULE_OF = {
  ID_DUPLICATE: 'id-duplicate',
  PAGE_EMPTY: 'page-empty',
  ID_MISSING: 'id-missing',
  BOX_OUT_OF_PAGE: 'box-out-of-page',
  TEXT_TOO_LONG: 'text-too-long',
}

const HINT_OF = {
  ID_DUPLICATE: '同一 ID 会让定位改错元素：生成时用 slotId 保证唯一',
  PAGE_EMPTY: '补内容或删除空页',
  ID_MISSING: '缺 ID 的元素只能按路径寻址，重排后会失效',
  BOX_OUT_OF_PAGE: '调整几何或换版式',
  TEXT_TOO_LONG: '拆分段落或缩小字号',
}

/** 重复文案：同一条文本出现在 2 个以上节点（复制粘贴残留）。 */
export function duplicateTextNodes(manifest, { minChars = 20 } = {}) {
  const seen = new Map()
  for (const node of manifest.nodes) {
    if (!node.text || node.text.length < minChars) continue
    const list = seen.get(node.text) || []
    list.push(node)
    seen.set(node.text, list)
  }
  return [...seen.values()].filter((nodes) => nodes.length > 1)
}

/**
 * @param {ReturnType<import('./manifest.mjs').buildManifest>} manifest
 * @param {{ pageSize?: Function, maxChars?: number, duplicateText?: boolean }} options
 * @returns {{ ok: boolean, findings: Array<{level:string, rule:string, message:string, hint:string}> }}
 */
export function auditModel(manifest, options = {}) {
  const findings = []
  const result = validateManifest(manifest, {
    pageSize: options.pageSize,
    maxChars: options.maxChars,
    allowMissingIds: true,
    pageEmpty: options.pageEmpty,
  })

  for (const issue of result.issues) {
    const rule = RULE_OF[issue.code] || 'model'
    findings.push({
      level: LEVEL_OF[issue.code] || 'warn',
      rule,
      message: issue.message,
      hint: HINT_OF[issue.code] || '',
      path: issue.path,
    })
  }

  if (options.duplicateText !== false) {
    for (const group of duplicateTextNodes(manifest, { minChars: options.duplicateTextMinChars || 20 })) {
      const ids = group.slice(0, 3).map((n) => n.id).join('、')
      findings.push({
        level: 'warn',
        rule: 'text-duplicate',
        message: `${group.length} 个元素文案完全相同：${ids}`,
        hint: '确认是复制粘贴残留还是刻意的重复',
        path: group[0].path,
      })
    }
  }

  const blocking = findings.filter((item) => item.level === 'blocking')
  return { ok: blocking.length === 0, findings }
}

/**
 * 把模型 findings 合并进工作台已有审计结果（不改变原有 pass 判定口径以外的语义：
 * blocking 会让整体 ok=false，这是各工作台原本就有的约定）。
 */
export function mergeFindings(report, extra) {
  const findings = [...(report.findings || []), ...(extra.findings || [])]
  return {
    ...report,
    findings,
    ok: (report.ok !== false) && findings.every((item) => item.level !== 'blocking'),
  }
}
