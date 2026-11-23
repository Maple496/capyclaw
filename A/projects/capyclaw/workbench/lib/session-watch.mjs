/**
 * 宿主会话探测（规则④）：周期差分宿主会话列表，把「运行中（live）的非子代理会话」入队。
 *
 * 背景（2026-11-23）：远程 LiveShare viewer fork、定时任务等路径创建的会话不经工作台
 * createSession，进不了 agent-pending 队列，顶栏 keeper 的来源白名单也不认识它们——
 * 于是这些会话在宿主后台真实运行，却不出现在顶栏标签里（用户报告的会话管理漏洞）。
 * 这里周期差分 sessionQuery.listSessions()（宿主权威会话语料，含未激活的持久会话），
 * 把运行中的会话喂给 session-port 的 host 队列，客户端 keeper 经固定端点
 * /capyclaw/session-tabs/host-pending 取走、以 'host' 来源纳入顶栏（enroll 会 retain，
 * 连带把会话 materialize 进宿主客户端目录，会话记录可见性一并解决）。
 *
 * 设计口径（用户规则：所有会话不管前台后台都遵循同一套管理规则）：
 *  - 纯函数，listSessions/enqueue 全部注入（测试可 fake），不 import 任何 DSH 包。
 *  - 纳入判据 = record.live !== false（运行中/已激活），不看创建时间：启动前就在跑的
 *    远程会话首拍即纳入；冷会话（live:false）不纳入，日后被远程唤醒变 live 时再纳入。
 *    （第一版「首拍只 seed」会漏掉重启前已存在的运行中远程会话，2026-11-23 已废弃。）
 *  - 子代理（header.origin==='subagent'，DSH 官方分类器；parentSession 存在本身不能
 *    分类子代理）不占顶栏标签（它们嵌套展示在父会话里）。
 *  - enrolled 记录已入队 id，每拍修剪到当前语料 id，内存有界。用户关掉的标签只要会话
 *    还在语料里就一直留在 enrolled，不会被重新入队——尊重「关闭只由用户、不自动加回」。
 *  - busy 防重入；查询失败容错，下一拍再试，绝不崩宿主。
 */

export const HOST_WATCH_INTERVAL_MS = 5000

/**
 * @param {{ listSessions: () => Promise<Array<object>>, enqueue: (ids: string[]) => void, intervalMs?: number }} opts
 *   listSessions 返回宿主会话记录（SessionRecord[]：{header:{id,origin,...},live,persisted}；
 *   兼容无 header 包装、直接带 id/sessionId 的活会话列表——无 live 字段视为 live）。
 */
export function createSessionWatch({ listSessions, enqueue, intervalMs = HOST_WATCH_INTERVAL_MS } = {}) {
  if (typeof listSessions !== 'function') throw new Error('createSessionWatch 需要 listSessions 函数')
  if (typeof enqueue !== 'function') throw new Error('createSessionWatch 需要 enqueue 函数')
  const enrolled = new Set()
  let busy = false
  let stopped = false
  let timer = null

  async function tick() {
    if (stopped || busy) return
    busy = true
    try {
      const records = await listSessions()
      const items = Array.isArray(records) ? records : []
      const current = new Set()
      const fresh = []
      for (const record of items) {
        const header = record && record.header ? record.header : record
        const id = header && (header.id ?? header.sessionId)
        if (typeof id !== 'string' || !id) continue
        current.add(id)
        /* 子代理不占顶栏标签（嵌套展示在父会话里）。 */
        if (header.origin === 'subagent') continue
        /* 只纳入运行中/已激活的会话；冷持久会话等它变 live 再说。
           无 live 字段的兼容形态（活会话列表）视为 live。 */
        if (record && record.live === false) continue
        if (enrolled.has(id)) continue
        enrolled.add(id)
        fresh.push(id)
      }
      /* enrolled 修剪到当前语料：内存有界；仍在语料里的 id 保留，
         用户关掉的标签不会被自动加回。 */
      for (const id of enrolled) { if (!current.has(id)) enrolled.delete(id) }
      if (fresh.length) enqueue(fresh)
    } catch { /* 宿主查询失败：下一拍再试 */ }
    finally { busy = false }
  }

  function start() {
    if (timer || stopped) return
    void tick()
    timer = setInterval(() => { void tick() }, intervalMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  function stop() {
    stopped = true
    if (timer) { clearInterval(timer); timer = null }
  }

  return { start, stop, tick }
}