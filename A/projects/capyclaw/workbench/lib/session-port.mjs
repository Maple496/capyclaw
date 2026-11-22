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
 *    「呈现哪个会话」是 UI 层的事，新建会话会经事件自动出现在 GUI 列表。
 */
import { randomUUID } from 'node:crypto'

function unavailable(service) {
  const err = new Error(`当前宿主没有 ${service} 服务，无法执行该会话操作`)
  err.code = 'SESSION_SERVICE_UNAVAILABLE'
  return err
}

/**
 * @param {{ sessionController?:object, sessionQuery?:object, sessions?:object, settings?:object }} services
 */
export function createSessionPort({ sessionController, sessionQuery, sessions, settings } = {}) {
  const hasController = !!sessionController && typeof sessionController.create === 'function'
  const hasQuery = !!sessionQuery && typeof sessionQuery.listSessions === 'function'
  const hasSettings = !!settings && typeof settings.describe === 'function'

  return {
    available: hasController,
    services: { sessionController: hasController, sessionQuery: hasQuery, settings: hasSettings },

    /** 创建一个子会话（完成 workspace/preset/agent 接线）。 */
    async createSession({ cwd, workspaceId, agentPreset } = {}) {
      if (!hasController) throw unavailable('sessionController')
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
      return { sessionId: value.sessionId, agentPreset: value.agentPreset ?? agentPreset ?? null }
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
