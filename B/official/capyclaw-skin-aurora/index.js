/**
 * @capyclaw/skin-aurora · 宿主半
 *
 * 皮肤本身全部在浏览器半；宿主半只做一件小事：把部署级缺省值
 * （config.enabled / config.intensity）通过 webserver/index-inject 注入成
 * 页面开机全局 __DSH_SKIN_AURORA__，浏览器半据此决定首次启用状态与光晕强度。
 *
 * 用 foundation 的 client-panel 接口而不是手写事件订阅：注入时机、
 * 每次 index 渲染的重放、插件卸载时的退订都由适配器负责。
 *
 * 幂等挂载：
 * plugin_manager 安装 bundle 时会先即时挂载一次，随后把 bundle 选择落盘
 * （set_bundle）又会应用一次 patch；两个来源的 patch 行 id 不同，但插件名
 * 相同，foundation 内核按 spec.name 做挂载唯一性检查（loader.mjs#mount），
 * 第二次会抛 E_DUP_PLUGIN。对皮肤这种无状态插件来说，第二份实例没有任何
 * 意义——这里把它降级成一次告警并返回空 disposer，让 bundle 启用不再失败；
 * 其它错误（能力缺失、ABI 不匹配等）仍然原样抛出。
 */
import { ERROR_CODES, createPlugin, clientPanel } from '@capyclaw/foundation/abi'

const MIN_INTENSITY = 0.4
const MAX_INTENSITY = 1.6
const DEFAULT_INTENSITY = 1

/**
 * 把 patch 里的 config 收敛成浏览器半能直接用的形状。
 * config 是用户可编辑的 YAML，任何值都可能出现，所以这里全部做类型兜底。
 */
export function normalizeConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const enabled = source.enabled === undefined ? true : source.enabled !== false
  const raw = Number(source.intensity)
  const intensity = Number.isFinite(raw)
    ? Math.min(MAX_INTENSITY, Math.max(MIN_INTENSITY, raw))
    : DEFAULT_INTENSITY
  return { enabled, intensity }
}

/**
 * 把「同名插件已挂载」降级为可忽略的重复启用。
 *
 * 只吞 E_DUP_PLUGIN：它只可能来自同一插件的另一次挂载（foundation 用
 * spec.name 做唯一键），此时保留先挂载的实例、让本次行拿到空 disposer
 * 是安全且幂等的。其余 AbiError 必须继续冒泡，避免掩盖真正的配置错误。
 *
 * @param {{apply: Function}} plugin createPlugin 的产物
 * @param {{warn?: Function}} [logger]
 * @returns {(ctx: unknown, config?: unknown) => Function}
 */
export function tolerateDuplicateMount(plugin, logger = console) {
  return function apply(ctx, config) {
    try {
      return plugin.apply(ctx, config)
    } catch (error) {
      if (error?.code === ERROR_CODES.E_DUP_PLUGIN) {
        logger?.warn?.('[skin-aurora] 已有一份实例在运行，忽略本次重复挂载（bundle 被重复启用）')
        return () => {}
      }
      throw error
    }
  }
}

const plugin = createPlugin({
  name: 'skin-aurora',
  implements: [
    clientPanel({
      bootGlobals: ({ config }) => ({
        __DSH_SKIN_AURORA__: normalizeConfig(config),
      }),
    }),
  ],
}, import.meta.url)

export const name = plugin.name
export const inject = plugin.inject
export const apply = tolerateDuplicateMount(plugin)
