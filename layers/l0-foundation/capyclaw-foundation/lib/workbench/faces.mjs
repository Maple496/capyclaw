/**
 * 工作台「面」装配的唯一实现（依赖倒置的落点）。
 *
 * 每个工作台宿主（8 个套件 + 手写 browser）都要把同一批面挂到宿主上：
 *   工具面（ctx.tools / toolHost.registerWithDsh）
 *   能力描述符面（toolHost.registerCapabilityDescriptor）
 *   自检端点（GET <前缀>/__host__）
 *   表面握手（embed.js + api/surface）
 *   活动台账（@capyclaw/portal.recordActivity）
 *   统一释放（disposer 栈）
 *
 * 这些面的逻辑只应该有一份代码。应用（L3 套件）不再 import 任何装配库：
 * 内核把本模块绑定成 `ctx.os.workbench`（`createWorkbenchFaces({ resolve })`），
 * 应用只传业务数据（registry / suite / baseUrl / title / mountPath / payload / entry），
 * 宿主服务由内核解析。显式传入的 toolHost / webServer / tools / ctx 仍然优先，
 * 供独立运行（standalone relay）与单测使用；`resolve` 缺席时行为与此前一致。
 *
 * 依赖方向：L0 内部模块，只依赖同包 `../ctx-service.mjs` 与 `./surface.mjs`；
 * 不 import 任何宿主服务包（toolHost / webServer 一律经 resolve 或调用方传入），
 * 不 import 任何 L1/L2 包。
 */

/** 原生工具面的输出 schema：DSH 要求 output.schema 恒满足 execute 的归一化返回值。 */
export const OUTPUT_SCHEMA = Object.freeze({ type: 'object', additionalProperties: true })

/**
 * 解析宿主服务：显式传入优先（standalone/测试），否则问内核注入的 resolve。
 * 只接受「非 Promise 的已就绪服务」；缺席返回 null，由各面自行降级。
 * @param {((name:string)=>object|null)|null} resolve
 * @param {object|null} explicit
 * @param {string} name
 * @returns {object|null}
 */
function pickHostService(resolve, explicit, name) {
  if (explicit) return explicit
  if (typeof resolve !== 'function') return null
  try {
    const service = resolve(name)
    return service && typeof service.then !== 'function' ? service : null
  } catch {
    return null
  }
}

/**
 * 统一释放栈：逆序释放，每个 try/catch，重复释放安全。
 * 与旧套件宿主胶水（已删除）的 disposer 语义一致（后挂的先摘）。
 * @returns {{push:(d:Function)=>void, release:()=>void, size:()=>number}}
 */
export function createDisposerStack() {
  let released = false
  const items = []
  return {
    push(disposer) {
      if (typeof disposer === 'function') items.push(disposer)
    },
    release() {
      if (released) return
      released = true
      for (const item of items.splice(0).reverse()) {
        try { item() } catch { /* 忽略重复释放/已失效的 disposer */ }
      }
    },
    size: () => items.length,
  }
}

/**
 * 工具返回值 → 文本块（仅降级路径需要：registerWithDsh 自己会归一化与渲染）。
 * @param {unknown} value
 * @returns {string}
 */
export function toolText(value) {
  if (value == null) return 'ok'
  if (typeof value === 'string') return value
  if (Array.isArray(value && value.content)) {
    const parts = value.content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
    if (parts.length) return parts.join('\n')
  }
  if (value && typeof value.text === 'string') return value.text
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}

/**
 * 注册工具面。规范路径 = toolHost.registerWithDsh（服务级自动注入 modeGate：
 * 会话模式锁 when + guard、能力路由卡声明、caller-session、图像准入、isError 归一）；
 * 老宿主没有该方法时降级为「逐工具 tools.register」，并自己补 modeGate 声明。
 *
 * 全有或全无由 registerWithDsh 保证；降级路径逐工具 try，一个工具有问题不影响其余。
 *
 * @param {object} options
 * @param {object} options.ctx cordis 上下文
 * @param {object|null} options.toolHost tool-host 服务（可缺席）
 * @param {object} options.registry { TOOLS, TOOL_IMPL, TOOL_META?, ROUTING? }
 * @param {object|null} options.tools ctx.tools（registerWithDsh 需要的宿主原生面）
 * @param {string} [options.domain] 领域名（ROUTING 卡与模式锁用）
 * @param {(d:Function)=>void} options.push 释放栈
 * @param {{warn:(...a:any[])=>void, info?:(...a:any[])=>void}} options.log
 * @returns {{registered:string[], errors:string[], hasTools:boolean, path:'registerWithDsh'|'fallback'|'none'}}
 */
