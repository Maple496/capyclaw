/**
 * 工作台 MCP 端点装配的唯一实现。
 *
 * 事故形状（2026-12-02 收敛前）：mail / rsp / unkernel 三个直连套件各自手写
 *   createMcpHandler({ tools: registry.TOOLS, callTool: 归一化(registry.TOOL_IMPL[name]) })
 * —— 归一化逻辑逐字重复三份，且是 `@capyclaw/tool-host` 明确标注的「旧 relay 形态」；
 * registry 形态（`{ registry }`）走活引用，工具动态增删无需重建 handler。
 *
 * 现在统一为：业务只提供 registry + 说明文案，装配归这里（单一真源）。
 * 不把 handler 创建直接下放给套件，是为了让「MCP 端点怎么装」只有一处：
 *   - registry 形态（活引用）是唯一允许的接法；
 *   - serverInfo 缺省从 name/version 派生；
 *   - instructions 支持「结构体 → toolHost.buildInstructions」或已构建字符串。
 */
function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function assertToolHost(toolHost) {
  if (!toolHost || typeof toolHost.createMcpHandler !== 'function') {
    throw new TypeError('createWorkbenchMcp: 需要 toolHost.createMcpHandler（由宿主注入）')
  }
}

function assertRegistry(registry) {
  if (!isPlainObject(registry) || !Array.isArray(registry.TOOLS) || !isPlainObject(registry.TOOL_IMPL)) {
    throw new TypeError('createWorkbenchMcp: 需要 tool-host 的 registry（{ TOOLS, TOOL_IMPL, CAPABILITIES }）')
  }
}

/**
 * 构建说明文案：结构体交给 toolHost.buildInstructions（能力表自动填 registry.CAPABILITIES），
 * 字符串原样透传（桥套件的 instructions 由各自业务模块生成）。
 */
function resolveInstructions(toolHost, registry, instructions) {
  if (instructions === undefined || instructions === null) return undefined
  if (typeof instructions === 'string') return instructions
  if (!isPlainObject(instructions)) {
    throw new TypeError('createWorkbenchMcp: instructions 必须是字符串或 { title, intro, rules, ... } 结构')
  }
  if (typeof toolHost.buildInstructions !== 'function') {
    throw new TypeError('createWorkbenchMcp: 宿主未提供 toolHost.buildInstructions，无法生成结构体说明')
  }
  const { capabilities, ...rest } = instructions
  return toolHost.buildInstructions({
    ...rest,
    capabilities: capabilities || registry.CAPABILITIES || [],
  })
}

/**
 * 创建工作台 MCP handler。
 * @param {{toolHost:object, registry:object, name?:string, version?:string,
 *          serverInfo?:object, instructions?:string|object}} options
 * @returns {(req:import('node:http').IncomingMessage, res:import('node:http').ServerResponse)=>Promise<void>}
 */
export function createWorkbenchMcp({ toolHost, registry, name = '', version = '0.0.0', serverInfo, instructions } = {}) {
  assertToolHost(toolHost)
  assertRegistry(registry)
  const resolvedServerInfo = serverInfo || { name, version }
  if (!resolvedServerInfo || typeof resolvedServerInfo.name !== 'string' || !resolvedServerInfo.name) {
    throw new TypeError('createWorkbenchMcp: serverInfo.name 必填（或传 name）')
  }
  return toolHost.createMcpHandler({
    /* registry 形态：tools/list 与 callTool 都走 registry 的活引用，
     * 不再复制 { tools, callTool } 旧形态。 */
    registry,
    serverInfo: resolvedServerInfo,
    instructions: resolveInstructions(toolHost, registry, instructions),
  })
}

/**
 * 把 MCP handler 挂到工作台 app 的固定路径上（默认 POST /mcp）。
 * guard 由各套件提供（错误码 → HTTP 状态/提示是业务语义，不进框架）。
 */
export function attachMcpRoute(app, handler, { path = '/mcp', guard = null } = {}) {
  if (!app || typeof app.post !== 'function') throw new TypeError('attachMcpRoute: 需要工作台 app.post')
  if (typeof handler !== 'function') throw new TypeError('attachMcpRoute: 需要 MCP handler')
  const route = async (req, res) => { await handler(req, res) }
  app.post(path, typeof guard === 'function' ? guard(route) : route)
  return handler
}
