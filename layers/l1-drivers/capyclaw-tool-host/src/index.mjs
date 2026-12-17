/**
 * @capyclaw/tool-host —— 工具面标准件。
 *
 * 把“能力声明 → 注册表 → 工具 schema/实现 → 契约报告 → MCP 协议壳”收成一套：
 *   defineTool / defineCapability / createRegistry / createMcpHandler /
 *   createCapabilityReport / buildInstructions
 *
 * 功能插件只写业务能力，不再复制 kernel/registry/dispatch/validate/contract。
 */
import { createMcpHandler as createKitMcpHandler } from '@capyclaw/plugin-kit/service/mcp-http'
import { validateToolArguments } from '@capyclaw/plugin-kit/tools/validate'
import { normalizeToolResult, resultText } from '@capyclaw/plugin-kit/tools/result'
import { createServiceApi } from '@capyclaw/plugin-kit/service/api'
import { createDescriptorRegistry } from './descriptors.mjs'
import { createModeGate } from './mode-gate.mjs'
import { runWithCallerSession, currentCallerSession } from './caller-session.mjs'
import { admitToolResultImages, resolveAttachments } from './admit-images.mjs'

export { admitToolResultImages, resolveAttachments } from './admit-images.mjs'
export { createDescriptorRegistry, CONTROL_MODES } from './descriptors.mjs'
export { createModeGate } from './mode-gate.mjs'
export { runWithCallerSession, currentCallerSession } from './caller-session.mjs'

const KINDS = new Set(['read', 'write', 'control'])

/* 缺路由卡的领域只警告一次（进程级）：套件可能多次注册工具面，重复刷屏没有信息量。 */
const missingRoutingWarned = new Set()

export function defineTool({
  name,
  description = '',
  inputSchema = { type: 'object', properties: {}, additionalProperties: false },
  kind = 'write',
  since = '1.0.0',
  domain = '',
  handler,
} = {}) {
  if (!name || typeof name !== 'string') throw new Error('defineTool 需要 name')
  if (typeof handler !== 'function') throw new Error(`工具 ${name} 需要 handler`)
  if (!KINDS.has(kind)) throw new Error(`工具 ${name} 的 kind 非法: ${kind}`)
  return Object.freeze({ name, description, inputSchema, kind, since, domain: String(domain || ''), handler })
}

export function defineCapability({
  id,
  title,
  description = '',
  tags = [],
  requires = [],
  dependsOn = [],
  provides = {},
  features = [],
  domain = '',
  tools = [],
} = {}) {
  if (!id || typeof id !== 'string') throw new Error('defineCapability 需要 id')
  if (!Array.isArray(tools) || !tools.length) throw new Error(`能力 ${id} 至少需要一个工具`)
  return Object.freeze({
    id,
    title: title || id,
    description,
    tags: Object.freeze([...tags]),
    requires: Object.freeze([...requires]),
    dependsOn: Object.freeze([...dependsOn]),
    provides: Object.freeze({ ...provides }),
    features: Object.freeze([...features]),
    domain: String(domain || ''),
    tools: Object.freeze([...tools]),
  })
}

function validateCapabilities(capabilities) {
  const ids = new Set()
  const toolNames = new Set()
  for (const cap of capabilities) {
    if (ids.has(cap.id)) throw new Error(`重复的 capability id: ${cap.id}`)
    ids.add(cap.id)
    for (const tool of cap.tools) {
      if (toolNames.has(tool.name)) throw new Error(`重复的工具名: ${tool.name}`)
      toolNames.add(tool.name)
    }
  }
  for (const cap of capabilities) {
    for (const dep of cap.dependsOn) {
      if (!ids.has(dep)) throw new Error(`能力 ${cap.id} 依赖不存在的能力: ${dep}`)
    }
  }
}

function selectCapabilities(capabilities, enabled) {
  if (!enabled || !enabled.length) return capabilities
  const byId = new Map(capabilities.map((cap) => [cap.id, cap]))
  for (const id of enabled) {
    if (!byId.has(id)) throw new Error(`enabled 里有未知能力: ${id}`)
  }
  const ids = new Set(enabled)
  let changed = true
  while (changed) {
    changed = false
    for (const cap of capabilities) {
      if (!ids.has(cap.id)) continue
      for (const dep of cap.dependsOn) {
        if (!ids.has(dep)) { ids.add(dep); changed = true }
      }
    }
  }
  return capabilities.filter((cap) => ids.has(cap.id))
}

