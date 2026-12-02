/**
 * service-provider@1 适配器：向插件自己的 Cordis ctx 提供一个具名服务。
 *
 * 服务工厂必须同步；需要异步初始化的资源放在 start 钩子里。
 * 注销顺序：先 stop（如果提供），再撤销 ctx.provide。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const kind = 'service-provider@1'

const thenable = (value) => value && typeof value.then === 'function'

export function createServiceProviderAdapter({ log }) {
  return {
    kind,
    compile(impl, { spec, config, context }) {
      if (typeof impl.when === 'function') {
        let enabled
        try {
          enabled = impl.when({ spec, config, log, os: context.os }) !== false
        } catch (error) {
          throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
            `service-provider when() 失败：${error.message}`, { plugin: spec.name, service: impl.service, cause: error })
        }
        if (!enabled) {
          log?.info?.(`[foundation] ${spec.name} 跳过 service-provider ${impl.service}（when=false）`)
          return { skipped: true, dispose() {} }
        }
      }
      const ctx = context?.ctx
      if (!ctx || typeof ctx.provide !== 'function') {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          'service-provider@1 需要支持 ctx.provide 的 Cordis 宿主', { plugin: spec.name, service: impl.service })
      }

      let service
      try {
        service = impl.provide({ spec, config, log, os: context.os })
      } catch (error) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `服务 ${impl.service} 构建失败：${error.message}`, { plugin: spec.name, service: impl.service, cause: error })
      }
      if (thenable(service)) {
        /* 异步 provide 不被允许；但被拒的 promise 必须先接住，否则抛出
         * E_PLUGIN_SHAPE 之外还泄漏一个 unhandledRejection（可崩宿主）。 */
        service.catch(() => {})
        throw new AbiError(ERROR_CODES.E_PLUGIN_SHAPE,
          `服务 ${impl.service} 的 provide() 必须同步返回服务对象`, { plugin: spec.name, service: impl.service })
      }

      let withdraw
      try {
        withdraw = ctx.provide(impl.service, service)
      } catch (error) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `注册服务 ${impl.service} 失败：${error.message}`, { plugin: spec.name, service: impl.service, cause: error })
      }

      let stopped = false
      return {
        service,
        start: typeof impl.start === 'function'
          ? () => impl.start({ service, spec, config, log, os: context.os })
          : undefined,
        async dispose() {
          if (stopped) return
          stopped = true
          try {
            if (typeof impl.stop === 'function') await impl.stop({ service, spec, config, log, os: context.os })
          } finally {
            if (typeof withdraw === 'function') withdraw()
          }
        },
      }
    },
  }
}
