/**
 * 结构化日志：优先复用 dsh 的 ctx.logger，没有就退回 console。
 *
 * 插件不自己拼前缀，一律通过 log.child({ plugin }) 拿作用域。
 * ctx 是 Cordis Proxy，未 inject 的服务直接读会抛错，这里用 getService 探测。
 */
import { getService } from '../ctx-service.mjs'

const LEVELS = ['debug', 'info', 'warn', 'error']

/* 安全格式化：日志调用绝不能反过来崩掉调用方。
 *   - Error 特判取 stack/message（JSON.stringify(Error) 是 '{}'，根因会彻底丢失）；
 *   - 循环引用用 replacer 标 '[Circular]'，不再抛 Converting circular structure；
 *   - 其余 stringify 失败（BigInt 等）退回 String。 */
function format(arg) {
  if (typeof arg === 'string') return arg
  if (arg instanceof Error) return arg.stack || `${arg.name}: ${arg.message}`
  const seen = new WeakSet()
  try {
    return JSON.stringify(arg, (_key, value) => {
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) return '[Circular]'
        seen.add(value)
      }
      return value
    })
  } catch {
    return String(arg)
  }
}

function createScoped(underlying, scope) {
  const prefix = scope ? `[${scope}]` : ''
  const scoped = {}
  for (const level of LEVELS) {
    scoped[level] = (...args) => {
      const message = args.map(format).join(' ')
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
