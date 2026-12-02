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
 *    「呈现哪个会话」是 UI 层的事。经 createSession 新建的会话由宿主直接
 *    tabStore.admit(id,'agent') 纳入顶栏（真源在宿主，无客户端中转）。
 *    （2026-11-24：曾短暂加入的 session-watch/host-pending「规则④」已移除——它把每个
 *    运行中的后台/定时/远程会话都自动加成标签，违背「只经用户/AI 特定接口加标签」的规则。）
 *    （2026-11-25 用户新规则：正在运行的会话必进顶栏，由宿主 running-tabs.mjs reconciler
 *    按宿主 agents 服务的 AgentStatus 判活（ctx.agents.get(id)?.status === 'running'）直写
 *    tabStore.admit(id,'running')，宿主-only、无客户端通道——与上面被移除的「凡 live 就纳入」
 *    的 session-watch 本质不同，见根 AGENTS.md 规则三。）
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

  /* 规则③（AI 派发标签）：createSession 成功后直接调用真源的 admit(id,'agent')。
     真源在宿主（tab-store），所以不再需要「待取队列 + 客户端轮询 drain」这一层中转——
     那层中转是客户端持有集合时代的产物，2026-11-25 收敛真源后删除。 */
  const admitTab = () => { const f = resolve('admitTab'); return typeof f === 'function' ? f : null }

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
      if (sessionId) {
        const admit = admitTab()
        if (admit) { try { admit(sessionId, 'agent') } catch { /* 真源不可用：创建结果不受影响 */ } }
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



    /** 向会话发一条用户消息，启动一轮（mode: queue|steer）。 */
    async prompt({ sessionId, text, mode = 'queue' } = {}) {
      const sessionController = controller()
      if (!sessionController) throw unavailable('sessionController')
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
      const sessionQuery = query()
      if (sessionQuery) return await sessionQuery.listSessions()
      const sessions = resolve('sessions')
      if (sessions && typeof sessions.list === 'function') return await sessions.list()
      throw unavailable('sessionQuery')
    },

    /** 读一个会话的转录/事件。 */
    async readSession(sessionId) {
      if (!sessionId) { const e = new Error('readSession 需要 sessionId'); e.code = 'ARG_INVALID'; throw e }
      const sessionQuery = resolve('sessionQuery')
      if (sessionQuery && typeof sessionQuery.readSession === 'function') return await sessionQuery.readSession(sessionId)
      throw unavailable('sessionQuery.readSession')
    },

    /** 取消会话当前轮（best-effort；DSH 无显式 close，cancel 存在才调）。 */
    async cancel(sessionId) {
      const sessionController = controller()
      if (!sessionController) throw unavailable('sessionController')
      if (typeof sessionController.cancel === 'function') {
        try { await sessionController.cancel({ sessionId }) } catch { /* 空闲会话 cancel 可能报错，忽略 */ }
      }
      return { sessionId, cancelled: true }
    },

    /** 读设置快照。 */
    async describeSettings(options) {
      const settings = settingsSvc()
      if (!settings) throw unavailable('settings')
      return await settings.describe(options)
    },

    /** 稀疏合并更新设置（ns=profile 条目 id；revision 不符抛 SETTINGS_CONFLICT）。 */
    async updateSettings({ ns, patch, expectedRevision } = {}) {
      const settings = settingsSvc()
      if (!settings) throw unavailable('settings')
      if (!ns || typeof ns !== 'string') { const e = new Error('updateSettings 需要 ns'); e.code = 'ARG_INVALID'; throw e }
      return await settings.update(ns, patch ?? {}, expectedRevision)
    },
  }
}
