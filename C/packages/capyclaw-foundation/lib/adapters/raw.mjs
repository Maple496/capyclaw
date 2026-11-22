/**
 * raw@1 适配器：逃生舱。
 *
 * 描述符只提供 apply；适配器把插件自己的 Cordis ctx 交给它，并统一处理
 * 同步/异步返回值与 dispose。raw 插件必须登记在 meta/foundation.allowlist.json
 * 的 raw 段，准入闸会把它与普通应用插件分开统计。
 */
import { AbiError, ERROR_CODES } from '../../abi/errors.mjs'

export const kind = 'raw@1'

const thenable = (value) => value && typeof value.then === 'function'

function normalize(value) {
  if (typeof value === 'function') return { dispose: value }
  if (value && typeof value === 'object') {
    const instance = {}
    if (typeof value.start === 'function') instance.start = value.start.bind(value)
    if (typeof value.dispose === 'function') instance.dispose = value.dispose.bind(value)
    return instance
  }
  return {}
}

export function createRawAdapter({ log }) {
  return {
    kind,
    compile(impl, { spec, config, context }) {
      const ctx = context?.ctx
      if (!ctx) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          'raw@1 需要 Cordis ctx：请通过 createPlugin 挂载', { plugin: spec.name })
      }

      let result
      try {
        result = impl.apply({
          ctx, spec, config, log, baseUrl: context.baseUrl, os: context.os,
        })
      } catch (error) {
        throw new AbiError(ERROR_CODES.E_ADAPTER_THREW,
          `raw apply 失败：${error.message}`, { plugin: spec.name, cause: error })
      }

      if (thenable(result)) {
        let instance = {}
        /* apply 结算只做归一化，绝不在此 eagerly 跑 instance.start()——旧实现
         * 在 compile 返回的 promise resolve 时就启动，绕过 loader 的 start 阶段与
         * stopRequested：loader 正在回滚/已请求卸载时 raw 仍会起进程/监听。
         * start 交给 loader 在 start 阶段显式触发（此时才尊重 stopRequested）。 */
        const ready = Promise.resolve(result).then((value) => { instance = normalize(value) })
        return {
          start: async ({ signal } = {}) => {
            await ready
            /* 转发 loader 的卸载 signal，让 raw 实例的 start 也能感知取消。 */
            return instance.start ? instance.start({ signal }) : undefined
          },
          dispose: async () => {
            try { await ready } catch { /* apply 失败由 loader 记录 */ }
            if (typeof instance.dispose === 'function') return instance.dispose()
          },
        }
      }

      log?.debug?.(`[foundation] ${spec.name} 使用 raw@1 逃生舱`)
      return normalize(result)
    },
  }
}
