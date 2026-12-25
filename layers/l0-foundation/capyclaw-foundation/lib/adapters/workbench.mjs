/**
 * workbench@1 适配器：工作台宿主的标准装配。
 *
 * 背景：桥/工作台套件过去都是 raw@1 逃生舱——一次 apply 同时装配 webServer 路由面、
 * toolHost 工具面、能力描述符、表面握手、portal 台账，单 mount 接口表达不了多面共生命周期。
 * 现在这些「面」已有唯一实现（内核端口 ctx.os.workbench），于是多面装配可以从应用里
 * 收回到内核：应用只声明工作台身份（id/mountPath/domain）与 setup（拉起自己的 relay 等
 * 业务运行时），由本适配器统一完成面装配、就绪等待与释放。
 *
 * 与应用层的契约（适配器在 start() 里逐字段校验，不合法一律 E_PLUGIN_SHAPE——宁可挂载失败，
 * 不要 54 条描述符静默报错；完整字段表见 docs/spec/plugin-abi.md §4.11）：
 *   setup({ config, host, os, log }) -> {
 *     registry,                  // 必填：工具注册表 { TOOLS: [...], TOOL_IMPL: {...}, ROUTING? }
 *     url, editorUrl,            // 业务运行时地址（字符串）
 *     mountPath?, domain?, suite?, title?,   // 可选覆盖（字符串）
 *     controlMode?,              // 能力描述符控制面：interface | browser（词表 abi/control-mode.mjs）。
 *                                // 有效值 = app.controlMode || impl.controlMode || 'interface'；
 *                                // 词表外的值 → E_PLUGIN_SHAPE（指明改 workbench({...}) 的声明）
 *     semanticsFor?(toolName),   // 能力描述符语义（未提供 publishDescriptors 时用）
 *     publishDescriptors?({ baseUrl }),  // 套件自定义描述符面：同步/异步均可，返回 { registered, names }
 *     afterFaces?(),             // 工具面/描述符面就位后的套件钩子（rsp：会话守卫 + 常驻连接）
 *     hostInfo?(),               // 并入 __host__ 自检响应的业务字段
 *     surface?,                  // 普通对象 { suite?, mountPath? }
 *     activity?,                 // { id, url, title, kind? } 或返回它的函数：覆盖活动台账条目
 *     selfCheck?(),              // 追加到自检端点的业务字段
 *     dispose?(),                // 释放业务运行时（面装配先释放）
 *   }
 *
 * `__host__` 自检响应新增顶层 `ok`：tools.errors 与 descriptors.errors 都为空才为 true。
 *
 * 直连套件（mail/rsp/unkernel）迁移时保留自己的描述符形状：提供
 * publishDescriptors 即走自定义描述符面，适配器只负责调用（await，兼容异步实现）与注销，
 * 不改变字段语义。
 *
 * host 是**窄接口**：working set 只有宿主服务包（webServer/toolHost/tools/systemPrompt/
 * assets/serviceHost），不含原生 ctx——应用拿不到 ctx 上的其它能力，装配知识留在内核。
 * pluginManager 是新增的宿主插件管理服务（可选，供工作台热安装/卸载用；缺席时应用降级）。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'
import { CONTROL_MODES, controlModeHint } from '../../abi/control-mode.mjs'
import { getService } from '../ctx-service.mjs'
import { attachSurface } from '../workbench/surface.mjs'

export const kind = 'workbench@1'

function hostServices(ctx) {
  return {
    webServer: getService(ctx, 'webServer') || null,
    toolHost: getService(ctx, 'toolHost') || null,
    tools: getService(ctx, 'tools') || null,
    systemPrompt: getService(ctx, 'systemPrompt') || null,
    assets: getService(ctx, 'assets') || null,
    serviceHost: getService(ctx, 'serviceHost') || null,
    /* 文档系工作台（ppt/canvas）的业务启动还需要编辑器宿主、作品库与旧会话底座；
     * 这些是「宿主可选服务」，缺席时工作台自己降级（standalone/测试）。 */
    editorHost: getService(ctx, 'editorHost') || null,
    workspace: getService(ctx, 'workspace') || null,
    workStore: getService(ctx, 'workStore') || null,
    /* 直连套件（capyclaw/unkernel）解析数据目录/台账时需要的宿主 profile 服务。 */
    pluginManager: getService(ctx, 'pluginManager') || null,
    profileContext: getService(ctx, 'profileContext') || null,
  }
}

