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
  // Cordis 的权威读法：未 inject 的服务经 reflect.get 读取，ctx[name] 在 Proxy 上会抛。
  // 各套件历史上各自写了这一行（由此长出三份实现），现在收敛到这里，只此一处。
  // 注意：连 `ctx.reflect` 这层属性访问都要包进 try——Proxy 上它自己就可能抛。
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const service = ctx.reflect.get(name)
      if (service !== undefined && service !== null) return service
    }
  } catch { /* 继续尝试 store 扫描 */ }
  const shared = findServiceByStore(ctx, name)
  if (shared !== undefined) return shared
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/**
 * 跨隔离查找服务实例：Cordis 的 `ctx.get(name)` 只认「本层隔离键」指向的实现，
 * 同一个服务若在别的隔离分支里提供，就永远查不到（桌面宿主里的 webServer 就是这样：
 * `ctx.get('webServer')` 恒 undefined，而服务本身活得好好的）。
 * store 里的实现项都带 `name`，按名字扫一遍即可拿到同一个实例。
 */
export function findServiceByStore(ctx, name) {
  try {
    const store = ctx?.root?.store
    if (!store || typeof store !== 'object') return undefined
    // store 的键是隔离用的 Symbol，Object.values 看不到它们，必须走 Reflect.ownKeys。
    for (const key of Reflect.ownKeys(store)) {
      const impl = store[key]
      if (impl?.name === name && impl.value !== undefined && impl.value !== null) return impl.value
    }
  } catch { /* 结构不同就当没有，交给调用方的兜底 */ }
  return undefined
}
