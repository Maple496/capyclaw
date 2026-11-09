/**
 * @capyclaw/launch-engine：foundation ABI 入口。
 *
 * - service-provider 提供 launchEngine 服务；
 * - http-router 挂 /__launch_engine__/{capabilities,status,resolve,activate,deactivate}；
 * - 开关走 os.plugins，服务进程走 os.proc，不再直接 inject pluginManager/webServer。
 */
import { createPlugin, httpRouter, serviceProvider } from '@capyclaw/foundation/abi'
import { createLaunchEngineRuntime } from './lib/runtime.mjs'

const runtimes = new WeakMap()
let fallbackRuntime

function ensure(api) {
  const key = api?.config && typeof api.config === 'object' ? api.config : null
  if (key) {
    let cached = runtimes.get(key)
    if (!cached) {
      cached = createLaunchEngineRuntime(api)
      runtimes.set(key, cached)
    }
    return cached
  }
  fallbackRuntime ??= createLaunchEngineRuntime(api)
  return fallbackRuntime
}

export const { name, inject, apply } = createPlugin({
  name: 'launch-engine',
  requires: ['os.plugins@^1', 'os.net@^1'],
  implements: [
    serviceProvider({
      service: 'launchEngine',
      provide: (api) => ensure(api).service,
    }),
    httpRouter({
      mount: '/__launch_engine__',
      routes(app, api) {
        ensure(api).mount(app)
      },
    }),
  ],
}, import.meta.url)
