/**
 * 套件宿主脚手架（运行时模块）。
 *
 * 生产入口只有一个：`setupSuiteWorkbenchHost`（workbench@1 适配器专用）——按
 * 「窄宿主服务包 + 内核端口」启动业务运行时，只做服务断言、前缀占用冒烟探测、
 * listen（rejection .catch 兜底）、台账与逆序释放，**不装配任何「面」**：
 * 工具面/描述符面/自检/表面握手/活动台账归 workbench@1 适配器，MCP 端点归
 * @capyclaw/suite-kit/mcp。这样套件只写业务，装配在框架里只有一份实现。
 *
 * 同时保留三个纯查询 helper：safeGet（服务懒解析，委托 foundation 唯一实现）、
 * resolveWorkStore（共享会话状态模块）、resolveFiles（文件中心可选解析）。
 *
 * 2026-12-02 删除旧的 `mountSuiteWorkbench`（ctx 版宿主胶水）：mail/rsp/unkernel
 * 迁 workbench@1 后生产消费者为零，保留它等于留第二条装配路径。
 *
 * 依赖方向：运行时模块。外部仅 @capyclaw/plugin-kit（api/ledger/store/session-mode）、
 * @capyclaw/foundation/service（唯一服务解析）与 ./capability.mjs；不 import 构建期模块。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assertServiceApi } from '@capyclaw/plugin-kit/service/api'
import { sessionState } from '@capyclaw/plugin-kit/store/session-state'
import { createSessionModeRegistry, bindToolsToSessionMode } from '@capyclaw/plugin-kit/store/session-mode'
import { getService } from '@capyclaw/foundation/service'
import { appendLedger, ledgerFileFor } from '@capyclaw/plugin-kit/ledger'

/**
 * 服务懒解析：委托给基石层的唯一实现（@capyclaw/foundation/service）。
 *
 * 历史教训（2026-11-27）：本模块曾自带一份裸 reflect 解析（reflect 访问 + 属性回退），
 * 它看不见 Cordis 的**隔离分支**——服务在别的隔离层里 provide 时（桌面宿主的
 * webServer / fileCenter 就是这样），两条路都取不到，于是「服务明明活着，消费者
 * 却以为缺席」。基石层的 getService 会继续扫 ctx.root.store 跨隔离取实例。
 * 因此这里只做委托，不再保留第二份实现。
 * @param {object} ctx cordis 上下文
 * @param {string} serviceName 服务名
 * @returns {object|null}
 */
export function safeGet(ctx, serviceName) {
  return getService(ctx, serviceName)
}

/**
 * 会话状态解析：直接返回 plugin-kit 的共享会话状态（模式锁 + 宿主元数据），
 * 它是模块而不是挂载的服务，所以永远可用、不会「底座缺席」。
 * 注意它提供的是**会话模式锁与宿主元数据**；作品正文按会话落在各套件自己的目录里，
 * 不要再用它当「作品库」。
 * @param {object} ctx cordis 上下文（保留参数以兼容旧调用点）
 * @returns {object}
 */
export function resolveWorkStore(ctx) { // eslint-disable-line no-unused-vars
  return sessionState()
}

/**
 * 文件中心可选解析：优先 foundation 的 os.files 能力面（内核 getter 返回
 * file-center 服务或 null），回退 safeGet(ctx,'fileCenter')。两者皆缺席返回 null，
 * 消费者按「没有共享文件通道」降级（mail 只落盘不走 @file 引用、unkernel 报
 * file_center_missing 而不是静默丢附件）。
 *
 * 为什么不直接 safeGet：能力面是**统一判定点**——谁可用、什么时候可用，由基石层
 * 宣告一次；消费者各自探方法就是在各自决定真相。与 resolveWorkStore 同构。
 * @param {object} ctx cordis 上下文
 * @returns {object|null}
 */
export function resolveFiles(ctx) {
  try {
    const osSvc = safeGet(ctx, 'os')
    const files = osSvc ? osSvc.files : null
    if (files) return files
  } catch { /* os.files getter 异常 → 落回裸摸兜底 */ }
  return safeGet(ctx, 'fileCenter') ?? null
}

/**
 * 从工具执行上下文取调用者会话 id（与 document-workbench 的 sessionFromExec 同义；
 * 本包不依赖 document-workbench，所以自带这一行访问器）。没有 exec / 没有会话 → ''。
 * @param {object} [exec] 工具执行上下文
 * @returns {string}
 */
function sessionFromExec(exec) {
  const id = exec?.agent?.session?.id
  return typeof id === 'string' ? id.trim() : ''
}

