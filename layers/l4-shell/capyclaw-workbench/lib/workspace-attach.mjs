/**
 * 工作区登记：让「只传 cwd」创建的会话归属到对应的已存在工作区。
 *
 * 背景（2026-11-23）：DSH 的 session.create 只有传 workspaceId 才登记工作区成员
 * （dsh-api-session-controller commands.create）；只传 cwd 创建不登记 ⇒ 会话落进
 * 「未分组」桶，不出现在对应目录的工作区清单里。远程客户端（工作台 GUI）新建恰恰
 * 只传 cwd，故 capyclaw 侧补登记：
 *  - attachSessionByCwd：createSession 成功后按 cwd 登记进匹配的已存在工作区（best-effort）；
 *  - reconcileWorkspaceMembership：对「运行中、非子代理、未被任何工作区认领」的会话补登记；
 *  - createWorkspaceReconcile：周期补登记运行器（带 handled 集合：已处理过的会话不再重纳，
 *    尊重用户手动移出；冷转 live 的会话会在变 live 后被捕捉）。
 *
 * 服务懒解析：workspaceRegistry 可传对象或零参解析函数（宿主装配可能早于服务注册，
 * 用的时候现取，避免被一次性快照定格成缺席——2026-11-23 教训）。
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
export async function attachSessionByCwd(workspaceRegistry, sessionId, cwd, platform = process.platform, preloaded = null) {
  try {
    if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') return false
    if (typeof sessionId !== 'string' || !sessionId) return false
    const ws = findWorkspaceByCwd(preloaded || workspaceRegistry.list(), cwd, platform)
    if (!ws || typeof ws.attachSession !== 'function') return false
    if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) return true
    await ws.attachSession(sessionId)
    return true
  } catch {
    return false
  }
}

/**
 * 补登记：遍历宿主会话，把「运行中(live)、非子代理、未被任何工作区认领、cwd 匹配某
 * 已存在工作区」的会话登记进去。返回 { attached, ready }；依赖缺失时 ready=false
 * （调用方可稍后重试）。list() 抛错（如 registry 尚未初始化）向上传播，由运行器捕获重试。
 *
 * handled（可选 Set）：已处理过的会话 id。已在集合里的跳过；本次「已成功登记」或
 * 「已被某工作区认领」的会话记入集合——日后用户手动移出也不重纳（尊重摆放）。冷会话、
 * 无匹配工作区、登记失败的不记入，留待后续拍捕捉（冷转 live / 稍后新建工作区）。
 * workspaceRegistry 可为对象或零参解析函数。
 */
export async function reconcileWorkspaceMembership({ listSessions, workspaceRegistry, handled, platform = process.platform } = {}) {
  const registry = typeof workspaceRegistry === 'function' ? workspaceRegistry() : workspaceRegistry
  if (typeof listSessions !== 'function' || !registry || typeof registry.list !== 'function') {
    return { attached: [], ready: false }
  }
  const workspaces = registry.list()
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
    if (handled && handled.has(id)) continue      // 已处理过 ⇒ 尊重用户摆放，不重纳
    if (record?.live === false) continue          // 只补登记运行中的（冷转 live 后再捕捉）
    if (header?.origin === 'subagent') continue   // 子代理嵌套展示，不占工作区成员
    if (accounted.has(id)) {                      // 已被某工作区认领 ⇒ 尊重现有摆放
      if (handled) handled.add(id)
      continue
    }
    const cwd = header?.cwd
    if (typeof cwd !== 'string' || !cwd) continue
    /* 复用本拍已经 list 过的 workspaces，避免每个未匹配会话再 list 一次（O(N×M)）。 */
    const ok = await attachSessionByCwd(registry, id, cwd, platform, workspaces)
    if (ok) { attached.push(id); accounted.add(id); if (handled) handled.add(id) }
  }
  return { attached, ready: true }
}

/** 补登记运行器的重试间隔。 */
export const WORKSPACE_RECONCILE_INTERVAL_MS = 5000

/**
 * 周期补登记运行器：每 intervalMs 跑一次 reconcileWorkspaceMembership，持续到 stop()。
 * 带 handled 集合：已登记/已认领的会话不再重纳（尊重用户手动移出）；冷转 live、稍后
 * 新建工作区的会话会在后续拍被捕捉。服务未就绪（ready=false）或抛错时静默重试。
 * workspaceRegistry 可为对象或零参解析函数（懒解析，装配早于服务注册也不丢）。
 */
export function createWorkspaceReconcile({ listSessions, workspaceRegistry, intervalMs = WORKSPACE_RECONCILE_INTERVAL_MS, platform } = {}) {
  if (typeof listSessions !== 'function') throw new Error('createWorkspaceReconcile 需要 listSessions 函数')
  if (workspaceRegistry == null) throw new Error('createWorkspaceReconcile 需要 workspaceRegistry（对象或解析函数）')
  let timer = null
  let stopped = false
  let busy = false
  const handled = new Set()

  async function tick() {
    if (stopped || busy) return null
    busy = true
    try {
      return await reconcileWorkspaceMembership({ listSessions, workspaceRegistry, handled, platform })
    } catch {
      return null // 服务未就绪等 ⇒ 下一拍重试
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

  return { start, stop, tick, get handledCount() { return handled.size } }
}
