/**
 * @capyclaw/canvas-workbench：foundation ABI 入口。
 *
 * 生产套件仍由 services.json 经 broker 拉起 relay；本入口供“作为普通插件插入”的
 * 场景使用，统一走 runtime-driver。
 */
import { createPlugin, runtimeDriver } from '@capyclaw/foundation/abi'

export const { name, inject, apply } = createPlugin({
  name: 'canvas-workbench',
  requires: ['os.proc@^1'],
  implements: [runtimeDriver({
    id: 'canvas-workbench',
    entry: './server/relay.mjs',
    port: ({ config }) => Number(config?.port) || 39313,
    health: { path: '/healthz' },
    env: ({ config }) => ({
      CANVAS_BRIDGE_HOME: config?.hostDir || process.env.CANVAS_BRIDGE_HOME || '',
    }),
  })],
}, import.meta.url)
