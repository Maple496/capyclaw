/**
 * @capyclaw/core —— CapyClaw 公共基建的唯一声明点。
 *
 * 这个包本身几乎不做事：它的价值全在 cordis.patch.yml —— 由它一次性声明
 * foundation / tool-host / service-host / asset-service / service-broker / editor-host，
 * 其它插件只声明自己那一行，不再各自复制公共行。
 *
 * 为什么必须收敛成一个声明点（而不是每个插件自包含）：
 *   这些行都是服务提供者（ctx.provide），Loader 按 id 只挂一个实例。
 *   谁都可以声明，但一旦两个 bundle 都声明同一行，卸载任意一方都会被
 *   plugin-manager 的 bundle-in-use 守卫拒绝（失败一次还会被静默停用）。
 *   收敛到一个 owner 之后，卸载 feature 不再撞上这个守卫。
 *
 * 运行时这里提供 `capyclawCore` 服务，供诊断用：能看到 core 声明了哪些行、
 * 以及当前进程里这些行是否真的挂上了（`rows()` 返回值里 mounted=false 的，
 * 说明 patch 被改过或加载失败）。
 *
 * ⚠ 2026-11-08 事故与教训：第一版用 `ctx[服务名]` 探测服务，cordis 对**未声明
 * inject** 的属性访问会直接抛 `cannot get property "os" without inject`；探测又放在
 * queueMicrotask 里，于是变成未捕获异常，直接把宿主进程带崩（启动即崩）。
 * 现在一律走 `ctx.reflect.get(name)`（不要求 inject、缺服务时返回 undefined），
 * 并且整段诊断包在 try/catch 里 —— **诊断永远不允许影响启动**。
 */

export const name = 'capyclaw-core'

/** core 负责声明的行（与 cordis.patch.yml 保持同步，build 会校验一致）。 */
export const ROWS = Object.freeze([
  'capyclaw-foundation',
  'tool-host',
  'service-host',
  'asset-service',
  'service-broker',
  'editor-host',
])

/** 这些行各自提供的服务名，诊断用。 */
const SERVICES = Object.freeze({
  'capyclaw-foundation': 'os',
  'tool-host': 'toolHost',
  'service-host': 'serviceHost',
  'asset-service': 'assets',
  'service-broker': 'serviceBroker',
  'editor-host': 'editorHost',
})

/**
 * 安全读服务：cordis 的 ctx 代理对未声明 inject 的访问会抛错，所以：
 *   1. 优先走 ctx.reflect.get(name)（不需要 inject，缺服务返回 undefined）；
 *   2. 没有 reflect 时（单元测试里的假 ctx）退回普通属性访问；
 *   3. 任何异常都吞掉 —— 这是诊断信息，不是功能依赖。
 */
function readService(ctx, serviceName) {
  try {
    const reflect = ctx?.reflect
    if (reflect && typeof reflect.get === 'function') return reflect.get(serviceName)
    return ctx?.[serviceName]
  } catch {
    return undefined
  }
}

export function apply(ctx) {
  const describe = () => ROWS.map((id) => {
    const service = SERVICES[id]
    return { id, service, mounted: service ? readService(ctx, service) !== undefined : false }
  })

  const service = {
    rows: describe,
    missing: () => describe().filter((row) => !row.mounted).map((row) => row.id),
  }

  const dispose = ctx.provide('capyclawCore', service)

  // 行是各自独立的插件，apply 顺序不保证 foundation 已经先跑完；所以延后一拍再自查。
  // 整段必须自带兜底：诊断抛异常会变成 uncaught，直接崩掉宿主。
  queueMicrotask(() => {
    try {
      const missing = service.missing()
      if (missing.length) {
        ctx.log?.warn?.(`[capyclaw-core] 这些行没有挂上：${missing.join(', ')}（patch 被改过，或对应服务加载失败）`)
      }
    } catch {
      /* 诊断失败不影响宿主 */
    }
  })

  return () => {
    if (typeof dispose === 'function') dispose()
  }
}