/**
 * @param {Array} capabilities
 * @param {{ enabled?: string[], ports?: object, report?: Function, reserved?: string[] }} options
 */
export function createRegistry(capabilities, { enabled = null, ports = null, report = null, reserved = [], domain = '', routing = null } = {}) {
  validateCapabilities(capabilities)
  const selected = selectCapabilities(capabilities, enabled)

  const kernelPorts = { ...(ports || {}) }
  const reservedNames = new Set([...(reserved || []), 'contract'])
  const providers = new Map()
  for (const cap of selected) {
    for (const [ns, api] of Object.entries(cap.provides || {})) {
      if (reservedNames.has(ns)) throw new Error(`能力 ${cap.id} 不能覆盖内核端口: ${ns}`)
      if (providers.has(ns)) throw new Error(`服务命名空间重复: ${ns}（${providers.get(ns).cap.id} / ${cap.id}）`)
      providers.set(ns, { cap, api })
    }
  }

  const available = new Set([...Object.keys(kernelPorts), ...reservedNames, ...providers.keys()])
  for (const cap of selected) {
    for (const req of cap.requires) {
      if (!available.has(req)) throw new Error(`能力 ${cap.id} 需要未提供的端口/服务: ${req}`)
    }
  }

  const ctx = { ...kernelPorts }
  for (const [ns, { api }] of providers) {
    ctx[ns] = {}
    for (const [method, fn] of Object.entries(api)) {
      if (typeof fn !== 'function') throw new Error(`服务 ${ns}.${method} 必须是函数`)
      ctx[ns][method] = (...args) => fn(ctx, ...args)
    }
  }

  const TOOLS = []
  const TOOL_IMPL = {}
  const TOOL_META = {}
  const FEATURES = []
  const CAPABILITIES = []

  for (const cap of selected) {
    for (const feature of cap.features) {
      if (!FEATURES.includes(feature)) FEATURES.push(feature)
    }
    CAPABILITIES.push({
      id: cap.id,
      title: cap.title,
      description: cap.description,
      tags: [...cap.tags],
      domain: cap.domain || domain || '',
      tools: cap.tools.map((tool) => tool.name),
    })
    for (const tool of cap.tools) {
      TOOLS.push({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })
      TOOL_META[tool.name] = { kind: tool.kind, since: tool.since, capability: cap.id, domain: tool.domain || cap.domain || domain || '' }
      TOOL_IMPL[tool.name] = (args) => tool.handler(args || {}, ctx)
    }
  }

  const reportFn = report || createCapabilityReport
  ctx.contract = {
    report: (editorUrl = '', runtime = {}) => reportFn({
      tools: TOOLS,
      toolMeta: TOOL_META,
      features: FEATURES,
      capabilities: CAPABILITIES,
      editorUrl,
      runtime,
    }),
  }

  /* 动态增删工具：配合 MCP 活引用（tools/list 读 registry.TOOLS），注册/注销后
   * 客户端重新 list 即见最新工具集，无需重建 handler。旧 registry 是纯静态，
   * 套件热重载/能力开关无法反映到工具面。 */
  function registerTool(tool, capabilityId = '') {
    if (!tool || typeof tool.name !== 'string' || !tool.name) throw new Error('registerTool 需要 tool.name')
    if (typeof tool.handler !== 'function') throw new Error(`工具 ${tool.name} 需要 handler`)
    if (TOOL_IMPL[tool.name]) throw new Error(`工具已存在: ${tool.name}`)
    TOOLS.push({ name: tool.name, description: tool.description || '', inputSchema: tool.inputSchema || { type: 'object', properties: {} } })
    TOOL_META[tool.name] = { kind: tool.kind || 'write', since: tool.since || '1.0.0', capability: capabilityId, domain: tool.domain || domain || '' }
    TOOL_IMPL[tool.name] = (args) => tool.handler(args || {}, ctx)
    return true
  }
  function unregisterTool(name) {
    const index = TOOLS.findIndex((tool) => tool.name === name)
    if (index < 0) return false
    TOOLS.splice(index, 1)
    delete TOOL_IMPL[name]
    delete TOOL_META[name]
    return true
  }

  /* 能力路由卡（docs/能力路由规范.md）：随 registry 一起带给 registerWithDsh，
   * 由它在注册工具面时声明给 modeGate，进而进系统提示的路由表。
   * 也可以注册后直接挂 registry.ROUTING —— 两种写法等价，规范只要求「领域必须有一张卡」。 */
  return { TOOLS, TOOL_IMPL, TOOL_META, FEATURES, CAPABILITIES, ctx, registerTool, unregisterTool, ROUTING: routing || null }
}

