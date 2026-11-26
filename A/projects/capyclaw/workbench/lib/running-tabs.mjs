/**
 * 运行中会话 ⇒ 顶栏标签（2026-11-25 用户新增规则：「正在运行的会话一定要出现在
 * 顶栏标签里面」）。宿主侧周期 reconciler，是 running 来源的唯一写入者。
 *
 * 与历史「第四来源 host / session-watch」事故的区别（见根 AGENTS.md 变更管制）：
 *  - 宿主-only：直接写 tabStore.admit(id,'running')，没有「客户端轮询队列」中转，
 *    客户端经 HTTP 提交 running 会被 host.mjs 拒绝；
 *  - 按【真实 running】判定（宿主 agents 服务的 AgentStatus === 'running'），不是
 *    「凡 live 就纳入」；冷会话（record.live===false）不可能 running，直接跳过；
 *  - 子代理（origin==='subagent'）嵌套展示，不占顶栏，排除；
 *  - 用户当前对话明确授权的新规则，不是 AI 擅自放宽白名单。
 *
 * 判活依据（2026-11-26 修正，重要）：宿主侧会话对象【没有 getSnapshot()】——
 * getSnapshot 是 renderer 的 Session 投影（dsh-api-session-controller/src/client/
 * sessions/session.ts:615），宿主里的 ctx.sessions.get(id) 只返回活 Session 本体。
 * 原实现用 sess.get(id).getSnapshot().running 判活 ⇒ 宿主恒 null ⇒ activity 恒空 ⇒
 * 规则三完全失效（用户 2026-11-26 报「活跃会话不进顶栏」的直接原因）。
 * 正确判据是 DSH 自己在三处用的同一句：
 *   ctx.agents.get(id)?.status === 'running'          // AgentStatus = 'idle'|'running'
 * （dsh-agent/src/archive-admission.ts:28、dsh-api-session-controller/src/list.ts:133、
 *   同包 state/controller.ts:142）。子代理判活同理走 agents.get(childId).status。
 *
 * 2026-11-25 用户再授权（规则三扩展）：父会话【本身空闲但有运行中子代理】也按
 * 运行中管理——把运行中子代理沿 parentSession 上卷到最近非子代理祖先，祖先自身
 * running 或上卷子代理数>0 ⇒ admit(祖先,'running')。子代理本身仍不占顶栏。
 * 同时产出只读 activity 投影 {id:{running,subagents:[childIds]}}（仅活跃条目），
 * 经 host.mjs state 端点附加下发，供客户端画「子代理数量徽标 / 关闭确认」，
 * 不构成第二份标签真源（标签集合仍只有 tabStore 一份）。
 *
 * 幂等：admit 已在集合内返回 changed:false（不 bump rev），故无需 handled 集合——
 * 每拍确保所有 running 非子代理会话都在顶栏即可。关闭运行中标签的 UI 流程会先
 * cancel 停止会话再 close，停止后不再 running ⇒ 不会被本 reconciler 重新纳入，
 * 与「标签只人为关」一致。
 *
 * 设计口径：纯函数、服务全部注入（可 fake）、不 import DSH 包。agents 可传对象
 * 或零参解析函数（懒解析，装配早于服务注册也不丢——2026-11-23 教训）。
 */

/** reconciler 周期。 */
export const RUNNING_RECONCILE_INTERVAL_MS = 5000

/** 上卷 parentSession 链的最大跳数（防环/防异常深链）。 */
const MAX_PARENT_HOPS = 32

/**
 * 把「运行中、非子代理」的会话纳入顶栏（admit 由调用方绑定到 running 来源）；
 * 父会话本身空闲但有运行中子代理（上卷）同样纳入。
 * 返回 { admitted, ready, activity, agentsReady, scanned }；
 * 依赖缺失/列表抛错 ⇒ ready=false（下一拍重试）。agentsReady=false 表示宿主 agents 服务
 * 没解析出来——此时判活恒 false，必须让它可见（2026-11-26 教训：静默失效一整天）。
 * activity 仅含活跃条目（自身 running 或 subagents 非空），供只读投影。
 * @param {{listSessions:Function, agents?:object|Function, admit:Function}} deps
 *   agents = 宿主 agents 服务（AgentRegistry：get(sessionId) ⇒ live Agent | undefined）；
 *   admit(id) 应返回 tabStore.admit 的结果（{ok,changed}）；只统计 changed 的纳入。
 */
