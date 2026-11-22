/**
 * capyclaw-workbench cordis 宿主入口：把可单测核心接进 DSH。
 * 模式沿用 browser embedded-host：inject=['webServer']，其余服务 safeGet 优雅降级。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assertServiceApi } from '@capyclaw/plugin-kit/service/api'
import { validateCapabilityDescriptor } from '@capyclaw/suite-kit/capability'

/* 诊断日志默认关闭；设 CAPYCLAW_WB_DIAG=1 时写到系统临时目录（不硬编码任何本机路径）。 */
const DIAG_LOG = process.env.CAPYCLAW_WB_DIAG ? path.join(os.tmpdir(), 'capyclaw-workbench-diag.log') : null
const diag = (m) => { if (!DIAG_LOG) return; try { fs.appendFileSync(DIAG_LOG, `[${new Date().toISOString()}] ${m}\n`) } catch { /* 忽略 */ } }
import { createSessionPort } from './session-port.mjs'
import { createCapyclawWorkbench } from './workbench.mjs'
import { CAPYCLAW_DESCRIPTORS } from './descriptors.mjs'

export const name = 'capyclaw-workbench'
export const inject = ['webServer']

function safeGet(ctx, serviceName) {
  try { return ctx.reflect?.get?.(serviceName) ?? ctx[serviceName] } catch { return null }
}

export function apply(ctx, config = {}) {
  const log = {
    info: (...a) => (ctx.logger?.info ? ctx.logger.info(...a) : console.log('[capyclaw]', ...a)),
    warn: (...a) => (ctx.logger?.warn ? ctx.logger.warn(...a) : console.warn('[capyclaw]', ...a)),
  }
  const mountPath = config.mountPath || '/capyclaw/capyclaw'
  const disposers = []

  try {
    const toolHost = safeGet(ctx, 'toolHost')
    const serviceHost = safeGet(ctx, 'serviceHost')
    diag(`capyclaw apply: toolHost=${!!toolHost} serviceHost=${!!serviceHost} webServer=${!!safeGet(ctx, 'webServer')} reflect=${!!ctx.reflect}`)
    if (!toolHost || !serviceHost) {
      diag('capyclaw BAIL: missing toolHost/serviceHost')
      log.warn('缺少 toolHost/serviceHost 公共服务，capyclaw-suite 未激活（请安装对应基础套件）')
      return () => {}
    }
    assertServiceApi(toolHost, { name: 'toolHost', major: 1 })
    assertServiceApi(serviceHost, { name: 'serviceHost', major: 1 })

    const sessionPort = createSessionPort({
      sessionController: safeGet(ctx, 'sessionController'),
      sessionQuery: safeGet(ctx, 'sessionQuery'),
      sessions: safeGet(ctx, 'sessions'),
      settings: safeGet(ctx, 'settings'),
    })
    if (!sessionPort.available) log.warn('宿主没有 sessionController：会话工具将返回 unavailable（设置/呈现仍可用）')

    const workbench = createCapyclawWorkbench({
      toolHost, serviceHost, sessionPort,
      config: { mountPath, guiUrl: config.guiUrl || '/', version: config.version || '0.1.0' },
    })

    const webServer = safeGet(ctx, 'webServer')
    const listenOpts = webServer ? { webServer, basePath: mountPath } : { port: config.port || 0 }
    const listening = workbench.app.listen(listenOpts)
    disposers.push(() => workbench.app.close())

    // 原生工具面：safeGet 解析 tools 服务后传平对象，避免 cordis 未 inject 禁访问 ctx.tools。
    const tools = safeGet(ctx, 'tools')
    if (tools?.register) {
      const { registerWithDsh } = toolHost
      disposers.push(registerWithDsh({ tools }, workbench.registry))
    }

    // 能力描述符 + 调用地址 → 公共注册表（供 conductor 发现）。
    if (typeof toolHost.registerCapabilityDescriptor === 'function') {
      workbench.publishDescriptors(workbench.app.url, { validate: validateCapabilityDescriptor })
      disposers.push(() => { for (const d of CAPYCLAW_DESCRIPTORS) toolHost.unregisterCapabilityDescriptor?.(d.name) })
    } else {
      log.warn('toolHost 无描述符面（需 >=0.2.0）：跳过能力注册，conductor 将无法发现 capyclaw')
    }

    // 自检端点。
    if (webServer?.register) {
      const path = `${mountPath}/__host__`
      const off = webServer.register({
        kind: 'exact', path,
        handler: (req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, name, mountPath, url: workbench.app.url, available: sessionPort.services }))
        },
      })
      if (typeof off === 'function') disposers.push(off)
    }

    const portal = safeGet(ctx, 'portal')
    portal?.recordActivity?.({ id: 'capyclaw-workbench', url: workbench.app.url, title: 'CapyClaw 子会话工作台', kind: 'service' })

    log.info(`capyclaw-workbench 已挂载 ${mountPath} → ${workbench.app.url}`)
    diag(`capyclaw MOUNTED ${mountPath} → ${workbench.app.url}`)
    return () => { for (const d of disposers.reverse()) { try { d() } catch { /* 忽略重复释放 */ } } }
  } catch (err) {
    diag(`capyclaw ERROR: ${err?.stack || err}`)
    log.warn('capyclaw-workbench 激活失败:', err?.stack || err)
    return () => { for (const d of disposers.reverse()) { try { d() } catch { /* noop */ } } }
  }
}
