/**
 * host-event@1 适配器：把宿主事件订阅交给插件自己的 Cordis ctx。
 *
 * 应用插件只声明事件名与 handler，不接触 ctx；注销由 loader 统一回收。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const kind = 'host-event@1'

export function createHostEventAdapter({ log }) {
  return {
    kind,
    compile(impl, { spec, context }) {
      const ctx = context?.ctx
      if (!ctx || typeof ctx.on !== 'function') {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          'host-event@1 需要支持 ctx.on 的 Cordis 宿主', { plugin: spec.name, event: impl.event })
      }

      let dispose
      try {
        const off = ctx.on(impl.event, impl.handler)
        dispose = typeof off === 'function'
          ? off
          : () => { if (typeof ctx.off === 'function') ctx.off(impl.event, impl.handler) }
      } catch (error) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `订阅宿主事件 ${impl.event} 失败：${error.message}`, { plugin: spec.name, event: impl.event, cause: error })
      }

      log?.debug?.(`[foundation] ${spec.name} 订阅宿主事件 ${impl.event}`)
      return { dispose }
    },
  }
}
