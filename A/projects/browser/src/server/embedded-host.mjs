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

export async function apply(ctx, config) {
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { startRelay, DEFAULT_PORT } = await import('./relay.mjs')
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
  }
  if (webServer) {
    relayOptions.webServer = webServer
    relayOptions.mountPrefix = mountPath
  } else {
    relayOptions.port = (config && Number(config.port)) || DEFAULT_PORT
  }
  const relay = await startRelay(relayOptions)

  /* 工具面：直接注册进宿主，名字保持 browser_*（不再有 mcp__browser__ 前缀）。 */
  const disposers = []
  const registry = relay.tools
  const tools = safeGet(ctx, 'tools')
  if (registry && Array.isArray(registry.TOOLS) && tools && typeof tools.register === 'function') {
    for (const tool of registry.TOOLS) {
      const dispose = tools.register({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        execute: (args) => registry.TOOL_IMPL[tool.name](args),
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    }
  } else if (registry) {
    console.log('[browser-workbench] 提示：宿主没有 tools 服务，工具面未注册（只提供工作台页面）')
  }

  /* 端口台账（浮标）：embedded 形态没有端口，记 url 即可。 */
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