export function attachToolFace({ ctx = null, toolHost = null, registry, tools = null, domain, push = () => {}, log = null, resolve = null }) {
  log = log || {}
  toolHost = pickHostService(resolve, toolHost, 'toolHost')
  tools = pickHostService(resolve, tools, 'tools')
  const systemPrompt = pickHostService(resolve, null, 'systemPrompt') || (ctx ? getService(ctx, 'systemPrompt') : null)
  const state = {
    registered: [],
    errors: [],
    hasTools: !!(tools && typeof tools.register === 'function'),
    path: 'none',
  }
  const hasRegistry = !!(registry && Array.isArray(registry.TOOLS) && registry.TOOLS.length)
  if (!hasRegistry || !state.hasTools) return state

  if (toolHost && typeof toolHost.registerWithDsh === 'function') {
    /* 先记路径再调用：registerWithDsh 全有或全无，抛错时 state 也要能说明
     * 「走的是规范路径并且失败了」，而不是伪装成宿主没有工具面（path='none'）。 */
    state.path = 'registerWithDsh'
    try {
      const dispose = toolHost.registerWithDsh({ tools, systemPrompt }, registry, { domain })
      push(dispose)
      state.registered = registry.TOOLS.map((tool) => tool.name)
    } catch (error) {
      state.errors.push(error && error.message ? error.message : String(error))
      log.warn?.(`工具注册失败（registerWithDsh 全有或全无）: ${state.errors.join(' | ')}`)
    }
    return state
  }

  /* 降级路径：老宿主（无 registerWithDsh）。模式锁/感知闸仍要挂，否则工具在
   * 锁定会话里不会被过滤、系统提示里也不会出现主区感知段。 */
  const modeGate = toolHost && toolHost.modeGate
  if (modeGate) {
    if (typeof modeGate.declareTools === 'function') modeGate.declareTools(domain, registry.TOOLS.map((tool) => tool.name))
    if (typeof modeGate.declareRouting === 'function' && registry.ROUTING) modeGate.declareRouting(domain, registry.ROUTING)
    modeGate.install(tools)
    if (typeof modeGate.installPrompt === 'function') {
      if (systemPrompt && typeof systemPrompt.section === 'function') push(modeGate.installPrompt(systemPrompt))
    }
  }
  for (const tool of registry.TOOLS) {
    try {
      const when = modeGate && typeof modeGate.whenFor === 'function' ? modeGate.whenFor(tool.name) : undefined
      const dispose = tools.register({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        output: {
          schema: OUTPUT_SCHEMA,
          render: (_args, value) => [{ type: 'text', text: toolText(value) }],
        },
        /* 第二个参数是 DSH 的 exec（含 exec.agent.session.id）：多会话工作台靠它
         * 知道是哪个会话在调用，从而把读写落到调用者自己那份作品上。 */
        execute: async (args, exec) => registry.TOOL_IMPL[tool.name](args || {}, exec),
      }, when ? { when } : {})
      push(dispose)
      state.registered.push(tool.name)
    } catch (error) {
      state.errors.push(`${tool.name}: ${error && error.message ? error.message : String(error)}`)
    }
  }
  state.path = 'fallback'
  if (state.errors.length) log.warn?.(`工具注册失败 ${state.errors.length} 个: ${state.errors.join(' | ')}`)
  return state
}

/**
 * 注册能力描述符面（互联标准 v0.3 单一真源）：空态选择器 / 编排器 / AI 读的是同一张
 * tool-host 描述符注册表，注册了带 surface 的能力就自动上墙，卸载即下墙。
 * 老宿主没有描述符面时优雅降级（不影响工具面与页面）。
 *
 * @param {object} options
 * @param {object|null} options.toolHost
 * @param {object} options.registry
 * @param {string} options.baseUrl 能力调用地址（relay.url / workbench.app.url）
 * @param {string} options.suite 套件短名
 * @param {string} [options.controlMode] 'interface' | 'browser'
 * @param {(name:string)=>{produces:string[],consumes:string[]}} [options.semanticsFor]
 * @param {(tool:object)=>{standalone?:boolean,embeddable?:boolean,embedPath?:string,title?:string}} [options.surfaceFor]
 * @param {string} [options.title]
 * @param {string} [options.mountPath]
 * @param {(d:Function)=>void} options.push
 * @param {{warn:(...a:any[])=>void}} options.log
 * @returns {{registered:number, available:boolean, errors:string[]}}
 */
