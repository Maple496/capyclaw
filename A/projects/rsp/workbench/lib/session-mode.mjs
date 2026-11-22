/**
 * 会话工作台模式守卫 —— 与 ppt / canvas / browser 三个 bridge 同语义
 * （见 @capyclaw/document-workbench/src/session/mode.mjs）：
 *
 *   - 一个会话只钉一个工作台种类，认领后终生固化（存储真源在 work-store 的
 *     claimSessionMode / getSessionMode，works.db 会话级记录）；
 *   - 非 read 工具执行前认领本种类 'rsp'，异种类硬拒（提示新开会话）；
 *   - 认领成功后 GUI 主区（portal-hud）按 mode 自动摆上 RSP 查看器——这就是
 *     「AI 一动手，人就能在主区看到实时画面」的实现路径。
 *
 * 为什么包在 TOOL_IMPL 层：DSH 原生工具面把执行上下文作为第二参传下来
 * （registerWithDsh: execute(args, exec) → impl(args, exec)），
 * exec.agent.session.id 才是「调用者会话」。MCP / HTTP 形态没有 exec，
 * 此时不认领——不猜、不误锁别人的会话。
 */
const DEFAULT_KIND = 'rsp'
const CLAIMED_BY = 'rsp-workbench'

/** 从 DSH 工具执行上下文取调用者会话 id；拿不到返回空串。 */
export function sessionFromExec(exec) {
  const sid = exec && exec.agent && exec.agent.session ? exec.agent.session.id : ''
  return typeof sid === 'string' ? sid.trim() : ''
}

/** 认领/校验（抛）：异种类 → 抛 SESSION_MODE_LOCKED，带 lockedTo。底座缺席 → 跳过不报错。 */
export function assertSessionMode(sessionId, kind, getWorkStore) {
  const ws = typeof getWorkStore === 'function' ? getWorkStore() : getWorkStore
  if (!ws || typeof ws.claimSessionMode !== 'function') return { ok: true, skipped: true }
  if (!sessionId) return { ok: true, skipped: true }
  let result
  try {
    result = ws.claimSessionMode(sessionId, kind, CLAIMED_BY)
  } catch {
    /* 存储故障不该让操控整体不可用：降级为不认领（主区仍可从工作台列表手动打开）。 */
    return { ok: true, skipped: true }
  }
  if (result && result.ok) return result
  const lockedTo = (result && result.lockedTo) || ''
  const error = new Error(
    `本会话已固化为「${lockedTo}」工作台，不能在这里操控远程屏幕。要使用 RSP，请新开一个会话。`,
  )
  error.code = 'SESSION_MODE_LOCKED'
  error.lockedTo = lockedTo
  throw error
}

/**
 * 把 registry 里的非 read 工具包一层：执行前认领本会话的 rsp 模式。
 * read 工具不包（读不受限）。重复调用幂等（__modeBound 标记）。
 */
export function bindToolsToSessionMode(registry, { getWorkStore, kind = DEFAULT_KIND } = {}) {
  const impls = registry && registry.TOOL_IMPL
  const meta = (registry && registry.TOOL_META) || {}
  if (!impls || typeof impls !== 'object') return registry
  for (const name of Object.keys(impls)) {
    const impl = impls[name]
    if (typeof impl !== 'function' || impl.__modeBound) continue
    if ((meta[name] && meta[name].kind) === 'read') continue
    const bound = async (args, exec) => {
      const sid = sessionFromExec(exec)
      if (sid) assertSessionMode(sid, kind, getWorkStore)
      return impl(args, exec)
    }
    bound.__modeBound = true
    impls[name] = bound
  }
  return registry
}
