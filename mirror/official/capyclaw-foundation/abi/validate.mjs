/**
 * 描述符校验：把「kind 之外的全部字段」交给对应接口的 schema。
 *
 * 单独成模块，是因为 spec（构建期）与 loader（加载期）必须用同一套判定；
 * 只要两处各写一遍，迟早会出现「构建能过、加载失败」或反过来。
 */
import { getInterfaceKind } from './kinds.mjs'
import { validateSchema } from './schema.mjs'

/**
 * @param {object} impl 描述符（含 kind）
 * @returns {{ definition: object|null, errors: string[] }}
 */
export function validateInterface(impl) {
  const definition = getInterfaceKind(impl?.kind)
  if (!definition) {
    return { definition: null, errors: [`未知接口种类 ${impl?.kind}`] }
  }
  const body = { ...impl }
  delete body.kind
  const errors = validateSchema(body, definition.schema)
  definition.extra?.(body, errors)
  return { definition, errors }
}
