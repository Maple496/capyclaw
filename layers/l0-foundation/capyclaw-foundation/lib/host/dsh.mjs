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
 *
 * `web()` 是宿主网页端口本身（dsh 即 ctx.webServer）。拿到它时，内核一律把 HTTP
 * 挂到该端口的路径前缀下，不再另起端口；拿不到才退回 os.net 的独立监听。
 */
import { getService } from '../ctx-service.mjs'
import { detectDshCapabilities } from './caps.mjs'

export const HOST_VERSION = '1.0.0'

export function createDshHost(ctx) {
  /* os.sessions 的原始列表短缓存：工作区/运行态 reconciler 与标题查询在同一拍内共用
     一次 listSessions（DSH 全量列表会克隆全部会话头，1500+ 会话时重复扫很贵）。
     列表 1.5s、标题 15s：标题只读会话头找名字，跟随 reconciler 每 5s 的刷新即可。 */
  let listCache = null
  const listSource = () => {
    const query = getService(ctx, 'sessionQuery')
    if (query && typeof query.listSessions === 'function') return query
    const sessions = getService(ctx, 'sessions')
    if (sessions && typeof sessions.list === 'function') return sessions
    return null
  }
  const readRecords = (maxAgeMs) => {
    const now = Date.now()
    if (listCache && listCache.records && now - listCache.at < maxAgeMs) return Promise.resolve(listCache.records)
    if (listCache && listCache.inflight) return listCache.inflight
    const source = listSource()
    if (!source) {
      const error = new Error('当前宿主没有 sessionQuery/sessions 服务，无法列出会话')
      error.code = 'SESSION_SERVICE_UNAVAILABLE'
      return Promise.reject(error)
    }
    const previous = listCache
    const job = Promise.resolve()
      .then(() => (typeof source.listSessions === 'function' ? source.listSessions() : source.list()))
      .then((records) => {
        const items = Array.isArray(records) ? records : []
        listCache = { records: items, at: Date.now(), inflight: null }
        return items
      }, (error) => {
        if (listCache && listCache.inflight === job) listCache = null
        throw error
      })
    listCache = {
      records: previous ? previous.records : null,
      at: previous ? previous.at : 0,
      inflight: job,
    }
    return job
  }
  const agentOf = (id) => {
    const agents = getService(ctx, 'agents')
    if (!agents || typeof agents.get !== 'function' || typeof id !== 'string' || !id) return undefined
    try {
      const agent = agents.get(id)
      return agent && typeof agent.status === 'string' ? agent.status : undefined
    } catch { return undefined }
  }
  const workspaces = () => {
    const registry = getService(ctx, 'workspaceRegistry')
    if (!registry || typeof registry.list !== 'function') return null
    try {
      const list = registry.list()
      return Array.isArray(list) ? list : []
    } catch { return null }
  }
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
    /* 会话/工作区状态端口（os.sessions）：顶栏标签真源这类宿主形态插件需要读「哪些会话在跑、
     * 归属哪个工作区」，并补登记工作区成员。三个宿主服务（sessionQuery/sessions/agents/
     * workspaceRegistry）都可缺省：缺哪个方法就按声明的降级语义处理，不把 DSH 的
     * sessionController/settings/record 结构泄漏给应用插件（归一化在这里完成）。 */
    sessions: () => {
      return {
        async listSessions() {
          const items = await readRecords(1500)
          const normalized = []
          for (const record of items) {
            const header = record?.header ?? record
            const id = header?.id ?? header?.sessionId
            if (typeof id !== 'string' || !id) continue
            normalized.push({
              id,
              live: record?.live !== false,
              origin: header?.origin,
              cwd: header?.cwd,
              parentSession: header?.parentSession,
            })
          }
          return normalized
        },
        /** 只按点名的 id 读已有标题投影（活会话 sessionTitle.get / 冷会话投影缓存）。 */
        async sessionTitles(ids) {
          const wanted = new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [])
          const projections = getService(ctx, 'sessionProjections')
          if (!wanted.size || !projections || typeof projections.getProjectionsFromCache !== 'function') return {}
          let records
          try {
            records = await readRecords(15000)
          } catch { return {} }
          const out = {}
          const liveSessions = getService(ctx, 'sessions')
          const titleService = getService(ctx, 'sessionTitle')
          for (const record of Array.isArray(records) ? records : []) {
            const header = record?.header ?? record
            const id = header?.id ?? header?.sessionId
            if (!wanted.has(id)) continue
            wanted.delete(id)
            try {
              let title
              const live = liveSessions && typeof liveSessions.get === 'function' ? liveSessions.get(id) : undefined
              if (live && titleService && typeof titleService.get === 'function') {
                const snap = titleService.get(live)
                if (snap && typeof snap.title === 'string') title = snap.title
              }
              if (!title) {
                const block = projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })
                title = block && block.values ? block.values.title : undefined
              }
              if (typeof title === 'string' && title) out[id] = title
            } catch { /* 单条缓存损坏不影响其他标签 */ }
            if (!wanted.size) break
          }
          return out
        },
        agentStatus: (id) => agentOf(id),
        listWorkspaces() {
          const list = workspaces()
          if (!list) return []
          return list.map((workspace) => ({
            path: typeof workspace?.path === 'string' ? workspace.path : '',
            sessionIds: Array.isArray(workspace?.sessionIds) ? [...workspace.sessionIds] : [],
          }))
        },
        async attachSession(workspacePath, sessionId) {
          if (typeof workspacePath !== 'string' || !workspacePath) return false
          if (typeof sessionId !== 'string' || !sessionId) return false
          const list = workspaces()
          if (!list) return false
          const workspace = list.find((item) => item && item.path === workspacePath)
          if (!workspace || typeof workspace.attachSession !== 'function') return false
          try {
            await workspace.attachSession(sessionId)
            return true
          } catch { return false }
        },
      }
    },
    assets: () => getService(ctx, 'assets'),
    // 共享文件通道（file-center）：跨插件交接产物的唯一总线，一律以 @file/<id> 引用。
    // 缺席返回 null（消费者降级为只接受本机路径，不得自建目录标准）。
    files: () => getService(ctx, 'fileCenter'),
    // profile 目录（只读）：profileContext.dir 可能是字段或 getter，这里统一包成 dir()。
    // 缺席返回 null（能力不宣告）；只交出目录字符串，不转发 profileContext 的其余字段。
    profile: () => {
      const service = getService(ctx, 'profileContext')
      if (!service) return null
      return {
        dir: () => {
          try { return String(service.dir || '') } catch { return '' }
        },
      }
    },
    // 已挂载工作台描述符（只读投影）：toolHost.listSurfaces() 的原样转发，不写第二份台账。
    // 缺席或没有该读口时返回 null（能力不宣告），消费者继续走 manifest/台账兜底。
    surfaces: () => {
      const toolHost = getService(ctx, 'toolHost')
      if (!toolHost || typeof toolHost.listSurfaces !== 'function') return null
      return {
        list: () => {
          const rows = toolHost.listSurfaces()
          return Array.isArray(rows) ? rows : []
        },
      }
    },
    // 工作台「面」装配端口所需的服务集合（ctx.os.workbench 用）。缺席项为 undefined，
    // 端口侧的 resolve 会把它当成「宿主没有这个面」优雅降级。
    workbench: () => ({
      toolHost: getService(ctx, 'toolHost'),
      webServer: getService(ctx, 'webServer'),
      tools: getService(ctx, 'tools'),
      systemPrompt: getService(ctx, 'systemPrompt'),
      /* 工作台业务启动可能用到的可选服务（缺省由业务侧降级）：
       * 编辑器宿主（文档系）、作品库 scoped client、旧会话底座 workStore。 */
      editorHost: getService(ctx, 'editorHost'),
      workspace: getService(ctx, 'workspace'),
      workStore: getService(ctx, 'workStore'),
    }),
  }
}
