/**
 * Browser 桥 relay：**业务装配**（HTTP/MCP/锁/发现/独立入口由 server/workbench-framework.mjs 提供）。
 *
 * 本文件只回答「浏览器工作台对外提供什么」：
 *   - 引擎：Playwright（懒启动、登录态持久化；生命周期归本进程）
 *   - 路由：MCP / 工作台静态页 / 演示页 / 工作台 API（status|screenshot|snapshot|navigate|tabs|control）
 *   - 工具：tools.mjs 的 CAPABILITIES → registry（注入引擎与 serverBaseUrl）
 *   - 健康与指标：engine / tabs / actions 等浏览器语义字段
 *
 * 也可脱离 dsh 独立运行：node server/relay.mjs [--port 39315] [--dir <hostDir>]
 */
import path from 'node:path'
import { declareBridge } from '@capyclaw/foundation/abi'
import { createBrowserEngine, readEnginePrefs, resolveEngineConfig } from './engine.mjs'
import { CONTRACT_VERSION, PACKAGE_VERSION } from './contract.mjs'
import { DEFAULT_PORT } from './constants.mjs'
import { createMcpRoutes } from './routes/mcp.mjs'
import { createWorkbenchRoutes } from './routes/workbench.mjs'
import { createApiRoutes } from './routes/api.mjs'
import { createAssetRoutes, createFileAssetStore } from './shared/asset-service.mjs'
import { serverInstructions } from './mcp/instructions.mjs'
import { inspectContractSnapshots, describeMismatch } from './contract-snapshots.mjs'
import { runIfMain, createWorkbench } from './workbench-framework.mjs'

export { DEFAULT_PORT }

export const startRelay = createWorkbench({
  id: 'browser-workbench',
  title: 'Browser Workbench',
  packageVersion: PACKAGE_VERSION,
  contractVersion: CONTRACT_VERSION,
  /* 浏览器工作台是桥，但不提供文档模型（没有稳定元素寻址需求）。 */
  bridge: declareBridge({ id: 'browser-workbench', model: null }),
  port: DEFAULT_PORT,
  basePath: '',
  homeEnv: 'BROWSER_BRIDGE_HOME',
  defaultHome: '.dsh-browser-bridge',
  contract: { version: CONTRACT_VERSION, inspect: inspectContractSnapshots, describe: describeMismatch },

  createStore: () => ({}),
  createAssetStore: ({ hostDir }) => createFileAssetStore({ dir: path.join(hostDir, 'assets') }),

  /* 引擎是业务资源：懒启动、有头可见、登录态持久化。
     有头/无头优先级：显式环境变量 > 工作台里点过的偏好（<hostDir>/engine.json）> 默认有头。 */
  prepare: async (ctx) => {
    if (ctx.engine) return { engine: ctx.engine }
    const config = resolveEngineConfig(process.env, ctx.engineConfig)
    if (!process.env.DSH_BROWSER_HEADLESS) {
      const prefs = readEnginePrefs(ctx.hostDir)
      if (typeof prefs.headless === 'boolean') config.headless = prefs.headless
    }
    return { engine: await createBrowserEngine({ hostDir: ctx.hostDir, config }) }
  },

  routes: (ctx) => {
    const many = (value) => (Array.isArray(value) ? value : [value])
    const out = [...many(createMcpRoutes({ getMcpHandler: () => ctx.getMcpHandler?.() }))]
    if (ctx.assetService?.mount) out.push(...many(ctx.assetService.mount(ctx.app, { store: ctx.assetStore })))
    else if (ctx.assetStore) out.push(...many(createAssetRoutes({ assetStore: ctx.assetStore })))
    out.push(...many(createWorkbenchRoutes({ packageDir: ctx.packageDir })))
    out.push(...many(createApiRoutes({ engine: ctx.engine })))
    return out
  },

  tools: async (ctx) => {
    try {
      const tools = await import('./tools.mjs')
      tools.setEngine(ctx.engine)
      const registry = tools.createRegistry(tools.CAPABILITIES, {
        enabled: ctx.capabilities,
        toolHost: ctx.toolHost,
        serverBaseUrl: `http://127.0.0.1:${ctx.port}/`,
      })
      ctx.capabilitiesList = registry.CAPABILITIES || []
      return { ...registry, exemptTool: (name) => name === 'browser_capabilities' }
    } catch (e) {
      /* 工具面装不上就别装作健康：服务起、/healthz 绿、tools/list 空是最难查的一种坏。 */
      console.error('[browser-workbench] 工具面装载失败（先跑 npm run build 生成 artifacts）:', e.message)
      throw new Error(`browser-workbench 工具面装载失败：${e.message}（先跑 npm run build 生成 artifacts）`)
    }
  },

  instructions: (ctx) => serverInstructions(`http://127.0.0.1:${ctx.port}/`, {
    tools: ctx.tools || [],
    capabilities: ctx.capabilitiesList || [],
  }),

  health: (ctx) => {
    const status = ctx.engine.status()
    return {
      bridge: 'browser-workbench',
      workbench: `http://127.0.0.1:${ctx.port}/`,
      engine: {
        running: status.running,
        launching: status.launching,
        headless: status.headless,
        channel: status.channel,
        tabs: status.tabs.length,
      },
      capabilities: {
        engine: 'playwright',
        headless: status.headless,
        evaluate: status.evaluateEnabled,
        persistentProfile: true,
      },
      actions: status.counters.actions,
      errors: status.counters.errors,
      injected: {
        serviceHost: !!ctx.serviceHost,
        toolHost: !!ctx.toolHost,
        assets: !!ctx.assetStore,
      },
    }
  },

  metrics: (ctx) => {
    const status = ctx.engine.status()
    return [
      ['browser_workbench_engine_running', status.running ? 1 : 0],
      ['browser_workbench_tabs', status.tabs.length],
      ['browser_workbench_actions_total', status.counters.actions],
      ['browser_workbench_errors_total', status.counters.errors],
      ['browser_workbench_snapshots_total', status.counters.snapshots],
      ['browser_workbench_memory_rss_bytes', process.memoryUsage().rss],
    ]
  },

  /* 历史返回形状：工作台 URL / MCP URL / 引擎句柄。 */
  resultExtras: (ctx) => ({
    workbenchUrl: ctx.url || `http://127.0.0.1:${ctx.port}/`,
    mcpUrl: `${ctx.url || `http://127.0.0.1:${ctx.port}/`}mcp`,
    engine: ctx.engine,
  }),

  /* 停服前先关浏览器，避免僵尸进程。 */
  beforeStop: async (ctx) => {
    try { await ctx.engine.close() } catch { /* 浏览器已退出时忽略 */ }
  },
})

/* ---- 独立运行入口（无 dsh 也可手动拉起，供调试/演示）---- */
runIfMain(import.meta.url, async ({ port, dir }) => {
  const relay = await startRelay({
    port: port || DEFAULT_PORT,
    hostDir: dir || process.env.BROWSER_BRIDGE_HOME || undefined,
  })
  console.log('[browser-workbench] 工作台:', relay.workbenchUrl, '(浏览器打开即用)')
  console.log('[browser-workbench] MCP 端点:', relay.mcpUrl)
  console.log('[browser-workbench] 引擎: Playwright', relay.engine.config.headless ? '（无头）' : '（有头可见，首次导航时启动）')
})
