/**
 * @capyclaw/browser-workbench 宿主插件（cordis 入口，loader 经包名加载本模块）。
 *
 * 形态：foundation ABI **workbench@1** 标准接口（不是 raw@1 逃生舱）。
 * 多面装配——工具面 / 能力描述符 / 自检端点 / 表面握手 / 活动台账 / 释放栈——
 * 由内核适配器经 `ctx.os.workbench` 统一完成（唯一实现
 * @capyclaw/foundation/lib/workbench/faces.mjs）。本文件只保留浏览器特有的业务运行时：
 *
 *   1. 身份声明：id / mountPath / domain / suite / controlMode（适配器据此装配面）；
 *   2. setup：拉起 relay（引擎配置、资产仓库、进程执行端口、会话锁底座），
 *      返回工具注册表与自检字段；
 *   3. 诊断：激活失败的完整栈落到 hostDir，插件管理器只显示第一行时仍能查根因。
 *
 * 承载形态由基建决定，业务插件不选端口：有宿主 webServer 就挂 route prefix
 * （默认 /capyclaw/browser），没有则只有开发/测试态才由 relay 自己听 loopback。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { assertServiceApi } from './shared/kit/service/api.mjs'
import { sessionState } from './shared/kit/store/session-state.mjs'
import { appendBoundedLog } from './activate-log.mjs'

const HOST_NAME = 'browser-workbench-host'
const HOST_ID = 'browser-workbench'

function requireApi(service, name) {
  if (service) assertServiceApi(service, { name, major: 1 })
  return service
}

function resolveHostDir(config) {
  return (config && config.hostDir)
    || process.env.BROWSER_BRIDGE_HOME
    || path.join(os.homedir(), '.dsh-browser-bridge')
}

/**
 * 激活失败的完整栈只留在宿主日志里，插件管理器/Web UI 只显示第一行；
 * 这里把栈落到 hostDir，下次「1 entry did not activate」时能直接看到根因。
 */
function recordActivateError(error, config) {
  try {
    const hostDir = resolveHostDir(config)
    fs.mkdirSync(hostDir, { recursive: true })
    /* 有界写入：防反复激活失败把 activate-error.log 撑到无界（保留最近若干条栈）。 */
    appendBoundedLog(
      path.join(hostDir, 'activate-error.log'),
      `[${new Date().toISOString()}] ${(error && error.stack) || error}\n`,
    )
  } catch { /* 诊断写盘失败不能覆盖真正的激活错误 */ }
}

/**
 * workbench@1 的 setup：只拿配置与窄宿主服务包（不含原生 ctx），
 * 拉起浏览器运行时并把工具注册表交回内核装配。
 */
export async function setup({ config, host, os: osPort }) {
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { startRelay } = await import('./relay.mjs')
  const hostDir = resolveHostDir(config)
  /* 公共插件 API 契约：存在则校验 major，避免静默不兼容。 */
  const serviceHost = requireApi(host.serviceHost, 'serviceHost')
  const toolHost = requireApi(host.toolHost, 'toolHost')
  const assetService = requireApi(host.assets, 'assets')
  let assetStore = null
  if (assetService?.createFileStore) {
    assetStore = assetService.createFileStore({ dir: path.join(hostDir, 'assets') })
  }
  /* cordis 配置透传引擎项（headless / allowEvaluate / channel / 超时…），
   * 环境变量（DSH_BROWSER_*）与默认值由 relay 内 resolveEngineConfig 兜底。 */
  const engineConfig = (config && config.engine) || null
  const mountPath = (config && config.mountPath) || '/capyclaw/browser'
  const title = (config && config.title) || '浏览器工作台'
  /* 进程执行端口（基石层 os.exec）：孤儿浏览器清理与内核自动安装唯一入口。 */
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
    /* F3 会话模式锁的底座懒解析器（works.db 单一真源）；底座缺席时守卫自动跳过。 */
    getWorkStore: () => sessionState(),
  }
  /* workbench@1 适配器保证嵌入式形态（webServer 必在），不再有独立端口分支。 */
  relayOptions.webServer = host.webServer
  relayOptions.mountPrefix = mountPath
  const relay = await startRelay(relayOptions)

  console.log(relay.reused
    ? `[browser-workbench] 复用已运行的桥: ${relay.url}`
    : `[browser-workbench] 桥已就绪: ${relay.url}`)
  console.log(`[browser-workbench] 工作台: ${relay.editorUrl}（挂在宿主路由，无端口）`)

  return {
    /* 工具面：relay 的工具注册表直接交内核（registerWithDsh 规范路径）。 */
    registry: relay.tools,
    url: relay.url,
    editorUrl: relay.editorUrl,
    mountPath,
    domain: 'browser',
    suite: 'browser',
    controlMode: 'browser',
    title,
    /* 浏览器套件的描述符语义保持空数组（语义词表在 capability.mjs 里校验）。 */
    semanticsFor: () => ({ produces: [], consumes: [] }),
    selfCheck: () => ({
      mode: relay.mode,
      reused: Boolean(relay.reused),
      editorAvailable: Boolean(relay.editorUrl),
      hasToolsService: Boolean(host.tools),
    }),
    dispose: async () => {
      await relay.stop()
      console.log('[browser-workbench] 桥已停止')
    },
  }
}

export async function activate(args) {
  try {
    return await setup(args)
  } catch (error) {
    recordActivateError(error, args.config)
    throw error
  }
}
