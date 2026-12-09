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
import { applyOp } from '../core/ops.js'
import { createJsonPptApp } from './ppt-shim.mjs'
import { CONTRACT_VERSION, PACKAGE_VERSION } from './contract.mjs'
import { BASE_PATH } from './constants.mjs'
import { createAssetRoutes } from './routes/assets.mjs'
import { createFileAssetStore } from './shared/asset-service.mjs'
import { createEditorRoutes } from './routes/editor.mjs'
import { resolveEditorAssets } from './editor-assets.mjs'
import { createMcpRoutes } from './routes/mcp.mjs'
import { createImportRoutes } from './routes/import.mjs'
import { createManuscriptRoutes } from './routes/manuscript.mjs'
import { createBridgeRoutes } from './routes/bridge.mjs'
import { createSessionRoutes } from './routes/session.mjs'
import { createSessionDispatch, bindToolsToCallerSession, currentSession } from './session-context.mjs'
import { createSessionModeRegistry, bindToolsToSessionMode } from '@capyclaw/plugin-kit/store/session-mode'
import { isOwnerLive, isShadowOwner } from '@capyclaw/document-workbench/session'
import { createShadowManager } from '@capyclaw/plugin-kit/editor/shadow'
import { SessionStores, createSessionStoreFacade, DEFAULT_SESSION } from './store/sessions.mjs'
import { makeDeckSanitizer } from './store/deck-sanitize.mjs'
import { replayPending } from './runtime/recovery.mjs'
import { serverInstructions } from './mcp/instructions.mjs'
import { inspectContractSnapshots, describeMismatch } from './contract-snapshots.mjs'
import { getTuning } from './tuning.mjs'
import { createRuntimeStoreClient, loadRuntimeContext } from './infra/runtime/context.mjs'
import { WorkspaceBackend } from './infra/workspace/manager.mjs'
import { projectPptCheckpoint } from './store/shape.mjs'
import { createWorkbench, runIfMain } from './workbench-framework.mjs'

export { BASE_PATH }

/* 租约存活判定统一走共享 session/lease（OWNER_TTL 单一真源），不再本地硬编码秒数。 */
const liveOwner = (doc) => isOwnerLive(doc)

/* 每实例状态一律挂 ctx，不用模块级变量——同进程多个 relay 实例（embedded+standalone、
 * HMR 重载）共享模块级变量会互相覆盖 store/影子管理器。SessionStores 经门面 __stores
 * 取回（ctx.store.__stores），影子管理器/定时器挂 ctx.shadowManager/ctx.shadowTimer。 */
const storesOf = (ctx) => ctx.store.__stores

function reconcileShadow(ctx) {
  try {
    const sessionStores = storesOf(ctx)
    const shadowManager = ctx.shadowManager
    if (!shadowManager || !sessionStores || !ctx.editorAssets) return
    const keys = new Set([DEFAULT_SESSION, sessionStores.activeSession(), ...sessionStores.sessions()])
    for (const sid of keys) {
      if (!sid) continue
      /* 只读投影：不复活被空闲驱逐的实例。旧实现 forSession(sid).get() 每 5s 把每个会话
       * 重建一遍并刷新 idle 钟，驱逐永远不生效、内存无界；reconcileInfo 从活实例或元数据
       * 快照取旗标，被驱逐会话仍对账得到（不静默消失）。 */
      const info = sessionStores.reconcileInfo(sid)
      if (!info) continue
      const url = sid === DEFAULT_SESSION ? ctx.editorUrl : `${ctx.editorUrl}s/${sid}/`
      /* fire-and-forget：manager 内部守并发与异常，不阻塞对账循环。 */
      shadowManager.reconcile(sid, url, info)
    }
  } catch (error) {
    console.log('[shadow] 对账循环异常:', error.message)
  }
}

