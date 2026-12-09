/**
 * 统一能力描述符（docs/suite-interop-standard.md §A.4 / §B.6）——公共契约层。
 *
 * 编排器面向「能力」而非「模式/套件」：描述符只出现产物类型，不出现对方套件。
 * 本模块是纯函数校验/匹配器，不 import 任何具体套件；各套件契约（browser-contract.json、
 * ppt-contract.json …）经 fromContractTool 映射成统一描述符后注册/发现。
 *
 * 双模态（标准 §A.5）：surface 声明呈现面（独立 app / 可嵌入子窗口），
 * 控制面不分模式——同一描述符在两种呈现下被同一套工具操控。
 *
 * controlMode 词表不再在本文件定义：单一真源是 foundation abi/control-mode.mjs（2026-12-08，
 * 与 tool-host 描述符注册表、workbench@1 适配器、构建闸共用一份），这里 import 后照旧转出。
 */
import { CONTROL_MODES } from '@capyclaw/foundation/abi'

export { CONTROL_MODES }
export const KINDS = Object.freeze(['read', 'write', 'control'])
export const RISK_LEVELS = Object.freeze(['low', 'high'])

/** 类型词表（B.6）：住公共层、版本化；新增类型=加词条，不改套件。 */
export const TYPE_VOCAB = Object.freeze([
  'artifact:deck', 'artifact:canvas',
  'artifact:file/pptx', 'artifact:file/docx', 'artifact:file/xlsx', 'artifact:file/pdf',
  'artifact:file/html', 'artifact:file/zip',
  'artifact:image/png', 'artifact:image/jpeg', 'artifact:image/webp',
  'artifact:dataset/json', 'artifact:dataset/csv',
  'artifact:text/markdown', 'artifact:text/plain',
  'artifact:media/video', 'artifact:media/audio',
  'meta:title', 'meta:desc', 'meta:tags',
  'result:url', 'result:status',
  // 会话/设置域（capyclaw-suite 子会话能力；标准 v0.3 扩词表）。
  'session:subsession', 'session:turn', 'session:list', 'session:transcript',
  'settings:snapshot', 'settings:patch',
  // 编排域（conductor 套件；标准 v0.3 扩词表）。
  'meta:plan', 'meta:capabilities',
])

/** 逻辑产物类型 → work-store 信封短类型（envelope.mjs ARTIFACT_TYPES）。
 *  逻辑文档（artifact:deck/canvas）无 raw 信封映射：交接的永远是导出后的 raw asset。 */
export const ENVELOPE_TYPE_MAP = Object.freeze({
  'artifact:file/pptx': 'pptx', 'artifact:file/docx': 'docx', 'artifact:file/xlsx': 'xlsx',
  'artifact:file/pdf': 'pdf', 'artifact:file/html': 'html', 'artifact:file/zip': 'zip',
  'artifact:image/png': 'image', 'artifact:image/jpeg': 'image', 'artifact:image/webp': 'image',
  'artifact:dataset/json': 'json', 'artifact:dataset/csv': 'csv',
  'artifact:text/markdown': 'markdown', 'artifact:text/plain': 'text',
  'artifact:media/video': 'video', 'artifact:media/audio': 'audio',
})

export function envelopeTypeFor(artifactType) {
  return ENVELOPE_TYPE_MAP[String(artifactType)] ?? null
}

const TYPE_RE = /^(artifact|meta|result|session|settings):[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.*-]+)*$/
const NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]*$/

/** 类型匹配：精确相等，或模式以 `/*` 结尾做前缀匹配（artifact:file/* ⊇ artifact:file/pptx）。 */
export function typeMatches(pattern, type) {
  const p = String(pattern), t = String(type)
  if (p === t) return true
  if (p.endsWith('/*')) return t.startsWith(p.slice(0, -1))
  return false
}

/** 缺省补齐（不改动入参）。 */
export function normalizeCapabilityDescriptor(input = {}) {
  const d = { ...input }
  d.consumes = Array.isArray(d.consumes) ? [...d.consumes] : []
  d.produces = Array.isArray(d.produces) ? [...d.produces] : []
  d.auth = d.auth ?? null
  d.risk = d.risk ?? 'low'
  d.confirm = d.confirm ?? false
  d.surface = { standalone: true, embeddable: false, ...(d.surface || {}) }
  return d
}

