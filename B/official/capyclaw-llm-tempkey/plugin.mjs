/**
 * @capyclaw/llm-tempkey：foundation ABI 入口。
 *
 * - own-server 托管中转：宿主有网页端口时挂 `/plugins/llm-tempkey-relay` 前缀（不新起端口），
 *   没有时才退回独立 loopback origin；
 * - service-provider 暴露 llmTempkey.status/refresh；
 * - 轮换定时器在 own-server start/stop 钩子里。
 */
import { createPlugin, ownServer, serviceProvider } from '@capyclaw/foundation/abi'
import { createTempkeyRuntime, resolveTempkeyConfig } from './lib/runtime.mjs'

/** 挂在宿主网页端口上的前缀（与 foundation own-server 的默认值一致，显式写出来便于阅读）。 */
const MOUNT = '/plugins/llm-tempkey-relay'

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
      mount: MOUNT,
      /* 只有宿主没有网页端口（os.web 不可用）时才会用到这个端口。 */
      port: ({ config }) => resolveTempkeyConfig(config).relayPort,
      handler: (req, res, api) => ensure(api).handler(req, res, api),
      start: (api) => ensure(api).start(api),
      stop: (api) => ensure(api).stop(),
    }),
  ],
}, import.meta.url)

