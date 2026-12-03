/**
 * @capyclaw/portal-hud —— 主区舞台（浏览器半的宿主壳）。
 *
 * 2026-12-03 一包四职拆分：宿主半（登记表/台账读取、GET /__portal_hud__/state、
 * 内置展示墙 /__portal_hud__/wall/、POST /__portal_hud__/claim）迁到
 * @capyclaw/portal-hud-host，由本包 cordis.patch.yml 插入同一份模块图。
 * 本文件只剩「让浏览器 bundle 可挂载/卸载」这一件事：页面逻辑全在
 * client/client.js，通过 dsh.client 装载。
 */
import { createPlugin, clientPanel } from '@capyclaw/foundation/abi'

const plugin = createPlugin({
  name: 'portal-hud',
  description: '主区舞台（浏览器半）：按会话内容摆工作台/内置展示墙、通用链接拦截。宿主半在 @capyclaw/portal-hud-host。',
  implements: [
    /* 无配置项：舞台的全部状态来自宿主半的 /__portal_hud__/state。 */
    clientPanel({
      bootGlobals: () => ({}),
    }),
  ],
}, import.meta.url)

export const name = plugin.name
export const inject = plugin.inject
export const apply = plugin.apply
export const spec = plugin.spec
