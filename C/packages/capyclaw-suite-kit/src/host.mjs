/**
 * 套件宿主脚手架（P1-9「新套件宿主胶水抽共享」）：capyclaw/conductor/rsp 三个
 * 「新套件」宿主 lib/host.mjs 的公共胶水收敛到这里，未来新套件按同一 spec 接入。
 *
 * 封装的公共胶水（与三宿主原实现行为等价）：
 *   1. safeGet 服务懒解析（ctx.reflect.get 优先，回退 ctx[name]，异常→null）；
 *   2. toolHost/serviceHost 缺席 bail+warn（降级不崩宿主）+ assertServiceApi major 断言；
 *   3. 路由冲突先 probe 占位再 listen（2026-11-19 崩溃教训：前缀路由全局唯一，
 *      service-host app.listen 是 async，冲突变 rejected Promise 逃出 try/catch，
 *      被 cordis 当 load failure 杀掉整个宿主）；listen rejection 再 .catch 兜底；
 *   4. 原生工具面 registerWithDsh（safeGet 解析 tools 服务后传平对象）；
 *   5. 能力描述符 publish/unpublish（validateCapabilityDescriptor 深度校验）；
 *   6. `${mountPath}/__host__` 自检端点（hostInfo 钩子补各套件差异字段）；
 *   7. portal.recordActivity（portal 可选）；
 *   8. disposers 逆序释放（每个 try/catch，重复释放安全）；
 *   9. DIAG 日志 env 门控（CAPYCLAW_WB_DIAG=1 才写 os.tmpdir()/<ns>-diag.log，默认不写盘）。
 *
 * 宿主差异经 spec 钩子注入（prepare/afterListen/afterTools/routes/hostInfo），
 * 钩子拿到的 push() 把 disposer 压入公共栈，释放顺序与手写时代一致。
 *
 * 依赖方向：运行时模块。内部仅 import ./capability.mjs；外部仅
 * @capyclaw/plugin-kit/service/api（纯契约断言，无副作用）。不 import 构建期模块。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assertServiceApi } from '@capyclaw/plugin-kit/service/api'
import { validateCapabilityDescriptor } from './capability.mjs'

/**
 * 服务懒解析：cordis 未 inject 的服务直接访问 ctx[name] 可能抛错，
 * 统一走 reflect.get（权威）→ ctx[name]（兜底）→ null（缺席降级）。
 * @param {object} ctx cordis 上下文
 * @param {string} serviceName 服务名
 * @returns {object|null}
 */
export function safeGet(ctx, serviceName) {
  try { return ctx.reflect?.get?.(serviceName) ?? ctx[serviceName] } catch { return null }
}

/**
 * workStore 可选解析：优先 foundation 的 os.works 能力面（内核 getter 返回
 * work-store 服务或 null），回退 safeGet(ctx,'workStore')。两者皆缺席返回 null，
 * 消费者自行降级内存态（语义与旧 safeGet 裸摸一致）。
 * @param {object} ctx cordis 上下文
 * @returns {object|null}
 */
export function resolveWorkStore(ctx) {
  try {
    const osSvc = safeGet(ctx, 'os')
    const works = osSvc ? osSvc.works : null
    if (works) return works
  } catch { /* os.works getter 异常 → 落回裸摸兜底 */ }
  return safeGet(ctx, 'workStore') ?? null
}

