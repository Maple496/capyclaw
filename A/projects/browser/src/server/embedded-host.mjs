/**
 * @capyclaw/browser-workbench 宿主插件（cordis 入口，loader 经包名加载本模块）。
 *
 * 承载形态由**基建**决定，业务插件不选端口：
 *   - 有 ctx.webServer（生产）：挂到宿主 HTTP 路由前缀下，不监听任何端口，
 *     生命周期随 DSH 启停；前缀由基建给（默认 /capyclaw/browser）。
 *   - 没有 webServer（开发/测试）：才退回独立 loopback 端口。
 * 工具面也在这里注册：relay 的工具注册表直接进 ctx.tools，不再经过 MCP 桥。
 *
 * 与 ppt/canvas 的公共 host 模板不同，本文件为手写精简版：浏览器工作台没有
 * 文档 store/journal/workspace 依赖，装配面只有公共服务契约 + 引擎透传配置。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertServiceApi } from './shared/kit/service/api.mjs'
import { appendBoundedLog } from './activate-log.mjs'

export const name = 'browser-workbench-host'
/* 依赖倒置：业务等的是「宿主给的 HTTP 路由」，不是端口。 */
export const inject = ['webServer']

function safeGet(ctx, serviceName) {
  // 原生插件里 ctx.get(name) 只对已 inject 的服务放行；可选依赖用 reflect.get
  // 才不会因为「没在 inject 列表里」被拒绝（core 也是这么取依赖的）。
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get(serviceName)
    return ctx?.get ? ctx.get(serviceName) : null
  } catch { return null }
}

function requireApi(service, name) {
  if (service) assertServiceApi(service, { name, major: 1 })
  return service
}

/** 基建依赖（@capyclaw/portal）不保证在工作台包的依赖树里，按约定位置兜底解析。 */
async function loadPortal() {
  try {
    return await import('@capyclaw/portal')
  } catch { /* 落到 profile 扫描 */ }
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const roots = []
  try {
    for (const dir of fs.readdirSync(path.join(home, 'profiles'))) roots.push(path.join(home, 'profiles', dir, 'node_modules'))
  } catch { /* 没有 profiles 目录 */ }
  for (const root of roots) {
    for (const scope of ['core', 'ppt-suite', 'canvas-suite', 'browser-suite']) {
      const file = path.join(root, '@capyclaw', scope, 'node_modules', '@capyclaw', 'portal', 'lib', 'index.mjs')
      if (!fs.existsSync(file)) continue
      try {
        return await import(pathToFileURL(file).href)
      } catch { /* 试下一个 */ }
    }
  }
  return null
}

/**
 * 激活失败的完整栈只留在宿主日志里，插件管理器/Web UI 只显示第一行；
 * 这里把栈落到 hostDir，下次「1 entry did not activate」时能直接看到根因。
 */
export async function apply(ctx, config) {
  try {
    return await activate(ctx, config)
  } catch (error) {
    try {
      const fallbackDir = path.join(os.homedir(), '.dsh-browser-bridge')
      const hostDir = (config && config.hostDir) || process.env.BROWSER_BRIDGE_HOME || fallbackDir
      fs.mkdirSync(hostDir, { recursive: true })
      /* 有界写入：防反复激活失败把 activate-error.log 撑到无界（保留最近若干条栈）。 */
      appendBoundedLog(
        path.join(hostDir, 'activate-error.log'),
        `[${new Date().toISOString()}] ${(error && error.stack) || error}\n`,
      )
    } catch { /* 诊断写盘失败不能覆盖真正的激活错误 */ }
    throw error
  }
}

