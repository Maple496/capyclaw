/**
 * conductor-workbench cordis 宿主入口：把可单测核心接进 DSH。
 * 模式沿用 browser embedded-host：inject=['webServer']，其余服务 safeGet 优雅降级。
 * workStore 可选：存在则计划作品化（suite:'conductor',kind:'plan'），缺失纯内存。
 */
import fs from 'node:fs'
import { assertServiceApi } from '@capyclaw/plugin-kit/service/api'
import { validateCapabilityDescriptor } from '@capyclaw/suite-kit/capability'
import { createConductorWorkbench } from './workbench.mjs'
import { CONDUCTOR_DESCRIPTORS } from './descriptors.mjs'

const DIAG_LOG = '<LOCAL_PATH>'
const diag = (m) => { try { fs.appendFileSync(DIAG_LOG, `[${new Date().toISOString()}] ${m}\n`) } catch { /* 忽略 */ } }

export const name = 'conductor-workbench'
export const inject = ['webServer']

function safeGet(ctx, serviceName) {
  try { return ctx.reflect?.get?.(serviceName) ?? ctx[serviceName] } catch { return null }
}

export function apply(ctx, config = {}) {
  const log = {
    info: (...a) => (ctx.logger?.info ? ctx.logger.info(...a) : console.log('[conductor]', ...a)),
    warn: (...a) => (ctx.logger?.warn ? ctx.logger.warn(...a) : console.warn('[conductor]', ...a)),
  }
  const mountPath = config.mountPath || '/capyclaw/conductor'
  const disposers = []

  try {
    const toolHost = safeGet(ctx, 'toolHost')
    const serviceHost = safeGet(ctx, 'serviceHost')
    diag(`conductor apply: toolHost=${!!toolHost} serviceHost=${!!serviceHost} webServer=${!!safeGet(ctx, 'webServer')} reflect=${!!ctx.reflect} discover=${typeof toolHost?.discoverCapabilities}`)
    if (!toolHost || !serviceHost) {
      diag('conductor BAIL: missing toolHost/serviceHost')
      log.warn('缺少 toolHost/serviceHost 公共服务，conductor-suite 未激活（请安装对应基础套件）')
      return () => {}
    }
    assertServiceApi(toolHost, { name: 'toolHost', major: 1 })
    assertServiceApi(serviceHost, { name: 'serviceHost', major: 1 })
    if (typeof toolHost.discoverCapabilities !== 'function') {
      diag('conductor BAIL: no discoverCapabilities')
      log.warn('toolHost 无描述符面（需 >=0.2.0）：conductor 无法发现能力，未激活')
      return () => {}
    }

    const workStore = safeGet(ctx, 'workStore')
    if (!workStore) log.warn('宿主没有 workStore：编排计划仅内存保存（不落作品库）')

    const workbench = createConductorWorkbench({
      toolHost, serviceHost, workStore,
      config: { mountPath, version: config.version || '0.1.0', authenticated: !!config.authenticated },
    })

    const webServer = safeGet(ctx, 'webServer')

    // 前缀路由是全局唯一的（dsh-host-webserver 的 register 遇到同 (kind,path) 直接抛）。
    // service-host 的 app.listen 是 async：冲突会变成 rejected Promise，而不是同步抛错。
    // 之前这里不 await、也不 .catch，于是冲突逃出外层 try/catch，被 cordis 当成
    // load failure 杀掉整个宿主（2026-11-19 两次：安全模式回滚把用户 patch 层清空）。
    // 先探一次占位，冲突就只警告并退出本条目，绝不把路由冲突升级成宿主崩溃。
    if (webServer && typeof webServer.register === 'function') {
      let taken = false
      try {
        const probe = webServer.register({ kind: 'prefix', path: mountPath, handler: () => {} })
        if (typeof probe === 'function') probe()
      } catch {
        taken = true
      }
      if (taken) {
        diag(`conductor BAIL: prefix ${mountPath} already registered`)
        log.warn(`conductor-workbench: 路由前缀 ${mountPath} 已被占用，本条目不挂载（不影响其它插件）`)
        return () => {}
      }
    }

    const listenOpts = webServer ? { webServer, basePath: mountPath } : { port: config.port || 0 }
    const listening = workbench.app.listen(listenOpts)
    // 兜底：即使上面的探测有竞态，也把 rejection 收在这里，不让它变成未处理拒绝。
    if (listening && typeof listening.catch === 'function') {
      listening.catch((err) => {
        diag(`conductor listen rejected: ${err?.stack || err}`)
        log.warn(`conductor-workbench: 挂载 ${mountPath} 失败，本条目不生效：`, err?.message || err)
        try { workbench.app.close() } catch { /* 忽略 */ }
      })
    }
    disposers.push(() => workbench.app.close())

    // 原生工具面：safeGet 解析 tools 服务后传平对象，避免 cordis 未 inject 禁访问 ctx.tools。
    const tools = safeGet(ctx, 'tools')
    if (tools?.register) {
      const { registerWithDsh } = toolHost
      disposers.push(registerWithDsh({ tools }, workbench.registry))
    }

    // 编排器自己也登记描述符：平级作品，可被更上层编排（可嵌套）。
    workbench.publishDescriptors(workbench.app.url, { validate: validateCapabilityDescriptor })
    disposers.push(() => { for (const d of CONDUCTOR_DESCRIPTORS) toolHost.unregisterCapabilityDescriptor?.(d.name) })

    if (webServer?.register) {
      const path = `${mountPath}/__host__`
      const off = webServer.register({
        kind: 'exact', path,
        handler: (req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, name, mountPath, url: workbench.app.url, persisted: !!workStore }))
        },
      })
      if (typeof off === 'function') disposers.push(off)
    }

    const portal = safeGet(ctx, 'portal')
    portal?.recordActivity?.({ id: 'conductor-workbench', url: workbench.app.url, title: 'Conductor 编排工作台', kind: 'service' })

    log.info(`conductor-workbench 已挂载 ${mountPath} → ${workbench.app.url}`)
    diag(`conductor MOUNTED ${mountPath} → ${workbench.app.url}`)
    return () => { for (const d of disposers.reverse()) { try { d() } catch { /* 忽略重复释放 */ } } }
  } catch (err) {
    diag(`conductor ERROR: ${err?.stack || err}`)
    log.warn('conductor-workbench 激活失败:', err?.stack || err)
    return () => { for (const d of disposers.reverse()) { try { d() } catch { /* noop */ } } }
  }
}
