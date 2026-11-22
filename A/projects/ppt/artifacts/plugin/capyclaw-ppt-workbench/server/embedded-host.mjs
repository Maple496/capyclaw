/**
 * @capyclaw/ppt-workbench 宿主插件（cordis 入口，loader 经包名加载本模块）。
 *
 * 承载形态由**基建**决定，业务插件不选端口：
 *   - 有 ctx.webServer（生产）：应用挂到宿主 HTTP 路由前缀下，不监听任何端口，
 *     生命周期随 DSH 启停；前缀由基建给（默认 /capyclaw/ppt）。
 *   - 没有 webServer（开发/测试）：才退回独立 loopback 端口。
 * 工具面也在这里注册：relay 的工具注册表直接进 ctx.tools，不再经过 MCP 桥。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runtimeContextFromConfig, createRuntimeStoreClient } from './infra/runtime/context.mjs'
import { WorkspaceBackend } from './infra/workspace/manager.mjs'
import { createWorkspaceAssetStore } from './shared/asset-service.mjs'
import { assertServiceApi } from './shared/kit/service/api.mjs'

export const name = 'ppt-workbench-host'
/* 依赖倒置：业务等的是「宿主给的 HTTP 路由」，不是端口。宿主没有 webServer
 * 时不加载本插件（standalone 只在脚本里直接调 relay，不经过 cordis）。 */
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
    for (const name of fs.readdirSync(path.join(home, 'profiles'))) roots.push(path.join(home, 'profiles', name, 'node_modules'))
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

