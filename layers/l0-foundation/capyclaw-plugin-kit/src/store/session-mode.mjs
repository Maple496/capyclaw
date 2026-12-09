/**
 * 会话模式写闸——所有工作台共用的**唯一标准实现**（2026-12-08 收敛）。
 *
 * 规则：一个会话同一时间只能属于一种工作台（kind = 套件 domain = app id）。写工具
 * 执行前先把「调用者会话」认领成本工作台的 kind；会话已被固化为别的 kind 则硬拒。
 * 认领记录由 ./session-state.mjs 的 `claimSessionMode` 持久化（终生固化、不可解锁——
 * 用户规则；本模块不提供、也不得新增 unlock/release 或任何「切换模式」能力）。
 *
 * 接线现状：document-workbench（src/session/mode.mjs）与 rsp（workbench/lib/session-mode.mjs）
 * 的两份副本已改为纯转发这里；demo / mail / unkernel / 脚手架产物经 suite-kit
 * `setupSuiteWorkbenchHost(..., { bindSessionMode: true })` 接入同一道闸；ppt / canvas /
 * browser 三个 relay 直接 import 本模块。
 *
 * 降级策略（有意选择，且是唯一标准）：**存储异常不阻断**。
 *   底座缺席、`getWorkStore()` 抛错或返回非对象、读盘失败、文件锁超时、kind 非法
 *   （由存储层抛错）……任何存储层异常都降级为「不认领、不阻断、视为 skipped」。
 *   理由：会话模式锁是防误写的护栏，不是功能本身；护栏的存储坏了不该让操控/编辑
 *   整体不可用。（收敛前标准版把存储异常向上抛、rsp 副本降级，两份行为不一致；现统一。）
 *   **唯一**会阻断的情形：存储明确返回 `ok:false` 且带 `lockedTo`（已固化为异种类）。
 *
 * 分层：会话上下文（ALS：runWithSession / currentSession / bindToolsToCallerSession）
 *   留在 document-workbench，不进底座。本模块需要「当前会话 id」时一律由装配处注入
 *   `currentSession(exec)`：ALS 宿主注入 document-workbench 的 `currentSession`；非 ALS
 *   宿主（MCP/HTTP、suite-kit 直挂）注入从 `exec.agent.session.id` 取值的函数。
 *   缺省注入 → `TypeError`（装配期就暴露，而不是运行期静默不设防）。
 *
 * 错误码（抛出的 Error 上的 `code`）：
 *   ┌─────────────────────┬──────────────────────────────────┬────────────────────┐
 *   │ code                │ 含义                             │ 附加字段           │
 *   ├─────────────────────┼──────────────────────────────────┼────────────────────┤
 *   │ SESSION_MODE_LOCKED │ 会话已固化为另一种工作台，硬拒   │ lockedTo, kind     │
 *   └─────────────────────┴──────────────────────────────────┴────────────────────┘
 *   其余情况不抛（见降级策略）。
 *
 * @module @capyclaw/plugin-kit/store/session-mode
 */

/**
 * @typedef {{ ok: true, kind: string, fresh?: boolean, explicit?: boolean } |
 *            { ok: false, kind: string, lockedTo: string, claimedAt?: number }} ClaimResult
 * @typedef {{ claim(sessionId: string, kind: string, claimedBy?: string): ClaimResult,
 *            get(sessionId: string): object|null }} ModeRegistry
 */

/** 降级结果：存储异常 / 底座缺席 / 无会话身份 → 不认领、不阻断。每次新对象，调用方可随意改。 */
function skipped() {
  return { ok: true, skipped: true }
}

/** 只有「明确已固化为异种类」才算硬拒；其它非 ok 结果（存储契约被破坏）按降级处理。 */
function isLocked(result) {
  return !!result && result.ok === false && !!result.lockedTo
}

