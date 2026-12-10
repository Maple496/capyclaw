/**
 * capyclaw-workbench 的 DSH 插件入口（标准接口版，2026-12-03 B2 迁移）。
 *
 * 形态：`own-server@1` 多前缀不存在——这里只要一个前缀 `/capyclaw/session-tabs`，
 * 但 own-server 的单挂载形态依赖 service-host 自建 origin；为了**只嵌宿主网页端口**，
 * 用 `mounts: [{ path, handler }]` 的前缀形态（与 gateway 相同的接线方式）。
 *
 * 状态来源：`os.sessions` 状态端口（listSessions / agentStatus / listWorkspaces / attachSession）。
 * 不再 `inject:['webServer']`，也不再直接摸 sessionController/settings/settings 等宿主服务；
 * 宿主服务名只出现在 foundation 的 dsh 适配器里。
 */
import { createPlugin, ownServer } from '@capyclaw/foundation/abi'
import { name as PLUGIN_NAME, BASE, createWorkbenchHost } from './lib/host.mjs'

const shared = { host: null }

/* own-server 在 start 里先注册前缀、再调 impl.start；这里惰性取，未启动时请求会得到明确 500。 */
function mounted() {
  if (!shared.host) throw new Error('capyclaw-workbench: 宿主装配尚未完成（own-server 未 start）')
  return shared.host
}

const plugin = createPlugin({
  name: PLUGIN_NAME,
  requires: ['os.web@^1.0.0', 'os.sessions@^1.0.0'],
  implements: [
    ownServer({
      id: 'capyclaw-workbench',
      mounts: [
        {
          path: BASE,
          handler: (req, res) => mounted().handle(req, res),
        },
      ],
      start({ config, log, os }) {
        shared.host = createWorkbenchHost({
          config: config ?? {},
          log: log ?? console,
          sessions: os?.sessions ?? null,
        })
      },
      stop() {
        shared.host?.dispose()
        shared.host = null
      },
    }),
  ],
}, import.meta.url)

export const { name, inject, apply, spec } = plugin
