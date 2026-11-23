/**
 * Canvas 桥 relay：**业务装配**（HTTP/MCP/锁/发现/独立入口由 server/workbench-framework.mjs 提供）。
 *
 * 本文件只回答「Canvas 工作台对外提供什么」：
 *   - 存储：BridgeStore（文件或 workspace backend）
 *   - 路由：MCP / 编辑器静态页 / 导出 / 视图投影 / 桥端点 / 资产
 *   - 工具：tools.mjs 的 CAPABILITIES → registry（进程内直连 store）
 *   - 健康与指标：doc / words / seq 等 Canvas 语义字段
 *
 * 也可脱离 dsh 独立运行：node server/relay.mjs [--port 39313] [--dir <hostDir>]
 */
import path from 'node:path'
import { existsSync } from 'node:fs'
import { declareBridge, DOC_MODEL_VERSION } from '@capyclaw/foundation/abi'
import { isOwnerLive, isShadowOwner, ownerState, ownerStatus } from '@capyclaw/document-workbench/session'
import { createShadowManager } from '@capyclaw/plugin-kit/editor/shadow'
import { CONTRACT_VERSION, PACKAGE_VERSION } from './contract.mjs'
import { BASE_PATH, DEFAULT_PORT } from './constants.mjs'
import { createAssetRoutes } from './routes/assets.mjs'
import { createFileAssetStore } from './shared/asset-service.mjs'
import { createEditorRoutes } from './routes/editor.mjs'
import { createMcpRoutes } from './routes/mcp.mjs'
import { createExportRoutes } from './routes/export.mjs'
import { createViewRoutes } from './routes/view.mjs'
import { createBridgeRoutes } from './routes/bridge.mjs'
import { createSessionRoutes } from './routes/session.mjs'
import { createSessionDispatch, bindToolsToCallerSession } from './session-context.mjs'
import { createSessionModeRegistry, bindToolsToSessionMode } from '@capyclaw/document-workbench/session-mode'
import { SessionStores, createSessionStoreFacade } from './store/sessions.mjs'
import { serverInstructions } from './mcp/instructions.mjs'
import { inspectContractSnapshots, describeMismatch } from './contract-snapshots.mjs'
import { getTuning } from './tuning.mjs'
import { wordCountOf, memoByDoc } from '../core/doc.js'
import { createRuntimeStoreClient, loadRuntimeContext } from './infra/runtime/context.mjs'
import { WorkspaceBackend } from './infra/workspace/manager.mjs'
import { projectCanvasCheckpoint } from './store/shape.mjs'
import { createWorkbench, runIfMain } from './workbench-framework.mjs'

export { DEFAULT_PORT, BASE_PATH }

const liveOwner = (doc) => isOwnerLive(doc)

/* 每实例状态一律挂 ctx，不用模块级变量——同进程多个 relay 实例（embedded+standalone、
 * HMR 重载）共享模块级变量会互相覆盖 store/影子管理器。SessionStores 经门面 __stores
 * 取回（ctx.store.__stores），影子管理器/定时器挂 ctx.shadowManager/ctx.shadowTimer。 */
const storesOf = (ctx) => ctx.store.__stores

function reconcileShadow(ctx) {
  try {
    const sessionStores = storesOf(ctx)
    const shadowManager = ctx.shadowManager
    if (!shadowManager || !sessionStores) return
    const keys = new Set(['default', sessionStores.activeSession(), ...sessionStores.sessions()])
    for (const sid of keys) {
      /* 只读投影：不复活被空闲驱逐的实例（旧实现 forSession(sid).get() 每 5s 重建每个会话
       * 并刷新 idle 钟，驱逐永不生效、内存无界）。被驱逐会话从元数据快照仍对账得到。 */
      const info = sessionStores.reconcileInfo(sid)
      if (!info) continue
      const url = sid === 'default' ? ctx.editorUrl : `${ctx.editorUrl}s/${sid}/`
      shadowManager.reconcile(sid, url, info)
    }
  } catch (e) {
    console.log('[canvas-workbench] shadow reconcile error:', e.message)
  }
}