export async function reconcileRunningTabs({ listSessions, agents, admit } = {}) {
  if (typeof listSessions !== 'function' || typeof admit !== 'function') {
    return { admitted: [], ready: false, activity: {}, agentsReady: false, scanned: 0 }
  }
  const reg = typeof agents === 'function' ? agents() : agents
  const agentsReady = !!(reg && typeof reg.get === 'function')
  let records
  try {
    records = await listSessions()
  } catch {
    return { admitted: [], ready: false, activity: {}, agentsReady, scanned: 0 }
  }
  const items = Array.isArray(records) ? records : []
  const byId = new Map()
  for (const record of items) {
    const header = record?.header ?? record
    const id = header?.id ?? header?.sessionId
    if (typeof id === 'string' && id) byId.set(id, { header, live: record?.live })
  }
  /** 宿主 agents 服务的判活：live Agent 的 status === 'running'（AgentStatus 只有 idle/running）。 */
  const isRunning = (id) => {
    if (!agentsReady) return false
    const agent = reg.get(id)
    return !!agent && agent.status === 'running'
  }

  // 第一遍：运行中子代理沿 parentSession 上卷到最近非子代理祖先。
  const childrenRunning = new Map()
  for (const [id, entry] of byId) {
    if (entry.live === false) continue            // 冷子代理不可能 running
    if (entry.header?.origin !== 'subagent') continue
    if (!isRunning(id)) continue                  // 只统计真实 running 的子代理
    let cur = entry.header?.parentSession
    const seen = new Set([id])
    let hops = 0
    while (typeof cur === 'string' && cur && !seen.has(cur) && hops < MAX_PARENT_HOPS) {
      seen.add(cur)
      hops += 1
      const anc = byId.get(cur)
      if (!anc) break
      if (anc.header?.origin !== 'subagent') {
        if (!childrenRunning.has(cur)) childrenRunning.set(cur, [])
        childrenRunning.get(cur).push(id)
        break
      }
      cur = anc.header?.parentSession
    }
  }

  // 第二遍：非子代理 live 会话，自身 running 或上卷子代理>0 ⇒ 纳入 + 记 activity。
  const admitted = []
  const activity = {}
  for (const record of items) {
    const header = record?.header ?? record
    const id = header?.id ?? header?.sessionId
    if (typeof id !== 'string' || !id) continue
    if (record?.live === false) continue          // 冷会话不可能 running
    if (header?.origin === 'subagent') continue   // 子代理不占顶栏
    const ownRunning = isRunning(id)
    const subagents = childrenRunning.get(id) || []
    if (!ownRunning && subagents.length === 0) continue
    activity[id] = { running: ownRunning, subagents }
    const out = admit(id)
    if (out && out.ok && out.changed) admitted.push(id)
  }
  return { admitted, ready: true, activity, agentsReady, scanned: items.length }
}

/**
 * 周期运行器：每 intervalMs 跑一次 reconcileRunningTabs，持续到 stop()。
 * 服务未就绪（ready=false）或抛错时静默重试。busy 防重入；timer.unref 不挡进程退出。
 * 额外暴露 getActivity()：最近一次成功拍的 activity 投影（只读元数据，非标签真源）；
 * getStatus()：最近一次的判活自检 {ready, agentsReady, scanned, active, at}，供 state 端点
 * 下发，让「reconciler 没看见任何 running 会话」这种静默失效在界面上看得见。
 */
export function createRunningReconcile({ listSessions, agents, admit, intervalMs = RUNNING_RECONCILE_INTERVAL_MS } = {}) {
  if (typeof listSessions !== 'function') throw new Error('createRunningReconcile 需要 listSessions 函数')
  if (typeof admit !== 'function') throw new Error('createRunningReconcile 需要 admit 函数')
  let timer = null
  let stopped = false
  let busy = false
  let activity = {}
  let status = { ready: false, agentsReady: false, scanned: 0, active: 0, at: 0 }

  async function tick() {
    if (stopped || busy) return null
    busy = true
    try {
      const out = await reconcileRunningTabs({ listSessions, agents, admit })
      if (out) {
        status = {
          ready: out.ready === true,
          agentsReady: out.agentsReady === true,
          scanned: out.scanned || 0,
          active: out.activity ? Object.keys(out.activity).length : 0,
          at: Date.now(),
        }
      }
      if (out && out.ready) activity = out.activity || {}
      return out
    } catch {
      return null
    } finally {
      busy = false
    }
  }

  function start() {
    if (timer || stopped) return
    void tick()
    timer = setInterval(tick, intervalMs)
    timer.unref?.()
  }

  function stop() {
    stopped = true
    if (timer) { clearInterval(timer); timer = null }
  }

  function getActivity() {
    return activity
  }

  function getStatus() {
    return { ...status }
  }

  return { start, stop, tick, getActivity, getStatus }
}
