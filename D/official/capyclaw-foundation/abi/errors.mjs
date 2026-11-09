/**
 * ABI 错误模型：稳定的错误码 + 结构化 detail。
 *
 * 约定：
 * - 应用插件按 code 分支，不解析 message 文案；
 * - message 面向人，detail 面向程序；
 * - 所有加载期失败都必须是 AbiError，不允许裸 Error 穿透。
 */

/** 稳定错误码。新增只能追加，不得改语义。 */
export const ERROR_CODES = Object.freeze({
  /** 插件入口形状不对：缺 name / 没有 implements / 导出了 apply 等。 */
  E_PLUGIN_SHAPE: 'E_PLUGIN_SHAPE',
  /** 插件声明的 ABI 主版本与内核不兼容。 */
  E_ABI_MISMATCH: 'E_ABI_MISMATCH',
  /** 描述符的 kind 不在内核认识的接口表里。 */
  E_KIND_UNKNOWN: 'E_KIND_UNKNOWN',
  /** 描述符字段不满足接口 schema。 */
  E_SCHEMA: 'E_SCHEMA',
  /** 内核没有提供该能力（通常是 os.* 子系统缺失）。 */
  E_CAP_MISSING: 'E_CAP_MISSING',
  /** 唯一性接口被第二个插件实现（例如同 id 的 runtime-driver）。 */
  E_DUP_INTERFACE: 'E_DUP_INTERFACE',
  /** 同名插件被重复挂载。 */
  E_DUP_PLUGIN: 'E_DUP_PLUGIN',
  /** 内核没有为这个 kind 注册适配器（接口定义存在但实现未就绪）。 */
  E_KIND_UNAVAILABLE: 'E_KIND_UNAVAILABLE',
  /** 适配器在编译期抛错。 */
  E_ADAPTER_THREW: 'E_ADAPTER_THREW',
  /** 插件入口没有拿到 baseUrl，相对路径无法解析。 */
  E_BASE_URL_MISSING: 'E_BASE_URL_MISSING',
  /** 运行时没有 ctx.os：foundation 未安装或未启用。 */
  E_KERNEL_MISSING: 'E_KERNEL_MISSING',
  E_KERNEL_CLOSED: 'E_KERNEL_CLOSED',
  E_NOT_READY: 'E_NOT_READY',
  E_CAP_RESERVED: 'E_CAP_RESERVED',
  E_CAP_CONFLICT: 'E_CAP_CONFLICT',
})

export class AbiError extends Error {
  /**
   * @param {string} code ERROR_CODES 中的一项
   * @param {string} message 面向人的说明
   * @param {Record<string, unknown>} [detail] 面向程序的结构化信息
   */
  constructor(code, message, detail = {}) {
    super(`[${code}] ${message}`)
    this.name = 'AbiError'
    this.code = code
    this.detail = detail
    if (detail.cause instanceof Error) this.cause = detail.cause
  }
}

export function isAbiError(error) {
  return error instanceof AbiError
}

/** 把任意异常归一成 AbiError（已归一的原样返回）。 */
export function toAbiError(error, code = ERROR_CODES.E_ADAPTER_THREW, detail = {}) {
  if (error instanceof AbiError) return error
  return new AbiError(code, error?.message || String(error), { ...detail, cause: error })
}