/* 影子可用性只读投影（/status 附加字段 shadow_display，表面生命周期标准 §7）。
 * MCP 进程无法直调 shadowManager，经此投影观察：装配了管理器且未 fail-safe
 * 禁用 → available；playwright-core/Chromium 缺席 → disabled。截图兜底据此区分
 * 「影子还没起（稍后重试/打开面板）」与「无头截图不可用（给恢复办法）」。
 * 管理器缺席（shadowDisplay 关闭或编辑器资产缺失）→ available:false 且 disabled:false。 */
function shadowDisplayOf(ctx) {
  const manager = ctx.shadowManager
  if (!manager || typeof manager.state !== 'function') return { available: false, disabled: false }
  const state = manager.state()
  return {
    available: !state.disabled && !state.disposed,
    disabled: !!state.disabled,
  }
}

export const startRelay = createWorkbench({
  id: 'canvas-workbench',
  title: 'Canvas Workbench',
  packageVersion: PACKAGE_VERSION,
  contractVersion: CONTRACT_VERSION,
  /* 标准声明：这个工作台提供编辑器权威桥 + 文档模型（见 foundation/abi/bridge.mjs）。
   * suite 清单的 provides.capabilities 与 healthz 的 bridgeInfo 都从这里派生。 */
  bridge: declareBridge({ id: 'canvas-workbench', model: DOC_MODEL_VERSION }),
  /* 端口不再由业务决定：embedded 形态挂宿主路由，standalone（仅开发）才用 options.port。 */
  basePath: BASE_PATH,
  homeEnv: 'CANVAS_BRIDGE_HOME',
  defaultHome: '.dsh-canvas-bridge',
  getTuning,
  contract: { version: CONTRACT_VERSION, inspect: inspectContractSnapshots, describe: describeMismatch },

  /* 每会话一份 doc：这里返回的是「门面」，真正的 store 在请求发生时才按会话
   * 解析（见 store/sessions.mjs）。workspace 后端把文档键在 work 上，仍是单文档。 */
  createStore: ({ hostDir, backend }) => {
    const stores = new SessionStores({ hostDir, backend })
    return createSessionStoreFacade(stores)
  },

  createAssetStore: ({ hostDir }) => createFileAssetStore({ dir: path.join(hostDir, 'assets') }),

  /* 通用作品底座（@capyclaw/work-store）：宿主 provide 了 ctx.workStore 时，把懒解析器
   * 塞进 SessionStores，doc 即落 SQLite 作品库；没有则保持文件后端（行为不变）。
   * prepare 在 createStore 之后、首个请求之前运行，此时底座服务通常已就绪。 */
  prepare: (ctx) => {
    const sessionStores = storesOf(ctx)
    if (sessionStores && typeof ctx.getWorkStore === 'function') sessionStores.setWorkStore(ctx.getWorkStore)
    return {}
  },

  routes: (ctx) => {
    const sessionStores = storesOf(ctx)
    const many = (value) => (Array.isArray(value) ? value : [value])
    const editorDir = path.join(ctx.packageDir, 'editor')
    /* F：会话模式锁的底座解析器（works.db 单一真源）。底座缺席 → 守卫跳过。 */
    const modeRegistry = createSessionModeRegistry(ctx.getWorkStore)
    const handlers = [
      /* 会话归属端点：编辑器窗口加载/聚焦时上报自己属于哪个会话。 */
      ...many(createSessionRoutes({ stores: sessionStores, basePath: BASE_PATH })),
      ...many(createMcpRoutes({ getMcpHandler: () => ctx.getMcpHandler?.() })),
      ...(ctx.assetService?.mount
        ? many(ctx.assetService.mount(ctx.app, { store: ctx.assetStore, basePath: BASE_PATH }))
        : (ctx.assetStore ? many(createAssetRoutes({ assetStore: ctx.assetStore, basePath: BASE_PATH })) : [])),
      ...many(createEditorRoutes({ editorDir, editorHost: ctx.editorHost })),
      ...many(createExportRoutes({ exportsDir: path.join(ctx.hostDir, 'exports'), basePath: BASE_PATH })),
      /* view 路由先于 bridge：轻量投影走自己的端点，不被桥主端点吞掉。 */
      ...many(createViewRoutes({ store: ctx.store, basePath: BASE_PATH })),
      ...many(createBridgeRoutes({ store: ctx.store, modeRegistry, getShadowDisplay: () => shadowDisplayOf(ctx) })),
    ]
    /* 外层只做一件事：定下这次请求属于哪个会话，然后按原顺序交给内层。 */
    return [createSessionDispatch(handlers, sessionStores)]
  },

  tools: async (ctx) => {
    try {
      const tools = await import('./tools.mjs')
      /* 进程内直连：MCP 工具与 store 同进程时，镜像读/回执等待不再走回环 HTTP。
       * ctx.store 是会话门面——每次 .get()/.push() 现场按当前会话（ALS）解析。 */
      tools.setLocalSession?.(ctx.store)
      /* 影子可用性探针：进程内 getStatus 据此补 shadow_display，与 HTTP /status
       * 的 projectStatus 投影对齐。闭包延迟读 ctx.shadowManager（onListening 才建）。 */
      tools.setShadowProbe?.(() => shadowDisplayOf(ctx))
      const registry = tools.createRegistry(tools.CAPABILITIES, { enabled: ctx.capabilities, toolHost: ctx.toolHost })
      ctx.capabilitiesList = registry.CAPABILITIES || []
      /* F：工具写闸——非 read 工具执行前认领本会话为 canvas（已固化为别的工作台则硬拒）。
       * 必须在会话缝入之前包：那样守卫跑在调用者会话的 ALS 上下文里。 */
      bindToolsToSessionMode(registry, { kind: 'canvas', modeRegistry: createSessionModeRegistry(ctx.getWorkStore) })
      /* 工具调用不经过 HTTP：会话身份从执行上下文（exec.agent.session.id）来，
       * 这样会话 A 的工具只会改 A 的那份 doc，不受「谁在最前面」影响。 */
      return { ...bindToolsToCallerSession(registry), exemptTool: (name) => name === 'canvas_capabilities' }
    } catch (e) {
      /* 工具面装不上就别装作健康：服务起、/healthz 绿、tools/list 空是最难查的一种坏。 */
      console.error('[canvas-workbench] 工具面装载失败（先跑 npm run build 生成 artifacts）:', e.message)
      throw new Error(`canvas-workbench 工具面装载失败：${e.message}（先跑 npm run build 生成 artifacts）`)
    }
  },

  instructions: (ctx) => serverInstructions(ctx.editorUrl, {
    tools: ctx.tools || [],
    capabilities: ctx.capabilitiesList || [],
  }),

  /* health/metrics 可能被宿主周期抓取：words 按镜像引用 memo。 */
  health: (ctx) => {
    const wordsOf = memoByDoc(wordCountOf)
    const doc = ctx.store.get()
    const owner = ownerStatus(doc)
    return {
      bridge: 'canvas-workbench',
      editor: ctx.editorUrl,
      editorConnected: isOwnerLive(doc),
      /* 标准状态机：unclaimed / live / stale。调用方不必再数 applied_seq 猜桥是否断。 */
      editorState: ownerState(doc),
      editorOwner: owner,
      pendingAge: ctx.store.pendingAge ? ctx.store.pendingAge() : 0,
      hasDoc: !!(doc.doc && Array.isArray(doc.doc.main) && doc.doc.main.length),
      words: wordsOf(doc.doc),
      seq: doc.seq | 0,
      appliedSeq: doc.applied_seq | 0,
      stateSeq: doc.state_seq | 0,
      lastError: doc.error || '',
      injected: {
        serviceHost: !!ctx.serviceHost,
        toolHost: !!ctx.toolHost,
        editorHost: !!ctx.editorHost,
        assets: !!ctx.assetStore,
      },
    }
  },

  metrics: (ctx) => {
    const wordsOf = memoByDoc(wordCountOf)
    const doc = ctx.store.get()
    return [
      ['canvas_workbench_words', wordsOf(doc.doc)],
      ['canvas_workbench_seq', doc.seq | 0],
      ['canvas_workbench_applied_seq', doc.applied_seq | 0],
      ['canvas_workbench_state_seq', doc.state_seq | 0],
      ['canvas_workbench_editor_connected', liveOwner(doc) ? 1 : 0],
      ['canvas_workbench_shot_req', doc.shot_req | 0],
      ['canvas_workbench_memory_rss_bytes', process.memoryUsage().rss],
    ]
  },

  /* bridge-client 在 import 时读 CANVAS_BRIDGE_URL，必须先设 env 再装工具。 */
  onListening: (ctx, info, url) => {
    process.env.CANVAS_BRIDGE_URL = url
    /* 影子显示器：编辑器打包在 workbench/editor/，index.html 存在且 tuning 允许时启用。
     * manager 自身 fail-safe——解析不到 playwright-core / Chromium 时自动禁用。 */
    const tuning = getTuning()
    if (tuning.shadowDisplay !== false && existsSync(path.join(ctx.packageDir, 'editor', 'index.html'))) {
      ctx.shadowManager = createShadowManager({
        log: (message) => console.log(message),
        maxConcurrent: Number(tuning.shadowMaxConcurrent) || 4,
      })
      ctx.shadowTimer = setInterval(() => reconcileShadow(ctx), Number(tuning.shadowReconcileMs) || 5000)
      ctx.shadowTimer.unref?.()
    }
  },

  /* 停机回收：清对账定时器、关停所有影子 browser（不留孤儿进程）。 */
  beforeStop: async (ctx) => {
    if (ctx.shadowTimer) { clearInterval(ctx.shadowTimer); ctx.shadowTimer = null }
    /* 卸载会话缓存的空闲驱逐定时器（数据已落盘）。 */
    try { storesOf(ctx)?.dispose?.() } catch { /* ignore */ }
    if (ctx.shadowManager) {
      try { await ctx.shadowManager.dispose() } catch { /* ignore */ }
      ctx.shadowManager = null
    }
  },
})

/* ---- 独立运行入口（无 dsh 也可手动拉起，供调试/演示）---- */
runIfMain(import.meta.url, async ({ port, dir }) => {
  /* 独立服务形态也要接上 runtime 的 workspace（有 runtime 上下文时）。 */
  const runtime = loadRuntimeContext()
  const workId = runtime?.workId || 'main'
  const client = runtime ? createRuntimeStoreClient(runtime, { workId }) : null
  const backend = client
    ? new WorkspaceBackend({
        client,
        workId,
        journalPath: runtime.paths?.logs ? path.join(runtime.paths.logs, 'canvas-journal.jsonl') : null,
        project: projectCanvasCheckpoint,
      })
    : null
  const relay = await startRelay({
    port: port || DEFAULT_PORT,
    hostDir: dir || process.env.CANVAS_BRIDGE_HOME || runtime?.paths?.contentState || undefined,
    backend,
  })
  console.log('[canvas-workbench] 桥:', relay.url)
  console.log('[canvas-workbench] 编辑器:', relay.editorUrl, '(浏览器打开即用)')
  console.log('[canvas-workbench] MCP 端点:', relay.url.replace(BASE_PATH, '/mcp'))
})