export function attachCapabilityFace({
  toolHost = null, registry, baseUrl, suite, controlMode = 'interface',
  semanticsFor, surfaceFor, title, mountPath, push = () => {}, log = null, resolve = null,
}) {
  log = log || {}
  toolHost = pickHostService(resolve, toolHost, 'toolHost')
  const state = { registered: 0, available: !!(toolHost && typeof toolHost.registerCapabilityDescriptor === 'function'), errors: [] }
  if (!state.available || !registry || !Array.isArray(registry.TOOLS)) return state
  const surface = surfaceFor
    ? surfaceFor({ title, mountPath })
    : { standalone: true, embeddable: true, embedPath: mountPath, title }
  for (const tool of registry.TOOLS) {
    try {
      const semantics = typeof semanticsFor === 'function' ? semanticsFor(tool.name) : { produces: [], consumes: [] }
      toolHost.registerCapabilityDescriptor({
        name: tool.name,
        suite,
        capability: tool.name,
        tool: tool.name,
        controlMode: tool.controlMode || controlMode,
        kind: tool.kind || 'write',
        produces: semantics.produces || [],
        consumes: semantics.consumes || [],
        surface,
      }, { baseUrl })
      state.registered += 1
      push(() => { try { toolHost.unregisterCapabilityDescriptor(tool.name) } catch { /* 忽略 */ } })
    } catch (error) {
      const message = `${tool.name}: ${error && error.message ? error.message : String(error)}`
      state.errors.push(message)
      log.warn?.(`描述符注册失败 ${message}`)
    }
  }
  return state
}

/**
 * 自检端点：GET <mountPath>/__host__ 直接看工具/描述符注册结果，不用翻宿主日志。
 * @param {object} options
 * @param {object|null} options.webServer
 * @param {string} options.mountPath
 * @param {() => object|Promise<object>} options.payload 请求时求值的响应体
 * @param {(d:Function)=>void} options.push
 * @returns {boolean} 是否挂上
 */
export function attachHostProbe({ webServer = null, mountPath, payload, push = () => {}, resolve = null }) {
  webServer = pickHostService(resolve, webServer, 'webServer')
  if (!webServer || typeof webServer.register !== 'function' || typeof payload !== 'function') return false
  const dispose = webServer.register({
    kind: 'exact',
    path: `${mountPath}/__host__`,
    /* DSH 0.2.2-rc.2 起路由默认 required；本地自检面不经过浏览器，没有桌面会话 cookie。 */
    auth: 'anonymous',
    handler: (req, res) => {
      Promise.resolve()
        .then(() => payload())
        .then((body) => {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(body, null, 2))
        })
        .catch((error) => {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: String(error && error.message ? error.message : error) }))
        })
    },
  })
  push(dispose)
  return true
}

/**
 * 表面握手（P1-5）：描述符声明 embeddable:true + embedPath 后，宿主必须真实提供
 * GET <前缀>/embed.js（嵌入握手客户端）与 GET <前缀>/api/surface（呈现面自描述）。
 * 握手协议在同目录 surface.mjs / embed.mjs，embed.js 字节由 foundation/client 提供。
 *
 * @param {object} options
 * @param {object|null} options.webServer
 * @param {string} options.mountPath
 * @param {string} options.suite 套件短名
 * @param {(d:Function)=>void} options.push
 * @param {{warn:(...a:any[])=>void}} options.log
 * @returns {boolean} 是否挂上
 */
export function attachSurfaceFace({ webServer = null, mountPath, suite, push = () => {}, log = null, resolve = null }) {
  log = log || {}
  webServer = pickHostService(resolve, webServer, 'webServer')
  if (!webServer || typeof webServer.register !== 'function') return false
  try {
    const surfaceApp = {
      get: (routePath, handler) => {
        const dispose = webServer.register({ kind: 'exact', path: mountPath + routePath, handler, auth: 'anonymous' })
        push(dispose)
      },
    }
    attachSurfaceProtocol(surfaceApp, { suite, embedPath: mountPath })
    return true
  } catch (error) {
    log.warn?.(`表面握手挂载失败: ${error && error.message ? error.message : String(error)}`)
    return false
  }
}