/**
 * 会话写闸（可选钩子）：spec.bindSessionMode 为 `true` 或 `{ kind?, claimedBy?, getWorkStore? }`
 * 时，把 registry 的非 read 工具接到 plugin-kit 的标准写闸上——执行前认领调用者会话为本套件
 * domain（kind 缺省 = spec.suite，claimedBy 缺省 = `<kind>-workbench`）。
 *
 * 时机：在 createWorkbench 返回之后（registry 已含 TOOLS/TOOL_IMPL）、listen 之前——
 * 必须早于 workbench@1 适配器把工具注册到 DSH：tool-host 的 registerWithDsh 在注册时捕获
 * 实现，注册之后再改 TOOL_IMPL 对原生工具面无效。
 * 不走 ALS：会话 id 直接从 exec 取；没有 exec（MCP/HTTP 形态）→ 不认领、不报错。
 *
 * @param {object} registry 工作台工具注册表
 * @param {object} spec 套件差异规格
 * @returns {object} 原注册表
 */
function bindSessionModeGuard(registry, spec) {
  const opts = spec.bindSessionMode === true ? {} : (spec.bindSessionMode || {})
  const kind = opts.kind || spec.suite
  const claimedBy = opts.claimedBy || `${kind}-workbench`
  const getWorkStore = typeof opts.getWorkStore === 'function' ? opts.getWorkStore : () => resolveWorkStore(null)
  const modeRegistry = createSessionModeRegistry(getWorkStore, { claimedBy })
  return bindToolsToSessionMode(registry, { kind, modeRegistry, currentSession: (exec) => sessionFromExec(exec) })
}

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
 * 宿主包模式（P3）：给 workbench@1 适配器用的业务启动器（生产唯一入口）。
 *
 * 安全语义（服务断言、前缀冲突 probe、listen rejection 兜底、台账、DIAG、逆序释放）
 * 全部收在本函数里；「面」的装配交给内核 workbench@1 适配器（经 ctx.os.workbench
 * 统一实现，应用从此不 import 装配库），因此本函数只拉起业务运行时并挂好前缀路由。
 *
 * 调用方（套件 lib/host.mjs 的 setup）拿到句柄后自己声明业务字段：
 *   - registry/url/mountPath → 适配器装配工具/描述符/自检/表面；
 *   - publishDescriptors({ baseUrl }) 可选：返回 { registered, names }，保留套件自定义
 *     描述符面（如 mail 的 contract/capabilities.json）；返回的 names 由适配器负责注销。
 *   - hostInfo() 可选：并入 __host__ 自检响应。
 *   - dispose() 可选：释放业务额外资源（app.close 已由本函数入栈）。
 *
 * @param {{host?:object, os?:object, log?:object}} deps 窄宿主服务包 + 内核端口 + 日志
 * @param {object} [config] 插件配置（mountPath/port/version/...）
 * @param {object} spec 套件差异规格（ns/suite/mountPath/title/createWorkbench + 可选 prepare/afterListen/routes/bindSessionMode）
 * @returns {{workbench:object|null, webServer:object|null, mountPath:string,
 *            toolHost:object|null, serviceHost:object|null, extra:object,
 *            push:(d:Function)=>void, release:()=>void, bail?:boolean}}
 */
