/**
 * dsh 宿主适配器：把 Cordis ctx 翻译成内核认识的 Host 接口。
 *
 * 这是整个 foundation 里**唯一**知道 dsh 服务名的地方。换一个 agent 运行时，
 * 只需要照着 Host 接口写一个新的适配器（lib/host/<runtime>.mjs），
 * 内核、ABI 与应用插件都不改。
 *
 * Host 接口（v1）：
 *   kind           宿主标识
 *   capabilities() 返回 { 'os.xxx': '1.0.0' }，用于 mount 前的能力校验
 *   log()          返回 { debug/info/warn/error } 或 undefined
 *   skills()       { registerProvider(factory) => dispose }
 *   tools()        { registerWithDsh(ctx, registry, { namespace }) => dispose }
 *   http()         { createApp({id}), createSharedHost({id}) }
 *   web()          { register({kind, path, handler}) => dispose, port } | undefined
 *   proc()         { start(serviceSpec) => Promise<{errors?}>, stop(id) }
 *   ui()           { createEditorHost({ id, dir, basePath, index }) }
 *   assets()       { put, get, ... } | undefined —— 资产字节仓（asset-service）
 *   works()        { backendFor, claimSessionMode, ... } | undefined —— 作品目录（work-store，
 *                  可选持久化层：缺席时内核 os.works 返回 null，应用自行降级内存态）
 *
 * `web()` 是宿主网页端口本身（dsh 即 ctx.webServer）。拿到它时，内核一律把 HTTP
 * 挂到该端口的路径前缀下，不再另起端口；拿不到才退回 os.net 的独立监听。
 */
import { getService } from '../ctx-service.mjs'
import { detectDshCapabilities } from './caps.mjs'

export const HOST_VERSION = '1.0.0'

export function createDshHost(ctx) {
  return {
    kind: 'dsh',
    version: HOST_VERSION,
    capabilities: () => detectDshCapabilities(ctx),
    log: () => getService(ctx, 'logger'),
    skills: () => getService(ctx, 'skills'),
    tools: () => {
      const toolHost = getService(ctx, 'toolHost')
      if (!toolHost?.registerWithDsh) return null
      return {
        // tool-host reads ctx.tools directly. Pass only the resolved native tool
        // service, not the foundation fiber's non-injected Cordis proxy.
        register: (registry, options) => toolHost.registerWithDsh({ tools: getService(ctx, 'tools') }, registry, options),
      }
    },
    http: () => getService(ctx, 'serviceHost'),
    web: () => getService(ctx, 'webServer'),
    proc: () => getService(ctx, 'serviceBroker'),
    ui: () => getService(ctx, 'editorHost'),
    plugins: () => getService(ctx, 'pluginManager'),
    assets: () => getService(ctx, 'assets'),
    works: () => getService(ctx, 'workStore'),
  }
}
