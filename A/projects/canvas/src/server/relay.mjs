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
import { declareBridge, DOC_MODEL_VERSION } from '@capyclaw/foundation/abi'
import { isOwnerLive, ownerState, ownerStatus } from '@capyclaw/document-workbench/session'
import { BridgeStore } from './store.mjs'
import { CONTRACT_VERSION, PACKAGE_VERSION } from './contract.mjs'
import { BASE_PATH, DEFAULT_PORT } from './constants.mjs'
import { createAssetRoutes } from './routes/assets.mjs'
import { createFileAssetStore } from './shared/asset-service.mjs'
import { createEditorRoutes } from './routes/editor.mjs'
import { createMcpRoutes } from './routes/mcp.mjs'
import { createExportRoutes } from './routes/export.mjs'
import { createViewRoutes } from './routes/view.mjs'
import { createBridgeRoutes } from './routes/bridge.mjs'
import { serverInstructions } from './mcp/instructions.mjs'
import { inspectContractSnapshots, describeMismatch } from './contract-snapshots.mjs'
import { getTuning } from './tuning.mjs'
import { wordCountOf, memoByDoc } from '../core/doc.js'
import { createRuntimeStoreClient, loadRuntimeContext } from './infra/runtime/context.mjs'
import { WorkspaceBackend } from './infra/workspace/manager.mjs'
import { createWorkbench, runIfMain } from './workbench-framework.mjs'

export { DEFAULT_PORT, BASE_PATH }

const liveOwner = (doc) => isOwnerLive(doc)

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

  createStore: ({ hostDir, backend }) => (backend
    ? new BridgeStore({ backend })
    : new BridgeStore(path.join(hostDir, 'state.json'))),

  createAssetStore: ({ hostDir }) => createFileAssetStore({ dir: path.join(hostDir, 'assets') }),

  routes: (ctx) => {
    const many = (value) => (Array.isArray(value) ? value : [value])
    const editorDir = path.join(ctx.packageDir, 'editor')
    const out = []
    out.push(...many(createMcpRoutes({ getMcpHandler: () => ctx.getMcpHandler?.() })))
    if (ctx.assetService?.mount) out.push(...many(ctx.assetService.mount(ctx.app, { store: ctx.assetStore, basePath: BASE_PATH })))
    else if (ctx.assetStore) out.push(...many(createAssetRoutes({ assetStore: ctx.assetStore, basePath: BASE_PATH })))
    out.push(...many(createEditorRoutes({ editorDir, editorHost: ctx.editorHost })))
    out.push(...many(createExportRoutes({ exportsDir: path.join(ctx.hostDir, 'exports'), basePath: BASE_PATH })))
    /* view 路由先于 bridge：轻量投影走自己的端点，不被桥主端点吞掉。 */
    out.push(...many(createViewRoutes({ store: ctx.store, basePath: BASE_PATH })))
    out.push(...many(createBridgeRoutes({ store: ctx.store })))
    return out
  },

  tools: async (ctx) => {
    try {
      const tools = await import('./tools.mjs')
      /* 进程内直连：MCP 工具与 store 同进程时，镜像读/回执等待不再走回环 HTTP。 */
      tools.setLocalSession?.(ctx.store)
      const registry = tools.createRegistry(tools.CAPABILITIES, { enabled: ctx.capabilities, toolHost: ctx.toolHost })
      ctx.capabilitiesList = registry.CAPABILITIES || []
      return { ...registry, exemptTool: (name) => name === 'canvas_capabilities' }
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
