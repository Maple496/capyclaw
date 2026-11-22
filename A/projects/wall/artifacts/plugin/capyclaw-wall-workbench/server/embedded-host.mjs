/**
 * @capyclaw/wall-workbench 宿主插件（cordis 入口，loader 经包名加载本模块）。
 *
 * 承载形态由**基建**决定，业务插件不选端口：
 *   - 有 ctx.webServer（生产）：挂到宿主 HTTP 路由前缀下，不监听任何端口，
 *     生命周期随 DSH 启停；前缀由基建给（默认 /capyclaw/wall）。
 *   - 没有 webServer（开发/测试）：才退回独立 loopback 端口。
 *
 * 与 ppt/canvas 的公共 host 模板不同，本文件为手写精简版（照 browser 先例）：
 * 展示墙零工具、零引擎、零文档 store/journal/workspace 依赖，装配面只有
 * serviceHost 契约 + workStore 懒解析器 + 静态页/认领路由。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertServiceApi } from './shared/kit/service/api.mjs'
import { appendBoundedLog } from './activate-log.mjs'

export const name = 'wall-workbench-host'
/* 依赖倒置：业务等的是「宿主给的 HTTP 路由」，不是端口。 */
export const inject = ['webServer']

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
    for (const dir of fs.readdirSync(path.join(home, 'profiles'))) roots.push(path.join(home, 'profiles', dir, 'node_modules'))
  } catch { /* 没有 profiles 目录 */ }
  for (const root of roots) {
    for (const scope of ['core', 'ppt-suite', 'canvas-suite', 'browser-suite', 'wall-suite']) {
      const file = path.join(root, '@capyclaw', scope, 'node_modules', '@capyclaw', 'portal', 'lib', 'index.mjs')
      if (!fs.existsSync(file)) continue
      try {
        return await import(pathToFileURL(file).href)
      } catch { /* 试下一个 */ }
    }
  }
  return null
}

/**
 * 激活失败的完整栈只留在宿主日志里，插件管理器/Web UI 只显示第一行；
 * 这里把栈落到 hostDir，下次「1 entry did not activate」时能直接看到根因。
 */
export async function apply(ctx, config) {
  try {
    return await activate(ctx, config)
  } catch (error) {
    try {
      const fallbackDir = path.join(os.homedir(), '.dsh-wall-bridge')
      const hostDir = (config && config.hostDir) || process.env.WALL_BRIDGE_HOME || fallbackDir
      fs.mkdirSync(hostDir, { recursive: true })
      /* 有界写入：防反复激活失败把 activate-error.log 撑到无界（保留最近若干条栈）。 */
      appendBoundedLog(
        path.join(hostDir, 'activate-error.log'),
        `[${new Date().toISOString()}] ${(error && error.stack) || error}\n`,
      )
    } catch { /* 诊断写盘失败不能覆盖真正的激活错误 */ }
    throw error
  }
}

async function activate(ctx, config) {
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { startRelay } = await import('./relay.mjs')
  const hostDir = (config && config.hostDir)
    || process.env.WALL_BRIDGE_HOME
    || path.join(os.homedir(), '.dsh-wall-bridge')
  /* 公共插件 API 契约：存在则校验 major，避免静默不兼容。 */
  const serviceHost = requireApi(safeGet(ctx, 'serviceHost'), 'serviceHost')

  const webServer = safeGet(ctx, 'webServer')
  const mountPath = (config && config.mountPath) || '/capyclaw/wall'
  const relayOptions = {
    packageDir,
    hostDir,
    serviceHost,
    strictPort: config?.strictPort != null ? !!config.strictPort : false,
    allowReuse: config?.allowReuse != null ? !!config.allowReuse : true,
    /* 会话模式锁的底座懒解析器（works.db 单一真源）；底座缺席时认领自动 skipped。 */
    getWorkStore: () => safeGet(ctx, 'workStore'),
  }
  if (webServer) {
    relayOptions.webServer = webServer
    relayOptions.mountPrefix = mountPath
  } else {
    /* 仅开发/测试：没有宿主路由时才自己听一个 loopback 端口。
       端口写 0 = 交给操作系统分配；真实地址由 relay listen 之后给出。 */
    relayOptions.port = (config && Number(config.port)) || 0
  }
  const relay = await startRelay(relayOptions)

  const disposers = []

  /* 自检端点：GET <前缀>/__host__。url 给入口地址（与 mount 同址）→
   * 舞台读出 bridgePath='' → 无桥 → 内容闸对墙默认放行（墙是空态占位，不是文档编辑器）。 */
  if (webServer && typeof webServer.register === 'function') {
    const dispose = webServer.register({
      kind: 'exact',
      path: `${mountPath}/__host__`,
      handler: (req, res) => {
        const body = JSON.stringify({
          workbench: 'wall',
          mode: relay.mode,
          url: relay.editorUrl,
          editorUrl: relay.editorUrl,
          mountPath,
          tools: null,
        }, null, 2)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(body)
      },
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  /* 活动台账：embedded 形态没有端口，记 url 即可。注册行没有 title 字段，
   * 主区舞台 /state 的标题靠台账补——这里给墙一个人类可读的名字。 */
  try {
    const portal = await loadPortal()
    if (portal && typeof portal.recordActivity === 'function') {
      portal.recordActivity({
        id: 'wall-workbench',
        url: relay.editorUrl,
        title: (config && config.title) || '展示墙',
        kind: 'service',
      })
    }
  } catch { /* 台账失败不影响服务 */ }

  console.log(relay.reused
    ? `[wall-workbench] 复用已运行的墙: ${relay.url}`
    : `[wall-workbench] 墙已就绪: ${relay.url}`)
  console.log(`[wall-workbench] 展示墙: ${relay.editorUrl}（${relay.mode === 'embedded' ? '挂在宿主路由，无端口' : '独立端口'}）`)

  return async () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* 忽略 */ }
    }
    await relay.stop()
    console.log('[wall-workbench] 墙已停止')
  }
}