/** 与 MCP 工具面解耦：调用前统一校验。 */
export function createToolDispatcher({ tools, callTool }) {
  const toolMap = new Map((tools || []).map((tool) => [tool.name, tool]))
  return {
    listTools() {
      return { tools }
    },
    async callTool(name, args = {}) {
      const tool = toolMap.get(name)
      if (!tool) {
        return { content: [{ type: 'text', text: `未知工具: ${String(name)}` }], isError: true }
      }
      const check = validateToolArguments(tool, args)
      if (!check.ok) {
        return { content: [{ type: 'text', text: '参数不合法：' + check.errors.join('；') }], isError: true }
      }
      const out = await callTool(name, args)
      /* 与 MCP 面同一归一化：保留纯字符串/空 text/对象，不丢成 'ok'（B 轴 P0-5）。 */
      return normalizeToolResult(out)
    },
  }
}

/**
 * MCP Streamable HTTP 处理器。registry 可直接传 createRegistry 的返回值。
 * 兼容两种调用：
 *   { registry } 或 { tools, toolImpl }
 *   { tools, callTool }（旧 relay 形态）
 * maxBodyBytes / maxBatch 透传给底层 plugin-kit handler（请求体上限 / 批量上限）；
 * 没传就不传，保持底层默认。
 * @param {{ registry?: object, tools?: Array, toolImpl?: object, callTool?: Function, serverInfo?: object,
 *           instructions?: string, maxBodyBytes?: number, maxBatch?: number }} options
 */
export function createMcpHandler({ registry, tools, toolImpl, callTool, serverInfo, instructions, listChanged, maxBodyBytes, maxBatch } = {}) {
  /* registry 形态走活引用：tools/list 每次读 registry.TOOLS，callTool 读 registry.TOOL_IMPL，
   * 于是 registerTool/unregisterTool 的动态增删立刻可见，无需重建 handler。 */
  const useRegistry = !tools && !!registry
  const impl = toolImpl || registry?.TOOL_IMPL || null
  const staticList = tools || null
  if (!useRegistry && (!Array.isArray(staticList) || !staticList.length)) throw new Error('createMcpHandler: 没有工具可暴露')
  if (!impl && typeof callTool !== 'function') throw new Error('createMcpHandler: 需要 toolImpl 或 callTool')
  return createKitMcpHandler({
    tools: useRegistry ? () => registry.TOOLS : staticList,
    callTool: (name, args, context) => {
      if (typeof callTool === 'function' && !impl) return callTool(name, args, context)
      const source = useRegistry ? registry.TOOL_IMPL : impl
      const fn = source[name]
      if (!fn) throw new Error(`未知工具: ${name}`)
      return fn(args, context)
    },
    serverInfo: serverInfo || { name: 'dsh-tool-host', version: '0.1.0' },
    instructions,
    listChanged,
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(maxBatch !== undefined ? { maxBatch } : {}),
  })
}

/** 把绝对地址收成同源相对路径：给人看的地址不带端口，端口是宿主的内部细节。 */
function sameOriginPath(url) {
  const raw = String(url || '').trim()
  if (!raw) return ''
  if (raw.startsWith('/')) return raw
  try {
    const { pathname } = new URL(raw)
    return pathname.endsWith('/') ? pathname : `${pathname}/`
  } catch {
    return ''
  }
}