/* 分层例外：portal 目前不是 ctx 服务，下面的 profile 兜底动态 import 已登记在
 * meta/architecture.json 的 exceptions（until P1 平台服务改造）。新增同类兜底前先改例外表。 */

/**
 * 活动台账（embedded 形态没有端口，记 url 即可）：台账只供主区舞台补标题/最近使用时间，
 * 开不开窗由舞台的内容闸决定。portal 缺席（独立运行/测试）时静默跳过。
 *
 * @param {object} options
 * @param {() => Promise<object|null>} [options.loadPortal] 解析 @capyclaw/portal 的钩子
 * @param {{id:string, url:string, title:string, kind?:string}} options.entry
 * @param {{warn?:(...a:any[])=>void}} [options.log]
 */
export async function recordWorkbenchActivity({ loadPortal = null, entry, log = null, resolve = null } = {}) {
  try {
    const portal = typeof loadPortal === 'function'
      ? await loadPortal()
      : pickHostService(resolve, null, 'portal') || await loadPortalFallback()
    if (portal && typeof portal.recordActivity === 'function') {
      portal.recordActivity({ kind: 'service', ...entry })
      return true
    }
  } catch (error) {
    log?.warn?.(`活动台账写入失败（不影响服务）: ${error && error.message ? error.message : String(error)}`)
  }
  return false
}

/**
 * @capyclaw/portal 的兜底解析：它不保证在工作台包的依赖树里，按约定位置扫 profile。
 * 工作台宿主共用这一份实现（此前 template 与 browser 各有一份拷贝）。
 * @returns {Promise<object|null>}
 */
export async function loadPortalFallback() {
  /* 解析结果缓存：每次工作台启动都会走这里，重复扫 profile / 重复 dynamic import
   * 没有必要（模块加载器本身也会缓存成功的 import，失败路径才是重复成本）。 */
  if (!portalFallbackPromise) portalFallbackPromise = resolvePortalFallback()
  return portalFallbackPromise
}

let portalFallbackPromise = null

async function resolvePortalFallback() {
  try {
    return await import('@capyclaw/portal')
  } catch { /* 落到 profile 扫描 */ }
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const roots = []
  try {
    for (const name of fs.readdirSync(path.join(home, 'profiles'))) roots.push(path.join(home, 'profiles', name, 'node_modules'))
  } catch { /* 没有 profiles 目录 */ }
  for (const root of roots) {
    for (const scope of ['core', 'ppt-suite', 'canvas-suite', 'browser-suite']) {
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
 * 把面装配器绑定成一个端口对象——内核把它挂到 `ctx.os.workbench`。
 *
 * 应用只传业务数据（registry / suite / baseUrl / title / mountPath / payload / entry）；
 * 宿主服务（toolHost / webServer / tools / systemPrompt）由 resolve 现查。
 * 调用方显式传入的同名服务仍优先（standalone relay 与单测用），行为与从前的
 * `@capyclaw/suite-kit/workbench-faces` 完全兼容。
 *
 * @param {object} [options]
 * @param {(name:string)=>object|null} [options.resolve] 宿主服务解析器（内核注入）
 * @param {{warn?:(...a:any[])=>void, info?:(...a:any[])=>void}} [options.log] 默认日志（单面可覆盖）
 * @returns {Readonly<object>} `{ OUTPUT_SCHEMA, createDisposerStack, toolText, attachToolFace,
 *   attachCapabilityFace, attachHostProbe, attachSurfaceFace, recordWorkbenchActivity, loadPortalFallback }`
 */
export function createWorkbenchFaces({ resolve = () => null, log = null } = {}) {
  const bind = (fn) => (options = {}) => fn({ ...options, resolve: options.resolve || resolve, log: options.log || log })
  return Object.freeze({
    OUTPUT_SCHEMA,
    createDisposerStack,
    toolText,
    loadPortalFallback,
    attachToolFace: bind(attachToolFace),
    attachCapabilityFace: bind(attachCapabilityFace),
    attachHostProbe: bind(attachHostProbe),
    attachSurfaceFace: bind(attachSurfaceFace),
    recordWorkbenchActivity: bind(recordWorkbenchActivity),
  })
}

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { getService } from '../ctx-service.mjs'
import { attachSurface as attachSurfaceProtocol } from './surface.mjs'
