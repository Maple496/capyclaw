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

/* 内存宿主也要有界：app 不 dispose、asset 只 put 不 delete 的用法会让数组/Map
 * 无限增长。app 提供 dispose() 摘除自己；assets 提供 delete() 与上限 LRU 淘汰。 */
const DEFAULT_MAX_ASSETS = 1024

export function createMemoryHost(options = {}) {
  const state = {
    providers: [],
    tools: [],
    apps: [],
    mounts: new Map(),
    web: [],
    services: new Map(),
    assets: new Map(),
    bundles: [],
    plugins: [],
    /* profile 目录与已挂载工作台描述符：只读，供 os.profile / os.surfaces 的参考实现。
     * 测试可直接改 state，或建宿主时传 profileDir / surfaces。 */
    profileDir: String(options.profileDir || ''),
    surfaces: Array.isArray(options.surfaces) ? [...options.surfaces] : [],
  }
  const log = options.log ?? NOOP_LOG
  const maxAssets = Number(options.maxAssets) > 0 ? Number(options.maxAssets) : DEFAULT_MAX_ASSETS
  /* 单调序号：不能用 size+1 拼 id——淘汰后 size 回落，同毫秒内会撞掉已有资产。 */
  let assetSeq = 0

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
          dispose() {
            const index = state.apps.indexOf(app)
            if (index >= 0) state.apps.splice(index, 1)
            routes.length = 0
          },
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

  /** 参考宿主的「网页端口」：内存里只记录注册，证明内核走了同源前缀而非新端口。 */
  function web() {
    return {
      port: 0,
      register({ kind, path, handler } = {}) {
        const entry = { kind, path, handler }
        state.web.push(entry)
        return () => {
          const index = state.web.indexOf(entry)
          if (index >= 0) state.web.splice(index, 1)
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
      'os.web': '1.0.0',
      'os.tools': '1.0.0',
      'os.proc': '1.0.0',
      'os.ui': '1.0.0',
      'os.plugins': '1.0.0',
      'os.assets': '1.0.0',
      'os.profile': '1.0.0',
      'os.surfaces': '1.0.0',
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
    web,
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
        const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value))
        /* Map 保持插入序：超限淘汰最旧（LRU 近似），get 命中会刷新到队尾。 */
        while (state.assets.size >= maxAssets) {
          const oldest = state.assets.keys().next().value
          state.assets.delete(oldest)
        }
        const id = `asset-${++assetSeq}`
        state.assets.set(id, { data: buffer, contentType })
        return { id, url: `/assets/${id}`, size: buffer.length, contentType }
      },
      get(id) {
        const entry = state.assets.get(id)
        if (entry) { state.assets.delete(id); state.assets.set(id, entry) }
        return entry
      },
      delete(id) { return state.assets.delete(id) },
      gc() {
        const removed = state.assets.size
        state.assets.clear()
        return { removed }
      },
    }),
    profile: () => ({
      dir: () => state.profileDir,
    }),
    surfaces: () => ({
      /* 只读投影：返回浅拷贝，调用方改数组/对象不污染宿主状态。 */
      list: () => state.surfaces.map((row) => (row && typeof row === 'object' ? { ...row } : row)),
    }),
  }
}
