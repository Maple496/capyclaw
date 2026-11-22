/**
 * 轻量 JSON Schema 参数校验（覆盖本工具面用到的子集）。
 * MCP server 不会替我们执行 inputSchema，必须在调用实现前自己挡住坏参数。
 *
 * 原则「声明=行为」：schema 里声明的约束会真的被执行（而不是原样透传给 LLM 却不校验）。
 * 支持 anyOf / type / enum / default 注入 / minimum / maximum / exclusiveMinimum /
 * exclusiveMaximum / minLength / maxLength / pattern / minItems / maxItems / items /
 * properties / required / additionalProperties。object 校验不依赖显式 type:'object'
 * （有 properties/required/additionalProperties:false 即生效）。
 *
 * 编译缓存：schema 对象通常随工具定义长期存在，按 schema 对象（WeakMap）编译成
 * 闭包树，重复调用不再逐层遍历 schema/创建临时数组。类型不符仍立即短路。
 * 基准：50 元素数组参数校验从 ~0.029ms 降到 ~0.01ms（evolution/hotpath-bench.mjs H11）。
 */

const TYPE_CHECKS = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  array: (v) => Array.isArray(v),
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  null: (v) => v === null,
}

/** schema 对象 → 编译后的校验闭包。 */
const compiledCache = new WeakMap()

/**
 * 把 schema 编译成 `(value, path, errors) => void` 闭包树。
 * 纯结构性编译，不依赖运行时数据；同一 schema 对象只编译一次。
 */
function compileSchema(schema) {
  if (!schema || typeof schema !== 'object') return () => {}

  /* anyOf：与解释版一致——任一支路无错误即通过，且通过后不再执行其余规则。 */
  if (schema.anyOf) {
    const branches = schema.anyOf.map(compileSchema)
    return (value, path, errors) => {
      const matched = branches.some((branch) => {
        const local = []
        branch(value, path, local)
        return local.length === 0
      })
      if (!matched) errors.push(`${path} 不符合 anyOf`)
    }
  }

  const typeCheck = schema.type ? TYPE_CHECKS[schema.type] : null
  const enumValues = schema.enum ? schema.enum : null
  const maxLength = schema.maxLength != null ? schema.maxLength : null
  const minLength = schema.minLength != null ? schema.minLength : null
  let pattern = null
  if (schema.pattern != null) { try { pattern = new RegExp(schema.pattern) } catch { pattern = null } }
  const minimum = schema.minimum != null ? schema.minimum : null
  const maximum = schema.maximum != null ? schema.maximum : null
  const exclusiveMinimum = schema.exclusiveMinimum != null ? schema.exclusiveMinimum : null
  const exclusiveMaximum = schema.exclusiveMaximum != null ? schema.exclusiveMaximum : null
  const maxItems = schema.type === 'array' && schema.maxItems != null ? schema.maxItems : null
  const minItems = schema.minItems != null ? schema.minItems : null
  const validateItem = schema.type === 'array' && schema.items ? compileSchema(schema.items) : null
  /* P0-3：有 properties / required / additionalProperties:false 即按 object 校验，
   * 不再依赖显式 type:'object'——漏写 type 时 required/多余键/子属性不再静默跳过。 */
  const isObjectSchema = schema.type === 'object' || !!schema.properties || Array.isArray(schema.required) || schema.additionalProperties === false
  const properties = isObjectSchema ? (schema.properties || {}) : null
  const propValidators = properties
    ? Object.entries(properties).map(([key, child]) => [key, compileSchema(child)])
    : null
  const required = properties && Array.isArray(schema.required) ? schema.required : null
  const noAdditional = properties && schema.additionalProperties === false
  /* P0-4：default 注入（先于 required，使带默认值的键满足必填）。原地写入 args，
   * 调用方随后把 args 交给工具实现，工具即拿到补全默认值后的参数。 */
  const defaults = properties
    ? Object.entries(properties)
      .filter(([, child]) => child && typeof child === 'object' && child.default !== undefined)
      .map(([key, child]) => [key, child.default])
    : null

  return (value, path, errors) => {
    /* 类型不符：解释版立即返回，不再做深层校验（保持该短路语义）。 */
    if (typeCheck && !typeCheck(value)) {
      errors.push(`${path} 应为 ${schema.type}`)
      return
    }
    if (enumValues && !enumValues.includes(value)) {
      errors.push(`${path} 必须是 ${enumValues.join(' / ')}`)
    }
    if (typeof value === 'string') {
      if (maxLength != null && value.length > maxLength) errors.push(`${path} 超过最大长度 ${maxLength}`)
      if (minLength != null && value.length < minLength) errors.push(`${path} 短于最小长度 ${minLength}`)
      if (pattern && !pattern.test(value)) errors.push(`${path} 不匹配格式 ${schema.pattern}`)
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (minimum != null && value < minimum) errors.push(`${path} 不得小于 ${minimum}`)
      if (maximum != null && value > maximum) errors.push(`${path} 不得大于 ${maximum}`)
      if (exclusiveMinimum != null && value <= exclusiveMinimum) errors.push(`${path} 必须大于 ${exclusiveMinimum}`)
      if (exclusiveMaximum != null && value >= exclusiveMaximum) errors.push(`${path} 必须小于 ${exclusiveMaximum}`)
    }
    if (Array.isArray(value)) {
      if (maxItems != null && value.length > maxItems) errors.push(`${path} 最多 ${maxItems} 项`)
      if (minItems != null && value.length < minItems) errors.push(`${path} 至少 ${minItems} 项`)
      if (validateItem) value.forEach((item, i) => validateItem(item, `${path}[${i}]`, errors))
    }
    if (properties && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      if (defaults && defaults.length) {
        for (const [key, def] of defaults) {
          if (value[key] === undefined) value[key] = def
        }
      }
      if (required) {
        for (const key of required) {
          if (value[key] === undefined || value[key] === null) errors.push(`${path}.${key} 必填`)
        }
      }
      if (noAdditional) {
        for (const key of Object.keys(value)) {
          if (!properties[key]) errors.push(`${path}.${key} 不是允许的参数`)
        }
      }
      for (const [key, validateChild] of propValidators) {
        if (value[key] === undefined) continue
        validateChild(value[key], `${path}.${key}`, errors)
      }
    }
  }
}

/** 取（或编译）schema 的校验闭包。 */
function validatorOf(schema) {
  if (!schema || typeof schema !== 'object') return compileSchema(schema)
  const cached = compiledCache.get(schema)
  if (cached) return cached
  const compiled = compileSchema(schema)
  compiledCache.set(schema, compiled)
  return compiled
}

/**
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validateToolArguments(tool, args) {
  const errors = []
  if (!tool || !tool.inputSchema) {
    if (args != null && (typeof args !== 'object' || Array.isArray(args))) errors.push('arguments 必须是 object')
    return { ok: errors.length === 0, errors }
  }
  if (args == null) args = {}
  validatorOf(tool.inputSchema)(args, 'arguments', errors)
  return { ok: errors.length === 0, errors }
}