export async function apply(ctx, config) {
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { startRelay } = await import('./relay.mjs')
  const runtime = runtimeContextFromConfig(config || {})
  const workId = (config && config.workId) || runtime?.workId || 'main'
  /* 进程内若提供 workspace 服务，优先使用它的 scoped client；
   * 没有时保留 runtime context fallback，保证独立运行。 */
  const workspaceService = safeGet(ctx, 'workspace')
  const storeClient = workspaceService?.getWork
    ? workspaceService.getWork(workId)
    : (runtime ? createRuntimeStoreClient(runtime, { workId }) : null)
  const journalPath = runtime ? path.join(runtime.paths.logs, 'ppt-journal.jsonl') : null
  const backend = storeClient ? new WorkspaceBackend({ client: storeClient, workId, journalPath }) : null
  const hostDir = (config && config.hostDir)
    || runtime?.paths?.contentState
    || process.env.PPT_BRIDGE_HOME
    || path.join(os.homedir(), '.dsh-ppt-bridge')
  /* 公共插件 API 契约：存在则校验 major，避免静默不兼容。 */
  const serviceHost = requireApi(safeGet(ctx, 'serviceHost'), 'serviceHost')
  const toolHost = requireApi(safeGet(ctx, 'toolHost'), 'toolHost')
  const editorHost = requireApi(safeGet(ctx, 'editorHost'), 'editorHost')
  /* 图片等二进制资源只进对象仓库；文档里只保存 /assets/<sha256> 引用。 */
  const assetService = requireApi(safeGet(ctx, 'assets'), 'assets')
  const assetStore = storeClient
    ? (assetService?.createStore
        ? assetService.createStore({ storeClient, workId })
        : createWorkspaceAssetStore({ storeClient, workId }))
    : (assetService?.createFileStore
        ? assetService.createFileStore({ dir: path.join(hostDir, 'assets') })
        : null)

  /* 承载形态：宿主给路由就挂路由（无端口），否则才退回独立端口。 */
  const webServer = safeGet(ctx, 'webServer')
  const mountPath = (config && config.mountPath) || '/capyclaw/ppt'
  const relayOptions = {
    packageDir,
    hostDir,
    backend,
    assetStore,
    assetService,
    workId,
    capabilities: (config && config.capabilities) || null,
    serviceHost,
    toolHost,
    editorHost,
    /* 通用作品底座懒解析器：宿主 provide 了 ctx.workStore 时，业务侧（如 PPT 的
     * SessionStores）据此把文档落 SQLite 作品库；未提供则返回 null，业务降级文件后端。
     * 懒解析（而非 apply 期 eagerly 取）避开插件装载顺序问题——首个请求时底座必已就绪。 */
    getWorkStore: () => safeGet(ctx, 'workStore'),
    strictPort: config?.strictPort != null ? !!config.strictPort : !!runtime,
    allowReuse: config?.allowReuse != null ? !!config.allowReuse : !runtime,
    lockFile: (config && config.lockFile) || path.join(hostDir, '.relay-instance.lock'),
  }
  if (webServer) {
    relayOptions.webServer = webServer
    relayOptions.mountPrefix = mountPath
  } else {
    /* 仅开发/测试：没有宿主路由时才自己听一个 loopback 端口。
       端口写 0 = 交给操作系统分配；真实地址由 relay listen 之后给出。 */
    relayOptions.port = (config && Number(config.port)) || runtime?.ports?.content || 0
  }
  const relay = await startRelay(relayOptions)

  /* 工具面：注册进宿主原生工具注册表，名字保持 ppt_*（不再有 mcp__ppt__ 前缀）。
     DSH 的 ToolDefinition 是 name / description / parameters(JSON Schema) /
     output { schema, render } / execute；缺 output 时 register 直接抛 TypeError
     （2026-11-09 实测：27 个工具全部没出现，就是这里抛的）。逐个 try 保证一个工具
     的 schema 不被支持时，其余工具照常注册。 */
  const disposers = []
  const registry = relay.tools
  const tools = safeGet(ctx, 'tools')
  const toolState = { registered: [], errors: [], hasTools: !!(tools && typeof tools.register === 'function') }
  /* 会话模式锁（框架级强制）：把本套件工具声明为 ppt 领域，注册时逐个挂 when
   * 可见性条件，并装全局 guard 兜底。锁定其他领域的会话里，本套件工具从工具面消失
   * 且被硬拒。toolHost/modeGate 缺席（老宿主）时优雅降级为不屏蔽。domain=cfg.ns
   * 一处覆盖所有 bridge 套件，无需各 capability 文件自接。 */
  const modeGate = toolHost && toolHost.modeGate
  if (modeGate && registry && Array.isArray(registry.TOOLS)) {
    modeGate.declareTools('ppt', registry.TOOLS.map((t) => t.name), 'ppt')
    if (toolState.hasTools) modeGate.install(tools)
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
          /* 第二个参数是 DSH 的 exec（含 exec.agent.session.id）。工具实现靠它知道
           * 「是哪个会话在调用」，多会话工作台才能把读写落到调用者自己那份文档上；
           * 早期版本只接 args，工具只能猜用户正在看哪个窗口。 */
          execute: async (args, exec) => registry.TOOL_IMPL[tool.name](args || {}, exec),
        }, when ? { when } : {})
        if (typeof dispose === 'function') disposers.push(dispose)
        toolState.registered.push(tool.name)
      } catch (error) {
        toolState.errors.push(`${tool.name}: ${error && error.message ? error.message : String(error)}`)
      }
    }
    if (toolState.errors.length) console.warn('[ppt-workbench] 工具注册失败 ' + toolState.errors.length + ' 个: ' + toolState.errors.join(' | '))
  } else if (registry) {
    console.log('[ppt-workbench] 提示：宿主没有 tools 服务，工具面未注册（只提供编辑器页面）')
  }

  /* 能力描述符注册（互联标准 v0.3 单一真源）：把工具面带 surface 注册进 tool-host
   * 描述符注册表——展示墙 / 编排器 / AI 读的是同一个注册表，注册了带 surface 的能力
   * 必然自动上墙，卸载即下墙。老宿主没有描述符面（registerCapabilityDescriptor 缺席）
   * 时优雅降级，不影响工具面与页面。 */
  const descriptorState = { registered: 0, available: !!(toolHost && typeof toolHost.registerCapabilityDescriptor === 'function') }
  if (registry && Array.isArray(registry.TOOLS) && descriptorState.available) {
    const surface = { standalone: true, embeddable: true, embedPath: mountPath, title: (config && config.title) || 'PPT 工作台' }
    for (const tool of registry.TOOLS) {
      try {
        toolHost.registerCapabilityDescriptor({
          name: tool.name,
          suite: 'ppt',
          capability: tool.name,
          tool: tool.name,
          controlMode: 'interface',
          kind: tool.kind || 'write',
          produces: [],
          consumes: [],
          surface,
        }, { baseUrl: relay.url })
        descriptorState.registered += 1
        disposers.push(() => { try { toolHost.unregisterCapabilityDescriptor(tool.name) } catch { /* 忽略 */ } })
      } catch (error) {
        console.warn('[ppt-workbench] 描述符注册失败 ' + tool.name + ': ' + (error && error.message ? error.message : String(error)))
      }
    }
  }

  /* 自检端点：GET <前缀>/__host__ 直接看工具注册结果，不用翻宿主日志。 */
  if (webServer && typeof webServer.register === 'function') {
    const dispose = webServer.register({
      kind: 'exact',
      path: mountPath + '/__host__',
      handler: (req, res) => {
        const body = JSON.stringify({
          workbench: 'ppt',
          mode: relay.mode,
          url: relay.url,
          editorUrl: relay.editorAvailable === false ? '' : relay.editorUrl,
          editorAvailable: relay.editorAvailable !== false,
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
   * （@capyclaw/portal-hud）补标题/最近使用时间，开不开窗由舞台的内容闸决定。
   * editorAvailable === false 是拆包工作台的 headless 形态（编辑器在可选成员包里，
   * 没装）：没有可开的界面，不记账。 */
  try {
    const portal = relay.editorAvailable === false ? null : await loadPortal()
    if (portal && typeof portal.recordActivity === 'function') {
      portal.recordActivity({
        id: 'ppt-workbench',
        url: relay.editorUrl,
        title: (config && config.title) || 'PPT 工作台',
        kind: 'service',
      })
    }
  } catch { /* 台账失败不影响服务 */ }

  console.log(`[ppt-workbench] ${relay.reused ? '复用已运行的桥' : '桥已就绪'}: ${relay.url}`)
  console.log(`[ppt-workbench] 编辑器: ${relay.editorAvailable === false ? '未安装编辑器成员包（headless）' : relay.editorUrl + '（' + (relay.mode === 'embedded' ? '挂在宿主路由，无端口' : '独立端口') + '）'}`)
  if (runtime) console.log(`[ppt-workbench] runtime=${runtime.runtimeId} work=${workId}`)

  return async () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* 忽略 */ }
    }
    await relay.stop()
    console.log('[ppt-workbench] 桥已停止')
  }
}
