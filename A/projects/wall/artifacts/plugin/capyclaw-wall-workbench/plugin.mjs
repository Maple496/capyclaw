/**
 * foundation ABI raw@1 wrapper：准入闸扩面后宿主必须走 ABI（见 bridge-build 注释）。
 * raw@1 逃生舱承载多面共生命周期（webServer 路由 + toolHost 工具 + 描述符/表面/portal，
 * 共享 workId/relay）；额外 inject 仅 raw@1 可声明。core/os.skills 是套件运行时前提。
 */
import { createPlugin, rawPlugin } from '@capyclaw/foundation/abi'
import { name as hostName, apply as applyHost } from './server/embedded-host.mjs'

export const { name, inject, apply } = createPlugin({
  name: hostName,
  inject: ['webServer'],
  implements: [rawPlugin(({ ctx, config }) => applyHost(ctx, config))],
}, import.meta.url)
