/**
 * 能力描述符注册表（互联标准 v0.2 §A.4 / §E「broker 注册发现」的公共落点）。
 *
 * 定位：tool-host 已是公共工具面（defineCapability/createRegistry），这里再补一层
 * 「跨套件能力发现」——每个套件把自己的能力描述符 + 调用地址登记进来，编排器
 * （conductor 这类平级作品）按 produces/consumes/controlMode 动态发现，不硬 import 任何套件。
 *
 * 解耦口径（标准 §1）：
 *  - 注册表只认「描述符 + 地址」，不认套件实现；套件之间零互依赖。
 *  - 描述符的深度校验交给注入的 validate（通常是 @capyclaw/suite-kit/capability 的
 *    validateCapabilityDescriptor）；本模块只做最小结构兜底，保持零依赖、可单测。
 *  - baseUrl 是套件的调用入口（service-host 的 app.url，embedded 模式也有值），
 *    编排器据此走 HTTP MCP tools/call，而不是 ctx.tools.execute（后者需要 Agent scope，太重）。
 *
 * controlMode 词表不在本文件定义：单一真源是 foundation abi/control-mode.mjs（经
 * `@capyclaw/foundation/abi` 导出，tool-host/src 已依赖该包），本模块 import 后再转出，
 * 供构建闸与测试取用。2026-12-08 事故：桥模板自带第二份词表并把 app 名写成 controlMode，
 * canvas/ppt 54 条描述符整批被拒——词表只留一份，写错在构建期/挂载期就报。
 */
import { CONTROL_MODES } from '@capyclaw/foundation/abi'

export { CONTROL_MODES }

const KINDS = new Set(['read', 'write', 'control'])

/** 结尾 `/*` 前缀通配：`artifact:image/*` 命中 `artifact:image/png`。 */
function typeMatches(pattern, type) {
  if (!pattern || !type) return false
  if (pattern === type) return true
  if (pattern.endsWith('/*')) return type.startsWith(pattern.slice(0, -1))
  return false
}

function anyTypeMatches(patterns, type) {
  return (patterns || []).some((p) => typeMatches(p, type))
}

/** 双向通配匹配：声明侧或查询侧任一带 `/*` 通配都要能命中。
 *  旧实现只把声明当 pattern、查询当 type，查询侧通配（conductor 问「谁产出
 *  artifact:image/*」）永远不命中具体类型。 */
function typesOverlap(declPatterns, queryType) {
  return (declPatterns || []).some((p) => typeMatches(p, queryType) || typeMatches(queryType, p))
}

/** 深冻结：描述符的 produces/consumes/surface/provides 等嵌套结构也要不可变，
 *  否则注册后仍能被外部改写，注册表的「单一真源」失真。 */
function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return value
}

/** 最小结构兜底：name/suite/controlMode/kind 必须在场且合法。深度校验走注入的 validate。 */
function structuralCheck(descriptor) {
  const errors = []
  if (!descriptor || typeof descriptor !== 'object') return ['descriptor 必须是对象']
  if (!descriptor.name || typeof descriptor.name !== 'string') errors.push('缺少 name')
  if (!descriptor.suite || typeof descriptor.suite !== 'string') errors.push('缺少 suite')
  if (!descriptor.capability || typeof descriptor.capability !== 'string') errors.push('缺少 capability（能力语义）')
  if (!CONTROL_MODES.includes(descriptor.controlMode)) errors.push(`controlMode 必须是 ${CONTROL_MODES.join('|')}，收到 ${descriptor.controlMode}`)
  if (!KINDS.has(descriptor.kind)) errors.push(`kind 必须是 read|write|control，收到 ${descriptor.kind}`)
  return errors
}

/**
 * @param {{ validate?: (d:object)=>{ok:boolean,errors?:string[]} }} [options]
 *   validate 可选注入（suite-kit 的深度校验器）。缺省只做结构兜底。
 */
