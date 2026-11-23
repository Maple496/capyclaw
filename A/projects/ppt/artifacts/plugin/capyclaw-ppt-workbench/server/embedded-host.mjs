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

/* P1-8 描述符语义（互联标准 §B.6 词表，校验器 @capyclaw/suite-kit/capability）：
 * 每个工具的真实 produces/consumes。未列出的工具用领域默认（操作本套件作品、返回
 * 状态回执）。envelope 标记导出/截图类工具，P1-6 宿主边界据此把产物登记进信封。
 * 只用词表合法类型（artifact:file/*、artifact:image/*、artifact:deck/canvas、
 * result:status/url、meta:capabilities 等），通配仅结尾 /*。 */
const DOMAIN_ARTIFACT = 'artifact:deck'
const TOOL_SEMANTICS = {
  /* 产物导出 / 截图（带信封标记） */
  ppt_export_pptx: { produces: ['artifact:file/pptx'], consumes: ['artifact:deck'], envelope: 'pptx-path' },
  canvas_export: { produces: ['artifact:file/html'], consumes: ['artifact:canvas'], envelope: 'html-path' },
  ppt_screenshot: { produces: ['artifact:image/png', 'artifact:image/jpeg'], consumes: ['artifact:deck'], envelope: 'image' },
  canvas_screenshot: { produces: ['artifact:image/png'], consumes: ['artifact:canvas'], envelope: 'image' },
  /* 素材输入 / 文件导入 / 素材搜索 */
  ppt_image: { produces: ['result:status'], consumes: ['artifact:image/*'] },
  canvas_insert_image: { produces: ['result:status'], consumes: ['artifact:image/*'] },
  ppt_import_pptx: { produces: ['artifact:deck'], consumes: ['artifact:file/pptx'] },
  ppt_images: { produces: ['result:url'], consumes: [] },
  /* 读取 / 检查 / 元信息 */
  ppt_capabilities: { produces: ['meta:capabilities'], consumes: [] },
  canvas_capabilities: { produces: ['meta:capabilities'], consumes: [] },
  ppt_get_deck: { produces: ['artifact:deck'], consumes: ['artifact:deck'] },
  ppt_outline: { produces: ['artifact:deck'], consumes: ['artifact:deck'] },
  canvas_read: { produces: ['artifact:canvas'], consumes: ['artifact:canvas'] },
  ppt_check: { produces: ['result:status'], consumes: ['artifact:deck'] },
  ppt_audit: { produces: ['result:status'], consumes: ['artifact:deck'] },
  ppt_inspect: { produces: ['result:status'], consumes: ['artifact:deck'] },
  canvas_audit: { produces: ['result:status'], consumes: ['artifact:canvas'] },
  canvas_search: { produces: ['result:status'], consumes: ['artifact:canvas'] },
  /* 成稿 / 写入（从文本源生成作品） */
  ppt_write: { produces: ['artifact:deck'], consumes: ['artifact:text/markdown'] },
  ppt_deck: { produces: ['artifact:deck'], consumes: ['artifact:text/markdown'] },
  canvas_write_document: { produces: ['artifact:canvas'], consumes: ['artifact:text/markdown'] },
  canvas_append_blocks: { produces: ['artifact:canvas'], consumes: ['artifact:canvas'] },
  /* 会话级工具（不消费作品） */
  ppt_task: { produces: ['result:status'], consumes: [] },
  canvas_task: { produces: ['result:status'], consumes: [] },
  canvas_checkpoint: { produces: ['result:status'], consumes: [] },
  canvas_commands: { produces: ['meta:capabilities'], consumes: [] },
  ppt_history: { produces: ['result:status'], consumes: ['artifact:deck'] },
  canvas_history: { produces: ['result:status'], consumes: ['artifact:canvas'] },
}
const DEFAULT_SEMANTICS = { produces: ['result:status'], consumes: [DOMAIN_ARTIFACT] }
function semanticsFor(name) { return TOOL_SEMANTICS[name] || DEFAULT_SEMANTICS }

/* P1-6 产物提取器：从工具原始返回里取出可登记进信封的产物（文件路径 / 图像字节）。
 * 只读结果、不改返回；登记失败不影响工具本身。type 用信封短词表（pptx/html/image）。 */
