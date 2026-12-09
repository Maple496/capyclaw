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
import fs from 'node:fs'
import { declareBridge } from '@capyclaw/foundation/abi'
import { createSessionDispatch, bindToolsToCallerSession, currentSession } from '@capyclaw/document-workbench/session-context'
import { createSessionModeRegistry, bindToolsToSessionMode } from '@capyclaw/plugin-kit/store/session-mode'
import { createBrowserEngine, readEnginePrefs, resolveEngineConfig, resolveHeadlessPolicy } from './engine.mjs'
import { createProcessOps, reapOrphanBrowsers } from './orphans.mjs'
import { createSessionEngines } from './session-engines.mjs'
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
  /* 端口不再由业务决定：embedded 形态挂宿主路由，standalone（仅开发）才用 options.port。 */
  basePath: '',
  homeEnv: 'BROWSER_BRIDGE_HOME',
  defaultHome: '.dsh-browser-bridge',
  contract: { version: CONTRACT_VERSION, inspect: inspectContractSnapshots, describe: describeMismatch },

  createStore: () => ({}),
  createAssetStore: ({ hostDir }) => createFileAssetStore({ dir: path.join(hostDir, 'assets') }),

  /* 引擎是业务资源：懒启动、登录态持久化。
     有头/无头裁决见 engine.mjs resolveHeadlessPolicy：嵌入式（有 serviceHost，挂主区）
       **强制无头**——用户契约「浏览器只在主区镜像、不弹外部窗口」；有头偏好
       （<hostDir>/engine.json）在嵌入式不再生效，登录/验证码走主区镜像 + /api/input 回放。
       显式环境变量 DSH_BROWSER_HEADLESS 是两种形态的调试逃生口。
       standalone（开发/调试，无 serviceHost）保持旧优先级：偏好 > cordis 配置 > 默认有头。
     F2 每会话隔离：每个会话各持一个引擎（独立 profile/标签页/动作队列），
     会话身份由 createSessionDispatch（HTTP）/ bindToolsToCallerSession（工具）缝入 ALS。 */
  prepare: async (ctx) => {
    const config = resolveEngineConfig(process.env, ctx.engineConfig)
    config.headless = resolveHeadlessPolicy({
      env: process.env,
      serviceHost: ctx.serviceHost || null,
      engineConfig: ctx.engineConfig || null,
      prefs: readEnginePrefs(ctx.hostDir),
    })
    /* 注入引擎（测试/旧装配）时全会话共享该实例，避免测试真起浏览器。 */
    const injected = ctx.engine || null
    /* 孤儿兜底（服务级）：上次宿主崩溃/被强杀时，各会话的浏览器可能还活着并占着
       profile 锁。启动后延时扫一遍各会话 profile 的「真孤儿」（父进程已死）。
       只杀真孤儿，不碰别的活宿主；注入引擎的测试形态跳过。best-effort。 */
    /* 进程端口只用于「孤儿清扫」这类可选项：没有端口就整段跳过，不影响服务就绪。 */
    const processOps = ctx.processOps || (ctx.exec?.spawn ? createProcessOps({ spawnFn: ctx.exec.spawn }) : null)
    if (config.reapOrphans && !injected && processOps) {
      /* 放后台且不 await：Windows 枚举一次进程约 800ms，不能拖慢服务就绪；
         真撞 profile 锁时引擎启动路径会强制清扫并重试，这里只做顺手清理。 */
      setTimeout(async () => {
        try {
          const sessionsDir = path.join(ctx.hostDir, 'sessions')
          const profileDirs = fs.existsSync(sessionsDir)
            ? fs.readdirSync(sessionsDir, { withFileTypes: true })
              .filter((d) => d.isDirectory())
              .map((d) => path.join(sessionsDir, d.name, 'profile'))
            : []
          const swept = await reapOrphanBrowsers({
            profileDirs,
            processOps,
          })
          if (swept.killed.length) console.log(`[browser-workbench] 清理孤儿浏览器进程 ${swept.killed.length} 个（上次宿主未正常退出）`)
        } catch { /* 枚举失败不影响服务 */ }
      }, 2000).unref?.()
    }
    const sessionEngines = createSessionEngines({
      hostDir: ctx.hostDir,
      config,
      /* 引擎的孤儿清理/内核安装都要进程端口：统一从 workbench ctx（relayOptions.exec）注入。 */
      createEngine: injected ? () => injected : (opts) => createBrowserEngine({ ...opts, exec: ctx.exec }),
    })
    /* 兼容句柄：health/metrics/resultExtras 等进程级诊断仍拿一个引擎实例（default 会话）。 */
    const engine = injected || await sessionEngines.forSession('default')
    return { sessionEngines, engine }
  },

  routes: (ctx) => {
    const many = (value) => (Array.isArray(value) ? value : [value])
    const out = [...many(createMcpRoutes({ getMcpHandler: () => ctx.getMcpHandler?.() }))]
    if (ctx.assetService?.mount) out.push(...many(ctx.assetService.mount(ctx.app, { store: ctx.assetStore })))
    else if (ctx.assetStore) out.push(...many(createAssetRoutes({ assetStore: ctx.assetStore })))
    out.push(...many(createWorkbenchRoutes({ packageDir: ctx.packageDir })))
    out.push(...many(createApiRoutes({ getEngine: (req) => ctx.sessionEngines.forSession(req.sessionId || ''), embedded: !!ctx.serviceHost })))
    /* 外层只做一件事：从 URL 的 /s/<sid> 段定下这次请求属于哪个会话（ALS），
     * 内层路由/引擎解析都在该会话上下文里跑。browser 无文档 store，stores 传 null。 */
    return [createSessionDispatch(out, null)]
  },

  tools: async (ctx) => {
    try {
      const tools = await import('./tools.mjs')
      /* F2：绑定解析器而非实例——每次工具调用现场按调用者会话（ALS）解析引擎。 */
      tools.setEngine(() => ctx.sessionEngines.current())
      const registry = tools.createRegistry(tools.CAPABILITIES, {
        enabled: ctx.capabilities,
        toolHost: ctx.toolHost,
        serverBaseUrl: ctx.editorUrl,
      })
      ctx.capabilitiesList = registry.CAPABILITIES || []
      /* 能力路由卡（docs/能力路由规范.md）：registry 在本地构建，卡来自 tools 模块；
       * 挂上后 tool-host 注册工具面时即声明给 modeGate → 未锁定会话的系统提示路由表。 */
      if (tools.ROUTING) registry.ROUTING = tools.ROUTING
      /* F3：工具写闸——非 read 工具执行前认领本会话为 browser（已固化为别的工作台则硬拒）。
       * 必须在会话缝入之前包：那样守卫跑在调用者会话的 ALS 上下文里（currentSession 由本装配处注入）。 */
      bindToolsToSessionMode(registry, { kind: 'browser', modeRegistry: createSessionModeRegistry(ctx.getWorkStore), currentSession })
      /* 工具调用不经过 HTTP：会话身份从执行上下文（exec.agent.session.id）来，
       * 这样会话 A 的工具只会动 A 的那个浏览器，不受「谁在最前面」影响。 */
      return { ...bindToolsToCallerSession(registry), exemptTool: (name) => name === 'browser_capabilities' }
    } catch (e) {
      /* 工具面装不上就别装作健康：服务起、/healthz 绿、tools/list 空是最难查的一种坏。 */
      console.error('[browser-workbench] 工具面装载失败（先跑 npm run build 生成 artifacts）:', e.message)
      throw new Error(`browser-workbench 工具面装载失败：${e.message}（先跑 npm run build 生成 artifacts）`)
    }
  },

  instructions: (ctx) => serverInstructions(ctx.editorUrl, {
    tools: ctx.tools || [],
    capabilities: ctx.capabilitiesList || [],
  }),

  health: (ctx) => {
    const status = ctx.engine.status()
    return {
      bridge: 'browser-workbench',
      workbench: ctx.editorUrl,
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
    workbenchUrl: ctx.editorUrl,
    mcpUrl: `${ctx.url || ctx.editorUrl}mcp`,
    engine: ctx.engine,
  }),

  /* 停服前先关掉所有会话的浏览器，避免僵尸进程。 */
  beforeStop: async (ctx) => {
    try { await ctx.sessionEngines.closeAll() } catch { /* 浏览器已退出时忽略 */ }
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
