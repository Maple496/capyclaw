/**
 * @capyclaw/capyclaw-file-center 宿主入口：foundation ABI raw@1 逃生舱。
 *
 * 一次 apply 装配：共享根目录存储（blobs + files 索引）、/capyclaw/files/* HTTP 面、
 * file_* 工具面，并向其它插件 provide `files` 服务——三者共享同一个 store 实例。
 * raw@1 声明 inject:['webServer']；已在 meta/foundation.allowlist.json raw 段登记（until P5）。
 * 业务装配在 lib/host.mjs（可单测）。
 */
import { createPlugin, rawPlugin } from '@capyclaw/foundation/abi'
import { name as hostName, apply as applyHost } from './lib/host.mjs'

export const { name, inject, apply } = createPlugin({
  name: hostName,
  inject: ['webServer'],
  implements: [rawPlugin(({ ctx, config }) => applyHost(ctx, config))],
}, import.meta.url)