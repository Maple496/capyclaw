/**
 * @capyclaw/capyclaw-workbench 宿主入口：foundation ABI raw@1 逃生舱。
 *
 * 剥壳后（2026-11-25 用户授权）本包只剩顶栏标签真源宿主：一次 apply 装配 tabStore/
 * sessionPort/两个 reconciler，并在共享 webServer 上注册 /capyclaw/session-tabs/* 四个
 * exact 路由；不再挂前缀、不注册工具/描述符/portal。raw@1 声明 inject:['webServer']。
 * 已在 meta/foundation.allowlist.json raw 段登记（until P5）。业务装配在 lib/host.mjs（可单测）。
 */
import { createPlugin, rawPlugin } from '@capyclaw/foundation/abi'
import { name as hostName, apply as applyHost } from './lib/host.mjs'

export const { name, inject, apply } = createPlugin({
  name: hostName,
  inject: ['webServer'],
  implements: [rawPlugin(({ ctx, config }) => applyHost(ctx, config))],
}, import.meta.url)