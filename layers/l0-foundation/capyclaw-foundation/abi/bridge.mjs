/**
 * 桥（editor bridge）与文档模型的标准声明。
 *
 * 这一层只放「协议常量 + 声明校验」，不放运行时：
 *   - 常量：协议版本、模型版本、能力名（suite 清单与 healthz 都用它）
 *   - declareBridge()：把工作台的声明冻结成标准形状
 *   - assertBridgeRuntime()：启动/巡检时把「声明」与「运行时实际上报」对齐
 *
 * 运行时（relay / 队列 / 租约）仍在 @capyclaw/document-workbench + service-host，
 * 不进 ABI 层：foundation 是所有插件的地基，不该背 HTTP/store 依赖。
 *
 * 能力名（与 suite 清单的 requires/provides.capabilities 对应）：
 *   editor.bridge  —— 插件提供一个编辑器权威桥（/healthz + /status + /watch + /ack）
 *   doc.model      —— 插件提供文档模型（稳定 ID / 清单 / 定位 / 编辑计划 / 校验）
 */

import { AbiError, ERROR_CODES } from './errors.mjs'

/** 桥协议版本：端点集合与状态机语义的主版本。不兼容变更才升 major。 */
export const BRIDGE_PROTOCOL_VERSION = '1.0.0'

/** 文档模型版本：清单字段、定位器语义、编辑 op 的主版本。 */
export const DOC_MODEL_VERSION = '1.0.0'

export const BRIDGE_CAPABILITY = 'editor.bridge'
export const DOC_MODEL_CAPABILITY = 'doc.model'

/** healthz 里桥声明的字段名（避免与既有的 bridge: '<name>' 字符串冲突）。 */
export const BRIDGE_INFO_FIELD = 'bridgeInfo'

const ID_RE = /^[a-z0-9][a-z0-9-]*$/
const VERSION_RE = /^\d+\.\d+\.\d+$/

/**
 * 校验并冻结一份桥声明。
 * @param {{ id: string, protocol?: string, model?: string|null, editor?: 'required'|'optional' }} input
 */
export function declareBridge(input = {}) {
  const { id, protocol = BRIDGE_PROTOCOL_VERSION, model = null, editor = 'required' } = input
  const errors = []
  if (typeof id !== 'string' || !ID_RE.test(id)) errors.push(`id 必须是 kebab-case：${id}`)
  if (!VERSION_RE.test(protocol)) errors.push(`protocol 版本非法：${protocol}`)
  if (model !== null && !VERSION_RE.test(model)) errors.push(`model 版本非法：${model}`)
  if (editor !== 'required' && editor !== 'optional') errors.push(`editor 只能是 required/optional：${editor}`)
  if (errors.length) throw new AbiError(ERROR_CODES.E_SCHEMA, `桥声明非法：${errors.join('；')}`, { errors })
  return Object.freeze({ id, protocol, model, editor })
}

/** 桥声明 → suite 清单里的 provides.capabilities。 */
export function bridgeCapabilities(declaration) {
  const decl = declaration && declaration.protocol ? declaration : declareBridge(declaration)
  return Object.freeze({
    [BRIDGE_CAPABILITY]: decl.protocol,
    ...(decl.model ? { [DOC_MODEL_CAPABILITY]: decl.model } : {}),
  })
}

/** 桥声明 → suite 清单里工具面对运行时的 requires.capabilities（skill 包用）。 */
export function bridgeConsumerRequirements(ns, { needsModel = false } = {}) {
  const out = { [`${ns}.runtime`]: `^${BRIDGE_PROTOCOL_VERSION}` }
  if (needsModel) out[DOC_MODEL_CAPABILITY] = `^${DOC_MODEL_VERSION}`
  return Object.freeze(out)
}

/**
 * 声明与运行时对账：启动或巡检时调用。
 *
 * @param {object} declaration declareBridge 的结果（来自插件代码/清单）
 * @param {object} runtime      healthz 里的 bridgeInfo（实际运行值）
 * @returns {{ ok: boolean, issues: string[] }}
 */
export function assertBridgeRuntime(declaration, runtime) {
  const issues = []
  const decl = declaration && declaration.id ? declaration : declareBridge(declaration || {})
  if (!runtime || typeof runtime !== 'object') {
    return { ok: false, issues: [`运行时没有上报 ${BRIDGE_INFO_FIELD}`] }
  }
  if (runtime.id !== decl.id) issues.push(`id 不一致：声明 ${decl.id} / 运行 ${runtime.id}`)
  if (runtime.protocol !== decl.protocol) {
    issues.push(`协议版本不一致：声明 ${decl.protocol} / 运行 ${runtime.protocol}`)
  }
  const declaredModel = decl.model || null
  const runtimeModel = runtime.model || null
  if (declaredModel !== runtimeModel) {
    issues.push(`模型版本不一致：声明 ${declaredModel || '无'} / 运行 ${runtimeModel || '无'}`)
  }
  return { ok: issues.length === 0, issues }
}
