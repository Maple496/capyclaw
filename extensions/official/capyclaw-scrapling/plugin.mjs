/**
 * @capyclaw/scrapling：foundation ABI 入口。
 *
 * - service-provider 提供 scrapling 服务（fetch/parse/crawler）；
 * - client-panel 注入 __DSH_SCRAPLING__ 开机全局；
 * - runtime-driver 通过 broker 拉起工作台子进程（workbench=false 时跳过）。
 */
import { createPlugin, clientPanel, runtimeDriver, serviceProvider } from '@capyclaw/foundation/abi'
import {
  createScraplingRuntime, scraplingEnabled, scraplingWorkbenchEnabled, resolveScraplingConfig,
} from './lib/runtime.mjs'

const runtimes = new WeakMap()
let fallbackRuntime

function ensure(api) {
  const key = api?.config && typeof api.config === 'object' ? api.config : null
  if (key) {
    let cached = runtimes.get(key)
    if (!cached) {
      cached = createScraplingRuntime(api)
      runtimes.set(key, cached)
    }
    return cached
  }
  fallbackRuntime ??= createScraplingRuntime(api)
  return fallbackRuntime
}

export const { name, inject, apply } = createPlugin({
  name: 'scrapling',
  requires: ['os.proc@^1'],
  implements: [
    serviceProvider({
      service: 'scrapling',
      when: ({ config }) => scraplingEnabled(config),
      provide: (api) => ensure(api).service,
    }),
    clientPanel({
      bootGlobals: (api) => ensure(api).globals,
    }),
    runtimeDriver({
      id: 'scrapling-workbench',
      entry: './server/server.mjs',
      port: ({ config }) => resolveScraplingConfig(config).servicePort,
      health: { path: '/healthz' },
      when: ({ config }) => scraplingWorkbenchEnabled(config),
      env: ({ config }) => {
        const cfg = config || {}
        return {
          DSH_SCRAPLING_TIMEOUT_MS: String(cfg.timeoutMs ?? 20000),
          ...(cfg.userAgent ? { DSH_SCRAPLING_USER_AGENT: String(cfg.userAgent) } : {}),
        }
      },
    }),
  ],
}, import.meta.url)