export function createCapabilityReport({
  tools = [],
  toolMeta = {},
  features = [],
  capabilities = [],
  contractVersion = '1.0.0',
  packageVersion = '0.0.0',
  editorUrl = '',
  runtime = {},
} = {}) {
  return {
    contractVersion,
    packageVersion,
    editorUrl,
    editorPath: sameOriginPath(editorUrl),
    ...runtime,
    toolCount: tools.length,
    tools: tools.map((tool) => ({
      name: tool.name,
      kind: toolMeta[tool.name]?.kind ?? 'write',
      since: toolMeta[tool.name]?.since ?? '1.0.0',
      capability: toolMeta[tool.name]?.capability ?? '',
    })),
    features,
    capabilities: capabilities.map((cap) => ({
      id: cap.id,
      title: cap.title,
      description: cap.description || '',
      tags: cap.tags || [],
      tools: cap.tools || [],
    })),
  }
}

/**
 * 生成 MCP server instructions（≤32KB）。业务只提供数据，不再手写排版。
 */
export function buildInstructions({
  title = '',
  intro = '',
  startup = [],
  capabilities = [],
  tools = [],
  rules = [],
  output = [],
} = {}) {
  const rows = capabilities.length
    ? capabilities.map((cap) => `| ${cap.title} | ${cap.tools.map((name) => `\`${name}\``).join(', ')} | ${cap.description || ''} |`)
    : [{
      title: '工具',
      tools: tools.map((tool) => tool.name),
      description: '',
    }].map((cap) => `| ${cap.title} | ${cap.tools.map((name) => `\`${name}\``).join(', ')} | |`)

  const lines = []
  if (title) lines.push(`# ${title}`, '')
  if (intro) lines.push(intro, '')
  if (startup.length) {
    lines.push('## 启动检查')
    startup.forEach((line, index) => lines.push(`${index + 1}. ${line}`))
    lines.push('')
  }
  lines.push('## 能力面', '| 能力 | 工具 | 用途 |', '|---|---|---|', ...rows, '')
  if (rules.length) {
    lines.push('## 硬规则')
    rules.forEach((line) => lines.push(`- ${line}`))
    lines.push('')
  }
  if (output.length) {
    lines.push('## 输出')
    output.forEach((line) => lines.push(`- ${line}`))
  }
  return lines.join('\n')
}

/**
 * 把能力注册表直接注册到 DSH 的 ctx.tools（同进程原生工具面）。
 * 注册后不再需要单独的 loopback /mcp 端口和 @deepseek-ai/dsh-mcp-client row。
 *
 * `execute(args, exec)` 的第二个参数是 DSH 的调用上下文，`exec.agent.session.id`
 * 是「哪个会话调用了这个工具」——多会话工作台要靠它把写入落到调用者的那份文档上。
 * 以前这里写成 `(args) => impl(args)`，把它丢了，于是工具只能退化成"猜用户在看哪个窗口"。
 *
 * @param {object} ctx DSH cordis context
 * @param {object} registry createRegistry() 的返回值
 * @param {{ namespace?: string, domain?: string, modeGate?: object }} options
 *   domain：本 registry 的兜底领域（工具/能力未各自声明时用）；
 *   modeGate：会话模式锁闸（createToolHost 服务级自动注入；独立调用可显式传）。
 * @returns {() => void} 反注册全部工具
 */
