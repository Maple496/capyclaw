/**
 * rsp-workbench cordis 宿主入口：把可单测核心接进 DSH。
 * 模式沿用 conductor/browser embedded-host：inject=['webServer']，其余服务 safeGet 优雅降级。
 * 路由冲突只警告退出本条目，绝不升级为宿主崩溃；app.listen 的 rejection 必须 .catch 兜底。
 */
import os from 'node:os'
import path from 'node:path'
import { assertServiceApi } from '@capyclaw/plugin-kit/service/api'
import { validateCapabilityDescriptor } from '@capyclaw/suite-kit/capability'
import { createRspWorkbench } from './workbench.mjs'
import { RSP_DESCRIPTORS } from './descriptors.mjs'
import { bindToolsToSessionMode } from './session-mode.mjs'

export const name = 'rsp-workbench'
export const inject = ['webServer']

function safeGet(ctx, serviceName) {
  try { return ctx.reflect?.get?.(serviceName) ?? ctx[serviceName] } catch { return null }
}

export function apply(ctx, config = {}) {
  const log = {
    info: (...a) => (ctx.logger?.info ? ctx.logger.info(...a) : console.log('[rsp]', ...a)),
    warn: (...a) => (ctx.logger?.warn ? ctx.logger.warn(...a) : console.warn('[rsp]', ...a)),
  }
  const mountPath = config.mountPath || '/capyclaw/rsp'
  const hostDir = config.hostDir || path.join(os.homedir(), '.dsh-rsp')
  const disposers = []

  try {
    const toolHost = safeGet(ctx, 'toolHost')
    const serviceHost = safeGet(ctx, 'serviceHost')
    if (!toolHost || !serviceHost) {
      log.warn('缺少 toolHost/serviceHost 公共服务，rsp-suite 未激活（请安装对应基础套件）')
      return () => {}
    }
    assertServiceApi(toolHost, { name: 'toolHost', major: 1 })
    assertServiceApi(serviceHost, { name: 'serviceHost', major: 1 })

    const workbench = createRspWorkbench({
      toolHost, serviceHost,
      config: { mountPath, version: config.version || '0.1.0', hostDir },
    })

    const webServer = safeGet(ctx, 'webServer')

    // 前缀路由全局唯一：先探占位，冲突只警告退出本条目，绝不把路由冲突升级成宿主崩溃。
    if (webServer && typeof webServer.register === 'function') {
      let taken = false
      try {
        const probe = webServer.register({ kind: 'prefix', path: mountPath, handler: () => {} })
        if (typeof probe === 'function') probe()
      } catch { taken = true }
      if (taken) {
        log.warn(`rsp-workbench: 路由前缀 ${mountPath} 已被占用，本条目不挂载（不影响其它插件）`)
        return () => {}
      }
    }

    const listenOpts = webServer ? { webServer, basePath: mountPath } : { port: config.port || 0 }
    const listening = workbench.app.listen(listenOpts)
    if (listening && typeof listening.catch === 'function') {
      listening.catch((err) => {
        log.warn(`rsp-workbench: 挂载 ${mountPath} 失败，本条目不生效：`, err?.message || err)
        try { workbench.app.close() } catch { /* 忽略 */ }
      })
    }
    disposers.push(() => workbench.app.close())
    disposers.push(() => { workbench.manager.close().catch(() => {}) })

    // 会话模式守卫：非 read 工具执行前把「调用者会话」钉到 rsp 工作台
    // （与 ppt/browser/canvas 同语义）。认领成功后 portal-hud 会把查看器摆到主区，
    // 于是 AI 一动手，人在主区就能看到实时画面并随时介入。
    bindToolsToSessionMode(workbench.registry, { getWorkStore: () => safeGet(ctx, 'workStore') })

    // 原生工具面：safeGet 解析 tools 服务后传平对象，避免 cordis 未 inject 禁访问 ctx.tools。
    const tools = safeGet(ctx, 'tools')
    if (tools?.register) {
      const { registerWithDsh } = toolHost
      disposers.push(registerWithDsh({ tools }, workbench.registry))
    }

    // 持久化连接态：激活即连记住的 active 目标（进程级常驻、跨会话共享、掉线退避重试）。
    // 新会话/宿主重启后 rsp_status 与主区查看器缺省即「已连接」，无需每次 rsp_connect。
    try { workbench.manager.startPersistent() } catch (e) { log.warn('rsp-workbench: 常驻连接启动失败:', e?.message || e) }

    workbench.publishDescriptors(workbench.app.url, { validate: validateCapabilityDescriptor })
    disposers.push(() => { for (const d of RSP_DESCRIPTORS) toolHost.unregisterCapabilityDescriptor?.(d.name) })

    if (webServer?.register) {
      const p = `${mountPath}/__host__`
      const off = webServer.register({
        kind: 'exact', path: p,
        handler: (req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, name, mountPath, url: workbench.app.url, protocol: 'rsp/1', status: workbench.manager.status() }))
        },
      })
      if (typeof off === 'function') disposers.push(off)
    }

    const portal = safeGet(ctx, 'portal')
    portal?.recordActivity?.({ id: 'rsp-workbench', url: workbench.app.url, title: 'RSP 远程屏幕工作台', kind: 'service' })

    log.info(`rsp-workbench 已挂载 ${mountPath} → ${workbench.app.url}`)
    return () => { for (const d of disposers.reverse()) { try { d() } catch { /* 忽略重复释放 */ } } }
  } catch (err) {
    log.warn('rsp-workbench 激活失败:', err?.stack || err)
    return () => { for (const d of disposers.reverse()) { try { d() } catch { /* noop */ } } }
  }
}