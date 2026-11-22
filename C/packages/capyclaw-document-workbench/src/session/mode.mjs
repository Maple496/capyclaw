/**
 * 会话模式守卫（F 单一真源）：一个会话只有一次认领工作台种类的机会，认领后终生固化。
 *
 * 存储真源在 @capyclaw/work-store 的 claimSessionMode/getSessionMode（works.db 会话级
 * 记录，tx 原子）。本模块只做「接线」：把存储能力包成各 bridge 共用的守卫——
 *   - 工具写闸：非 read 工具执行前认领本种类，异种类硬拒；
 *   - 编辑器认领闸：/claim 前认领本种类。
 * 读不受限；无会话身份（standalone default）或无作品底座时跳过（不启用）。
 *
 * 三个 bridge 共用本模块，各自只传自己的 kind 与底座解析器，不为某个特例单开接口。
 */
import { currentSession } from './context.mjs'

/** 把底座懒解析器包成守卫用的 registry：底座缺席 → skipped（不启用）。 */
export function createSessionModeRegistry(getWorkStore) {
  return {
    claim(sessionId, kind, claimedBy = '') {
      const ws = typeof getWorkStore === 'function' ? getWorkStore() : getWorkStore
      if (!ws || typeof ws.claimSessionMode !== 'function') return { ok: true, skipped: true }
      return ws.claimSessionMode(sessionId, kind, claimedBy)
    },
    get(sessionId) {
      const ws = typeof getWorkStore === 'function' ? getWorkStore() : getWorkStore
      if (!ws || typeof ws.getSessionMode !== 'function') return null
      return ws.getSessionMode(sessionId)
    },
  }
}

/** 硬拒时的统一文案：指明已固化种类 + 请新开会话。 */
export function sessionModeMessage(result) {
  return `本会话已固化为「${result.lockedTo}」工作台，不能在这里写入/认领「${result.kind}」。`
    + `要使用 ${result.kind}，请新开一个会话。`
}

/** 认领/校验（不抛）：registry 缺席或无会话身份 → {ok:true,skipped:true}。 */
export function claimSessionMode(sessionId, kind, registry) {
  if (!registry || typeof registry.claim !== 'function') return { ok: true, skipped: true }
  const sid = String(sessionId || '')
  if (!sid) return { ok: true, skipped: true }
  return registry.claim(sid, kind)
}

/** 认领/校验（抛）：异种类硬拒，错误带 code=SESSION_MODE_LOCKED 与 lockedTo。 */
export function assertSessionMode(sessionId, kind, registry) {
  const r = claimSessionMode(sessionId, kind, registry)
  if (!r.ok) {
    const err = new Error(sessionModeMessage(r))
    err.code = 'SESSION_MODE_LOCKED'
    err.lockedTo = r.lockedTo
    throw err
  }
  return r
}

/**
 * 工具写闸：把非 read 工具包一层，执行前在「调用者会话」上下文里认领本种类。
 *
 * 必须在 bindToolsToCallerSession **之前**调用：那样会话缝入包在最外层，本守卫
 * 跑在 ALS 上下文里，currentSession() 才是调用者会话。read 工具不包（读不受限）。
 * isWrite 缺省按 TOOL_META.kind !== 'read' 判定；registry 缺席则原样返回。
 */
export function bindToolsToSessionMode(registry, { kind, modeRegistry, isWrite }) {
  const impls = registry && registry.TOOL_IMPL
  const meta = (registry && registry.TOOL_META) || {}
  if (!impls || !modeRegistry) return registry
  const write = typeof isWrite === 'function' ? isWrite : (name) => (meta[name] && meta[name].kind) !== 'read'
  for (const name of Object.keys(impls)) {
    const impl = impls[name]
    if (typeof impl !== 'function' || impl.__modeBound) continue
    if (!write(name, meta[name])) continue
    const bound = async (args, exec) => {
      assertSessionMode(currentSession(), kind, modeRegistry)
      return impl(args, exec)
    }
    bound.__modeBound = true
    impls[name] = bound
  }
  return registry
}