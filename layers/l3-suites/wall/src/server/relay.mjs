/**
 * 展示墙 relay：**业务装配**（HTTP/锁/发现/独立入口由 server/workbench-framework.mjs 提供）。
 *
 * 展示墙是主区的空态选择器：列出已注册的工作台类型，用户点选即显式认领
 * 会话模式（POST /claim）。零工具、零引擎、零文档模型——最精简的工作台实例，
 * 与 browser 同构但没有 Playwright 面。
 *
 * 也可脱离 dsh 独立运行：node server/relay.mjs [--port 39319] [--dir <hostDir>]
 * （standalone 形态没有 portal-hud 注册信息，页面降级为提示。）
 */
import { declareBridge } from '@capyclaw/foundation/abi'
import { CONTRACT_VERSION, PACKAGE_VERSION } from './contract.mjs'
import { DEFAULT_PORT } from './constants.mjs'
import { createWorkbenchRoutes } from './routes/workbench.mjs'
import { createClaimRoute } from './routes/claim.mjs'
import { runIfMain, createWorkbench } from './workbench-framework.mjs'

export { DEFAULT_PORT }

export const startRelay = createWorkbench({
  id: 'wall-workbench',
  title: 'Wall Workbench',
  packageVersion: PACKAGE_VERSION,
  contractVersion: CONTRACT_VERSION,
  /* 展示墙是桥，但不提供文档模型（它是选择器，不是编辑器）。 */
  bridge: declareBridge({ id: 'wall-workbench', model: null }),
  /* 端口不再由业务决定：embedded 形态挂宿主路由，standalone（仅开发）才用 options.port。 */
  basePath: '',
  homeEnv: 'WALL_BRIDGE_HOME',
  defaultHome: '.dsh-wall-bridge',

  createStore: () => ({}),

  /* 静态选择器页 + 显式认领端点。没有 MCP 面（省略 tools 钩子 → relay.tools=null），
   * 也不需要会话缝入：claim 显式带 sid，静态页无会话状态。 */
  routes: (ctx) => [
    ...createWorkbenchRoutes({ packageDir: ctx.packageDir }),
    createClaimRoute(ctx),
  ],

  health: (ctx) => ({
    bridge: 'wall-workbench',
    workbench: ctx.editorUrl,
    selector: true,
    injected: {
      serviceHost: !!ctx.serviceHost,
      workStore: !!(typeof ctx.getWorkStore === 'function' && ctx.getWorkStore()),
    },
  }),

  metrics: () => [
    ['wall_workbench_memory_rss_bytes', process.memoryUsage().rss],
  ],

  resultExtras: (ctx) => ({
    workbenchUrl: ctx.editorUrl,
    mountPath: ctx.mountPath,
  }),
})

/* ---- 独立运行入口（无 dsh 也可手动拉起，供调试/演示）---- */
runIfMain(import.meta.url, async ({ port, dir }) => {
  const relay = await startRelay({
    port: port || DEFAULT_PORT,
    hostDir: dir || process.env.WALL_BRIDGE_HOME || undefined,
  })
  console.log('[wall-workbench] 展示墙:', relay.workbenchUrl, '（浏览器打开即用；standalone 无注册信息，页面降级为提示）')
})