/**
 * @typedef {object} SuiteHostSpec
 * @property {string} ns 宿主名（如 'conductor-workbench'）：__host__.name / portal id /
 *   日志与警告前缀 / diag 文件名 `<ns>-diag.log`。
 * @property {string} suite 套件短名（如 'conductor'）：缺服务 bail 警告里的 `<suite>-suite`。
 * @property {string} mountPath 默认挂载前缀（config.mountPath 可覆盖）。
 * @property {string} title portal.recordActivity 标题。
 * @property {Array<{name:string}>} descriptors 本套件描述符清单（释放时逐个 unregister）。
 * @property {(api:HostApi & {extra:object}) => object} createWorkbench 工厂：返回
 *   { app, registry, publishDescriptors(baseUrl,{validate}), ... }（各套件 workbench.mjs）。
 * @property {(api:HostApi) => object|false} [prepare] 断言后、建 workbench 前的差异装配
 *   （capyclaw 的 sessionPort/session-watch、conductor 的 discoverCapabilities 闸 + workStore）。
 *   返回 false（或 {bail:true}）= 放弃挂载（钩子内已自行 warn/diag），返回对象 = extra。
 * @property {(api:HostApi & {workbench:object, extra:object, webServer:object|null}) => void} [afterListen]
 *   listen 之后、工具注册之前的钩子（rsp：manager.close disposer + bindToolsToSessionMode）。
 * @property {(api:HostApi & {workbench:object, extra:object, webServer:object|null}) => void} [afterTools]
 *   工具注册之后、描述符发布之前的钩子（rsp：startPersistent）。
 * @property {(args:{webServer:object, workbench:object, extra:object, push:(d:Function)=>void, log:object}) => void} [routes]
 *   __host__ 之后的额外固定端点（capyclaw 的 agent-pending/host-pending）。仅 webServer.register 可用时调用。
 * @property {(workbench:object, extra:object) => object} [hostInfo] __host__ 响应附加字段
 *   （请求时求值；capyclaw: available、conductor: persisted、rsp: protocol/status）。
 * @property {boolean} [descriptorsRequired] true = 无条件 publish（conductor 已在 prepare
 *   里因缺 discoverCapabilities bail，描述符面必然在场）；缺省 = 探测
 *   registerCapabilityDescriptor，缺席 warn 跳过（capyclaw/rsp 降级语义）。
 * @property {string} [diagTag] diag 消息短标签（缺省 ns 去掉 '-workbench' 后缀）。
 * @property {(toolHost:object|null) => string} [diagApplyExtra] apply diag 行附加段
 *   （conductor 的 ` discover=...`）。
 */

/**
 * 钩子公共参数面。
 * @typedef {object} HostApi
 * @property {object} ctx cordis 上下文
 * @property {object} config 插件配置（mountPath/port/version/...）
 * @property {string} mountPath 生效挂载前缀（config.mountPath || spec.mountPath）
 * @property {object} toolHost 已断言 major 1 的工具宿主服务
 * @property {object} serviceHost 已断言 major 1 的服务宿主服务
 * @property {(ctx:object, name:string) => object|null} safeGet 服务懒解析
 * @property {{info:Function, warn:Function}} log ctx.logger 优先、console 兜底
 * @property {(m:string) => void} diag env 门控诊断日志（默认不写盘）
 * @property {(d:Function) => void} push 压入公共 disposer 栈（逆序释放）
 */

/**
 * 挂载一个套件工作台：返回 disposer（与 cordis apply 契约一致）。
 * 任何失败都降级为 warn + 安全 disposer，绝不把路由冲突/服务缺席升级成宿主崩溃。
 * @param {object} ctx cordis 上下文
 * @param {object} [config] 插件配置
 * @param {SuiteHostSpec} spec 套件差异规格
 * @returns {() => void} disposer（逆序释放全部已登记资源；重复调用安全）
 */
