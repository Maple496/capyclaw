/**
 * @capyclaw/conductor-workbench 宿主入口：foundation ABI raw@1 逃生舱。
 *
 * 编排器在一次 apply 里同时装配共享 webServer 路由面、toolHost 工具面（conductor_* 编排工具）、
 * 能力描述符/表面/portal，闸控执行与事件流共享同一计划状态；own-server@1/http-router@1 单 mount、
 * tool-provider@1 拆分装配表达不了这种单 apply 多面形态，故用 raw@1 声明 inject:['webServer']。
 * 已在 meta/foundation.allowlist.json raw 段登记（until P5）。skill 包已硬依赖 os.skills，
 * @capyclaw/core 本就是套件运行时前提，不引入新依赖。业务装配仍在 lib/host.mjs（可单测/standalone）。
 */
import { createPlugin, rawPlugin } from '@capyclaw/foundation/abi'
import { name as hostName, apply as applyHost } from './lib/host.mjs'

export const { name, inject, apply } = createPlugin({
  name: hostName,
  inject: ['webServer'],
  implements: [rawPlugin(({ ctx, config }) => applyHost(ctx, config))],
}, import.meta.url)