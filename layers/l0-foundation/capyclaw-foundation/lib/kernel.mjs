/**
 * 内核装配：把 ABI 加载器、适配器与 os 子系统接到一起。
 *
 * 分层：应用插件 → ABI → 内核 → **Host 适配器** → agent 运行时（dsh）。
 * 内核不认识 dsh：它只调用 Host 接口（skills/tools/http/proc/ui/log/capabilities）。
 * 换宿主 = 写一个新的 lib/host/<runtime>.mjs，ABI 与应用插件零改动。
 *
 * 能力表是**每次 mount 时现查**的：宿主服务晚于 foundation 激活也能被看到。
 * 惰性：os.net 只在第一次挂路由时创建共享宿主并 listen。
 */
import { ABI_MAJOR } from '../abi/kinds.mjs'
import { AbiError, ERROR_CODES, toAbiError } from '../abi/errors.mjs'
import { createLoader } from '../abi/loader.mjs'
import { BASE_CAPABILITIES, detectDshCapabilities } from './host/caps.mjs'
import { createDshHost } from './host/dsh.mjs'
import { assertHostContract, HOST_SERVICE_CONTRACT } from './host/contract.mjs'
import { assetUrl } from '../abi/assets.mjs'
import { createSkillAdapter } from './adapters/skill-provider.mjs'
import { createToolProviderAdapter } from './adapters/tool-provider.mjs'
import { createNativeToolsAdapter } from './adapters/native-tools.mjs'
import { createRuntimeDriverAdapter } from './adapters/runtime-driver.mjs'
import { createHttpRouterAdapter } from './adapters/http-router.mjs'
import { createUiPanelAdapter } from './adapters/ui-panel.mjs'
import { createHookRegistry, createLifecycleAdapter } from './adapters/lifecycle-hook.mjs'
import { createHostEventAdapter } from './adapters/host-event.mjs'
import { createClientPanelAdapter } from './adapters/client-panel.mjs'
import { createOwnServerAdapter } from './adapters/own-server.mjs'
import { createServiceProviderAdapter } from './adapters/service-provider.mjs'
import { createWorkbenchAdapter } from './adapters/workbench.mjs'
import { createRawAdapter } from './adapters/raw.mjs'
import { createEvents } from './subsystems/events.mjs'
import { createExec } from './subsystems/exec.mjs'
import { createWorkbenchFaces } from './workbench/faces.mjs'
import { createLogger } from './subsystems/log.mjs'
import { createNet } from './subsystems/net.mjs'

export { BASE_CAPABILITIES }

/** 兼容导出：测试与旧调用方按 ctx 探测 dsh 能力。 */
export function detectCapabilities(ctx) {
  return detectDshCapabilities(ctx)
}

export const KERNEL_VERSION = '0.1.0'
export const ABI_VERSION = ABI_MAJOR

/**
 * @param {object} ctx dsh Cordis ctx（自定义宿主时可为 null）
 * @param {object} config 内核配置
 * @param {{ host?: object }} [options] 显式传入 Host 适配器（测试/其他运行时）
 */
