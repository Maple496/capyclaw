/**
 * 极简 schema 校验器：只覆盖 ABI 描述符需要的子集，不引入依赖。
 *
 * 支持的约束：type（含类型数组）/ required / properties / additionalProperties /
 * items / minItems / enum / pattern / min / max / minLength / maxLength。
 *
 * 刻意不做的事：$ref、oneOf/anyOf、format、默认值填充。描述符是代码不是配置文件，
 * 需要更强表达力时写 `extra()` 校验，而不是把 schema 语言做大。
 */

const TYPE_CHECKS = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  function: (v) => typeof v === 'function',
}

function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * @param {unknown} value
 * @param {object} schema
 * @param {string} [path] 出错时的字段路径根
 * @returns {string[]} 错误列表；空数组表示通过
 */
export function validateSchema(value, schema, path = '$') {
  const errors = []
  visit(value, schema, path, errors)
  return errors
}

function visit(value, schema, path, errors) {
  if (!schema) return

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const known = types.filter((type) => TYPE_CHECKS[type])
    if (known.length !== types.length) {
      errors.push(`${path} 的 schema 声明了未知类型 ${types.join('|')}`)
      return
    }
    if (!types.some((type) => TYPE_CHECKS[type](value))) {
      errors.push(`${path} 应为 ${types.join('|')}，实际 ${describe(value)}`)
      return
    }
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path} 长度不得小于 ${schema.minLength}`)
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path} 长度不得大于 ${schema.maxLength}`)
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path} 不匹配 ${schema.pattern}`)
    }
    if (schema.enum && !schema.enum.includes(value)) {
      errors.push(`${path} 必须是 ${schema.enum.join(' | ')} 之一`)
    }
  }

  if (typeof value === 'number') {
    if (schema.min !== undefined && value < schema.min) errors.push(`${path} 不得小于 ${schema.min}`)
    if (schema.max !== undefined && value > schema.max) errors.push(`${path} 不得大于 ${schema.max}`)
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path} 至少需要 ${schema.minItems} 项`)
    }
    if (schema.items) {
      value.forEach((item, index) => visit(item, schema.items, `${path}[${index}]`, errors))
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties || {}
    for (const key of schema.required || []) {
      if (value[key] === undefined) errors.push(`${path}.${key} 必填`)
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) errors.push(`${path}.${key} 未知字段`)
      }
    }
    for (const [key, sub] of Object.entries(props)) {
      if (value[key] !== undefined) visit(value[key], sub, `${path}.${key}`, errors)
    }
  }
}
