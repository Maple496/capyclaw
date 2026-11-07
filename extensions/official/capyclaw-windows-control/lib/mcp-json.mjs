/**
 * MCP JSON-RPC 的纯函数工具：解析 SSE、注入契约工具、拼本地响应。
 *
 * 上游 windows-mcp 用 FastMCP，可能以 `text/event-stream` 回包；
 * 代理层在这些边界上统一成 JSON，避免把 SSE 细节漏给调用方。
 */

export const CAPABILITY_TOOL_NAME = 'windows_capabilities'

export const CAPABILITY_TOOL = Object.freeze({
  name: CAPABILITY_TOOL_NAME,
  description: '读取 Windows 控制插件的契约版本、上游 windows-mcp 版本、当前工具清单与生效配置。',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({}),
    additionalProperties: false,
  }),
})

/** SSE（多段 data:）或普通 JSON 文本 → JS 值；空文本返回 null。 */
export function parseSseOrJson(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    return JSON.parse(trimmed)
  }
  const payloads = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  if (!payloads.length) return null
  const parsed = payloads.map((item) => JSON.parse(item))
  return parsed.length === 1 ? parsed[0] : parsed
}

/** 在 tools/list 响应里补一条 windows_capabilities；返回是否真的改写了。 */
export function augmentToolsList(message) {
  const tools = message?.result?.tools
  if (!Array.isArray(tools)) return false
  if (tools.some((tool) => tool?.name === CAPABILITY_TOOL_NAME)) return false
  tools.push({ ...CAPABILITY_TOOL, inputSchema: { ...CAPABILITY_TOOL.inputSchema, properties: {} } })
  return true
}

/** 从 tools/list 响应提取稳定工具清单；不是工具列表则返回 null。 */
export function toolNamesFrom(message) {
  const tools = message?.result?.tools
  if (!Array.isArray(tools)) return null
  return tools
    .filter((tool) => tool && typeof tool.name === 'string' && tool.name)
    .map((tool) => ({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
    }))
}

/** 是否是本代理本地应答的契约工具调用。 */
export function isCapabilityCall(message) {
  return message?.method === 'tools/call' && message?.params?.name === CAPABILITY_TOOL_NAME
}

/** 构造本地契约工具的 JSON-RPC 响应；通知（无 id）返回 null。 */
export function capabilityResult(message, payload) {
  if (message?.id === undefined || message?.id === null) return null
  return {
    jsonrpc: '2.0',
    id: message.id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    },
  }
}

/** JSON-RPC 错误响应。 */
export function rpcError(id, code, message, data) {
  const error = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: '2.0', id: id ?? null, error }
}
