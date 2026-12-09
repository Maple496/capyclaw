/**
 * @capyclaw/ppt-workbench 宿主业务启动（工作台标准接口 workbench@1 的 setup）。
 *
 * 本文件只回答「这台工作台怎么跑」：起 relay、装业务内核、返回工作台句柄。
 * 六个宿主面（工具/描述符/__host__/表面握手/台账/释放）由内核适配器
 * foundation/lib/adapters/workbench.mjs 统一装配——这里一行都不写。
 *
 * 形态：embedded（DSH profile 默认）。standalone 开发态直接用 server/relay.mjs。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runtimeContextFromConfig, createRuntimeStoreClient } from './infra/runtime/context.mjs'
import { WorkspaceBackend } from './infra/workspace/manager.mjs'
import { createWorkspaceAssetStore } from './shared/asset-service.mjs'
import { assertServiceApi } from './shared/kit/service/api.mjs'

const TAG = '[ppt-workbench]'

const DOMAIN_ARTIFACT = 'artifact:deck'
const TOOL_SEMANTICS = {
  /* 产物导出 / 截图 */
  ppt_export_pptx: { produces: ['artifact:file/pptx'], consumes: ['artifact:deck'] },
  ppt_screenshot: { produces: ['artifact:image/png', 'artifact:image/jpeg'], consumes: ['artifact:deck'] },
  /* 素材输入 / 文件导入 / 素材搜索 */
  ppt_image: { produces: ['result:status'], consumes: ['artifact:image/*'] },
  ppt_import_pptx: { produces: ['artifact:deck'], consumes: ['artifact:file/pptx'] },
  ppt_images: { produces: ['result:url'], consumes: [] },
  /* 读取 / 检查 / 元信息 */
  ppt_capabilities: { produces: ['meta:capabilities'], consumes: [] },
  ppt_get_deck: { produces: ['artifact:deck'], consumes: ['artifact:deck'] },
  ppt_outline: { produces: ['artifact:deck'], consumes: ['artifact:deck'] },
  ppt_check: { produces: ['result:status'], consumes: ['artifact:deck'] },
  ppt_audit: { produces: ['result:status'], consumes: ['artifact:deck'] },
  ppt_inspect: { produces: ['result:status'], consumes: ['artifact:deck'] },
  /* 成稿 / 写入（从文本源生成作品） */
  ppt_write: { produces: ['artifact:deck'], consumes: ['artifact:text/markdown'] },
  ppt_deck: { produces: ['artifact:deck'], consumes: ['artifact:text/markdown'] },
  /* 会话级工具（不消费作品） */
  ppt_task: { produces: ['result:status'], consumes: [] },
  ppt_history: { produces: ['result:status'], consumes: ['artifact:deck'] },
}
const DEFAULT_SEMANTICS = { produces: ['result:status'], consumes: [DOMAIN_ARTIFACT] }
function semanticsFor(name) { return TOOL_SEMANTICS[name] || DEFAULT_SEMANTICS }

function requireApi(service, name) {
  if (service) assertServiceApi(service, { name, major: 1 })
  return service
}

/** 宿主目录的解析顺序（config.hostDir → runtime → env → home）。 */
function resolveHostDir(config) {
  const runtime = runtimeContextFromConfig(config || {})
  return (config && config.hostDir)
    || runtime?.paths?.contentState
    || process.env.PPT_BRIDGE_HOME
    || path.join(os.homedir(), '.dsh-ppt-bridge')
}

function trimLogTail(buf, maxBytes) {
  if (buf.length <= maxBytes) return buf
  const start = buf.length - maxBytes
  if (buf[start - 1] === 10) return buf.subarray(start)
  const lineEnd = buf.indexOf(10, start)
  if (lineEnd === -1 || lineEnd === buf.length - 1) return buf
  return buf.subarray(lineEnd + 1)
}

/** 启动失败留一份有界诊断日志（最近 128KB，不留半行），再把原始错误抛回适配器。 */
function recordActivateError(error, config) {
  try {
    const dir = resolveHostDir(config)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'activate-error.log')
    fs.appendFileSync(file, '[' + new Date().toISOString() + '] ' + (error && error.stack ? error.stack : String(error)) + '\n')
    if (fs.statSync(file).size > 256 * 1024) {
      fs.writeFileSync(file, trimLogTail(fs.readFileSync(file), 128 * 1024))
    }
  } catch { /* 诊断日志失败不覆盖启动错误 */ }
}

/**
 * 业务启动。返回的工作台句柄里 registry 必填，其余字段可选：
 * url/editorUrl/mountPath/domain/suite/title/semanticsFor/selfCheck/
 * activity/dispose —— 适配器据此装配并归还生命周期。
 * controlMode 不在这里返回：它只在入口 plugin.mjs 的 workbench({ … }) 声明一处
 * （由 resolveControlMode 按词表解析），适配器按 impl.controlMode 装配描述符面。
 */
