/**
 * 会话端口：把 DSH 的会话/设置服务收敛成 capyclaw-suite 的稳定能力面。
 *
 * 依据 dsh-session-recon（0.2.2-rc.3）：
 *   ctx.sessionController.create({cwd|workspaceId, agentPreset}) → {sessionId}
 *   ctx.sessionController.prompt({requestId, sessionId, mode, content:[{type:'text',text}]}, signal) → {accepted}
 *   ctx.sessionQuery.listSessions() / readSession(id)
 *   ctx.settings.describe() / update(ns, patch, expectedRevision)
 *
 * 设计口径：
 *  - 纯函数端口，服务全部注入（可在测试里用 fake 替换），不 import 任何 DSH 包。
 *  - 优雅降级：宿主没有对应服务时返回明确的 unavailable 错误，而不是静默假成功。
 *  - GUI 无会话深链（recon 结论）：这里只负责「创建/驱动/查询」会话这一控制面；
 *    「呈现哪个会话」是 UI 层的事。经 createSession 新建的会话走 agent-pending 通道；
 *    不经此端口的新建会话（远程 LiveShare fork、定时任务等）由 session-watch 差分
 *    发现后走 host-pending 通道（规则④），两条通道都供客户端 keeper 纳入顶栏。
 *  - 工作区登记：DSH 只给传 workspaceId 的创建登记工作区成员，只传 cwd 不登记
 *    （会话落「未分组」）。createSession 成功后按 cwd 补登记进匹配的已存在工作区
 *    （workspace-attach，best-effort，不新建工作区）。
 */
import { randomUUID } from 'node:crypto'
import { attachSessionByCwd } from './workspace-attach.mjs'

function unavailable(service) {
  const err = new Error(`当前宿主没有 ${service} 服务，无法执行该会话操作`)
  err.code = 'SESSION_SERVICE_UNAVAILABLE'
  return err
}

/**
 * @param {{ sessionController?:object|Function, sessionQuery?:object|Function, sessions?:object|Function, settings?:object|Function, workspaceRegistry?:object|Function }} services
 *   每个服务既可传对象（测试 fake），也可传零参解析函数（宿主懒解析：用的时候现取，
 *   避免装配早于服务注册被一次性快照定格成缺席——2026-11-23 重启后 workspaceRegistry/
 *   sessionController 晚注册导致补登记/创建静默失效的教训）。
 */
