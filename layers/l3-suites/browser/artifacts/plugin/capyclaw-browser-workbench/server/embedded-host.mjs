/**
 * @capyclaw/browser-workbench 宿主业务启动（工作台标准接口 workbench@1 的 setup，service 形态）。
 *
 * 服务类工作台没有文档内核：不建运行时上下文 / 工作区后端 / 文档存储 / 编辑器宿主，
 * 只起 relay（挂宿主路由前缀，默认 /capyclaw/browser）并把工具注册表交回内核。
 * 工具面 / 能力描述符 / 自检端点 / 表面握手 / 活动台账 / 释放栈由内核适配器
 * （foundation/lib/adapters/workbench.mjs）统一装配，这里一行都不写。
 *
 * 本文件由 build/bridge-build.mjs 的 service 形态模板生成（build-plugin.mjs 的
 * host.layout = 'service'），不要手改产物。
 *
 * 形态：embedded（workbench@1 适配器保证宿主 webServer 必在）。
 * standalone 开发态直接用 server/relay.mjs，不经过本文件。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { assertServiceApi } from './shared/kit/service/api.mjs'
import { sessionState } from './shared/kit/store/session-state.mjs'

const TOOL_SEMANTICS = {}
const DEFAULT_SEMANTICS = { produces: [], consumes: [] }
function semanticsFor(name) { return TOOL_SEMANTICS[name] || DEFAULT_SEMANTICS }

function requireApi(service, name) {
  if (service) assertServiceApi(service, { name, major: 1 })
  return service
}

/** 宿主目录：config.hostDir → 环境变量 → home 下的缺省目录。 */
function resolveHostDir(config) {
  return (config && config.hostDir)
    || process.env.BROWSER_BRIDGE_HOME
    || path.join(os.homedir(), '.dsh-browser-bridge')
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
 * workbench@1 的 setup：只拿配置与窄宿主服务包（不含原生 ctx），拉起 relay 并把工具
 * 注册表交回内核装配。返回的工作台句柄里 registry 必填，其余字段可选：url/editorUrl/
 * mountPath/domain/suite/title/semanticsFor/selfCheck/dispose——适配器据此装配并归还
 * 生命周期；不返回 activity，台账走适配器的默认条目。controlMode 不在这里返回：它只在
 * 入口 plugin.mjs 的 workbench({ … }) 声明一处（由 resolveControlMode 按词表解析）。
 */
export async function setup({ config = {}, host = {}, os: osPort = null }) {
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { startRelay } = await import('./relay.mjs')
  const hostDir = resolveHostDir(config)
  /* 公共插件 API 契约：存在则校验 major，避免静默不兼容。 */
  const serviceHost = requireApi(host.serviceHost, 'serviceHost')
  const toolHost = requireApi(host.toolHost, 'toolHost')
  /* 资产仓库：有资产服务就用它的文件仓库，落在宿主目录的 assets/ 下。 */
  const assetService = requireApi(host.assets, 'assets')
  let assetStore = null
  if (assetService?.createFileStore) {
    assetStore = assetService.createFileStore({ dir: path.join(hostDir, 'assets') })
  }
  /* workbench@1 适配器保证嵌入式形态：宿主必须有 webServer，没有就不是工作台
   * 运行环境（standalone 开发态直接用 server/relay.mjs，不经过本文件）。 */
  const webServer = host.webServer || null
  if (!webServer) {
    throw new Error('browser 工作台是嵌入式宿主：需要宿主 webServer（standalone 请直接用 server/relay.mjs）')
  }
  const mountPath = (config && config.mountPath) || '/capyclaw/browser'
  const title = (config && config.title) || '浏览器工作台'
  /* 透传给 relay 的引擎配置项；环境变量与默认值由 relay 内部兜底。 */
  const engineConfig = (config && config.engine) || null
  /* 进程执行端口（基石层 os.exec）：子进程清理 / 内核安装类操作的唯一入口。 */
  const exec = osPort?.exec || null

  const relayOptions = {
    packageDir,
    hostDir,
    assetStore,
    assetService,
    engineConfig,
    exec,
    serviceHost,
    toolHost,
    strictPort: config?.strictPort != null ? !!config.strictPort : false,
    allowReuse: config?.allowReuse != null ? !!config.allowReuse : true,
    /* 会话模式锁的底座懒解析器（会话状态单一真源）；底座缺席时守卫自动跳过。 */
    getWorkStore: () => sessionState(),
    webServer,
    mountPrefix: mountPath,
  }
  const relay = await startRelay(relayOptions)

  console.log(relay.reused
    ? `[browser-workbench] 复用已运行的桥: ${relay.url}`
    : `[browser-workbench] 桥已就绪: ${relay.url}`)
  console.log(`[browser-workbench] 工作台: ${relay.editorUrl}（${relay.mode === 'embedded' ? '挂在宿主路由，无端口' : '独立端口'}）`)

  return {
    /* 工具面：relay 的工具注册表直接交内核（registerWithDsh 规范路径）。 */
    registry: relay.tools,
    url: relay.url,
    editorUrl: relay.editorUrl,
    mountPath,
    domain: 'browser',
    suite: 'browser',
    title,
    semanticsFor,
    selfCheck: () => ({
      mode: relay.mode,
      reused: relay.reused === true,
      editorAvailable: Boolean(relay.editorUrl),
      hasToolsService: Boolean(host.tools),
    }),
    dispose: async () => {
      await relay.stop()
      console.log('[browser-workbench] 桥已停止')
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
