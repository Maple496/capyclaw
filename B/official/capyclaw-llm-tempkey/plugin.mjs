/**
 * @capyclaw/llm-tempkey：foundation ABI 入口。
 *
 * - own-server 托管独立 loopback 中转（service-host 负责监听/关闭）；
 * - service-provider 暴露 llmTempkey.status/refresh；
 * - 轮换定时器在 own-server start/stop 钩子里。
 */
import { createPlugin, ownServer, serviceProvider } from '@capyclaw/foundation/abi'
import { createTempkeyRuntime, resolveTempkeyConfig } from './lib/runtime.mjs'

const runtimes = new WeakMap()
let fallbackRuntime

function ensure(api) {
  const key = api?.config && typeof api.config === 'object' ? api.config : null
  if (key) {
    let cached = runtimes.get(key)
    if (!cached) {
      cached = createTempkeyRuntime(api)
      runtimes.set(key, cached)
    }
    return cached
  }
  fallbackRuntime ??= createTempkeyRuntime(api)
  return fallbackRuntime
}

export const { name, inject, apply } = createPlugin({
  name: 'llm-tempkey',
  requires: ['os.net@^1'],
  implements: [
    serviceProvider({
      service: 'llmTempkey',
      provide: (api) => ensure(api).service,
    }),
    ownServer({
      id: 'llm-tempkey-relay',
      port: ({ config }) => resolveTempkeyConfig(config).relayPort,
      handler: (req, res, api) => ensure(api).handler(req, res),
      start: (api) => ensure(api).start(),
      stop: (api) => ensure(api).stop(),
    }),
  ],
}, import.meta.url)
