/**
 * works-suite 呈现面接线（可独立单测）：
 *   1. worksSurfaceDescriptor / registerWorksSurface —— 向 tool-host 登记一条
 *      「只带 surface、不带 tool」的能力描述符。portal-hud 的 listSurfaces 把它投影成
 *      展示墙工作台行（与 ppt/capyclaw 同等地位）。绝不 registerTool → 零 agent 工具接口。
 *   2. attachPrefixTolerantSurface —— 共享宿主只剥 foundation 公共前缀、不剥插件 mount
 *      （/offline-ddr0），attachSurface 的精确 app.get(path) 在共享宿主下匹配不到；
 *      这里包一层按 restOf(req,u)（splitMount 的 rest）匹配的 .get，剥不剥 mount 都正确。
 */
import { attachSurface } from '@capyclaw/suite-kit/surface'

export const WORKS_SURFACE_DESCRIPTOR_NAME = 'works.surface'

/** 只带 surface、无 tool 的描述符（GUI/编排元数据，非 agent 可调用接口）。 */
export function worksSurfaceDescriptor({ embedPath, title = 'Works 作品墙', since = '1.9.0' } = {}) {
  return {
    name: WORKS_SURFACE_DESCRIPTOR_NAME,
    capability: 'surface.view',
    suite: 'works',
    controlMode: 'browser',
    kind: 'read',
    since,
    description: '离线 ddr0 作品墙呈现面（仅 GUI 嵌入，无 agent 工具接口）。',
    consumes: [],
    produces: [],
    auth: null,
    risk: 'low',
    confirm: false,
    surface: { standalone: true, embeddable: true, embedPath, title },
  }
}

/** 登记上墙描述符；toolHost 不在场或失败时静默降级（不影响站点），返回是否成功。 */
export function registerWorksSurface(toolHost, { embedPath, log } = {}) {
  if (!toolHost?.registerCapabilityDescriptor) return false
  try {
    toolHost.registerCapabilityDescriptor(worksSurfaceDescriptor({ embedPath }), { baseUrl: '' })
    return true
  } catch (error) {
    log?.warn?.(`offline-ddr0: 上墙描述符注册失败（不影响站点）: ${error?.message || error}`)
    return false
  }
}

/** 摘掉上墙描述符（卸载即下墙）。兼容服务面 unregisterCapabilityDescriptor 与裸注册表 unregister。 */
export function unregisterWorksSurface(toolHost) {
  try {
    if (typeof toolHost?.unregisterCapabilityDescriptor === 'function') {
      return toolHost.unregisterCapabilityDescriptor(WORKS_SURFACE_DESCRIPTOR_NAME)
    }
    if (typeof toolHost?.unregister === 'function') {
      return toolHost.unregister(WORKS_SURFACE_DESCRIPTOR_NAME)
    }
  } catch { /* ignore */ }
  return false
}

/**
 * 前缀容忍的呈现面握手：restOf(req,u) 返回挂载点内路径（splitMount 的 rest）。
 * 仅 GET/HEAD 且 rest 精确等于 pathname 时短路，先于业务大路由注册。
 */
export function attachPrefixTolerantSurface(app, { suite, embedPath, restOf }) {
  const surfaceApp = {
    get(pathname, handler) {
      return app.use((req, res, u) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return false
        if (restOf(req, u) !== pathname) return false
        handler(req, res, u)
        return true
      })
    },
  }
  return attachSurface(surfaceApp, { suite, embedPath })
}