/**
 * 把 work-store（plugin-kit `sessionState()` 或其等价物）懒解析成写闸用的注册表。
 * 只读 `claimSessionMode` / `getSessionMode` 两个成员，不新写第二份 claim 存储。
 *
 * @param {object|(() => object)} [getWorkStore] 返回带 claimSessionMode/getSessionMode 的存储；
 *   缺席、取值抛错或返回非对象 → claim 一律 skipped、get 一律 null
 * @param {{ claimedBy?: string }} [options] 认领记录的 claimedBy（缺省 ''；各套件约定 `<kind>-workbench`）
 * @returns {ModeRegistry}
 */
export function createSessionModeRegistry(getWorkStore, { claimedBy = '' } = {}) {
  const store = () => {
    const ws = typeof getWorkStore === 'function' ? getWorkStore() : getWorkStore
    return ws && typeof ws === 'object' ? ws : null
  }
  return {
    claim(sessionId, kind, by = claimedBy) {
      let ws
      try { ws = store() } catch { return skipped() }
      if (!sessionId || !ws || typeof ws.claimSessionMode !== 'function') return skipped()
      return ws.claimSessionMode(sessionId, kind, by)
    },
    get(sessionId) {
      let ws
      try { ws = store() } catch { return null }
      if (!sessionId || !ws || typeof ws.getSessionMode !== 'function') return null
      return ws.getSessionMode(sessionId)
    },
  }
}

/** 硬拒时的统一文案：指明已固化种类 + 请新开会话。 */
export function sessionModeMessage(result) {
  const r = result || {}
  return `本会话已固化为「${r.lockedTo}」工作台，不能在这里写入/认领「${r.kind}」。`
    + `要使用 ${r.kind}，请新开一个会话。`
}

/**
 * 认领/校验（不抛）：registry 缺席、无会话身份、存储任何异常 → `{ ok:true, skipped:true }`。
 * 存储明确返回已固化异种类时原样返回 `{ ok:false, kind, lockedTo }`，由调用方决定是否硬拒。
 *
 * @param {string} sessionId 调用者会话 id（空 → skipped）
 * @param {string} kind 本工作台种类（合法性由存储层校验）
 * @param {ModeRegistry} [registry]
 * @returns {ClaimResult|{ok:true, skipped:true}}
 */
export function claimSessionMode(sessionId, kind, registry) {
  const sid = String(sessionId || '').trim()
  if (!sid || !registry || typeof registry.claim !== 'function') return skipped()
  try {
    const result = registry.claim(sid, kind)
    return result && typeof result === 'object' ? result : skipped()
  } catch {
    return skipped()
  }
}

/**
 * 归属即认领：编辑器 `POST <base>/activate` 上报「这个会话归这扇工作台」时顺手认领。
 *
 * 为什么不留在「第一次写」才认领：写闸之前的那段窗口里会话是无锁的，所有领域的
 * 工具都还在工具面上。实测 session-7fa2abbc（2026-11-27，18 页 ppt + 邮件）：+35s
 * 跨域读了 mail、+66s 第一次写才落锁，前 6 步（占全程 1/3）处于无锁态，随后模型
 * 还按旧印象去调 mail_compose 被拒。面板挂载的那一刻就是用户选定工作台的时刻，
 * 锁应当在那时落定。
 *
 * 尽力而为：底座缺席 / 无会话 / 存储任何异常 → `{ ok:true, skipped:true }`（认领失败
 * 不该让编辑窗口用不了）；已固化为异种类 → 原样 `{ ok:false, kind, lockedTo }`。
 *
 * @param {string} sessionId
 * @param {string} kind
 * @param {ModeRegistry} [registry]
 * @returns {ClaimResult|{ok:true, skipped:true}}
 */
export function claimOnActivate(sessionId, kind, registry) {
  try {
    return claimSessionMode(sessionId, kind, registry)
  } catch {
    return skipped()
  }
}