export const startRelay = createWorkbench({
  id: 'ppt-workbench',
  title: 'PPT Workbench',
  packageVersion: PACKAGE_VERSION,
  contractVersion: CONTRACT_VERSION,
  /* 标准声明：编辑器权威桥 + 文档模型（deck adapter 见 server/tools/model/deck-schema.mjs）。
   * editor:'optional'——界面在可选成员包 @capyclaw/ppt-editor 里：没装就是 headless，
   * 稿件/工具/导出照常，只是没有实时编辑器（桥对账只比 id/protocol/model，不受影响）。 */
  bridge: declareBridge({ id: 'ppt-workbench', model: DOC_MODEL_VERSION, editor: 'optional' }),
  /* 端口不再由业务决定：embedded 形态挂宿主路由，standalone（仅开发）才用 options.port。 */
  basePath: BASE_PATH,
  homeEnv: 'PPT_BRIDGE_HOME',
  defaultHome: '.dsh-ppt-bridge',
  getTuning,
  contract: { version: CONTRACT_VERSION, inspect: inspectContractSnapshots, describe: describeMismatch },

  /* 每会话一份 deck：这里返回的是「门面」，真正的 store 在请求发生时才按会话
   * 解析（见 store/sessions.mjs）。workspace 后端把文档键在 work 上，仍是单文档。 */
  createStore: ({ hostDir, backend, embedded }) => {
    const stores = new SessionStores({ hostDir, backend, embedded })
    return createSessionStoreFacade(stores)
  },

  createAssetStore: ({ hostDir }) => createFileAssetStore({ dir: path.join(hostDir, 'assets') }),

  /* 存储：每会话一个 deck.json（见 store/sessions.mjs），没有第二份拷贝。
   * prepare 在 createStore 之后、首个请求之前运行，把落盘净化器挂到存储上。 */
  prepare: (ctx) => {
    const sessionStores = storesOf(ctx)
    /* base64 闸：deck 落盘前把内联 data:image 抽进资产仓，只留 /assets/<sha> 引用。
     * urlBase 与稿件 publicBase 同形（带挂载前缀），保证编辑器 <img> 能直接加载。 */
    if (sessionStores && ctx.assetStore) {
      sessionStores.setDeckSanitizer(makeDeckSanitizer({
        assetStore: ctx.assetStore,
        urlBase: `${ctx.mountPath || ''}${BASE_PATH}`,
      }))
    }
    return {}
  },

  routes: (ctx) => {
    const sessionStores = storesOf(ctx)
    const jsonP = createJsonPptApp(ctx.store)
    ctx.jsonP = jsonP
    /* F：会话模式锁的底座解析器（会话状态文件单一真源）。底座缺席 → 守卫跳过。 */
    const modeRegistry = createSessionModeRegistry(ctx.getWorkStore)
    /* 编辑器静态资产在可选成员包 @capyclaw/ppt-editor（拆包后不再随工作台分发）。
     * 解析不到 → headless：不挂静态路由，工具面照常（editor:'optional'）。 */
    const editorAssets = resolveEditorAssets(ctx.packageDir, { editorDir: ctx.editorDir })
    ctx.editorAssets = editorAssets
    const editorDir = editorAssets ? editorAssets.dir : null
    /* 路由工厂有的返回数组、有的返回单条——统一拍平，顺序即挂载顺序。 */
    const many = (value) => (Array.isArray(value) ? value : [value])
    const handlers = [
      /* 会话归属端点：编辑器窗口加载/聚焦时上报自己属于哪个会话。
       * 归属即认领：同一句上报把本会话固化为 ppt（见 routes/session.mjs）。 */
      ...many(createSessionRoutes({ stores: sessionStores, basePath: BASE_PATH, modeRegistry, kind: 'ppt' })),
      ...many(createMcpRoutes({ getMcpHandler: () => ctx.getMcpHandler?.() })),
      ...many(ctx.assetService?.mount
        ? ctx.assetService.mount(ctx.app, { store: ctx.assetStore, basePath: BASE_PATH })
        : createAssetRoutes({ assetStore: ctx.assetStore, basePath: BASE_PATH })),
      ...(editorDir ? many(createEditorRoutes({ editorDir, editorHost: ctx.editorHost })) : []),
      /* 必须先于 bridge 路由：bridge 的主端点会把任意 POST 当 JSON 读取，
       * 原始 pptx 字节不能被它先消费。 */
      ...many(createImportRoutes({ basePath: BASE_PATH, importDir: path.join(ctx.hostDir, 'imports'), store: ctx.store })),
      /* 稿件端点先于 bridge：bridge 会把任意 POST 当桥协议 JSON 读走。
       * publicBase：给浏览器/导出用的媒体地址前缀——embedded 形态必须带
       * `/capyclaw/<ns>`（挂载前缀会被宿主剥掉，但 <img> 请求不会）。 */
      createManuscriptRoutes({
        store: ctx.store,
        stores: sessionStores,
        jsonP,
        applyOp,
        hostDir: ctx.hostDir,
        assetStore: ctx.assetStore,
        publicBase: `${ctx.mountPath || ''}${BASE_PATH}`,
      }),
      ...many(createBridgeRoutes({ store: ctx.store, jsonP, applyOp, editorAvailable: !!editorDir, modeRegistry })),
    ]
    /* 外层只做一件事：定下这次请求属于哪个会话，然后按原顺序交给内层。 */
    return [createSessionDispatch(handlers, sessionStores)]
  },

  tools: async (ctx) => {
    try {
      const tools = await import('./tools.mjs')
      const registry = tools.createRegistry(tools.CAPABILITIES, { enabled: ctx.capabilities, toolHost: ctx.toolHost, exec: ctx.exec })
      ctx.capabilitiesList = registry.CAPABILITIES || []
      /* 能力路由卡（docs/能力路由规范.md）：registry 在本地构建，卡来自 tools 模块；
       * 挂上后 tool-host 注册工具面时即声明给 modeGate → 未锁定会话的系统提示路由表。 */
      if (tools.ROUTING) registry.ROUTING = tools.ROUTING
      /* F：工具写闸——非 read 工具执行前认领本会话为 ppt（已固化为别的工作台则硬拒）。
       * 必须在会话缝入之前包：那样守卫跑在调用者会话的 ALS 上下文里（currentSession 由本装配处注入）。 */
      bindToolsToSessionMode(registry, { kind: 'ppt', modeRegistry: createSessionModeRegistry(ctx.getWorkStore), currentSession })
      /* 工具调用不经过 HTTP：会话身份从执行上下文（exec.agent.session.id）来，
       * 这样会话 A 的工具只会改 A 的那份 deck，不受「谁在最前面」影响。 */
      return bindToolsToCallerSession(registry)
    } catch (e) {
      /* 以前这里 return {}：服务照样起、/healthz 照样绿、tools/list 却是空的，
       * 上层只能看到"工具不见了"而没有任何报错线索。工具面是这套工作台的全部
       * 价值，装不上就该起不来。 */
      console.error('[ppt-workbench] 工具面装载失败（先跑 npm run build 生成 artifacts）:', e.message)
      throw new Error(`ppt-workbench 工具面装载失败：${e.message}（先跑 npm run build 生成 artifacts）`)
    }
  },

  instructions: (ctx) => serverInstructions(ctx.editorAssets ? ctx.editorUrl : '', {
    tools: ctx.tools || [],
    capabilities: ctx.capabilitiesList || [],
    editorInstalled: !!ctx.editorAssets,
  }),

  health: (ctx) => {
    const doc = ctx.store.get()
    const slides = doc.deck && Array.isArray(doc.deck.slides) ? doc.deck.slides.length : 0
    return {
      bridge: 'ppt-workbench',
      editor: ctx.editorAssets ? ctx.editorUrl : '',
      editorAvailable: !!ctx.editorAssets,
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
    /* 影子显示器：编辑器已安装且 tuning 允许时启用。manager 自身 fail-safe——
     * 解析不到 playwright-core / Chromium 时自动禁用，工具退回离线渲染。 */
    const tuning = getTuning()
    if (ctx.editorAssets && tuning.shadowDisplay !== false) {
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

  /* 独立入口的启动日志要知道编辑器装没装（embedded 形态不看这个）。 */
  resultExtras: (ctx) => ({ editorAvailable: !!ctx.editorAssets }),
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
        project: projectPptCheckpoint,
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
  if (relay.editorAvailable) console.log('[ppt-workbench] 编辑器:', relay.editorUrl, '(浏览器打开即用)')
  else console.log('[ppt-workbench] 编辑器: 未安装 @capyclaw/ppt-editor（headless：稿件/工具/导出照常，无实时界面）')
  console.log('[ppt-workbench] MCP 端点:', relay.url.replace(BASE_PATH, '/mcp'))
})