/** 校验单个描述符 → {ok, errors, warnings}（与 validateSuiteManifest 同风格）。 */
export function validateCapabilityDescriptor(input, options = {}) {
  const errors = []
  const warnings = []
  const label = options.label ? `${options.label}: ` : ''
  const add = (list, message) => list.push(label + message)

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: [label + '描述符必须是 object'], warnings }
  }
  const d = input
  if (typeof d.name !== 'string' || !NAME_RE.test(d.name)) add(errors, 'name 必须是非空标识符（字母开头，可含 . _ -）')
  if (!CONTROL_MODES.includes(d.controlMode)) add(errors, `controlMode 必须是 ${CONTROL_MODES.join('|')}，收到: ${d.controlMode}`)
  if (!KINDS.includes(d.kind)) add(errors, `kind 必须是 ${KINDS.join('|')}，收到: ${d.kind}`)
  if (typeof d.capability !== 'string' || !d.capability) add(errors, 'capability 必须是非空字符串（能力语义，如 artifact.export）')

  for (const key of ['consumes', 'produces']) {
    const list = d[key]
    if (list == null) continue
    if (!Array.isArray(list)) { add(errors, `${key} 必须是字符串数组`); continue }
    for (const t of list) {
      if (typeof t !== 'string' || !TYPE_RE.test(t)) { add(errors, `${key} 含非法类型词条: ${t}`); continue }
      if (t.includes('*') && !t.endsWith('/*')) add(errors, `${key} 通配只允许结尾 /*: ${t}`)
      if (!t.includes('*') && !TYPE_VOCAB.includes(t)) add(warnings, `${key} 词条不在当前词表（可扩展，建议登记）: ${t}`)
    }
  }

  if (d.auth != null && (typeof d.auth !== 'string' || !d.auth)) add(errors, 'auth 必须是 null 或非空字符串（如 bilibili:login）')
  if (!RISK_LEVELS.includes(d.risk ?? 'low')) add(errors, `risk 必须是 ${RISK_LEVELS.join('|')}`)
  if (d.confirm != null && typeof d.confirm !== 'boolean') add(errors, 'confirm 必须是 boolean')
  if ((d.risk ?? 'low') === 'high' && d.confirm !== true) add(errors, 'risk:high（不可逆外部动作）强制 confirm:true')

  if (d.inputSchema != null && (typeof d.inputSchema !== 'object' || Array.isArray(d.inputSchema))) {
    add(errors, 'inputSchema 必须是 object')
  }
  if (d.since != null && (typeof d.since !== 'string' || !d.since)) add(errors, 'since 必须是非空字符串（semver）')
  if (d.suite != null && (typeof d.suite !== 'string' || !d.suite)) add(errors, 'suite 必须是非空字符串')

  if (d.surface != null) {
    if (typeof d.surface !== 'object' || Array.isArray(d.surface)) add(errors, 'surface 必须是 object')
    else {
      const s = d.surface
      for (const key of ['standalone', 'embeddable']) {
        if (s[key] != null && typeof s[key] !== 'boolean') add(errors, `surface.${key} 必须是 boolean`)
      }
      if (s.embeddable === true && (typeof s.embedPath !== 'string' || !s.embedPath.startsWith('/'))) {
        add(errors, 'surface.embeddable:true 必须给 embedPath（同源本地绝对路径，如 /capyclaw/ppt）')
      }
      if (s.embedPath != null && (typeof s.embedPath !== 'string' || !s.embedPath.startsWith('/'))) {
        add(errors, 'surface.embedPath 必须以 / 开头（同源本地地址）')
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings }
}

/** 校验能力目录：逐个合法 + name 全局唯一。 */
export function validateCapabilityCatalog(list) {
  const errors = []
  const warnings = []
  if (!Array.isArray(list)) return { ok: false, errors: ['能力目录必须是数组'], warnings }
  const seen = new Set()
  for (const [i, d] of list.entries()) {
    const r = validateCapabilityDescriptor(d, { label: `#${i}${d?.name ? `(${d.name})` : ''}` })
    errors.push(...r.errors)
    warnings.push(...r.warnings)
    if (d && typeof d.name === 'string') {
      if (seen.has(d.name)) errors.push(`能力名重复: ${d.name}`)
      seen.add(d.name)
    }
  }
  return { ok: errors.length === 0, errors, warnings }
}

/**
 * 现有套件契约工具 → 统一描述符。
 * tool 形如 browser-contract.json 的 {name, kind, since, capability, description, inputSchema}。
 * 缺省：interface 模式 auth=null；browser 模式 auth='browser:session'；risk=low/confirm=false。
 * 发布类能力必须显式传 risk:'high', confirm:true（校验器强制）。
 */
export function fromContractTool(tool, options = {}) {
  const controlMode = options.controlMode || 'interface'
  return normalizeCapabilityDescriptor({
    name: tool.name,
    kind: tool.kind,
    since: tool.since,
    description: tool.description,
    inputSchema: tool.inputSchema,
    capability: options.capability || tool.capability || `${options.suite || 'suite'}.${tool.name}`,
    suite: options.suite,
    controlMode,
    auth: options.auth !== undefined ? options.auth : (controlMode === 'browser' ? 'browser:session' : null),
    risk: options.risk ?? 'low',
    confirm: options.confirm ?? false,
    consumes: options.consumes ?? [],
    produces: options.produces ?? [],
    surface: options.surface,
  })
}

/** 链式匹配：descriptor 的 consumes 是否全部能被 producedTypes 覆盖（空 consumes 恒真）。 */
export function canConsume(descriptor, producedTypes = []) {
  const consumes = Array.isArray(descriptor?.consumes) ? descriptor.consumes : []
  return consumes.every((t) => producedTypes.some((p) => typeMatches(t, p)))
}

/** 发现：目录里谁能产出该类型（编排器按类型找能力，不写死套件/工具名）。 */
export function findProducers(catalog, type) {
  return (catalog || []).filter((d) => Array.isArray(d.produces) && d.produces.some((p) => typeMatches(p, type)))
}