export function registerWithDsh(ctx, registry, { namespace = '', domain = '', modeGate = null } = {}) {
  if (!ctx?.tools?.register) throw new Error('registerWithDsh: 当前 DSH 没有 ctx.tools.register')
  /* 领域工具一旦注册即声明给模式锁，并挂全局 guard 兜底（幂等）。
   * install 的引用计数 disposer 必须随本次注册一起释放（旧写法丢弃⇒核心工具/guard 泄漏）。 */
  const gateDispose = modeGate ? modeGate.install(ctx.tools, ctx) : null
  const disposers = []
  if (typeof gateDispose === 'function') disposers.push(gateDispose)
  /* 感知闸补挂（幂等）：driver apply 那一刻 systemPrompt 可能尚未就绪，套件注册时再挂一次。
   * 引用计数 disposer 随本次注册一起释放。cordis 服务缺席时访问可能抛错，try 包裹降级。 */
  if (modeGate && typeof modeGate.installPrompt === 'function') {
    let systemPrompt = null
    try { systemPrompt = ctx.systemPrompt } catch { systemPrompt = null }
    if (systemPrompt && typeof systemPrompt.section === 'function') {
      const promptDispose = modeGate.installPrompt(systemPrompt)
      if (typeof promptDispose === 'function') disposers.push(promptDispose)
    }
  }
  /* 能力路由卡：套件把卡挂在 registry.ROUTING 上（或 createRegistry 的 routing 选项），
   * 这里在注册工具面前声明给 modeGate —— 未锁定会话的系统提示里就会多出这张领域的
   * 路由卡，模型「第一时间发现工具、更准确选工具」（docs/能力路由规范.md）。
   * 缺卡的领域只提示一次，不阻断注册：规范靠契约测试与评审守，不靠运行时硬失败。 */
  if (modeGate && typeof modeGate.declareRouting === 'function' && registry?.ROUTING) {
    const declareDomain = domain || registry?.TOOL_META?.[registry?.TOOLS?.[0]?.name]?.domain || ''
    if (declareDomain) modeGate.declareRouting(declareDomain, registry.ROUTING)
  }
  try {
    for (const tool of registry?.TOOLS || []) {
      const impl = registry.TOOL_IMPL?.[tool.name]
      if (typeof impl !== 'function') throw new Error(`registerWithDsh: 工具缺少实现 ${tool.name}`)
      const name = namespace ? `${namespace}_${tool.name}` : tool.name
      const toolDomain = registry.TOOL_META?.[tool.name]?.domain || domain || ''
      let when
      if (modeGate && toolDomain) {
        modeGate.declareTools(toolDomain, [name])
        if (typeof modeGate.hasRouting === 'function' && !modeGate.hasRouting(toolDomain) && !missingRoutingWarned.has(toolDomain)) {
          missingRoutingWarned.add(toolDomain)
          console.warn(`[tool-host] 领域「${toolDomain}」注册了工具但没声明 ROUTING 路由卡：模型只能靠工具描述猜领域。见 docs/能力路由规范.md`)
        }
        when = modeGate.whenFor(name)
      }
      /* 工具目录 / 注意力闸投影（2026-11-28）：catalog 未启用时 projectDefinition 原样返回
       * 同一份定义、defer=false，注册行为与之前逐字节一致。启用时 defer=true 走 DSH 原生
       * deferLoading —— 它只推迟进上下文，不改变可调性（when 才是禁用）。 */
      const projection = typeof modeGate?.projectDefinition === 'function'
        ? modeGate.projectDefinition({
          name,
          description: tool.description || '',
          parameters: tool.inputSchema || { type: 'object', properties: {}, additionalProperties: false },
          attn: registry.TOOL_META?.[tool.name]?.attn,
        }, ctx?.agent?.session?.id || '')
        : null
      const definition = projection?.definition || { description: tool.description || '', parameters: tool.inputSchema || { type: 'object', properties: {}, additionalProperties: false } }
      disposers.push(ctx.tools.register({
        name,
        description: definition.description || '',
        parameters: definition.parameters || { type: 'object', properties: {}, additionalProperties: false },
        ...projection?.defer === true ? { deferLoading: true } : {},
        output: {
          /* execute 恒返回归一化 {content:[...]} object，故此 object schema 恒满足，
           * 不再与 string/{text}/undefined 返回冲突（B 轴 P0-2）。 */
          schema: { type: 'object', additionalProperties: true },
          render: (args, value) => (value && Array.isArray(value.content)
            ? value.content
            : normalizeToolResult(value).content),
        },
        execute: async (args, exec) => {
          if (typeof modeGate?.noteExecution === 'function') modeGate.noteExecution(name)
          return runWithCallerSession(exec?.agent?.session?.id, async () => {
            const normalized = normalizeToolResult(await impl(args, exec))
            /* DSH 原生面成功恒 isError:false，失败必须 throw 才走错误路径（B 轴 P0-1）。
             * 把工具自报的 isError:true 转成 throw，与 MCP 面的失败语义对齐。 */
            if (normalized.isError === true) {
              throw new Error(resultText(normalized) || `工具 ${name} 执行失败`)
            }
            /* 图像准入：裸 base64 图像块（rsp_screen/browser_screenshot 等）必须先持久化成
             * attachment ref 再入 session 日志，否则下一步序列化读 block.attachment.attachmentId
             * 抛错、永久毒化该会话（2026-11-22 根因）。MCP 面不走这里，保留 wire 形态。 */
            const content = await admitToolResultImages(normalized.content, resolveAttachments(exec, ctx), { name })
            return { ...normalized, content }
          })
        },
      }, when ? { when } : {}))
    }
  } catch (error) {
    /* 全有或全无：任一工具注册失败，逆序释放已注册的，避免部分注册泄漏（B 轴 P0-6）。 */
    for (let i = disposers.length - 1; i >= 0; i--) {
      try { disposers[i]() } catch { /* 忽略释放失败 */ }
    }
    throw error
  }
  return () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* 忽略重复释放 */ }
    }
  }
}

