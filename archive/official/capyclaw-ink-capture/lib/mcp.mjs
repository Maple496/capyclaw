/**
 * 最小 MCP Streamable HTTP 处理器（initialize / ping / tools/list / tools/call）。
 *
 * 协议壳与 @capyclaw/plugin-kit `service/mcp-http` 保持一致：DSH 的
 * @deepseek-ai/dsh-mcp-client 以 streamable-http 连接同一套语义。
 * 这里内联一份，避免插件安装时再解析 npm 依赖。
 */
import { readBody, send } from "./http.mjs"

const DEFAULT_PROTOCOL = "2024-11-05"

function rpcError(id, code, message, data) {
  const error = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: "2.0", id: id ?? null, error }
}

function reply(id, result) {
  return { jsonrpc: "2.0", id, result }
}

/** 只校验工具 inputSchema 里的 required / 基础类型，够本插件使用。 */
function validateArgs(tool, args) {
  const schema = (tool && tool.inputSchema) || {}
  const errors = []
  if (schema.type && schema.type !== "object") errors.push("inputSchema 必须是 object")
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (!(key in args)) errors.push("缺少参数 " + key)
    }
  }
  if (schema.properties && typeof schema.properties === "object") {
    for (const [key, rule] of Object.entries(schema.properties)) {
      if (!(key in args) || !rule || typeof rule !== "object") continue
      const value = args[key]
      if (rule.type === "string" && typeof value !== "string") errors.push(key + " 必须是字符串")
      if (rule.type === "number" && typeof value !== "number") errors.push(key + " 必须是数字")
      if (rule.type === "boolean" && typeof value !== "boolean") errors.push(key + " 必须是布尔值")
      if (Array.isArray(rule.enum) && !rule.enum.includes(value)) errors.push(key + " 不在允许范围内")
    }
  }
  return errors
}

export function createMcpHandler({
  tools = [],
  callTool,
  serverInfo,
  instructions,
  maxBodyBytes = 10 * 1024 * 1024,
  maxBatch = 100,
} = {}) {
  if (!Array.isArray(tools)) throw new Error("createMcpHandler: tools 必须是数组")
  if (typeof callTool !== "function") throw new Error("createMcpHandler: callTool 必须是函数")

  const toolMap = new Map(tools.map((tool) => [tool.name, tool]))

  async function handleOne(message, req) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return rpcError(null, -32600, "Invalid Request")
    }
    const { id, method, params } = message
    const isNotification = id === undefined || id === null
    if (typeof method !== "string" || !method) {
      return isNotification ? null : rpcError(id, -32600, "Invalid Request")
    }

    if (method === "initialize") {
      const result = {
        protocolVersion: String((params && params.protocolVersion) || DEFAULT_PROTOCOL),
        capabilities: { tools: { listChanged: false } },
        serverInfo: serverInfo || { name: "dsh-plugin", version: "0.0.0" },
      }
      if (typeof instructions === "string" && instructions) result.instructions = instructions
      return isNotification ? null : reply(id, result)
    }
    if (method === "notifications/initialized" || method === "initialized") return null
    if (method === "notifications/cancelled" || method === "notifications/cancel") return null
    if (method === "ping") return isNotification ? null : reply(id, {})

    if (method === "tools/list") {
      return isNotification ? null : reply(id, { tools })
    }

    if (method === "tools/call") {
      const name = params && params.name
      const args = params && params.arguments && typeof params.arguments === "object" ? params.arguments : {}
      const tool = toolMap.get(name)
      if (!tool) {
        if (isNotification) return null
        return reply(id, {
          content: [{ type: "text", text: "未知工具: " + String(name) }],
          isError: true,
        })
      }
      const errors = validateArgs(tool, args)
      if (errors.length) {
        if (isNotification) return null
        return reply(id, {
          content: [{ type: "text", text: "参数不合法：" + errors.join("；") }],
          isError: true,
        })
      }
      try {
        const out = await callTool(name, args, { req })
        if (out && Array.isArray(out.content)) return reply(id, out)
        return reply(id, { content: [{ type: "text", text: (out && out.text) || "ok" }] })
      } catch (error) {
        if (isNotification) return null
        return reply(id, {
          content: [{ type: "text", text: "工具失败：" + String((error && error.message) || error) }],
          isError: true,
        })
      }
    }

    return isNotification ? null : rpcError(id, -32601, "Method not found: " + method)
  }

  return async function handle(req, res) {
    res.on("error", () => {})
    if (req.method !== "POST") {
      if (res.destroyed) return
      res.writeHead(405, { allow: "POST", "content-type": "text/plain; charset=utf-8" })
      return res.end("MCP endpoint: POST only")
    }

    let message
    try {
      message = await readBody(req, maxBodyBytes)
    } catch (error) {
      if (error && error.code === "BODY_TOO_LARGE") {
        return send(req, res, 413, rpcError(null, -32600, "Request body too large"))
      }
      return send(req, res, 400, rpcError(null, -32700, "Parse error"))
    }

    if (!message || typeof message !== "object") {
      return send(req, res, 400, rpcError(null, -32600, "Invalid Request"))
    }

    const batch = Array.isArray(message)
    if (batch && message.length === 0) return send(req, res, 400, rpcError(null, -32600, "Invalid Request"))
    if (batch && message.length > maxBatch) {
      return send(req, res, 400, rpcError(null, -32600, "Batch too large (max " + maxBatch + ")"))
    }

    const messages = batch ? message : [message]
    const replies = []
    for (const item of messages) {
      const result = await handleOne(item, req)
      if (result !== null) replies.push(result)
    }
    if (!replies.length) {
      if (res.destroyed) return
      res.writeHead(202, { "content-length": 0 })
      return res.end()
    }
    return send(req, res, 200, batch ? replies : replies[0])
  }
}