const ENVELOPE_EXTRACTORS = {
  'pptx-path': (result) => {
    try {
      const parsed = JSON.parse(result && typeof result.text === 'string' ? result.text : '')
      if (parsed && parsed.ok && parsed.path) return [{ filePath: parsed.path, type: 'pptx', title: parsed.title }]
    } catch { /* 非 JSON 返回不登记 */ }
    return []
  },
  'html-path': (result) => {
    const text = result && typeof result.text === 'string' ? result.text : ''
    const match = text.match(/已导出 HTML：(.+)/)
    return match && match[1] ? [{ filePath: match[1].trim(), type: 'html' }] : []
  },
  'image': (result) => {
    const items = []
    const content = result && Array.isArray(result.content) ? result.content : []
    for (const part of content) {
      if (part && part.type === 'image' && typeof part.data === 'string') {
        items.push({ bytes: Buffer.from(part.data, 'base64'), mime: part.mimeType || 'image/png', type: 'image' })
      }
    }
    return items
  },
}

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
  /* M5 checkpoint 列表投影（形状声明）：内核 WorkspaceBackend 只产出通用信封
   * （name/seq/appliedSeq/pending/title/createdAt/meta），业务字段（PPT 的 slides、
   * canvas 的页数）由套件适配层的 project(payload, base) 叠加。形状模块在 server/store/
   * （src/server/store/ 逐字拷入），命名导出经 cfg.checkpointProject 注入；dw session
   * 无参调 backend.listCheckpoints()，投影必须来自构造期 project。通用桥（browser/wall）
   * 不声明 → project=null 纯信封，不含任何业务名词。 */
  const checkpointProject = (await import('./store/shape.mjs')).projectPptCheckpoint
  /* 投影适配（宿主边界）：套件 projector（store/shape.mjs）按 document-workbench
   * projectCheckpoint 约定只返回「扩展字段」（sessionCheckpointFields + 业务字段 slides），
   * 不含 name/createdAt/meta；而 plugin-kit WorkspaceBackend.listCheckpoints 直接采用
   * project(payload, base) 的返回值（不像 FileStateBackend 那样 {...base, ...extra} 合并）。
   * 这里把通用信封 base 与扩展字段合并后再交给 backend，保证 name/createdAt/meta 不丢、
   * 业务字段叠加；若内核日后改为合并语义，此适配幂等兼容。通用桥无 projector → null 纯信封。 */
  const backend = storeClient ? new WorkspaceBackend({
    client: storeClient, workId, journalPath,
    project: checkpointProject ? (payload, base) => ({ ...base, ...checkpointProject(payload, base) }) : null,
  }) : null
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
  /* P1-6 产物信封接入（互联标准 §B.4）：导出/截图类工具的产物在宿主边界登记进
   * work-store artifacts 信封（producer 记能力名）。ctx.workStore 可用且有 putAsset 时
   * 走 registerFileArtifact/registerBytesArtifact；缺席时优雅回落（工具原样返回、不登记）。
   * src 引擎/store 不改，只在宿主边界 wrap 工具实现——native 与 MCP 两面共享同一 TOOL_IMPL，
   * 故两条调用路径都会登记。登记失败只警告，绝不影响工具结果。 */
  const workStore = safeGet(ctx, 'workStore')
  const putAsset = (assetStore && typeof assetStore.put === 'function')
    ? (bytes, mime) => assetStore.put(bytes, mime)
    : (assetService && typeof assetService.put === 'function')
      ? (bytes, mime) => assetService.put(bytes, mime)
      : null
  if (registry && Array.isArray(registry.TOOLS) && registry.TOOL_IMPL && workStore && typeof workStore.registerArtifact === 'function' && putAsset) {
    const { registerFileArtifact, registerBytesArtifact } = await import('@capyclaw/work-store/interop')
    for (const tool of registry.TOOLS) {
      const sem = semanticsFor(tool.name)
      const extractor = sem.envelope ? ENVELOPE_EXTRACTORS[sem.envelope] : null
      const impl = registry.TOOL_IMPL[tool.name]
      if (!extractor || typeof impl !== 'function') continue
      registry.TOOL_IMPL[tool.name] = async (args, exec) => {
        const result = await impl(args, exec)
        try {
          const sessionId = exec && exec.agent && exec.agent.session ? exec.agent.session.id : null
          for (const item of extractor(result)) {
            const input = { type: item.type, producer: tool.name, producerSuite: 'ppt', workId }
            if (item.title) input.title = item.title
            if (sessionId) input.sessionId = sessionId
            if (item.filePath) await registerFileArtifact(workStore, putAsset, item.filePath, input)
            else if (item.bytes) await registerBytesArtifact(workStore, putAsset, item.bytes, { ...input, mime: item.mime })
          }
        } catch (error) {
          console.warn('[ppt-workbench] 产物信封登记失败 ' + tool.name + ': ' + (error && error.message ? error.message : String(error)))
        }
        return result
      }
    }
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
    if (toolHost && typeof toolHost.registerWithDsh === 'function') {
      /* P1-7 规范路径：经 tool-host 的 registerWithDsh 注册（服务级自动注入 modeGate，
       * 套件零接线）。它统一接线 caller-session ALS、图像准入（裸 base64 先持久化成
       * attachment ref）、isError 归一（失败 throw）、会话模式锁 when 可见性 + guard 硬拒
       * 与感知闸，并保留 execute(args,exec)/output{schema,render} 语义；全有或全无，
       * 任一工具失败逆序释放。传平对象 { tools, systemPrompt } 避免 cordis 未 inject
       * 禁访问 ctx.tools/systemPrompt。domain=cfg.ns 一处覆盖所有 bridge 套件。 */
      try {
        const systemPrompt = safeGet(ctx, 'systemPrompt')
        const dispose = toolHost.registerWithDsh({ tools, systemPrompt }, registry, { domain: 'ppt' })
        if (typeof dispose === 'function') disposers.push(dispose)
        toolState.registered = registry.TOOLS.map((t) => t.name)
      } catch (error) {
        toolState.errors.push(error && error.message ? error.message : String(error))
        console.warn('[ppt-workbench] 工具注册失败（registerWithDsh 全有或全无）: ' + toolState.errors.join(' | '))
      }
    } else {
      /* 降级路径（老宿主无 registerWithDsh）：会话模式锁 + 逐个 tools.register。
       * DSH 的 ToolDefinition 是 name/description/parameters(JSON Schema)/output{schema,render}/
       * execute；缺 output 时 register 直接抛 TypeError。逐个 try 保证一个工具的 schema
       * 不被支持时，其余工具照常注册。modeGate 缺席（老宿主）时优雅降级为不屏蔽。 */
      const modeGate = toolHost && toolHost.modeGate
      if (modeGate) {
        modeGate.declareTools('ppt', registry.TOOLS.map((t) => t.name), 'ppt')
        modeGate.install(tools)
        if (typeof modeGate.installPrompt === 'function') {
          const systemPrompt = safeGet(ctx, 'systemPrompt')
          if (systemPrompt && typeof systemPrompt.section === 'function') {
            const promptDispose = modeGate.installPrompt(systemPrompt)
            if (typeof promptDispose === 'function') disposers.push(promptDispose)
          }
        }
      }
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
             * 「是哪个会话在调用」，多会话工作台才能把读写落到调用者自己那份文档上。 */
            execute: async (args, exec) => registry.TOOL_IMPL[tool.name](args || {}, exec),
          }, when ? { when } : {})
          if (typeof dispose === 'function') disposers.push(dispose)
          toolState.registered.push(tool.name)
        } catch (error) {
          toolState.errors.push(tool.name + ': ' + (error && error.message ? error.message : String(error)))
        }
      }
      if (toolState.errors.length) console.warn('[ppt-workbench] 工具注册失败 ' + toolState.errors.length + ' 个: ' + toolState.errors.join(' | '))
    }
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
          /* P1-8 描述符语义（互联标准 §B.6 词表）：按工具名取真实 produces/consumes
           * （TOOL_SEMANTICS，capability.mjs 校验合法），不再留空数组。 */
          produces: semanticsFor(tool.name).produces,
          consumes: semanticsFor(tool.name).consumes,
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

  /* P1-5 表面握手落地：描述符声明了 embeddable:true + embedPath，宿主就必须真实
   * 提供 GET <前缀>/embed.js（嵌入握手客户端）与 GET <前缀>/api/surface（呈现面自描述，
   * EMBED_PROTOCOL_VERSION=1）。复用 suite-kit attachSurface 单一真源，不复制握手代码。
   * 桥宿主不持有 relay 内部 app，用 webServer.register 造 .get shim 交给它——handler
   * 同为 (req,res) 直写响应，完全兼容；embed.js 客户端读 suite-kit 包内真源。
   * 仅 embedded 形态（有 webServer）可挂；standalone 的 app 由框架内部持有未暴露，
   * 宿主边界接不到（剩余项，见交付说明）。exact 子路径与 relay prefix 共存。 */
  if (webServer && typeof webServer.register === 'function') {
    try {
      const { attachSurface } = await import('@capyclaw/suite-kit/surface')
      const surfaceApp = {
        get: (routePath, handler) => {
          const dispose = webServer.register({ kind: 'exact', path: mountPath + routePath, handler })
          if (typeof dispose === 'function') disposers.push(dispose)
        },
      }
      attachSurface(surfaceApp, { suite: 'ppt', embedPath: mountPath })
    } catch (error) {
      console.warn('[ppt-workbench] 表面握手挂载失败: ' + (error && error.message ? error.message : String(error)))
    }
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
