/**
 * 工作区登记：让「只传 cwd」创建的会话归属到对应的已存在工作区。
 *
 * 背景（2026-11-23）：DSH 的 session.create 只有传 workspaceId 才登记工作区成员
 * （dsh-api-session-controller commands.create）；只传 cwd 创建不登记 ⇒ 会话落进
 * 「未分组」桶，不出现在对应目录的工作区清单里。远程客户端（工作台 GUI）新建恰恰
 * 只传 cwd，故 capyclaw 侧补登记：
 *  - attachSessionByCwd：createSession 成功后按 cwd 登记进匹配的已存在工作区（best-effort）；
 *  - reconcileWorkspaceMembership：对「运行中、非子代理、未被任何工作区认领」的会话补登记；
 *  - createWorkspaceReconcile：启动时一次性补登记的运行器（首次成功即停，不持续干扰用户手动移出）。
 *
 * 设计口径：纯函数、服务全部注入、不 import DSH 包。只登记进【已存在】的工作区，
 * 绝不擅自新建工作区；子代理（origin==='subagent'）不参与；已被任何工作区认领的
 * 会话不动（尊重用户手动摆放）。路径匹配用字符串规范化（分隔符/尾斜杠/Windows
 * 不区分大小写）；attachSession 自身还会按 realpath 校验 cwd，不匹配会拒绝写入，
 * 因此不会误登记。
 */

/** 规范化路径用于比较：统一分隔符、去尾斜杠、Windows 不区分大小写。 */
function normPath(p, platform) {
  if (typeof p !== 'string' || !p) return ''
  let s = p.replace(/\\/g, '/').replace(/\/+$/, '')
  if (s === '') s = '/'
  if (platform === 'win32') s = s.toLowerCase()
  return s
}

/** 两个路径是否指向同一工作区目录（字符串规范化比较）。 */
export function sameWorkspacePath(a, b, platform = process.platform) {
  const na = normPath(a, platform)
  const nb = normPath(b, platform)
  return na !== '' && na === nb
}

/** 在已存在工作区里找 path 与 cwd 匹配的那一个；没有则 undefined（不新建）。 */
export function findWorkspaceByCwd(workspaces, cwd, platform = process.platform) {
  if (!Array.isArray(workspaces) || typeof cwd !== 'string' || !cwd) return undefined
  return workspaces.find((w) => w && sameWorkspacePath(w.path, cwd, platform))
}

/**
 * 把会话登记进 cwd 匹配的已存在工作区。best-effort：无匹配/无服务/登记失败都返回
 * false 而不抛错（调用方不应因登记失败而失败）。已是成员则幂等返回 true。
 */
export async function attachSessionByCwd(workspaceRegistry, sessionId, cwd, platform = process.platform) {
  try {
    if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') return false
    if (typeof sessionId !== 'string' || !sessionId) return false
    const ws = findWorkspaceByCwd(workspaceRegistry.list(), cwd, platform)
    if (!ws || typeof ws.attachSession !== 'function') return false
    if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) return true
    await ws.attachSession(sessionId)
    return true
  } catch {
    return false
  }
}

/**
 * 一次性补登记：遍历宿主会话，把「运行中(live)、非子代理、未被任何工作区认领、
 * cwd 匹配某已存在工作区」的会话登记进去。返回 { attached, ready }；依赖缺失时
 * ready=false（调用方可稍后重试）。list() 抛错（如 registry 尚未初始化）向上传播，
 * 由运行器捕获重试。
 */
export async function reconcileWorkspaceMembership({ listSessions, workspaceRegistry, platform = process.platform } = {}) {
  if (typeof listSessions !== 'function' || !workspaceRegistry || typeof workspaceRegistry.list !== 'function') {
    return { attached: [], ready: false }
  }
  const workspaces = workspaceRegistry.list()
  const accounted = new Set()
  for (const w of workspaces) {
    for (const id of (w?.sessionIds ?? [])) accounted.add(id)
  }
  const records = await listSessions()
  const items = Array.isArray(records) ? records : []
  const attached = []
  for (const record of items) {
    const header = record?.header ?? record
    const id = header?.id ?? header?.sessionId
    if (typeof id !== 'string' || !id) continue
    if (record?.live === false) continue          // 只补登记运行中的
    if (header?.origin === 'subagent') continue   // 子代理嵌套展示，不占工作区成员
    if (accounted.has(id)) continue               // 已被某工作区认领 ⇒ 尊重现有摆放
    const cwd = header?.cwd
    if (typeof cwd !== 'string' || !cwd) continue
    const ok = await attachSessionByCwd(workspaceRegistry, id, cwd, platform)
    if (ok) { attached.push(id); accounted.add(id) }
  }
  return { attached, ready: true }
}

/** 补登记运行器的重试间隔（与 session-watch 同口径）。 */
export const WORKSPACE_RECONCILE_INTERVAL_MS = 5000

/**
 * 启动时一次性补登记运行器：周期尝试 reconcileWorkspaceMembership，首次成功即停
 * （done=true）。失败（服务未就绪等）静默重试。与 session-watch 不同——它只做一次，
 * 不持续运行，避免与用户日后手动移出工作区的操作打架。
 */
export function createWorkspaceReconcile({ listSessions, workspaceRegistry, intervalMs = WORKSPACE_RECONCILE_INTERVAL_MS, platform } = {}) {
  if (typeof listSessions !== 'function') throw new Error('createWorkspaceReconcile 需要 listSessions 函数')
  if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') throw new Error('createWorkspaceReconcile 需要 workspaceRegistry.list')
  let timer = null
  let stopped = false
  let done = false
  let busy = false

  async function tick() {
    if (stopped || done || busy) return null
    busy = true
    try {
      const result = await reconcileWorkspaceMembership({ listSessions, workspaceRegistry, platform })
      if (result.ready) {
        done = true
        if (timer) { clearInterval(timer); timer = null }
      }
      return result
    } catch {
      return null // 服务未就绪等 ⇒ 下一拍重试
    } finally {
      busy = false
    }
  }

  function start() {
    if (timer || stopped || done) return
    void tick()
    timer = setInterval(tick, intervalMs)
    timer.unref?.()
  }

  function stop() {
    stopped = true
    if (timer) { clearInterval(timer); timer = null }
  }

  return { start, stop, tick, get done() { return done } }
}