export function createToolHost(config = {}) {
  // 跨套件能力发现注册表（互联标准 §A.4/§E）。深度校验器可选注入（suite-kit）。
  const descriptors = createDescriptorRegistry({ validate: config.validateDescriptor })
  // 会话模式锁：全服务共享一个闸实例（所有套件的注册都经此）。会话状态默认取
  // plugin-kit 的共享实现；config.getWorkStore 仅供测试/嵌入场景覆盖。
  const modeGate = createModeGate({ getWorkStore: config.getWorkStore, catalog: config.catalog })
  return {
    // M12 对齐：自报以 package.json 为权威——dsh.apiVersion=1.1.0（对外契约，
    // 消费者 assertServiceApi 只断言 major 1），version=0.3.1。旧自报 1.2.0/0.3.0 是漂移。
    api: createServiceApi('toolHost', '1.1.0', ['dsl', 'registry', 'validate', 'contract', 'mcp', 'instructions', 'native-tools', 'descriptors', 'mode-gate', 'routing']),
    version: '0.3.1',
    defineTool,
    defineCapability,
    createRegistry: (capabilities, options = {}) => createRegistry(capabilities, { ...config, ...options }),
    createMcpHandler,
    createToolDispatcher,
    createCapabilityReport,
    buildInstructions,
    // 服务级注册自动带会话模式锁（when 可见性 + guard 硬拒 + 感知提示 + 调用者会话 ALS），套件零接线。
    registerWithDsh: (ctx, registry, options = {}) => registerWithDsh(ctx, registry, { modeGate, ...options }),
    validateToolArguments,
    modeGate,
    /* 运行时按模型路由覆盖 deferLoading 支持判定（catalog 启用时缺省已为 true）。 */
    setDeferSupport: (supported) => modeGate.setDeferSupport?.(supported),
    /* 能力路由卡直通入口（docs/能力路由规范.md）：不走 registry 的套件（旧桥、脚本）
     * 也可以直接声明自己领域的路由卡；same 一张表，未锁定会话即进系统提示。 */
    declareRouting: (domain, card) => modeGate.declareRouting(domain, card),
    routingList: () => modeGate.routingList(),
    // 能力描述符注册/发现（编排器按类型动态发现，套件零互依赖）。
    registerCapabilityDescriptor: (descriptor, options) => descriptors.register(descriptor, options),
    unregisterCapabilityDescriptor: (name) => descriptors.unregister(name),
    // 发现面按调用者会话过滤：原生工具调用里自动从 ALS 取会话（conductor_discover 无需接线）；
    // HTTP/墙等管理面无会话 → 不过滤（全局视图）。query.sessionId 可显式覆盖。
    discoverCapabilities: (query = {}) => modeGate.filterEntries(descriptors.discover(query), query.sessionId || currentCallerSession()),
    capabilityCatalog: () => descriptors.catalog(),
    listSurfaces: () => descriptors.listSurfaces(),
  }
}

export { validateToolArguments }
