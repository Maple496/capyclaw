/**
 * 能力描述符 controlMode 词表——**单一真源**（2026-12-08）。
 *
 * 背景：描述符注册表（@capyclaw/tool-host src/descriptors.mjs）、workbench@1 适配器
 * （foundation lib/adapters/workbench.mjs）、suite-kit 的契约校验器（capability.mjs）与桥模板
 * （tooling/build/bridge-build.mjs）过去各写一份词表；桥模板把 app 名当 controlMode 写进
 * 插件入口，canvas/ppt 共 54 条能力描述符在运行中的宿主上全部被拒
 * （"controlMode 必须是 interface|browser，收到 canvas"），而且只体现在 __host__ 与 warn 日志里。
 *
 * 词表只在这里定义一次：tool-host 注册表做结构校验、foundation 适配器校验 setup 返回值、
 * 构建闸（R9）与桥模板按同一份解析——谁写错都在构建期/挂载期报错，不再静默。
 *
 *   interface —— 文档/数据类工作台：工具操作内存中的文档模型或本机数据（ppt / canvas / mail / rsp / linux / demo）
 *   browser   —— 浏览器工作台：工具操控真实浏览器会话（描述符 auth 缺省 browser:session）
 *
 * 分层：本文件在 L0 foundation 的 abi/ 下，不 import 任何 @capyclaw 包；tool-host（L1）经
 * 包导出路径 `@capyclaw/foundation/abi` 取用（tool-host/src 已依赖 @capyclaw/foundation/service）。
 */

/** 合法 controlMode 全集（有序：错误信息按此顺序列出）。 */
export const CONTROL_MODES = Object.freeze(['interface', 'browser'])

/** 入口/setup 都未声明时的缺省值（文档类工作台）。 */
export const DEFAULT_CONTROL_MODE = 'interface'

export function isControlMode(value) {
  return CONTROL_MODES.includes(value)
}

/** 词表的一句话说明，各处错误信息保持同一口径。 */
export function controlModeHint() {
  return `只能是 ${CONTROL_MODES.join(' | ')}`
}

function show(value) {
  if (typeof value === 'string') return `'${value}'`
  if (typeof value === 'function') return 'function'
  if (value === null || value === undefined || typeof value !== 'object') return String(value)
  try { return JSON.stringify(value) } catch { return Object.prototype.toString.call(value) }
}

/**
 * 把任意值规范成合法 controlMode：缺省（undefined/null/''）→ fallback；非法 → 抛 TypeError
 * （code CONTROL_MODE_INVALID），message 带 label 方便定位到是哪一处声明写错。
 */
export function resolveControlMode(value, { fallback = DEFAULT_CONTROL_MODE, label = 'controlMode' } = {}) {
  if (value === undefined || value === null || value === '') return fallback
  if (!isControlMode(value)) {
    const error = new TypeError(`${label} 非法：${controlModeHint()}，收到 ${show(value)}`)
    error.code = 'CONTROL_MODE_INVALID'
    throw error
  }
  return value
}
