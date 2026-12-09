/**
 * @capyclaw/wall-workbench 宿主业务启动（工作台标准接口 workbench@1 的 setup，service 形态）。
 *
 * 服务类工作台没有文档内核：不建运行时上下文 / 工作区后端 / 文档存储 / 编辑器宿主，
 * 只起 relay（挂宿主路由前缀，默认 /capyclaw/wall）并把工具注册表交回内核。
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
    || process.env.WALL_BRIDGE_HOME
    || path.join(os.homedir(), '.dsh-wall-bridge')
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
export async function setup({ config = {}, host = {} }) {
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { startRelay } = await import('./relay.mjs')
  const hostDir = resolveHostDir(config)
  /* 公共插件 API 契约：存在则校验 major，避免静默不兼容。 */
  const serviceHost = requireApi(host.serviceHost, 'serviceHost')
  /* workbench@1 适配器保证嵌入式形态：宿主必须有 webServer，没有就不是工作台
   * 运行环境（standalone 开发态直接用 server/relay.mjs，不经过本文件）。 */
  const webServer = host.webServer || null
  if (!webServer) {
    throw new Error('wall 工作台是嵌入式宿主：需要宿主 webServer（standalone 请直接用 server/relay.mjs）')
  }
  const mountPath = (config && config.mountPath) || '/capyclaw/wall'
  const title = (config && config.title) || '展示墙'

  const relayOptions = {
    packageDir,
    hostDir,
    serviceHost,
    strictPort: config?.strictPort != null ? !!config.strictPort : false,
    allowReuse: config?.allowReuse != null ? !!config.allowReuse : true,
    /* 会话模式锁的底座懒解析器（会话状态单一真源）；底座缺席时守卫自动跳过。 */
    getWorkStore: () => sessionState(),
    webServer,
    mountPrefix: mountPath,
  }
  const relay = await startRelay(relayOptions)

  console.log(relay.reused
    ? `[wall-workbench] 复用已运行的墙: ${relay.url}`
    : `[wall-workbench] 墙已就绪: ${relay.url}`)
  console.log(`[wall-workbench] 展示墙: ${relay.editorUrl}（${relay.mode === 'embedded' ? '挂在宿主路由，无端口' : '独立端口'}）`)

  return {
    /* 零工具工作台：registry 是空注册表（形状仍要满足 toolRegistry 契约）。 */
    registry: { TOOLS: [], TOOL_IMPL: {} },
    url: relay.url,
    editorUrl: relay.editorUrl,
    mountPath,
    domain: 'wall',
    suite: 'wall',
    title,
    semanticsFor,
    selfCheck: () => ({
      mode: relay.mode,
      reused: relay.reused === true,
      editorAvailable: true,
      hasToolsService: false,
    }),
    dispose: async () => {
      await relay.stop()
      console.log('[wall-workbench] 墙已停止')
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