export function setupSuiteWorkbenchHost({ host = {}, os: osPort = null, log: providedLog = null } = {}, config = {}, spec = {}) {
  const { ns, suite, title, createWorkbench } = spec
  const tag = spec.diagTag || String(ns || '').replace(/-workbench$/, '')
  /* 诊断日志默认关闭；设 CAPYCLAW_WB_DIAG=1 时写到系统临时目录（不硬编码本机路径）。 */
  const DIAG_LOG = process.env.CAPYCLAW_WB_DIAG ? path.join(os.tmpdir(), `${ns}-diag.log`) : null
  const diag = (m) => { if (!DIAG_LOG) return; try { fs.appendFileSync(DIAG_LOG, `[${new Date().toISOString()}] ${m}\n`) } catch { /* 忽略 */ } }
  const log = providedLog || {
    info: (...a) => console.log(`[${tag}]`, ...a),
    warn: (...a) => console.warn(`[${tag}]`, ...a),
  }
  /* 服务访问收敛为一处：name → 宿主服务包里的服务对象；'os' 走内核端口。
   * 回调里历史上写成 safeGet(ctx, name) 的调用点因此不需要改写（ctx 参数被忽略）。 */
  const get = (name) => {
    if (name === 'os') return osPort
    return host ? host[name] ?? null : null
  }
  const safeGet = (first, second) => get(typeof first === 'string' ? first : second)
  const mountPath = config.mountPath || spec.mountPath
  const disposers = []
  const push = (d) => { if (typeof d === 'function') disposers.push(d) }
  let released = false
  const release = () => {
    if (released) return
    released = true
    record('disposed', true, { phase: 'dispose' })
    for (const d of disposers.splice(0).reverse()) { try { d() } catch { /* 忽略重复释放 */ } }
  }
  const ledgerFile = ledgerFileFor(get('profileContext')?.dir || process.env.DSH_PROFILE_DIR || null)
  const record = (action, ok, extra = {}) => appendLedger({ source: 'suite-kit', name: ns, suite, version: config.version || null, phase: 'activate', action, ok, mountPath, ...extra }, { file: ledgerFile })
  const bail = (code, message) => {
    log.warn(`${ns}: ${message}`)
    record('bail-' + code, false, { code, message })
    return { workbench: null, webServer: get('webServer') || null, mountPath, toolHost: get('toolHost') || null, serviceHost: get('serviceHost') || null, extra: {}, push, release, bail: true }
  }

  if (!ns || !suite || !mountPath || !title || typeof createWorkbench !== 'function') {
    throw new Error('setupSuiteWorkbenchHost: spec 需要 ns/suite/mountPath/title/createWorkbench')
  }
  const toolHost = get('toolHost')
  const serviceHost = get('serviceHost')
  diag(`${tag} setup: toolHost=${!!toolHost} serviceHost=${!!serviceHost} webServer=${!!get('webServer')}${spec.diagApplyExtra ? spec.diagApplyExtra(toolHost) : ''}`)
  if (!toolHost || !serviceHost) {
    return bail('missing-services', `缺少 toolHost/serviceHost 公共服务，${suite}-suite 未激活（请安装对应基础套件）`)
  }
  assertServiceApi(toolHost, { name: 'toolHost', major: 1 })
  assertServiceApi(serviceHost, { name: 'serviceHost', major: 1 })

  try {
    /** @type {HostApi} */
    const api = { ctx: null, config, mountPath, toolHost, serviceHost, safeGet, log, diag, push }
    let extra = {}
    if (spec.prepare) {
      const prepared = spec.prepare(api)
      if (prepared === false || (prepared && prepared.bail === true)) {
        record('bail-prepare', false, { code: 'prepare-bail' })
        return { workbench: null, webServer: get('webServer') || null, mountPath, toolHost, serviceHost, extra: {}, push, release, bail: true }
      }
      if (prepared && typeof prepared === 'object') extra = prepared
    }

    const workbench = createWorkbench({ ...api, extra })
    if (!workbench || typeof workbench !== 'object' || !workbench.app || !workbench.registry) {
      throw new Error('createWorkbench 必须返回 { app, registry }（业务运行时 + 工具注册表）')
    }
    /* 会话写闸：工具已全部注册进 registry、尚未对外服务/注册到 DSH——唯一正确的绑定时机。 */
    if (spec.bindSessionMode) bindSessionModeGuard(workbench.registry, spec)

    const webServer = get('webServer')
    /* 前缀路由全局唯一：service-host 的 listen 是 async，冲突会变 rejected Promise；
     * 不先 probe 的话它会逃出 try/catch，被 cordis 当 load failure 杀掉整个宿主
     * （2026-11-19 崩溃教训）。 */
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
        record('bail-prefix-taken', false, { code: 'prefix-taken', message: `路由前缀 ${mountPath} 已被占用` })
        return { workbench: null, webServer, mountPath, toolHost, serviceHost, extra, push, release, bail: true }
      }
    }

    const listenOpts = webServer ? { webServer, basePath: mountPath } : { port: config.port || 0 }
    const listening = workbench.app.listen(listenOpts)
    if (listening && typeof listening.catch === 'function') {
      listening.catch((err) => {
        diag(`${tag} listen rejected: ${err?.stack || err}`)
        log.warn(`${ns}: 挂载 ${mountPath} 失败，本条目不生效：`, err?.message || err)
        record('listen-rejected', false, { code: 'listen-rejected', message: String(err?.message || err), stackTop: err?.stack || null })
        try { workbench.app.close() } catch { /* 忽略 */ }
      })
    }
    push(() => workbench.app.close())

    if (spec.afterListen) spec.afterListen({ ...api, workbench, extra, webServer })
    if (spec.routes && webServer?.register) spec.routes({ webServer, workbench, extra, push, log })

    log.info(`${ns} 已挂载 ${mountPath} → ${workbench.app.url}`)
    diag(`${tag} MOUNTED ${mountPath} → ${workbench.app.url}`)
    record('mounted', true, { url: workbench.app.url })
    return { workbench, webServer, mountPath, toolHost, serviceHost, extra, push, release }
  } catch (error) {
    diag(`${tag} ERROR: ${error?.stack || error}`)
    log.warn(`${ns} 激活失败:`, error?.stack || error)
    record('activate-error', false, { code: 'activate-error', message: String(error?.message || error), stackTop: error?.stack || null })
    release()
    throw error instanceof Error ? error : new Error(String(error))
  }
}
