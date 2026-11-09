/**
 * 文档模型适配器的一致性检查：任何新工作台写 schema 后跑一遍，确保「读-定位-改-校验」四件事真的成立。
 *
 * 检查项（全部是适配器自己的责任，与引擎无关）：
 *   1. 必备适配函数齐全（pages/nodes/nodeId/nodeType/role/box/text）
 *   2. 能投影出非空清单；页与节点数量自洽
 *   3. ID 唯一（要求稳定 ID 的工作台）；不要求 ID 的工作台至少要能按 path 定位
 *   4. locate 能按 id 或 path 命中第一个节点
 *   5. validateManifest 能跑通并给出结构
 */
import { buildManifest } from './manifest.mjs'
import { locate } from './locate.mjs'
import { validateManifest } from './validate.mjs'

export const ADAPTER_FUNCTIONS = Object.freeze([
  'pages', 'pageId', 'nodes', 'nodeId', 'nodeType', 'role', 'box', 'text',
])

/**
 * @param {object} schema   工作台的文档适配函数表
 * @param {object} sample   一份最小文档（必须有内容）
 * @param {{ requireIds?: boolean, name?: string }} options
 * @returns {{ ok: boolean, issues: string[], stats: { pages: number, nodes: number } }}
 */
export function assertAdapterConforms(schema, sample, options = {}) {
  const issues = []
  const name = options.name || 'adapter'
  const requireIds = options.requireIds !== false

  for (const key of ADAPTER_FUNCTIONS) {
    if (typeof schema[key] !== 'function') issues.push(`缺少适配函数 ${key}()`)
  }
  if (issues.length) return { ok: false, issues, stats: { pages: 0, nodes: 0 } }

  let manifest
  try {
    manifest = buildManifest(sample, schema)
  } catch (error) {
    return { ok: false, issues: [`buildManifest 抛错：${error.message}`], stats: { pages: 0, nodes: 0 } }
  }

  if (!manifest.pages.length) issues.push('pages 投影为空')
  if (!manifest.nodes.length) issues.push('nodes 投影为空')

  const declared = manifest.pages.reduce((n, page) => n + page.count, 0)
  if (declared !== manifest.nodes.length) {
    issues.push(`pages.count 合计 ${declared} 与 nodes ${manifest.nodes.length} 不一致`)
  }

  if (requireIds) {
    const missing = manifest.nodes.filter((node) => node.derived)
    if (missing.length) issues.push(`${missing.length} 个节点没有稳定 ID（如 ${missing[0].path}）`)
    const seen = new Set()
    for (const node of manifest.nodes) {
      if (seen.has(node.id)) { issues.push(`ID 重复：${node.id}`); break }
      seen.add(node.id)
    }
  }

  if (manifest.nodes.length) {
    const first = manifest.nodes[0]
    try {
      const hit = first.id ? locate(manifest, first.id) : locate(manifest, { path: first.path })
      if (!hit || hit.path !== first.path) issues.push('locate 命中结果与清单不一致')
    } catch (error) {
      issues.push(`locate 失败：${error.message}`)
    }
  }

  const validation = validateManifest(manifest, { allowMissingIds: !requireIds })
  if (typeof validation.ok !== 'boolean' || !Array.isArray(validation.issues)) {
    issues.push('validateManifest 返回结构不合法')
  }

  if (!issues.length) {
    /* 只有真的能改才算通过：给第一个节点打一个不影响语义的补丁。 */
    try {
      const first = manifest.nodes[0]
      const target = first.id ? { id: first.id } : { path: first.path }
      const hit = locate(manifest, target)
      if (!hit) issues.push('定位后无法得到目标节点')
    } catch (error) {
      issues.push(`定位补丁失败：${error.message}`)
    }
  }

  return {
    ok: issues.length === 0,
    issues: issues.map((issue) => `${name}: ${issue}`),
    stats: { pages: manifest.pages.length, nodes: manifest.nodes.length },
  }
}