export function createKernel(ctx, config = {}, options = {}) {
  const host = assertHostContract(options.host ?? createDshHost(ctx))
  let closed = false
  let disposal
  const log = createLogger(host, config)
  const events = createEvents({
    onError: (error, topic) => log.error(`事件订阅者抛错 (${topic}): ${error.message}`),
  })
  const hooks = createHookRegistry()
  const net = createNet(host, config)
  /* 一次性子进程的事只有一份实现：应用拿 ctx.os.exec，不再 import node:child_process。 */
  const exec = createExec({ log })
  /* 工作台「面」装配只有一份实现：应用拿 ctx.os.workbench，不再 import suite-kit。
   * 宿主服务（toolHost / webServer / tools / systemPrompt）由 host.workbench() 现查。 */
  const workbench = createWorkbenchFaces({
    resolve: (name) => {
      try {
        const services = typeof host.workbench === 'function' ? host.workbench() : null
        const service = services ? services[name] : null
        return service && typeof service.then !== 'function' ? service : null
      } catch { return null }
    },
    log,
  })

  const adapters = {
    'skill-provider@1': createSkillAdapter({ host, log }),
    'tool-provider@1': createToolProviderAdapter({ host, log }),
    'native-tools@1': createNativeToolsAdapter({ log }),
    'runtime-driver@1': createRuntimeDriverAdapter({ host, config, log }),
    'http-router@1': createHttpRouterAdapter({ host, net, log }),
    'ui-panel@1': createUiPanelAdapter({ host, net, log }),
    'lifecycle-hook@1': createLifecycleAdapter({ hooks, log }),
    'host-event@1': createHostEventAdapter({ log }),
    'client-panel@1': createClientPanelAdapter({ host, net, log }),
    'own-server@1': createOwnServerAdapter({ host, log }),
    'service-provider@1': createServiceProviderAdapter({ log }),
    /* 工作台多面装配的标准接口：应用只声明身份 + setup，面装配经 os.workbench 完成。 */
    'workbench@1': createWorkbenchAdapter({ log }),
    'raw@1': createRawAdapter({ log }),
  }

  /* 能力表按需现查：宿主服务可能晚于 foundation 激活。 */
  const loader = createLoader({
    adapters,
    capabilities: () => assertHostContract(host).capabilities(),
    log,
  })
  const startedAt = Date.now()

  function hostService(accessor, capability) {
    const service = typeof host[accessor] === 'function' ? host[accessor]() : null
    if (!service || typeof service.then === 'function') {
      throw new AbiError(ERROR_CODES.E_CAP_MISSING,
        `${capability} 不可用：宿主没有提供 ${accessor} 服务`, { capability })
    }
    return service
  }

  function pluginManager() {
    const service = hostService('plugins', 'os.plugins')
    // 方法名单一真源 = Host 契约（contract.mjs），内核不再硬编码 dsh 方法名。
    for (const method of HOST_SERVICE_CONTRACT['os.plugins'][1]) {
      if (typeof service[method] !== 'function') {
        throw new AbiError(ERROR_CODES.E_CAP_MISSING,
          `os.plugins 不可用：pluginManager 缺少 ${method}`, { capability: 'os.plugins', method })
      }
    }
    return service
  }

  /* 会话/工作区状态端口（可选）：宿主没接对应服务时不宣告能力，应用靠 requires 门控。
   * 归一化、降级与 dsh 服务名解析都在 Host 适配器（lib/host/dsh.mjs），内核只做门面。 */
  function sessionsService() {
    return hostService('sessions', 'os.sessions')
  }

  const os = {
    version: KERNEL_VERSION,
    abi: ABI_VERSION,
    host: host.kind,
    hostVersion: host.version || '1.0.0',
    mount: (spec, mountConfig = {}, meta = {}) => {
      if (closed) throw new AbiError(ERROR_CODES.E_KERNEL_CLOSED, 'kernel is shutting down')
      return loader.mount(spec, mountConfig, { ...meta, os })
    },
    report: () => ({
      kernel: {
        version: KERNEL_VERSION,
        abi: ABI_VERSION,
        host: host.kind,
        hostVersion: host.version || '1.0.0',
        uptimeMs: Date.now() - startedAt,
      },
      ...loader.report(),
    }),
    events,
    log,
    hooks,
    net,

    /** 进程执行门面：一次性「起—等—收」（spawn/execFile）。长驻服务由 os.proc 监管。 */
    exec,

    /** 工作台「面」装配端口：工具/描述符/自检/表面握手/活动台账/释放。
     *  应用只传业务数据（registry / suite / title / mountPath ...），宿主服务由内核解析。 */
    workbench,

    /** 宿主网页端口的只读入口：只给「展示用的完整地址」提供 origin。
     *  注册路由仍必须走 own-server@1 / http-router@1，插件拿不到 webServer 本体。 */
    web: {
      origin: () => {
        try {
          const webServer = typeof host.web === 'function' ? host.web() : null
          return webServer && typeof webServer.getOrigin === 'function'
            ? String(webServer.getOrigin() || '')
            : ''
        } catch {
          return ''
        }
      },
    },

    /** profile 目录（只读）：宿主半读 profile 注册表/台账用。能力缺席返回空串。 */
    profile: {
      dir: () => {
        try {
          const service = typeof host.profile === 'function' ? host.profile() : null
          return service && typeof service.dir === 'function' ? String(service.dir() || '') : ''
        } catch {
          return ''
        }
      },
    },

    /** 已挂载工作台描述符（只读投影）：主区 HUD / 空态选择器用。能力缺席返回空数组。 */
    surfaces: {
      list: () => {
        try {
          const service = typeof host.surfaces === 'function' ? host.surfaces() : null
          const rows = service && typeof service.list === 'function' ? service.list() : []
          return Array.isArray(rows) ? rows : []
        } catch {
          return []
        }
      },
    },

    /** 进程门面：长驻服务由宿主 broker 持有。 */
    proc: {
      start: (spec, options) => hostService('proc', 'os.proc').start(spec, options),
      stop: (id) => hostService('proc', 'os.proc').stop(id),
      list: () => {
        const service = hostService('proc', 'os.proc')
        return typeof service.list === 'function' ? service.list() : []
      },
    },

    /** 宿主插件控制面：开关只有宿主自己实现，内核只做门面。 */
    plugins: {
      listBundles: () => pluginManager().listBundles(),
      listPlugins: () => pluginManager().listPlugins(),
      setBundleEnabled: (name, enabled) => pluginManager().setBundleEnabled(name, enabled),
      setPluginEnabled: (entryId, enabled) => pluginManager().setPluginEnabled(entryId, enabled),
    },

    /** 会话/工作区状态端口（可选）：只给归一化纯数据——会话列表、运行判活、工作区与归属补登记。
     *  宿主没接对应服务时能力不宣告（应用用 requires 门控）；不暴露 sessionController/settings。 */
    sessions: {
      listSessions: () => sessionsService().listSessions(),
      sessionTitles: (ids) => sessionsService().sessionTitles?.(ids) ?? Promise.resolve({}),
      agentStatus: (id) => sessionsService().agentStatus(id),
      listWorkspaces: () => sessionsService().listWorkspaces(),
      attachSession: (workspacePath, sessionId) => sessionsService().attachSession(workspacePath, sessionId),
    },

    /** 资产仓库门面：put/get 走宿主 assets 服务，url 是统一引用格式。 */
    assets: {
      put: (value, contentType) => hostService('assets', 'os.assets').put(value, contentType),
      get: (id) => hostService('assets', 'os.assets').get(id),
      url: (id) => assetUrl(id),
    },

    /** 共享文件通道门面（可选）：file-center 缺席时返回 null，应用自行降级。
     *  字节一律以 `@file/<id>` 交换——这是跨插件交接产物的唯一通道，不传本机路径。
     *  与 works 同构：用 os.caps.has('os.files') 探测，不要 safeGet(ctx,'fileCenter') 裸摸。 */
    get files() {
      const service = typeof host.files === 'function' ? host.files() : null
      return service && typeof service.then !== 'function' ? service : null
    },

    /** 能力检查与自报。 */
    caps: {
      list: () => Object.keys(loader.report().capabilities),
      has: (name) => loader.capability(name) !== null,
      version: (name) => loader.capability(name),
      report: () => loader.report(),
    },
  }

  return {
    os,
    dispose() {
      if (disposal) return disposal
      closed = true
      const cleanup = loader.disposeAll()
      disposal = Promise.resolve(cleanup).then(async (result) => {
        /* net.dispose 失败不得吞掉 loader 的清理结果，也不得让整体 disposal reject
         * （宿主会据此误判卸载失败）：并入 errors，始终返回 loader 结果。 */
        let netError = null
        try {
          await net.dispose()
        } catch (error) {
          netError = error
        }
        /* events.clear 移到结算后：旧实现在 dispose 完成前就 clear，
         * 卸载期间 onStop 等 emit 会丢失。 */
        events.clear()
        if (netError) {
          const errors = [...(result?.errors || []), toAbiError(netError, ERROR_CODES.E_ADAPTER_THREW, { phase: 'net.dispose' })]
          return { ...(result || {}), ok: false, errors }
        }
        return result
      })
      return disposal
    },
  }
}
