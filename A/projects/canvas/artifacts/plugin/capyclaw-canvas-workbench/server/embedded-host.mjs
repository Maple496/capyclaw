/**
 * @capyclaw/canvas-workbench 宿主插件（cordis 入口，loader 经包名加载本模块）。
 *
 * 承载形态由**基建**决定，业务插件不选端口：
 *   - 有 ctx.webServer（生产）：应用挂到宿主 HTTP 路由前缀下，不监听任何端口，
 *     生命周期随 DSH 启停；前缀由基建给（默认 /capyclaw/canvas）。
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

export const name = 'canvas-workbench-host'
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
  const journalPath = runtime ? path.join(runtime.paths.logs, 'canvas-journal.jsonl') : null
  const backend = storeClient ? new WorkspaceBackend({ client: storeClient, workId, journalPath }) : null
  const hostDir = (config && config.hostDir)
    || runtime?.paths?.contentState
    || process.env.CANVAS_BRIDGE_HOME
    || path.join(os.homedir(), '.dsh-canvas-bridge')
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
  const mountPath = (config && config.mountPath) || '/capyclaw/canvas'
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

  /* 工具面：注册进宿主原生工具注册表，名字保持 canvas_*（不再有 mcp__canvas__ 前缀）。
     DSH 的 ToolDefinition 是 name / description / parameters(JSON Schema) /
     output { schema, render } / execute；缺 output 时 register 直接抛 TypeError
     （2026-11-09 实测：27 个工具全部没出现，就是这里抛的）。逐个 try 保证一个工具
     的 schema 不被支持时，其余工具照常注册。 */
  const disposers = []
  const registry = relay.tools
  const tools = safeGet(ctx, 'tools')
  const toolState = { registered: [], errors: [], hasTools: !!(tools && typeof tools.register === 'function') }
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
        const dispose = tools.register({
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
          output: {
            schema: OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: toolText(value) }],
          },
          execute: async (args) => registry.TOOL_IMPL[tool.name](args || {}),
        })
        if (typeof dispose === 'function') disposers.push(dispose)
        toolState.registered.push(tool.name)
      } catch (error) {
        toolState.errors.push(`${tool.name}: ${error && error.message ? error.message : String(error)}`)
      }
    }
    if (toolState.errors.length) console.warn('[canvas-workbench] 工具注册失败 ' + toolState.errors.length + ' 个: ' + toolState.errors.join(' | '))
  } else if (registry) {
    console.log('[canvas-workbench] 提示：宿主没有 tools 服务，工具面未注册（只提供编辑器页面）')
  }

  /* 自检端点：GET <前缀>/__host__ 直接看工具注册结果，不用翻宿主日志。 */
  if (webServer && typeof webServer.register === 'function') {
    const dispose = webServer.register({
      kind: 'exact',
      path: mountPath + '/__host__',
      handler: (req, res) => {
        const body = JSON.stringify({
          workbench: 'canvas',
          mode: relay.mode,
          url: relay.url,
          editorUrl: relay.editorUrl,
          mountPath,
          tools: toolState,
        }, null, 2)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(body)
      },
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  /* 端口台账（浮标）：embedded 形态没有端口，记 url 即可，浮标点开还是这扇窗。 */
  try {
    const portal = await loadPortal()
    if (portal && typeof portal.recordActivity === 'function') {
      portal.recordActivity({
        id: 'canvas-workbench',
        url: relay.editorUrl,
        title: (config && config.title) || 'Canvas 工作台',
        kind: 'service',
      })
    }
  } catch { /* 台账失败不影响服务 */ }

  console.log(`[canvas-workbench] ${relay.reused ? '复用已运行的桥' : '桥已就绪'}: ${relay.url}`)
  console.log(`[canvas-workbench] 编辑器: ${relay.editorUrl}（${relay.mode === 'embedded' ? '挂在宿主路由，无端口' : '独立端口'}）`)
  if (runtime) console.log(`[canvas-workbench] runtime=${runtime.runtimeId} work=${workId}`)

  return async () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* 忽略 */ }
    }
    await relay.stop()
    console.log('[canvas-workbench] 桥已停止')
  }
}
