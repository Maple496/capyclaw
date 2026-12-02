/**
 * 构建期「断言式变换」工具。
 *
 * 背景：构建里的内容变换（改模板、strip 片段、生成 shim、拷贝内核资产）最容易
 * 出两类静默故障：
 *   1. 锚点没命中——变换根本没发生，产物看起来正常但语义缺失；
 *   2. 锚点命中多次——改多了，产物里混入不该有的东西。
 * 这两种在 CI 里都看不出来，只能等运行期或发布后被平台闸拦下。
 *
 * 这里把「命中数断言」做成原语：命中数不符合预期就抛错，错误信息里带标签，
 * 构建直接失败。参考 WORKS-3686 的 stripAiPlugin（每条规则命中数必须恰为 1）。
 */

/** 命中次数（字符串或正则；字符串按字面量全局统计）。 */
export function countHits(source, pattern) {
  const text = String(source)
  if (pattern instanceof RegExp) {
    const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'
    return [...text.matchAll(new RegExp(pattern.source, flags))].length
  }
  if (!pattern) return 0
  let count = 0
  let index = 0
  while (true) {
    const hit = text.indexOf(pattern, index)
    if (hit === -1) break
    count += 1
    index = hit + pattern.length
  }
  return count
}

/** 断言包含全部标记；缺失即抛错（可一次报全）。 */
export function assertContains(source, markers, label = '内容') {
  const text = String(source)
  const list = Array.isArray(markers) ? markers : [markers]
  const missing = list.filter((marker) => !text.includes(marker))
  if (missing.length) {
    throw new Error(`${label} 缺少关键标记：${missing.join(', ')}`)
  }
  return text
}

/** 断言不包含任何标记；命中即抛错。 */
export function assertNotContains(source, markers, label = '内容') {
  const text = String(source)
  const list = Array.isArray(markers) ? markers : [markers]
  const hits = list.filter((marker) => text.includes(marker))
  if (hits.length) {
    throw new Error(`${label} 出现禁止标记：${hits.join(', ')}`)
  }
  return text
}

/**
 * 精确替换：命中数必须等于 expected（默认 1），否则抛错。
 * replacement 可以是字符串或 (match) => string。
 */
export function replaceExactly(source, pattern, replacement, { expected = 1, label = '变换' } = {}) {
  const text = String(source)
  const hits = countHits(text, pattern)
  if (hits !== expected) {
    throw new Error(`${label}：预期命中 ${expected} 处，实际 ${hits} 处（${String(pattern).slice(0, 60)}）`)
  }
  if (pattern instanceof RegExp) {
    const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'
    return text.replace(new RegExp(pattern.source, flags), replacement)
  }
  return text.split(pattern).join(typeof replacement === 'function' ? replacement(pattern) : replacement)
}

/** 断言对象包含必填字段（非空字符串/数字/数组），缺失即抛错。 */
export function assertFields(object, fields, label = '配置') {
  if (!object || typeof object !== 'object') throw new Error(`${label} 不是对象`)
  const missing = fields.filter((field) => {
    const value = object[field]
    if (value === undefined || value === null) return true
    if (typeof value === 'string' && !value.trim()) return true
    return false
  })
  if (missing.length) throw new Error(`${label} 缺少字段：${missing.join(', ')}`)
  return object
}

/**
 * 生成结果自检：不得出现 'undefined' / '[object Object]' 插值残留，
 * 且必须含 required 标记。
 */
export function assertRendered(source, { required = [], forbidden = ['undefined', '[object Object]'], label = '生成结果' } = {}) {
  const text = assertContains(source, required, label)
  assertNotContains(text, forbidden, label)
  return text
}

/** 顺序执行一组 {label, run(text) => text} 变换，任一步抛错即中止。 */
export function applyTransform(source, steps = []) {
  let text = String(source)
  for (const step of steps) {
    if (!step || typeof step.run !== 'function') throw new Error('变换步骤必须是 {label, run}')
    try {
      text = step.run(text)
    } catch (error) {
      throw new Error(`[${step.label || '未命名变换'}] ${error.message}`)
    }
  }
  return text
}