export async function setup({ config = {}, host = {}, os: osPort = null }) {
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { startRelay } = await import('./relay.mjs')
  const runtime = runtimeContextFromConfig(config || {})
  const workId = (config && config.workId) || runtime?.workId || 'main'
  /* 进程内若提供 workspace 服务，优先使用它的 scoped client；
   * 没有时保留 runtime context fallback，保证独立运行。 */
  const workspaceService = host.workspace || null
  const storeClient = workspaceService?.getWork
    ? workspaceService.getWork(workId)
    : (runtime ? createRuntimeStoreClient(runtime, { workId }) : null)
  const journalPath = runtime ? path.join(runtime.paths.logs, 'ppt-journal.jsonl') : null
  /* M5 checkpoint 列表投影（形状声明）：业务字段由套件 projector 叠加。 */
  const checkpointProject = (await import('./store/shape.mjs')).projectPptCheckpoint
  const backend = storeClient ? new WorkspaceBackend({
    client: storeClient, workId, journalPath,
    project: checkpointProject ? (payload, base) => ({ ...base, ...checkpointProject(payload, base) }) : null,
  }) : null
  const hostDir = resolveHostDir(config)
  /* 公共插件 API 契约：存在则校验 major，避免静默不兼容。 */
  const serviceHost = requireApi(host.serviceHost, 'serviceHost')
  const toolHost = requireApi(host.toolHost, 'toolHost')
  const editorHost = requireApi(host.editorHost, 'editorHost')
  const assetService = requireApi(host.assets, 'assets')
  const assetStore = storeClient
    ? (assetService?.createStore
        ? assetService.createStore({ storeClient, workId })
        : createWorkspaceAssetStore({ storeClient, workId }))
    : (assetService?.createFileStore
        ? assetService.createFileStore({ dir: path.join(hostDir, 'assets') })
        : null)
  /* workbench@1 是嵌入式形态：宿主必须有网页端口。standalone 不经过本文件。 */
  const webServer = host.webServer || null
  if (!webServer) throw new Error('ppt 工作台是嵌入式宿主：需要宿主 webServer（standalone 请直接用 server/relay.mjs）')
  /* 会话模式锁的存储真源（2026-12-01）：优先宿主注入的 workStore（旧底座），
   * 否则用插件包的会话状态文件 sessionState()。 */
  let sessionStateStore = () => null
  try {
    const mod = await import('@capyclaw/plugin-kit/store/session-state')
    if (typeof mod.sessionState === 'function') sessionStateStore = mod.sessionState
  } catch { /* 没有 plugin-kit：保持降级 */ }
  const mountPath = (config && config.mountPath) || '/capyclaw/ppt'
  const title = (config && config.title) || 'PPT 工作台'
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
    getWorkStore: () => host.workStore || sessionStateStore(),
    /* 进程执行端口（基石层 os.exec）：一次性子进程唯一入口。 */
    exec: osPort?.exec || null,
    strictPort: config?.strictPort != null ? !!config.strictPort : !!runtime,
    allowReuse: config?.allowReuse != null ? !!config.allowReuse : !runtime,
    lockFile: (config && config.lockFile) || path.join(hostDir, '.relay-instance.lock'),
    webServer,
    mountPrefix: mountPath,
  }
  const relay = await startRelay(relayOptions)

  console.log(TAG + (relay.reused ? ' 复用已运行的桥: ' : ' 桥已就绪: ') + relay.url)
  console.log(TAG + ' 编辑器: ' + (relay.editorAvailable === false ? '未安装编辑器成员包（headless）' : relay.editorUrl))
  if (runtime) console.log(TAG + ' runtime=' + runtime.runtimeId + ' work=' + workId)

  return {
    registry: relay.tools,
    url: relay.url,
    editorUrl: relay.editorAvailable === false ? '' : relay.editorUrl,
    mountPath,
    domain: 'ppt',
    suite: 'ppt',
    title,
    semanticsFor,
    selfCheck: () => ({
      mode: relay.mode,
      reused: relay.reused === true,
      editorAvailable: relay.editorAvailable !== false,
      hasToolsService: Boolean(host.tools),
    }),
    activity: {
      id: 'ppt-workbench',
      url: relay.editorAvailable === false ? '' : relay.editorUrl,
      title,
      kind: 'service',
    },
    dispose: async () => {
      await relay.stop()
      console.log(TAG + ' 桥已停止')
    },
  }
}

/* 适配器只关心启动成功/失败：失败留诊断日志后把原始错误抛回。 */
export async function activate(args) {
  try {
    return await setup(args || {})
  } catch (error) {
    recordActivateError(error, (args || {}).config)
    throw error
  }
}