export function createDescriptorRegistry({ validate } = {}) {
  /** @type {Map<string, {descriptor:object, suite:string, baseUrl:string, registeredAt:number}>} */
  const entries = new Map()

  function register(descriptor, { suite, baseUrl = '', force = false } = {}) {
    const merged = { ...descriptor, suite: descriptor?.suite || suite }
    const errors = structuralCheck(merged)
    if (errors.length) {
      const err = new Error(`能力描述符不合法: ${errors.join('; ')}`)
      err.code = 'DESCRIPTOR_INVALID'
      throw err
    }
    if (typeof validate === 'function') {
      const verdict = validate(merged)
      if (verdict && verdict.ok === false) {
        const err = new Error(`能力描述符不合法: ${(verdict.errors || []).join('; ')}`)
        err.code = 'DESCRIPTOR_INVALID'
        throw err
      }
    }
    /* owner 校验：同名描述符已属另一套件时拒绝静默覆盖（防跨套件抢占）；
     * 同套件热重载刷新放行，确需跨套件替换须显式 force。 */
    const existing = entries.get(merged.name)
    if (existing && existing.suite !== merged.suite && !force) {
      const err = new Error(`能力描述符 ${merged.name} 已属套件 ${existing.suite}，套件 ${merged.suite} 不能覆盖（如确需替换请传 force）`)
      err.code = 'DESCRIPTOR_OWNER_CONFLICT'
      throw err
    }
    const entry = Object.freeze({
      descriptor: deepFreeze({ ...merged }),
      suite: merged.suite,
      baseUrl: String(baseUrl || ''),
      registeredAt: Date.now(),
    })
    // 同名幂等覆盖：套件热重载/重新激活时直接刷新，不产生重复。
    entries.set(merged.name, entry)
    return entry
  }

  function unregister(name) {
    return entries.delete(name)
  }

  /**
   * 按条件发现。produces/consumes 用类型词表匹配（含 `/*` 通配）。
   * @param {{ name?:string, suite?:string, controlMode?:string, kind?:string,
   *           produces?:string, consumes?:string }} [query]
   */
  function discover(query = {}) {
    const out = []
    for (const entry of entries.values()) {
      const d = entry.descriptor
      if (query.name && d.name !== query.name) continue
      if (query.suite && entry.suite !== query.suite) continue
      if (query.controlMode && d.controlMode !== query.controlMode) continue
      if (query.kind && d.kind !== query.kind) continue
      if (query.produces && !typesOverlap(d.produces, query.produces)) continue
      if (query.consumes && !typesOverlap(d.consumes, query.consumes)) continue
      out.push(entry)
    }
    return out
  }

  function catalog() {
    return [...entries.values()]
  }

  /**
   * 表面投影（互联标准 v0.3 §C.7 / 单一真源）：把描述符里的 surface 声明聚合成
   * 「工作台候选」，一扇挂载路径一行。portal-hud/空态选择器与编排器读的是**同一个**注册表，
   * 因此「注册了一个带 surface 的能力」必然自动上墙，不会出现能力加了表上没有。
   *
   * 只认 surface.embedPath（以 / 开头）；同路径去重（一个套件多个工具共享一扇窗）。
   * 返回行形状与 portal-hud 注册行兼容：{id,title,path,suite,lastAt:''}。
   */
  function listSurfaces() {
    const byPath = new Map()
    for (const entry of entries.values()) {
      const surface = entry.descriptor && entry.descriptor.surface
      const embedPath = surface && typeof surface.embedPath === 'string' ? surface.embedPath : ''
      if (!embedPath || !embedPath.startsWith('/')) continue
      if (surface.embeddable === false && surface.standalone === false) continue
      if (byPath.has(embedPath)) continue
      const suite = entry.suite
      byPath.set(embedPath, {
        id: `${suite}-workbench`,
        title: String(surface.title || '') || `${suite} 工作台`,
        path: embedPath.endsWith('/') ? embedPath : `${embedPath}/`,
        suite,
        lastAt: '',
      })
    }
    return [...byPath.values()]
  }

  return {
    register,
    unregister,
    discover,
    catalog,
    listSurfaces,
    get size() { return entries.size },
  }
}
