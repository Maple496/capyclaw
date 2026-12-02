/**
 * workbench@1 适配器：工作台宿主的标准装配。
 *
 * 背景：桥/工作台套件过去都是 raw@1 逃生舱——一次 apply 同时装配 webServer 路由面、
 * toolHost 工具面、能力描述符、表面握手、portal 台账，单 mount 接口表达不了多面共生命周期。
 * 现在这些「面」已有唯一实现（内核端口 ctx.os.workbench），于是多面装配可以从应用里
 * 收回到内核：应用只声明工作台身份（id/mountPath/domain）与 setup（拉起自己的 relay 等
 * 业务运行时），由本适配器统一完成面装配、就绪等待与释放。
 *
 * 与应用层的契约：
 *   setup({ config, host, os, log }) -> {
 *     registry,                  // 必填：工具注册表 { TOOLS, TOOL_IMPL, ROUTING? }
 *     url, editorUrl,            // 业务运行时地址
 *     mountPath?, domain?, suite?, controlMode?,   // 可选覆盖
 *     semanticsFor?(toolName),   // 能力描述符语义（未提供 publishDescriptors 时用）
 *     publishDescriptors?({ baseUrl }),  // 套件自定义描述符面：返回 { registered, names }
 *     afterFaces?(),             // 工具面/描述符面就位后的套件钩子（rsp：会话守卫 + 常驻连接）
 *     hostInfo?(),               // 并入 __host__ 自检响应的业务字段
 *     surface?,                  // { suite?, mountPath? }
 *     activity?,                 // { id, url, title, kind? } 覆盖活动台账条目
 *     selfCheck?(),              // 追加到自检端点的业务字段
 *     dispose?(),                // 释放业务运行时（面装配先释放）
 *   }
 *
 * 直连套件（mail/rsp/unkernel）迁移时保留自己的描述符形状：提供
 * publishDescriptors 即走自定义描述符面，适配器只负责调用与注销，不改变字段语义。
 *
 * host 是**窄接口**：working set 只有宿主服务包（webServer/toolHost/tools/systemPrompt/
 * assets/serviceHost），不含原生 ctx——应用拿不到 ctx 上的其它能力，装配知识留在内核。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'
import { getService } from '../ctx-service.mjs'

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
 * 的发现语义。契约：publishDescriptors({ baseUrl }) 返回 { registered, names }，
 * names 由适配器统一注销（面生命周期仍归内核）。 */
function attachCustomDescriptors({ app, toolHost, baseUrl, push, log }) {
  const state = {
    registered: 0,
    available: !!(toolHost && typeof toolHost.registerCapabilityDescriptor === 'function'),
    errors: [],
    custom: true,
  }
  if (!state.available) return state
  try {
    const result = app.publishDescriptors({ baseUrl }) || {}
    state.registered = Number(result.registered) || 0
    const names = Array.isArray(result.names) ? result.names : []
    for (const name of names) {
      push(() => { try { toolHost.unregisterCapabilityDescriptor(name) } catch { /* 忽略 */ } })
    }
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
    state.errors.push(message)
    log?.warn?.(`[foundation] ${app.id || 'workbench'} 自定义描述符注册失败：${message}`)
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
          'os.workbench 不可用：workbench@1 需要 @capyclaw/core 提供内核端口',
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
          const faces = os.workbench
          disposers = faces.createDisposerStack()
          /* 业务运行时（relay/引擎）由应用自己的 setup 拉起；面装配与宿主服务留在内核。 */
          app = await impl.setup({ config, host, os, log: log ?? null })
          if (signal?.aborted) return
          if (!app || !app.registry || typeof app.registry !== 'object') {
            throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE,
              `workbench setup 必须返回 toolRegistry（{ TOOLS, TOOL_IMPL }）：${spec.name}`,
              { plugin: spec.name, id: impl.id })
          }
          const effectiveMountPath = typeof app.mountPath === 'string' && app.mountPath.startsWith('/')
            ? app.mountPath
            : mountPath
          const domain = app.domain || impl.domain
          const suite = app.surface?.suite || app.suite || impl.suite || domain
          const title = app.title || impl.title || spec.name
          const controlMode = app.controlMode || impl.controlMode || 'interface'

          toolState = faces.attachToolFace({
            ctx, toolHost: host.toolHost, registry: app.registry, tools: host.tools,
            domain, push: (dispose) => disposers.push(dispose), log: log ?? null,
          })
          descriptorState = typeof app.publishDescriptors === 'function'
            ? attachCustomDescriptors({
                app, toolHost: host.toolHost, baseUrl: app.url || '',
                push: (dispose) => disposers.push(dispose), log: log ?? null,
              })
            : faces.attachCapabilityFace({
                toolHost: host.toolHost, registry: app.registry,
                baseUrl: app.url || '', suite, controlMode, title, mountPath: effectiveMountPath,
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
            payload: () => ({
              workbench: impl.id,
              mode: 'embedded',
              url: app.url,
              editorUrl: app.editorUrl,
              mountPath: effectiveMountPath,
              tools: toolState,
              descriptors: descriptorState,
              ...safeSelfCheck(app.selfCheck),
              ...safeHostInfo(app.hostInfo),
            }),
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
          info = { id: impl.id, mountPath: effectiveMountPath, domain, suite, title, url: app.url, editorUrl: app.editorUrl }
          log?.info?.(`[foundation] ${spec.name} workbench ${impl.id} 已就绪：${app.url ?? effectiveMountPath}`)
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
