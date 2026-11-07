/**
 * @capyclaw/plugin-sync：foundation ABI 入口。
 *
 * - service-provider 提供 pluginSync 服务；
 * - http-router 挂 /__plugin_sync__/{report,apply}；
 * - 开关走 os.plugins，不再直接 inject pluginManager/webServer。
 */
import { createPlugin, httpRouter, serviceProvider } from '@capyclaw/foundation/abi'
import { createPluginSyncRuntime } from './lib/runtime.mjs'

const runtimes = new WeakMap()
let fallbackRuntime

function ensure(api) {
  const key = api?.config && typeof api.config === 'object' ? api.config : null
  if (key) {
    let cached = runtimes.get(key)
    if (!cached) {
      cached = createPluginSyncRuntime(api)
      runtimes.set(key, cached)
    }
    return cached
  }
  fallbackRuntime ??= createPluginSyncRuntime(api)
  return fallbackRuntime
}

export const { name, inject, apply } = createPlugin({
  name: 'plugin-sync',
  requires: ['os.plugins@^1', 'os.net@^1'],
  implements: [
    serviceProvider({
      service: 'pluginSync',
      provide: (api) => ensure(api).service,
    }),
    httpRouter({
      mount: '/__plugin_sync__',
      routes(app, api) {
        ensure(api).mount(app)
      },
    }),
  ],
}, import.meta.url)
