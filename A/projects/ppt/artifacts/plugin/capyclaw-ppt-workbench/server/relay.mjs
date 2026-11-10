/**
 * PPT 桥 relay：**业务装配**（HTTP/MCP/锁/发现/独立入口由 server/workbench-framework.mjs 提供）。
 *
 * 本文件只回答「PPT 工作台对外提供什么」：
 *   - 存储：BridgeStore（文件或 workspace backend）
 *   - 路由：MCP / 资产 / 编辑器静态页 / 导入 / 桥端点
 *   - 工具：tools.mjs 的 CAPABILITIES → registry
 *   - 健康与指标：deck / slide / seq 等 PPT 语义字段
 *   - 崩溃恢复：state.json 里 seq > applied_seq 的指令重放
 *
 * 也可脱离 dsh 独立运行（仅开发）：node server/relay.mjs [--port <端口>] [--dir <hostDir>]
 *   --port 缺省为 0（由操作系统分配空闲端口），实际地址在启动日志里打印。
 *   端口是基建的事，业务代码只使用 ctx/options 给的地址。
 */
import path from 'node:path'
import { declareBridge, DOC_MODEL_VERSION } from '@capyclaw/foundation/abi'
import { BridgeStore } from './store.mjs'
import { applyOp } from '../core/ops.js'
import { createJsonPptApp } from './ppt-shim.mjs'
import { CONTRACT_VERSION, PACKAGE_VERSION } from './contract.mjs'
import { BASE_PATH } from './constants.mjs'
import { createAssetRoutes } from './routes/assets.mjs'
import { createFileAssetStore } from './shared/asset-service.mjs'
import { createEditorRoutes } from './routes/editor.mjs'
import { createMcpRoutes } from './routes/mcp.mjs'
import { createImportRoutes } from './routes/import.mjs'
import { createManuscriptRoutes } from './routes/manuscript.mjs'
import { createBridgeRoutes } from './routes/bridge.mjs'
import { replayPending } from './runtime/recovery.mjs'
import { serverInstructions } from './mcp/instructions.mjs'
import { inspectContractSnapshots, describeMismatch } from './contract-snapshots.mjs'
import { getTuning } from './tuning.mjs'
import { createRuntimeStoreClient, loadRuntimeContext } from './infra/runtime/context.mjs'
import { WorkspaceBackend } from './infra/workspace/manager.mjs'
import { createWorkbench, runIfMain } from './workbench-framework.mjs'

export { BASE_PATH }

const liveOwner = (doc) => !!(doc.owner && doc.owner.id && (Date.now() / 1000 - (doc.owner.ts || 0) <= 10))

