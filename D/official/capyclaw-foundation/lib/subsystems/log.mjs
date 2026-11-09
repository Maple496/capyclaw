/**
 * 结构化日志：优先复用 dsh 的 ctx.logger，没有就退回 console。
 *
 * 插件不自己拼前缀，一律通过 log.child({ plugin }) 拿作用域。
 * ctx 是 Cordis Proxy，未 inject 的服务直接读会抛错，这里用 getService 探测。
 */
import { getService } from '../ctx-service.mjs'

const LEVELS = ['debug', 'info', 'warn', 'error']
function createScoped(underlying, scope) {
  const prefix = scope ? `[${scope}]` : ''
  const scoped = {}
  for (const level of LEVELS) {
    scoped[level] = (...args) => {
      const message = args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')
      const line = `${prefix} ${message}`.trim()
      const fn = underlying?.[level]
      if (typeof fn === 'function') fn.call(underlying, line)
      else if (level !== 'debug') console[level](line)
    }
  }
  scoped.child = (next) => createScoped(underlying, scope ? `${scope}:${next}` : next)
  return scoped
}

export function createLogger(host, config = {}) {
  const underlying = typeof host?.log === 'function' ? host.log() : getService(host, 'logger')
  return createScoped(underlying, config.scope || 'foundation')
}
