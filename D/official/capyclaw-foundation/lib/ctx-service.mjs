/**
 * 服务探测：Cordis 的 ctx 是 Proxy，读取未在 `inject` 声明的服务会直接抛
 * `cannot get property "x" without inject`。内核需要在 apply 时探测「哪些服务在场」，
 * 因此统一走 `ctx.get(name)`（Cordis 官方 API：读取服务但不要求 inject，未提供返回 undefined）。
 *
 * 纯对象 ctx（测试、宿主）没有 get()，退化为直接属性访问；两种情况都不抛。
 */
export function getService(ctx, name) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const service = ctx.get(name)
      if (service !== undefined) return service
    } catch { /* 继续尝试属性访问 */ }
  }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}
