/**
 * 内存宿主：Host 接口的参考实现，不依赖任何 agent 运行时。
 *
 * 用途有两个：
 *   1. 一致性测试的基线——应用插件在这里跑通，说明它没有偷偷依赖 dsh；
 *   2. 新宿主（别的 agent 系统）的模板——照这个接口实现即可，应用插件零改动。
 *
 * 它不承担真实网络/进程语义，只保证 Host 契约的形状与生命周期。
 */
import { BASE_CAPABILITIES } from './caps.mjs'

const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} }

export function createMemoryHost(options = {}) {
  const state = {
    providers: [],
    tools: [],
    apps: [],
    mounts: new Map(),
    services: new Map(),
    assets: new Map(),
    bundles: [],
    plugins: [],
  }
  const log = options.log ?? NOOP_LOG

  function http() {
    return {
      createApp({ id, title } = {}) {
        const routes = []
        const app = {
          id,
          title: title || id,
          routes,
          use(handler) {
            routes.push(handler)
            return () => {
              const index = routes.indexOf(handler)
              if (index >= 0) routes.splice(index, 1)
            }
          },
          async dispatch() {},
        }
        state.apps.push(app)
        return app
      },
      createSharedHost({ id } = {}) {
        return {
          id,
          mount(prefix, child) {
            if (state.mounts.has(prefix)) throw new Error(`前缀已挂载: ${prefix}`)
            state.mounts.set(prefix, child.id)
            return () => state.mounts.delete(prefix)
          },
          listen: () => Promise.resolve({ port: 0, url: `memory://${id || 'shared'}` }),
          close: async () => {},
          children: () => [...state.mounts.keys()],
        }
      },
    }
  }

  return {
    kind: 'memory',
    version: '1.0.0',
    state,
    capabilities: () => ({
      ...BASE_CAPABILITIES,
      'os.skills': '1.0.0',
      'os.net': '1.0.0',
      'os.tools': '1.0.0',
      'os.proc': '1.0.0',
      'os.ui': '1.0.0',
      'os.plugins': '1.0.0',
      'os.assets': '1.0.0',
    }),
    log: () => log,
    skills: () => ({
      registerProvider(factory) {
        const provider = factory()
        state.providers.push(provider)
        return () => {
          const index = state.providers.indexOf(provider)
          if (index >= 0) state.providers.splice(index, 1)
        }
      },
    }),
    tools: () => ({
      register(registry, options2 = {}) {
        const entry = { registry, namespace: options2.namespace || '' }
        state.tools.push(entry)
        return () => {
          const index = state.tools.indexOf(entry)
          if (index >= 0) state.tools.splice(index, 1)
        }
      },
    }),
    http,
    proc: () => ({
      async start(serviceSpec) {
        state.services.set(serviceSpec.id, serviceSpec)
        return { services: [{ id: serviceSpec.id }], errors: [] }
      },
      stop(id) {
        state.services.delete(id)
      },
    }),
    ui: () => ({
      createEditorHost({ id, dir, basePath, index }) {
        return {
          id,
          dir,
          basePath,
          index,
          routes: () => [async () => false],
          status: () => ({ connected: false, lease: null }),
        }
      },
    }),
    plugins: () => ({
      async listBundles() { return [...state.bundles] },
      async listPlugins() { return [...state.plugins] },
      async setBundleEnabled(name, enabled) {
        state.bundles.push({ name, enabled, application: 'applied', changed: true })
        return { application: 'applied', changed: true }
      },
      async setPluginEnabled(entryId, enabled) {
        state.plugins.push({ entryId, enabled, application: 'applied', changed: true })
        return { application: 'applied', changed: true }
      },
    }),
    assets: () => ({
      async put(value, contentType = 'application/octet-stream') {
        const id = `asset-${state.assets.size + 1}`
        const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value))
        state.assets.set(id, { data: buffer, contentType })
        return { id, url: `/assets/${id}`, size: buffer.length, contentType }
      },
      get(id) { return state.assets.get(id) },
    }),
  }
}