export function mountSuiteWorkbench(ctx, config = {}, spec) {
  const { ns, suite, title, descriptors = [], createWorkbench } = spec
  const tag = spec.diagTag || String(ns || '').replace(/-workbench$/, '')
  /* 诊断日志默认关闭；设 CAPYCLAW_WB_DIAG=1 时写到系统临时目录（不硬编码任何本机路径）。 */
  const DIAG_LOG = process.env.CAPYCLAW_WB_DIAG ? path.join(os.tmpdir(), `${ns}-diag.log`) : null
  const diag = (m) => { if (!DIAG_LOG) return; try { fs.appendFileSync(DIAG_LOG, `[${new Date().toISOString()}] ${m}\n`) } catch { /* 忽略 */ } }
  const log = {
    info: (...a) => (ctx.logger?.info ? ctx.logger.info(...a) : console.log(`[${tag}]`, ...a)),
    warn: (...a) => (ctx.logger?.warn ? ctx.logger.warn(...a) : console.warn(`[${tag}]`, ...a)),
  }
  const mountPath = config.mountPath || spec.mountPath
  const disposers = []
  const push = (d) => { if (typeof d === 'function') disposers.push(d) }
  // splice(0) 清空栈再逆序：首次释放顺序与手写时代一致，重复释放是真 no-op
  // （原 disposers.reverse() 原地反转，二次调用会重跑——与「忽略重复释放」注释意图相悖）。
  const releaseAll = () => { for (const d of disposers.splice(0).reverse()) { try { d() } catch { /* 忽略重复释放 */ } } }
  const noop = () => {}

  try {
    if (!ns || !suite || !mountPath || !title || typeof createWorkbench !== 'function') {
      throw new Error('mountSuiteWorkbench: spec 需要 ns/suite/mountPath/title/createWorkbench')
    }
    const toolHost = safeGet(ctx, 'toolHost')
    const serviceHost = safeGet(ctx, 'serviceHost')
    diag(`${tag} apply: toolHost=${!!toolHost} serviceHost=${!!serviceHost} webServer=${!!safeGet(ctx, 'webServer')} reflect=${!!ctx.reflect}${spec.diagApplyExtra ? spec.diagApplyExtra(toolHost) : ''}`)
    if (!toolHost || !serviceHost) {
      diag(`${tag} BAIL: missing toolHost/serviceHost`)
      log.warn(`缺少 toolHost/serviceHost 公共服务，${suite}-suite 未激活（请安装对应基础套件）`)
      return noop
    }
    assertServiceApi(toolHost, { name: 'toolHost', major: 1 })
    assertServiceApi(serviceHost, { name: 'serviceHost', major: 1 })

    /** @type {HostApi} */
    const api = { ctx, config, mountPath, toolHost, serviceHost, safeGet, log, diag, push }
    let extra = {}
    if (spec.prepare) {
      const prepared = spec.prepare(api)
      if (prepared === false || (prepared && prepared.bail === true)) return noop
      if (prepared && typeof prepared === 'object') extra = prepared
    }

    const workbench = createWorkbench({ ...api, extra })

    const webServer = safeGet(ctx, 'webServer')

    // 前缀路由是全局唯一的（dsh-host-webserver 的 register 遇到同 (kind,path) 直接抛）。
    // service-host 的 app.listen 是 async：冲突会变成 rejected Promise，而不是同步抛错。
    // 不 await、也不 .catch 的话，冲突逃出外层 try/catch，被 cordis 当成 load failure
    // 杀掉整个宿主（2026-11-19 两次：安全模式回滚把用户 patch 层清空）。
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
        diag(`${tag} BAIL: prefix ${mountPath} already registered`)
        log.warn(`${ns}: 路由前缀 ${mountPath} 已被占用，本条目不挂载（不影响其它插件）`)
        return noop
      }
    }

    const listenOpts = webServer ? { webServer, basePath: mountPath } : { port: config.port || 0 }
    const listening = workbench.app.listen(listenOpts)
    // 兜底：即使上面的探测有竞态，也把 rejection 收在这里，不让它变成未处理拒绝。
    if (listening && typeof listening.catch === 'function') {
      listening.catch((err) => {
        diag(`${tag} listen rejected: ${err?.stack || err}`)
        log.warn(`${ns}: 挂载 ${mountPath} 失败，本条目不生效：`, err?.message || err)
        try { workbench.app.close() } catch { /* 忽略 */ }
      })
    }
    push(() => workbench.app.close())

    if (spec.afterListen) spec.afterListen({ ...api, workbench, extra, webServer })

    // 原生工具面：safeGet 解析 tools 服务后传平对象，避免 cordis 未 inject 禁访问 ctx.tools。
    const tools = safeGet(ctx, 'tools')
    if (tools?.register) {
      const { registerWithDsh } = toolHost
      push(registerWithDsh({ tools }, workbench.registry))
    }

    if (spec.afterTools) spec.afterTools({ ...api, workbench, extra, webServer })

    // 能力描述符 + 调用地址 → 公共注册表（供 conductor 发现）。
    if (spec.descriptorsRequired || typeof toolHost.registerCapabilityDescriptor === 'function') {
      workbench.publishDescriptors(workbench.app.url, { validate: validateCapabilityDescriptor })
      push(() => { for (const d of descriptors) toolHost.unregisterCapabilityDescriptor?.(d.name) })
    } else {
      log.warn(`toolHost 无描述符面（需 >=0.2.0）：跳过能力注册，conductor 将无法发现 ${suite}`)
    }

    // 自检端点。
    if (webServer?.register) {
      const off = webServer.register({
        kind: 'exact', path: `${mountPath}/__host__`,
        handler: (req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, name: ns, mountPath, url: workbench.app.url, ...(spec.hostInfo ? spec.hostInfo(workbench, extra) : {}) }))
        },
      })
      push(off)
    }

    if (spec.routes && webServer?.register) spec.routes({ webServer, workbench, extra, push, log })

    const portal = safeGet(ctx, 'portal')
    portal?.recordActivity?.({ id: ns, url: workbench.app.url, title, kind: 'service' })

    log.info(`${ns} 已挂载 ${mountPath} → ${workbench.app.url}`)
    diag(`${tag} MOUNTED ${mountPath} → ${workbench.app.url}`)
    return releaseAll
  } catch (err) {
    diag(`${tag} ERROR: ${err?.stack || err}`)
    log.warn(`${ns} 激活失败:`, err?.stack || err)
    return releaseAll
  }
}