export const startRelay = createWorkbench({
  id: 'ppt-workbench',
  title: 'PPT Workbench',
  packageVersion: PACKAGE_VERSION,
  contractVersion: CONTRACT_VERSION,
  /* 标准声明：编辑器权威桥 + 文档模型（deck adapter 见 server/tools/model/deck-schema.mjs）。 */
  bridge: declareBridge({ id: 'ppt-workbench', model: DOC_MODEL_VERSION }),
  /* 端口不再由业务决定：embedded 形态挂宿主路由，standalone（仅开发）才用 options.port。 */
  basePath: BASE_PATH,
  homeEnv: 'PPT_BRIDGE_HOME',
  defaultHome: '.dsh-ppt-bridge',
  getTuning,
  contract: { version: CONTRACT_VERSION, inspect: inspectContractSnapshots, describe: describeMismatch },

  createStore: ({ hostDir, backend }) => (backend
    ? new BridgeStore({ backend })
    : new BridgeStore(path.join(hostDir, 'state.json'))),

  createAssetStore: ({ hostDir }) => {
    const store = createFileAssetStore({ dir: path.join(hostDir, 'assets') })
    process.env.PPT_ASSET_STORE = '1'
    return store
  },

  routes: (ctx) => {
    const jsonP = createJsonPptApp(ctx.store)
    ctx.jsonP = jsonP
    const editorDir = path.join(ctx.packageDir, 'editor')
    /* 路由工厂有的返回数组、有的返回单条——统一拍平，顺序即挂载顺序。 */
    const many = (value) => (Array.isArray(value) ? value : [value])
    return [
      ...many(createMcpRoutes({ getMcpHandler: () => ctx.getMcpHandler?.() })),
      ...many(ctx.assetService?.mount
        ? ctx.assetService.mount(ctx.app, { store: ctx.assetStore, basePath: BASE_PATH })
        : createAssetRoutes({ assetStore: ctx.assetStore, basePath: BASE_PATH })),
      ...many(createEditorRoutes({ editorDir, editorHost: ctx.editorHost })),
      /* 必须先于 bridge 路由：bridge 的主端点会把任意 POST 当 JSON 读取，
       * 原始 pptx 字节不能被它先消费。 */
      ...many(createImportRoutes({ basePath: BASE_PATH, importDir: path.join(ctx.hostDir, 'imports'), store: ctx.store })),
      /* 稿件端点先于 bridge：bridge 会把任意 POST 当桥协议 JSON 读走。
       * publicBase：给浏览器/导出用的媒体地址前缀——embedded 形态必须带
       * `/capyclaw/<ns>`（挂载前缀会被宿主剥掉，但 <img> 请求不会）。 */
      createManuscriptRoutes({
        store: ctx.store,
        jsonP,
        applyOp,
        hostDir: ctx.hostDir,
        publicBase: `${ctx.mountPath || ''}${BASE_PATH}`,
      }),
      ...many(createBridgeRoutes({ store: ctx.store, jsonP, applyOp })),
    ]
  },

  tools: async (ctx) => {
    try {
      const tools = await import('./tools.mjs')
      const registry = tools.createRegistry(tools.CAPABILITIES, { enabled: ctx.capabilities, toolHost: ctx.toolHost })
      ctx.capabilitiesList = registry.CAPABILITIES || []
      return registry
    } catch (e) {
      /* 以前这里 return {}：服务照样起、/healthz 照样绿、tools/list 却是空的，
       * 上层只能看到"工具不见了"而没有任何报错线索。工具面是这套工作台的全部
       * 价值，装不上就该起不来。 */
      console.error('[ppt-workbench] 工具面装载失败（先跑 npm run build 生成 artifacts）:', e.message)
      throw new Error(`ppt-workbench 工具面装载失败：${e.message}（先跑 npm run build 生成 artifacts）`)
    }
  },

  instructions: (ctx) => serverInstructions(ctx.editorUrl, {
    tools: ctx.tools || [],
    capabilities: ctx.capabilitiesList || [],
  }),

  health: (ctx) => {
    const doc = ctx.store.get()
    const slides = doc.deck && Array.isArray(doc.deck.slides) ? doc.deck.slides.length : 0
    return {
      bridge: 'ppt-workbench',
      editor: ctx.editorUrl,
      editorConnected: liveOwner(doc),
      hasDeck: slides > 0,
      slides,
      seq: doc.seq | 0,
      appliedSeq: doc.applied_seq | 0,
      stateSeq: doc.state_seq | 0,
      uiSeq: doc.ui_seq | 0,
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
    const doc = ctx.store.get()
    const slides = doc.deck && Array.isArray(doc.deck.slides) ? doc.deck.slides.length : 0
    return [
      ['ppt_workbench_slides', slides],
      ['ppt_workbench_seq', doc.seq | 0],
      ['ppt_workbench_applied_seq', doc.applied_seq | 0],
      ['ppt_workbench_state_seq', doc.state_seq | 0],
      ['ppt_workbench_editor_connected', liveOwner(doc) ? 1 : 0],
      ['ppt_workbench_shot_req', doc.shot_req | 0],
      ['ppt_workbench_memory_rss_bytes', process.memoryUsage().rss],
    ]
  },

  /* bridge-client 在 import 时读 PPT_BRIDGE_URL，必须先设 env 再装工具。 */
  onListening: async (ctx, info, url) => {
    process.env.PPT_BRIDGE_URL = url
    /* 崩溃恢复：seq > applied_seq 说明上一批指令未完整落盘。
     * 用 store 的串行队列占住写锁，恢复完成前的 push 会排队而不是交叉执行。 */
    await ctx.store.enqueue(() => replayPending({ store: ctx.store, jsonP: ctx.jsonP, applyOp }))
  },
})

/* ---- 独立运行入口（无 dsh 也可手动拉起，供调试/演示）---- */
runIfMain(import.meta.url, async ({ port, dir }) => {
  /* 独立服务形态也要接上 runtime 的 workspace：broker 拉起时继承了
   * DSH_RUNTIME_FILE / DSH_STORE_*，relay 据此使用当前 runtime 的 store。 */
  const runtime = loadRuntimeContext()
  const workId = runtime?.workId || 'main'
  const client = runtime ? createRuntimeStoreClient(runtime, { workId }) : null
  const backend = client
    ? new WorkspaceBackend({
        client,
        workId,
        journalPath: runtime.paths?.logs ? path.join(runtime.paths.logs, 'ppt-journal.jsonl') : null,
      })
    : null
  const relay = await startRelay({
    /* 缺省 0：让操作系统给一个空闲端口。只在开发时才需要「固定端口」，
     * 那时也用 --port 显式指定，业务代码里没有默认端口这个概念。 */
    port: Number(port) || 0,
    hostDir: dir || process.env.PPT_BRIDGE_HOME || runtime?.paths?.contentState || undefined,
    backend,
  })
  console.log('[ppt-workbench] 桥:', relay.url)
  console.log('[ppt-workbench] 编辑器:', relay.editorUrl, '(浏览器打开即用)')
  console.log('[ppt-workbench] MCP 端点:', relay.url.replace(BASE_PATH, '/mcp'))
})