export function createSessionPort(services = {}) {
  const resolve = (name) => {
    const v = services[name]
    return typeof v === 'function' ? v() : v
  }
  const controller = () => { const c = resolve('sessionController'); return c && typeof c.create === 'function' ? c : null }
  const query = () => { const q = resolve('sessionQuery'); return q && typeof q.listSessions === 'function' ? q : null }
  const settingsSvc = () => { const s = resolve('settings'); return s && typeof s.describe === 'function' ? s : null }
  const registry = () => { const w = resolve('workspaceRegistry'); return w && typeof w.list === 'function' ? w : null }

  /* 规则③（AI 派发标签）宿主侧待取队列：createSession 成功后记入 sessionId，
     由 host.mjs 固定端点 /capyclaw/session-tabs/agent-pending 供客户端 keeper 周期取走，
     以 'agent' 来源纳入顶栏。这是 AI 加标签的唯一合法通道（心跳不再自动纳入）。
     上限防「无客户端消费」时无界增长；去重防同一会话重复入队。 */
  const AGENT_TAB_QUEUE_CAP = 200
  const pendingAgentTabs = []

  /* 规则④（宿主新会话探测）宿主侧待取队列：session-watch 差分宿主会话列表，把
     「运行中（live）的非子代理会话」（远程 LiveShare fork、定时任务等不走 createSession
     的路径，含启动前就在跑的）记入这里，由 host.mjs 固定端点
     /capyclaw/session-tabs/host-pending 供客户端 keeper 周期取走、以 'host' 来源纳入顶栏。
     上限/去重口径与 AI 队列一致。 */
  const HOST_TAB_QUEUE_CAP = 200
  const pendingHostTabs = []

  return {
    get available() { return !!controller() },
    get services() {
      return { sessionController: !!controller(), sessionQuery: !!query(), settings: !!settingsSvc(), workspaceRegistry: !!registry() }
    },

    /** 创建一个子会话（完成 workspace/preset/agent 接线）。 */
    async createSession({ cwd, workspaceId, agentPreset } = {}) {
      const sessionController = controller()
      if (!sessionController) throw unavailable('sessionController')
      if (cwd && workspaceId) {
        const err = new Error('cwd 与 workspaceId 互斥，只能给一个')
        err.code = 'ARG_INVALID'
        throw err
      }
      const request = {}
      if (cwd) request.cwd = cwd
      if (workspaceId) request.workspaceId = workspaceId
      if (agentPreset) request.agentPreset = agentPreset
      const value = await sessionController.create(request)
      const sessionId = value.sessionId
      if (sessionId && pendingAgentTabs.indexOf(sessionId) < 0) {
        pendingAgentTabs.push(sessionId)
        if (pendingAgentTabs.length > AGENT_TAB_QUEUE_CAP) {
          pendingAgentTabs.splice(0, pendingAgentTabs.length - AGENT_TAB_QUEUE_CAP)
        }
      }
      // 工作区登记：只传 cwd 的创建 DSH 不登记成员 ⇒ 会话落「未分组」。这里按 cwd
      // 补登记进匹配的已存在工作区（best-effort：失败不影响创建结果；传 workspaceId
      // 时 DSH 已登记，不重复处理；无 cwd 时无法匹配，交给周期补登记）。
      const workspaceRegistry = registry()
      if (sessionId && cwd && !workspaceId && workspaceRegistry) {
        await attachSessionByCwd(workspaceRegistry, sessionId, cwd)
      }
      return { sessionId, agentPreset: value.agentPreset ?? agentPreset ?? null }
    },

    /** 取走并清空 AI 派发标签请求（规则③宿主→客户端通道的 drain 端）。返回 { ids }。 */
    drainAgentTabs() {
      return { ids: pendingAgentTabs.splice(0, pendingAgentTabs.length) }
    },

    /** 记入宿主探测到的新会话 id（session-watch 调用）。去重 + 上限防无界增长。 */
    noteHostTabs(ids) {
      if (!Array.isArray(ids)) return
      for (const id of ids) {
        if (typeof id === 'string' && id && pendingHostTabs.indexOf(id) < 0) pendingHostTabs.push(id)
      }
      if (pendingHostTabs.length > HOST_TAB_QUEUE_CAP) {
        pendingHostTabs.splice(0, pendingHostTabs.length - HOST_TAB_QUEUE_CAP)
      }
    },

    /** 取走并清空宿主新会话标签请求（规则④宿主→客户端通道的 drain 端）。返回 { ids }。 */
    drainHostTabs() {
      return { ids: pendingHostTabs.splice(0, pendingHostTabs.length) }
    },

    /** 向会话发一条用户消息，启动一轮（mode: queue|steer）。 */
    async prompt({ sessionId, text, mode = 'queue' } = {}) {
      if (!hasController) throw unavailable('sessionController')
      if (!sessionId) { const e = new Error('prompt 需要 sessionId'); e.code = 'ARG_INVALID'; throw e }
      const content = Array.isArray(text)
        ? text
        : [{ type: 'text', text: String(text ?? '') }]
      const value = await sessionController.prompt({
        requestId: randomUUID(),
        sessionId,
        mode,
        content,
      })
      return { accepted: value?.accepted !== false, sessionId }
    },

    /** 列出会话（最新在前）。优先 sessionQuery，退回活会话 sessions.list。 */
    async listSessions() {
      if (hasQuery) return await sessionQuery.listSessions()
      if (sessions && typeof sessions.list === 'function') return await sessions.list()
      throw unavailable('sessionQuery')
    },

    /** 读一个会话的转录/事件。 */
    async readSession(sessionId) {
      if (!sessionId) { const e = new Error('readSession 需要 sessionId'); e.code = 'ARG_INVALID'; throw e }
      if (sessionQuery && typeof sessionQuery.readSession === 'function') return await sessionQuery.readSession(sessionId)
      throw unavailable('sessionQuery.readSession')
    },

    /** 取消会话当前轮（best-effort；DSH 无显式 close，cancel 存在才调）。 */
    async cancel(sessionId) {
      if (!hasController) throw unavailable('sessionController')
      if (typeof sessionController.cancel === 'function') {
        try { await sessionController.cancel({ sessionId }) } catch { /* 空闲会话 cancel 可能报错，忽略 */ }
      }
      return { sessionId, cancelled: true }
    },

    /** 读设置快照。 */
    async describeSettings(options) {
      if (!hasSettings) throw unavailable('settings')
      return await settings.describe(options)
    },

    /** 稀疏合并更新设置（ns=profile 条目 id；revision 不符抛 SETTINGS_CONFLICT）。 */
    async updateSettings({ ns, patch, expectedRevision } = {}) {
      if (!hasSettings) throw unavailable('settings')
      if (!ns || typeof ns !== 'string') { const e = new Error('updateSettings 需要 ns'); e.code = 'ARG_INVALID'; throw e }
      return await settings.update(ns, patch ?? {}, expectedRevision)
    },
  }
}
