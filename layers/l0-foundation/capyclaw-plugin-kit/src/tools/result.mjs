/**
 * 工具结果归一化 —— MCP 面与 DSH 原生面共用，保证「两面给 LLM 的内容一致」。
 *
 * 背景（B 轴 P0）：工具 handler 的返回值形态不一（{content}、{text}、纯字符串、
 * 普通对象、undefined）。旧代码用 `out?.text || 'ok'` 兜底，把纯字符串/普通对象/
 * 空 text 一律丢成无信息占位符 'ok'，LLM 误判工具「啥也没做/成功」。这里统一归一为
 * MCP content 块，**保留空串、不伪造 'ok'**：
 *   - {content:[...]}        → 原样（透传 isError）
 *   - {text:'...'}           → 单个 text 块（空串也保留；透传 isError）
 *   - '字符串'               → 单个 text 块
 *   - undefined / null       → 空 text 块（诚实表示「无输出」，而非 'ok'）
 *   - 其它对象/值            → JSON 序列化为 text 块
 *
 * 返回恒为 {content:[...]}（object），因此 DSH 原生面 output.schema 用 object 恒满足。
 */

/** 单个 text 块的默认上限：防 base64/大输出撑爆 LLM 上下文。image 块不受影响。 */
export const DEFAULT_MAX_TEXT_BYTES = 256 * 1024

function capText(text, max) {
  if (!max || max <= 0 || typeof text !== 'string' || text.length <= max) return text
  return `${text.slice(0, max)}\n…[truncated: original ${text.length} chars, limit ${max}]`
}

function capContent(content, max) {
  return content.map((block) => (
    block && block.type === 'text' && typeof block.text === 'string'
      ? { ...block, text: capText(block.text, max) }
      : block
  ))
}

/** 把任意工具返回值归一为 MCP content 形态（并对超限 text 块截断+提示）。 */
export function normalizeToolResult(out, { maxTextBytes = DEFAULT_MAX_TEXT_BYTES } = {}) {
  const isError = out && typeof out.isError === 'boolean' ? { isError: out.isError } : {}
  let content
  if (out && Array.isArray(out.content)) {
    content = out.content
  } else if (out && typeof out.text === 'string') {
    content = [{ type: 'text', text: out.text }]
  } else if (typeof out === 'string') {
    content = [{ type: 'text', text: out }]
  } else if (out === undefined || out === null) {
    content = [{ type: 'text', text: '' }]
  } else {
    let text
    try { text = JSON.stringify(out) } catch { text = String(out) }
    content = [{ type: 'text', text: text ?? String(out) }]
  }
  return { content: capContent(content, maxTextBytes), ...isError }
}

/** 从归一化结果提取纯文本（用于把失败内容拼成 Error.message）。 */
export function resultText(normalized) {
  if (!normalized || !Array.isArray(normalized.content)) return ''
  return normalized.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n')
}