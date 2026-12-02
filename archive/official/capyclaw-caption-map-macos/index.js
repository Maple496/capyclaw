/**
 * @capyclaw/caption-map-macos · 宿主半
 *
 * 不占服务、不注册工具。全部页面逻辑在浏览器半 client/client.js（macOS 区域
 * 几何映射 + 侧栏宽度固定 + 聊天窗停靠）。宿主半只做一件事：把 cordis.patch.yml
 * 的 config 收敛后注入成页面开机全局 __DSH_CAPTION_MAP_MACOS__（options.mjs），
 * 浏览器半据此开关设定；另负责让 bundle 能被挂载/卸载。
 *
 * 幂等挂载：plugin_manager 安装 bundle 时先即时挂载一次，set_bundle 落盘后
 * 又应用一次 patch；foundation 按 spec.name 做挂载唯一性检查，第二次抛
 * E_DUP_PLUGIN。对无状态插件第二份实例没有意义——降级成告警 + 空 disposer，
 * 让 bundle 启用不再失败；其它错误原样冒泡。
 */
import { ERROR_CODES, createPlugin, clientPanel } from '@capyclaw/foundation/abi'

import { BOOT_GLOBAL, normalizeConfig } from './options.mjs'

const plugin = createPlugin({
  name: 'caption-map-macos',
  description: '【已弃用 · 空操作垫片】macOS 适配已并入 @capyclaw/caption-map 0.4.0（单一真源）；本包浏览器半为空操作，仅供旧 profile 平滑过渡，请改用主包',
  implements: [
    /* 设定经 bootGlobals 注入页面（每次 index 渲染重放，改 config 刷新页面生效）。 */
    clientPanel({
      bootGlobals: ({ config }) => ({
        [BOOT_GLOBAL]: normalizeConfig(config),
      }),
    }),
  ],
}, import.meta.url)

export function tolerateDuplicateMount(p, logger = console) {
  return function apply(ctx, config) {
    try {
      return p.apply(ctx, config)
    } catch (error) {
      if (error?.code === ERROR_CODES.E_DUP_PLUGIN) {
        logger?.warn?.('[caption-map-macos] 已有一份实例在运行，忽略本次重复挂载（bundle 被重复启用）')
        return () => {}
      }
      throw error
    }
  }
}

export const name = plugin.name
export const inject = plugin.inject
export const apply = tolerateDuplicateMount(plugin)