async function activate(ctx, config) {
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { startRelay } = await import('./relay.mjs')
  const hostDir = (config && config.hostDir)
    || process.env.BROWSER_BRIDGE_HOME
    || path.join(os.homedir(), '.dsh-browser-bridge')
  /* 公共插件 API 契约：存在则校验 major，避免静默不兼容。 */
  const serviceHost = requireApi(safeGet(ctx, 'serviceHost'), 'serviceHost')
  const toolHost = requireApi(safeGet(ctx, 'toolHost'), 'toolHost')
  const assetService = requireApi(safeGet(ctx, 'assets'), 'assets')
  let assetStore = null
  if (assetService?.createFileStore) {
    assetStore = assetService.createFileStore({ dir: path.join(hostDir, 'assets') })
  }
  /* cordis 配置透传引擎项（headless / allowEvaluate / channel / 超时…），
   * 环境变量（DSH_BROWSER_*）与默认值由 relay 内 resolveEngineConfig 兜底。 */
  const engineConfig = (config && config.engine) || null

  const webServer = safeGet(ctx, 'webServer')
  const mountPath = (config && config.mountPath) || '/capyclaw/browser'
  const relayOptions = {
    packageDir,
    hostDir,
    assetStore,
    assetService,
    engineConfig,
    serviceHost,
    toolHost,
    strictPort: config?.strictPort != null ? !!config.strictPort : false,
    allowReuse: config?.allowReuse != null ? !!config.allowReuse : true,
    /* F3 会话模式锁的底座懒解析器（works.db 单一真源）；底座缺席时守卫自动跳过。 */
    getWorkStore: () => safeGet(ctx, 'workStore'),
  }
  if (webServer) {
    relayOptions.webServer = webServer
    relayOptions.mountPrefix = mountPath
  } else {
    /* 仅开发/测试：没有宿主路由时才自己听一个 loopback 端口。
       端口写 0 = 交给操作系统分配；真实地址由 relay listen 之后给出。 */
    relayOptions.port = (config && Number(config.port)) || 0
  }
  const relay = await startRelay(relayOptions)

  /* 工具面：注册进宿主原生工具注册表，名字保持 browser_*（不再有 mcp__browser__ 前缀）。
     DSH 的 ToolDefinition 是 name / description / parameters(JSON Schema) /
     output { schema, render } / execute；缺 output 时 register 直接抛 TypeError。
     逐个 try，一个工具不被支持时不影响其余工具。 */
  const disposers = []
  const registry = relay.tools
  const tools = safeGet(ctx, 'tools')
  const toolState = { registered: [], errors: [], hasTools: !!(tools && typeof tools.register === 'function') }
  /* 会话模式锁（框架级强制）：把本套件工具声明为 browser 领域，注册时逐个挂 when
   * 可见性条件，并装全局 guard 兜底。锁定其他领域的会话里，本套件工具从工具面消失
   * 且被硬拒。toolHost/modeGate 缺席（老宿主）时优雅降级为不屏蔽。 */
  const modeGate = toolHost && toolHost.modeGate
  if (modeGate && registry && Array.isArray(registry.TOOLS)) {
    modeGate.declareTools('browser', registry.TOOLS.map((t) => t.name), 'browser')
    if (toolState.hasTools) modeGate.install(tools)
  }
  /* 感知闸补挂（幂等）：锁定会话的系统提示里注入主区工作台感知，让模型知道主区界面
   * 的存在与唯一交付地位（缺这道闸时模型会用内置文件工具绕过主区）。systemPrompt
   * 缺席（老宿主）降级；引用计数 disposer 随本插件卸载释放。 */
  if (modeGate && typeof modeGate.installPrompt === 'function') {
    const systemPrompt = safeGet(ctx, 'systemPrompt')
    if (systemPrompt && typeof systemPrompt.section === 'function') {
      const promptDispose = modeGate.installPrompt(systemPrompt)
      if (typeof promptDispose === 'function') disposers.push(promptDispose)
    }
  }
  const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true }

  function toolText(value) {
    if (value == null) return 'ok'
    if (typeof value === 'string') return value
    if (Array.isArray(value && value.content)) {
      const parts = value.content
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
      if (parts.length) return parts.join('\n')
    }
    if (value && typeof value.text === 'string') return value.text
    try { return JSON.stringify(value, null, 2) } catch { return String(value) }
  }

  if (registry && Array.isArray(registry.TOOLS) && toolState.hasTools) {
    for (const tool of registry.TOOLS) {
      try {
        const when = modeGate && modeGate.whenFor(tool.name)
        const dispose = tools.register({
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
          output: {
            schema: OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: toolText(value) }],
          },
          /* 第二个参数是 DSH 的 exec（含 exec.agent.session.id）：工具靠它知道是哪个
           * 会话在调用，多会话工作台才能把读写落到调用者自己那份文档上。 */
          execute: async (args, exec) => registry.TOOL_IMPL[tool.name](args || {}, exec),
        }, when ? { when } : {})
        if (typeof dispose === 'function') disposers.push(dispose)
        toolState.registered.push(tool.name)
      } catch (error) {
        toolState.errors.push(`${tool.name}: ${error && error.message ? error.message : String(error)}`)
      }
    }
    if (toolState.errors.length) console.warn(`[browser-workbench] 工具注册失败 ${toolState.errors.length} 个: ${toolState.errors.join(' | ')}`)
  } else if (registry) {
    console.log('[browser-workbench] 提示：宿主没有 tools 服务，工具面未注册（只提供工作台页面）')
  }

  /* 能力描述符注册（互联标准 v0.3 单一真源）：把工具面带 surface 注册进 tool-host
   * 描述符注册表——展示墙 / 编排器 / AI 读的是同一个注册表，注册了带 surface 的能力
   * 必然自动上墙，卸载即下墙。老宿主没有描述符面时优雅降级，不影响工具面与页面。 */
  const descriptorState = { registered: 0, available: !!(toolHost && typeof toolHost.registerCapabilityDescriptor === 'function') }
  if (registry && Array.isArray(registry.TOOLS) && descriptorState.available) {
    const surface = { standalone: true, embeddable: true, embedPath: mountPath, title: (config && config.title) || '浏览器工作台' }
    for (const tool of registry.TOOLS) {
      try {
        toolHost.registerCapabilityDescriptor({
          name: tool.name,
          suite: 'browser',
          capability: tool.name,
          tool: tool.name,
          controlMode: 'browser',
          kind: tool.kind || 'write',
          produces: [],
          consumes: [],
          surface,
        }, { baseUrl: relay.url })
        descriptorState.registered += 1
        disposers.push(() => { try { toolHost.unregisterCapabilityDescriptor(tool.name) } catch { /* 忽略 */ } })
      } catch (error) {
        console.warn(`[browser-workbench] 描述符注册失败 ${tool.name}: ${error && error.message ? error.message : String(error)}`)
      }
    }
  }

  /* 自检端点：GET <前缀>/__host__ 直接看工具注册结果，不用翻宿主日志。 */
  if (webServer && typeof webServer.register === 'function') {
    const dispose = webServer.register({
      kind: 'exact',
      path: `${mountPath}/__host__`,
      handler: (req, res) => {
        const body = JSON.stringify({
          workbench: 'browser',
          mode: relay.mode,
          url: relay.url,
          editorUrl: relay.editorUrl,
          mountPath,
          tools: toolState,
          descriptors: descriptorState,
        }, null, 2)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(body)
      },
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  /* 活动台账：embedded 形态没有端口，记 url 即可。台账只供主区舞台
   * （@capyclaw/portal-hud）补标题/最近使用时间，开不开窗由舞台的内容闸决定。 */
  try {
    const portal = await loadPortal()
    if (portal && typeof portal.recordActivity === 'function') {
      portal.recordActivity({
        id: 'browser-workbench',
        url: relay.editorUrl,
        title: (config && config.title) || '浏览器工作台',
        kind: 'service',
      })
    }
  } catch { /* 台账失败不影响服务 */ }

  console.log(relay.reused
    ? `[browser-workbench] 复用已运行的桥: ${relay.url}`
    : `[browser-workbench] 桥已就绪: ${relay.url}`)
  console.log(`[browser-workbench] 工作台: ${relay.editorUrl}（${relay.mode === 'embedded' ? '挂在宿主路由，无端口' : '独立端口'}）`)

  return async () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* 忽略 */ }
    }
    await relay.stop()
    console.log('[browser-workbench] 桥已停止')
  }
}