function safeSelfCheck(run) {
  if (typeof run !== 'function') return {}
  try {
    const value = run()
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/* 套件自定义描述符面：保留各套件 contract/capabilities.json 的既有形状（字段/校验/
 * contractVersion），不强行改写成「按工具逐个注册」的通用形状，避免改变 conductor
 * 的发现语义。契约：publishDescriptors({ baseUrl }) 返回 { registered, names }，同步或
 * 异步均可（2026-12-08 前适配器同步调用，unkernel 的 async 包装层因此丢了计数）；
 * names 由适配器统一注销（面生命周期仍归内核）。 */
async function attachCustomDescriptors({ app, id, toolHost, baseUrl, push, log }) {
  const state = {
    registered: 0,
    available: !!(toolHost && typeof toolHost.registerCapabilityDescriptor === 'function'),
    errors: [],
    custom: true,
  }
  if (!state.available) return state
  try {
    const result = (await app.publishDescriptors({ baseUrl })) || {}
    state.registered = Number(result.registered) || 0
    const names = Array.isArray(result.names) ? result.names : []
    for (const name of names) {
      push(() => { try { toolHost.unregisterCapabilityDescriptor(name) } catch { /* 忽略 */ } })
    }
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
    state.errors.push(message)
    log?.warn?.(`[foundation] ${id || 'workbench'} 自定义描述符注册失败：${message}`)
  }
  return state
}

function safeHostInfo(run) {
  if (typeof run !== 'function') return {}
  try {
    const value = run()
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/**
 * 给 serviceHost 包一层「记账代理」：套件经 host.serviceHost.createApp(...) 建的每个服务 app
 * 都记入 createdApps，其余方法/属性照常落到原对象（原型指回原对象）。createApp 以原对象为
 * this 调用（兼容依赖 this 的实现）。serviceHost 缺席或没有 createApp 时原样返回，不记。
 */
function trackCreatedApps(serviceHost, createdApps) {
  if (!serviceHost || typeof serviceHost !== 'object' || typeof serviceHost.createApp !== 'function') return serviceHost
  const proxy = Object.create(serviceHost)
  proxy.createApp = function (...args) {
    const app = serviceHost.createApp.apply(serviceHost, args)
    createdApps.push(app)
    return app
  }
  return proxy
}

/**
 * 把内核握手脚本挂到套件自己的服务 app 上（见 workbench/surface.mjs::attachSurface）。
 *
 * 为什么必须挂：主区工作台页面在 `<mountPath>/s/<会话id>/` 下打开，页面里的
 * `<script src="visibility.js">` 是相对地址，实际请求 `<mountPath>/s/<sid>/visibility.js`。
 * attachSurfaceFace 只在宿主 webServer 上注册了 `kind:'exact'` 的 `<mountPath>/visibility.js`，
 * 带会话段的请求命中不了它，而是被 service-host 的 dispatch() 剥掉挂载前缀与 `/s/<sid>/`
 * 后交给**套件服务 app 自己的路由表**——那里没人注册 `/visibility.js`（UI 目录按标准不得
 * 自带），落到 404。页面拿不到 CapyclawVisibility → 不回 ack → portal-hud 1500ms 后整页重载。
 *
 * 顺序：在 setup 之后注册。套件若自带同名静态文件，先注册先命中，不被覆盖；脚本字节真源
 * 仍是 foundation/client/*.js（与 attachSurfaceFace 同一份）。单个 app 注册失败只 warn，
 * 不中断启动。
 */
export function attachSurfaceToSuiteApps({ createdApps, suite, embedPath, log, name }) {
  for (const app of createdApps) {
    if (!app || typeof app.get !== 'function') continue
    try {
      attachSurface(app, { suite, embedPath })
    } catch (error) {
      log?.warn?.(`[foundation] ${name} 套件服务挂内核握手脚本失败（会话段下 visibility.js/embed.js 可能 404）：${error?.message || error}`)
    }
  }
}

/* setup 返回值的类型词表：字符串字段 / 函数字段。存在时按此校验，缺省（undefined/null）放行。 */
const SETUP_STRING_FIELDS = Object.freeze(['url', 'editorUrl', 'mountPath', 'domain', 'suite', 'title', 'controlMode'])
const SETUP_FUNCTION_FIELDS = Object.freeze([
  'semanticsFor', 'surfaceFor', 'selfCheck', 'hostInfo', 'dispose', 'publishDescriptors', 'afterFaces',
])

/** 值的简短描述，进错误信息：说清「期望什么、实际收到什么」。 */
function describeValue(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `Array(${value.length})`
  const type = typeof value
  if (type === 'string') return `string '${value.slice(0, 60)}'`
  if (type === 'number' || type === 'boolean' || type === 'undefined') return type
  if (type === 'function') return 'function'
  if (type === 'object') return `object {${Object.keys(value).slice(0, 8).join(', ')}}`
  return type
}

/**
 * 校验 workbench@1 setup 的返回值（挂载期契约）：registry 必须是 { TOOLS: Array, TOOL_IMPL: object }；
 * 已知可选字段存在时类型必须正确。不合法抛 E_PLUGIN_SHAPE，信息写清字段、期望、实际。
 * @returns {object} 原样返回 app，便于链式使用。
 */
export function assertWorkbenchSetup(app, { plugin = 'workbench', id = null } = {}) {
  const shape = (message, detail = {}) => new AbiError(ERROR_CODES.E_PLUGIN_SHAPE, message, { plugin, ...(id ? { id } : {}), ...detail })
  const where = `${plugin}${id ? `（${id}）` : ''}`
  if (!app || typeof app !== 'object' || Array.isArray(app)) {
    throw shape(`workbench setup 必须返回对象（{ registry, url, … }）：${where}，实际：${describeValue(app)}`)
  }
  const registry = app.registry
  const registryOk = !!registry && typeof registry === 'object' && !Array.isArray(registry)
    && Array.isArray(registry.TOOLS) && !!registry.TOOL_IMPL && typeof registry.TOOL_IMPL === 'object' && !Array.isArray(registry.TOOL_IMPL)
  if (!registryOk) {
    const detail = registry && typeof registry === 'object'
      ? `TOOLS ${describeValue(registry.TOOLS)}，TOOL_IMPL ${describeValue(registry.TOOL_IMPL)}`
      : describeValue(registry)
    throw shape(`workbench setup 必须返回 toolRegistry（{ TOOLS: [...], TOOL_IMPL: {...} }）：${where}，实际：${detail}`)
  }
  for (const field of SETUP_STRING_FIELDS) {
    const value = app[field]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string') {
      throw shape(`workbench setup 返回的 ${field} 必须是字符串（可缺省）：${where}，实际：${describeValue(value)}`, { field })
    }
  }
  for (const field of SETUP_FUNCTION_FIELDS) {
    const value = app[field]
    if (value === undefined || value === null) continue
    if (typeof value !== 'function') {
      throw shape(`workbench setup 返回的 ${field} 必须是函数（可缺省）：${where}，实际：${describeValue(value)}`, { field })
    }
  }
  if (app.surface !== undefined && app.surface !== null && (typeof app.surface !== 'object' || Array.isArray(app.surface))) {
    throw shape(`workbench setup 返回的 surface 必须是普通对象 { suite?, mountPath? }（可缺省）：${where}，实际：${describeValue(app.surface)}`, { field: 'surface' })
  }
  if (app.activity !== undefined && app.activity !== null && typeof app.activity !== 'object' && typeof app.activity !== 'function') {
    throw shape(`workbench setup 返回的 activity 必须是对象 { id, url, title, kind? } 或返回它的函数（可缺省）：${where}，实际：${describeValue(app.activity)}`, { field: 'activity' })
  }
  return app
}

/**
 * 有效 controlMode：app.controlMode || impl.controlMode || 'interface'；词表外的值 → E_PLUGIN_SHAPE。
 * 控制面词表是描述符注册表的准入条件（tool-host 拒收词表外值，逐工具只 warn），所以这里必须硬失败：
 * 2026-12-08 canvas/ppt 各 22/32 条描述符因 controlMode='canvas'/'ppt' 整批静默被拒。
 */
export function effectiveControlMode(app, impl, { plugin = 'workbench' } = {}) {
  const controlMode = app.controlMode || impl.controlMode || 'interface'
  if (!CONTROL_MODES.includes(controlMode)) {
    throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE,
      `workbench ${impl.id} 的 controlMode 非法：${controlModeHint()}，收到 '${controlMode}'——请改插件入口 workbench({ id: '${impl.id}', …, controlMode }) 里的声明（setup 返回值里的 controlMode 同样只接受这两个值；文档类工作台填 'interface'，浏览器工作台填 'browser'）`,
      { plugin, id: impl.id, controlMode })
  }
  return controlMode
}

export function createWorkbenchAdapter({ log }) {
  return {
    kind,
    compile(impl, { spec, config, context }) {
      const mountPath = impl.mountPath
      if (typeof mountPath !== 'string' || !mountPath.startsWith('/')) {
        throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE,
          `workbench mountPath 必须以 / 开头：${String(mountPath)}`, { plugin: spec.name, id: impl.id })
      }
      const os = context?.os
      if (!os || !os.workbench) {
        throw new AbiError(ERROR_CODES.E_CAP_MISSING,
          'os.workbench 不可用：workbench@1 需要 @capyclaw/framework 装配的 @capyclaw/foundation 内核端口',
          { plugin: spec.name, capability: 'os.workbench' })
      }
      const ctx = context?.ctx
      let disposers = null
      let app = null
      let info = null
      let started = false
      let disposed = false
      let disposal = null
      let toolState = null
      let descriptorState = null
      let controlMode = null

      const releaseFaces = () => {
        if (!disposers) return
        try { disposers.release() } catch (error) {
          log?.error?.(`[foundation] ${spec.name} workbench 面释放失败：${error?.message || error}`)
        }
      }

      const releaseRuntime = async () => {
        if (!app || typeof app.dispose !== 'function') return
        try { await app.dispose() } catch (error) {
          log?.error?.(`[foundation] ${spec.name} workbench 业务运行时释放失败：${error?.message || error}`)
        }
      }

      return {
        async start({ signal } = {}) {
          if (signal?.aborted) return
          /* 宿主服务可能晚于 bundle 行就绪：DSH 的 webServer 是 Cordis Service，
           * constructor 里才 provide，listen 后才可用；workbench@1 标准插件只 inject 'os'
           * （旧 raw 入口另外 inject 'webServer' 因而被 Cordis 延迟到服务就绪）。
           * 这里把「等宿主网页端口就绪」收回内核：由注入的 getService 有界轮询，
           * 最多 8s（250ms 粒度），超时才按缺失报错。 */
          for (let attempt = 0; attempt < 32 && !(signal?.aborted); attempt += 1) {
            if (getService(ctx, 'webServer')) break
            if (attempt === 31) break
            await new Promise((resolve) => setTimeout(resolve, 250))
          }
          if (signal?.aborted) return
          const host = hostServices(ctx)
          if (!host.webServer) {
            throw new AbiError(ERROR_CODES.E_CAP_MISSING,
              'workbench 需要宿主 webServer：工作台以 embedded 形态挂宿主路由（独立端口只属于开发态）',
              { plugin: spec.name, id: impl.id })
          }
          /* 记下套件在 setup 里经 serviceHost.createApp 建的服务 app：会话段请求走它们的路由表，
           * 内核握手脚本必须挂到那里（见 attachSurfaceToSuiteApps）。 */
          const createdApps = []
          host.serviceHost = trackCreatedApps(host.serviceHost, createdApps)
          const faces = os.workbench
          disposers = faces.createDisposerStack()
          /* 业务运行时（relay/引擎）由应用自己的 setup 拉起；面装配与宿主服务留在内核。 */
          app = await impl.setup({ config, host, os, log: log ?? null })
          if (signal?.aborted) return
          /* 契约校验：setup 返回值与有效 controlMode。setup 已经拉起了业务运行时，校验失败
           * 必须先释放它再抛，否则 relay/引擎随挂载失败泄漏。 */
          try {
            assertWorkbenchSetup(app, { plugin: spec.name, id: impl.id })
            controlMode = effectiveControlMode(app, impl, { plugin: spec.name })
          } catch (error) {
            await releaseRuntime()
            throw error
          }
          const effectiveMountPath = typeof app.mountPath === 'string' && app.mountPath.startsWith('/')
            ? app.mountPath
            : mountPath
          const domain = app.domain || impl.domain
          const suite = app.surface?.suite || app.suite || impl.suite || domain
          const title = app.title || impl.title || spec.name

          attachSurfaceToSuiteApps({
            createdApps,
            suite,
            embedPath: app.surface?.mountPath || effectiveMountPath,
            log: log ?? null,
            name: impl.id,
          })

          toolState = faces.attachToolFace({
            ctx, toolHost: host.toolHost, registry: app.registry, tools: host.tools,
            domain, push: (dispose) => disposers.push(dispose), log: log ?? null,
          })
          descriptorState = typeof app.publishDescriptors === 'function'
            ? await attachCustomDescriptors({
                app, id: impl.id, toolHost: host.toolHost, baseUrl: app.url || '',
                push: (dispose) => disposers.push(dispose), log: log ?? null,
              })
            : faces.attachCapabilityFace({
                toolHost: host.toolHost, registry: app.registry,
                baseUrl: app.url || '', suite, controlMode, title, mountPath: effectiveMountPath,
                surfaceFor: app.surfaceFor,
                semanticsFor: app.semanticsFor, push: (dispose) => disposers.push(dispose), log: log ?? null,
              })
          /* 套件可选钩子：工具面与描述符面已就位（此时才算「工具可用」），
           * 自检/表面握手之前执行。rsp 的会话模式守卫与常驻连接启动挂在这里，
           * 沿用旧套件宿主胶水（已删除）的「工具面就位后再启动」语义。 */
          if (typeof app.afterFaces === 'function') {
            try {
              await app.afterFaces()
            } catch (error) {
              await releaseRuntime()
              releaseFaces()
              throw error
            }
          }
          faces.attachHostProbe({
            webServer: host.webServer, mountPath: effectiveMountPath,
            payload: () => {
              const tools = toolState || { registered: [], errors: [], hasTools: false, path: 'none' }
              const descriptors = descriptorState || { registered: 0, available: false, errors: [] }
              return {
                workbench: impl.id,
                mode: 'embedded',
                url: app.url,
                editorUrl: app.editorUrl,
                mountPath: effectiveMountPath,
                controlMode,
                tools,
                descriptors,
                /* 一眼判定：工具面与描述符面都没有错误才 ok（描述符整批被拒时这里是 false，
                 * 不用去数 errors）。 */
                ok: !(tools.errors || []).length && !(descriptors.errors || []).length,
                ...safeSelfCheck(app.selfCheck),
                ...safeHostInfo(app.hostInfo),
              }
            },
            push: (dispose) => disposers.push(dispose),
          })
          faces.attachSurfaceFace({
            webServer: host.webServer, mountPath: app.surface?.mountPath || effectiveMountPath,
            suite, push: (dispose) => disposers.push(dispose), log: log ?? null,
          })
          await faces.recordWorkbenchActivity({
            entry: app.activity || { id: impl.id, url: app.editorUrl || app.url, title },
            log: log ?? null,
          })
          started = true
          info = { id: impl.id, mountPath: effectiveMountPath, domain, suite, title, controlMode, url: app.url, editorUrl: app.editorUrl }
          log?.info?.(`[foundation] ${spec.name} workbench ${impl.id} 已就绪（${controlMode}）：${app.url ?? effectiveMountPath}`)
          return info
        },
        get info() { return info },
        get disposed() { return disposed },
        dispose() {
          if (disposal) return disposal
          disposal = (async () => {
            disposed = true
            /* 顺序：先释放面（路由/工具/描述符），再停业务运行时（relay），
             * 与旧宿主手写的 dispose 顺序一致（disposers.release() → relay.stop()）。 */
            releaseFaces()
            if (started || app) await releaseRuntime()
          })()
          return disposal
        },
      }
    },
  }
}
