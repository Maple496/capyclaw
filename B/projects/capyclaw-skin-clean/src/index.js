/**
 * @capyclaw/skin-clean · 宿主半
 *
 * 皮肤本身全部在浏览器半（一张只做品牌替换的样式表）；宿主半只做一件事：
 * 把 cordis.patch.yml 里的 config（brand / headline）收敛后，通过 foundation 的
 * client-panel 接口注入成页面开机全局 __DSH_SKIN_CLEAN__，浏览器半据此决定字标文案。
 *
 * 用 client-panel 而不是手写 webserver/index-inject 订阅：注入时机、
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

import { SKIN, normalizeConfig } from './brand.mjs'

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
        logger?.warn?.('[skin-clean] 已有一份实例在运行，忽略本次重复挂载（bundle 被重复启用）')
        return () => {}
      }
      throw error
    }
  }
}

const plugin = createPlugin({
  name: SKIN.name,
  description: SKIN.description,
  implements: [
    clientPanel({
      bootGlobals: ({ config }) => ({
        [SKIN.bootGlobal]: normalizeConfig(config),
      }),
    }),
  ],
}, import.meta.url)

export const name = plugin.name
export const inject = plugin.inject
export const apply = tolerateDuplicateMount(plugin)
