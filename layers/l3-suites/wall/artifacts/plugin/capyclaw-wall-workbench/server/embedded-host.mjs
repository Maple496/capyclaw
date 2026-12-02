/**
 * @capyclaw/wall-workbench 宿主业务启动（工作台标准接口 workbench@1 的 setup）。
 *
 * 展示墙是工作台，但零工具、零引擎、零文档 store/journal/workspace：
 * 业务启动只做「起 relay + 挂静态页/认领路由」，工具面/描述符/自检/表面握手/
 * 活动台账由内核适配器（foundation/lib/adapters/workbench.mjs）统一装配。
 *
 * 形态：embedded（挂宿主 HTTP 路由前缀，默认 /capyclaw/wall，不监听端口）。
 * 没有 webServer 就不是工作台运行环境——standalone 开发态直接用 server/relay.mjs。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { assertServiceApi } from './shared/kit/service/api.mjs'
import { sessionState } from './shared/kit/store/session-state.mjs'
import { appendBoundedLog } from './activate-log.mjs'

function requireApi(service, name) {
  if (service) assertServiceApi(service, { name, major: 1 })
  return service
}

/** 宿主目录：与历史手写宿主一致的解析顺序（config.hostDir → env → home）。 */
function resolveHostDir(config) {
  return (config && config.hostDir)
    || process.env.WALL_BRIDGE_HOME
    || path.join(os.homedir(), '.dsh-wall-bridge')
}

/**
 * 激活失败的完整栈只留在宿主日志里，插件管理器/Web UI 只显示第一行；
 * 这里把栈落到 hostDir，下次「1 entry did not activate」时能直接看到根因。
 */
function recordActivateError(error, config) {
  try {
    const hostDir = resolveHostDir(config)
    fs.mkdirSync(hostDir, { recursive: true })
    /* 有界写入：防反复激活失败把日志撑到无界（保留最近 128KB）。 */
    appendBoundedLog(
      path.join(hostDir, 'activate-error.log'),
      `[${new Date().toISOString()}] ${(error && error.stack) || error}\n`,
    )
  } catch { /* 诊断写盘失败不能覆盖真正的激活错误 */ }
}

/**
 * 业务启动。零工具：registry 是空注册表（形状仍要满足 toolRegistry 契约）。
 * 展示墙的入口地址 = 静态页地址，舞台据此判定「无桥」，内容闸对墙放行。
 */
export async function setup({ config = {}, host = {} }) {
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { startRelay } = await import('./relay.mjs')
  const hostDir = resolveHostDir(config)
  /* 公共插件 API 契约：存在则校验 major，避免静默不兼容。 */
  const serviceHost = requireApi(host.serviceHost, 'serviceHost')
  const webServer = host.webServer || null
  if (!webServer) {
    throw new Error('wall 工作台是嵌入式宿主：需要宿主 webServer（standalone 请直接用 server/relay.mjs）')
  }
  const mountPath = (config && config.mountPath) || '/capyclaw/wall'
  const title = (config && config.title) || '展示墙'
  const relay = await startRelay({
    packageDir,
    hostDir,
    serviceHost,
    strictPort: config?.strictPort != null ? !!config.strictPort : false,
    allowReuse: config?.allowReuse != null ? !!config.allowReuse : true,
    /* 会话模式锁的底座懒解析器（会话状态文件单一真源）；底座缺席时认领自动 skipped。 */
    getWorkStore: () => sessionState(),
    webServer,
    mountPrefix: mountPath,
  })

  console.log(relay.reused
    ? `[wall-workbench] 复用已运行的墙: ${relay.url}`
    : `[wall-workbench] 墙已就绪: ${relay.url}`)
  console.log(`[wall-workbench] 展示墙: ${relay.editorUrl}（${relay.mode === 'embedded' ? '挂在宿主路由，无端口' : '独立端口'}）`)

  return {
    registry: { TOOLS: [], TOOL_IMPL: {} },
    url: relay.url,
    editorUrl: relay.editorUrl,
    mountPath,
    domain: 'wall',
    suite: 'wall',
    controlMode: 'wall',
    title,
    semanticsFor: () => ({ produces: [], consumes: [] }),
    selfCheck: () => ({
      mode: relay.mode,
      reused: relay.reused === true,
      editorAvailable: true,
      hasToolsService: false,
    }),
    /* 活动台账：embedded 形态没有端口，记 url 即可。注册行没有 title 字段，
     * 主区舞台 /state 的标题靠台账补——这里给墙一个人类可读的名字。 */
    activity: { id: 'wall-workbench', url: relay.editorUrl, title, kind: 'service' },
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