/**
 * 认领/校验（抛）：会话已固化为异种类 → 抛 `code='SESSION_MODE_LOCKED'` + `lockedTo`。
 * 存储任何异常、底座缺席、无会话身份 → 返回 skipped，**不阻断**。
 *
 * @param {string} sessionId 调用者会话 id
 * @param {string} kind 本工作台种类
 * @param {ModeRegistry} [registry]
 * @returns {ClaimResult|{ok:true, skipped:true}}
 * @throws {Error & {code:'SESSION_MODE_LOCKED', lockedTo:string}} 会话已固化为异种类
 */
export function assertSessionMode(sessionId, kind, registry) {
  const result = claimSessionMode(sessionId, kind, registry)
  if (isLocked(result)) {
    const err = new Error(sessionModeMessage(result))
    err.code = 'SESSION_MODE_LOCKED'
    err.lockedTo = result.lockedTo
    throw err
  }
  return result
}

/**
 * 工具写闸：把非 read 工具包一层，执行前在「调用者会话」里认领本种类。
 *
 * 必须在 `bindToolsToCallerSession` **之前**调用：那样会话缝入包在最外层，本守卫
 * 跑在 ALS 上下文里，注入的 `currentSession()` 才是调用者会话。read 工具不包（读不受限）。
 * `isWrite` 缺省按 `TOOL_META[name].kind !== 'read'` 判定；registry 缺席 / 无 TOOL_IMPL /
 * 无 modeRegistry → 原样返回（自定义形状的注册表不硬改）。幂等：已包过的（`__modeBound`）
 * 不叠加。args / exec / 返回值原样透传。存储任何异常 → 不阻断（只有异种类硬拒才抛）。
 *
 * @param {{ TOOL_META?: Record<string, {kind?: string}>, TOOL_IMPL?: Record<string, Function> }} registry
 * @param {object} options
 * @param {string} options.kind 本工作台种类
 * @param {ModeRegistry} [options.modeRegistry]
 * @param {(name: string, meta?: {kind?: string}) => boolean} [options.isWrite]
 * @param {(exec?: object) => string} options.currentSession **必填注入**：返回调用者会话 id
 *   （空字符串 = 无会话身份 → 跳过）。由工作台装配处注入，例如 document-workbench 的
 *   `currentSession`（忽略 exec，读 ALS）；非 ALS 宿主注入 `(exec) => exec?.agent?.session?.id`。
 * @returns {object} 同一个 registry（TOOL_IMPL 已就地替换）
 * @throws {TypeError} `currentSession` 缺失或不是函数
 */
export function bindToolsToSessionMode(registry, { kind, modeRegistry, isWrite, currentSession } = {}) {
  if (typeof currentSession !== 'function') {
    throw new TypeError('bindToolsToSessionMode: 需要注入 currentSession(exec) 取调用者会话 id——'
      + '由工作台装配处注入，例如 document-workbench 的 currentSession（@capyclaw/document-workbench/session-context）')
  }
  const impls = registry && registry.TOOL_IMPL
  const meta = (registry && registry.TOOL_META) || {}
  if (!impls || !modeRegistry) return registry
  const write = typeof isWrite === 'function' ? isWrite : (name) => (meta[name] && meta[name].kind) !== 'read'
  const guard = (exec) => {
    try {
      assertSessionMode(String(currentSession(exec) || ''), kind, modeRegistry)
    } catch (error) {
      /* 只有「已固化为异种类」硬拒；currentSession 自身出错等一律不阻断。 */
      if (error && error.code === 'SESSION_MODE_LOCKED') throw error
    }
  }
  for (const name of Object.keys(impls)) {
    const impl = impls[name]
    if (typeof impl !== 'function' || impl.__modeBound) continue
    if (!write(name, meta[name])) continue
    const bound = async (args, exec) => {
      guard(exec)
      return impl(args, exec)
    }
    bound.__modeBound = true
    impls[name] = bound
  }
  return registry
}
