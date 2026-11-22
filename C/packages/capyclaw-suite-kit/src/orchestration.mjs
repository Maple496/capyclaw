/**
 * 编排闸 / 授权 Mandate / 统一事件（docs/suite-interop-standard.md §C）。
 *
 * 编排器是「平级作品」：它只是一个声明了调度类能力的套件，结构上与 ppt/browser 平等，
 * 可替换（自研或 dsh-superagent 参考实现）、可嵌套、可被嵌入。套件不认识编排器。
 * 本模块是给任意编排器复用的纯函数原语，不 import 任何套件。
 *
 * 参考吸收：deepseek-ai/dsh-superagent-prototype 的 Ticket + 不可变 Mandate 授权、
 * 「只在人必须行动时说话」、外部看门狗。这里是其契约层的最小实现。
 */
import { randomBytes } from 'node:crypto'

export const EVENT_KINDS = Object.freeze(['progress', 'artifact', 'confirm', 'login', 'result', 'error'])

const id = (prefix) => `${prefix}_${randomBytes(10).toString('hex')}`

/**
 * 闸评估：能力执行前的唯一入口。
 * ctx: { authenticated?, mandate?, now?, sessionId?, stepId?, artifactIds?, preview? }
 * 返回 {decision:'proceed'|'confirm'|'login', ...}：
 *  - auth 必需且未确认登录 → login（会话内暂停该步，登录后续跑，不崩链）
 *  - confirm/risk:high 且无有效 Mandate → confirm（强制停下等用户，不可悄悄发布）
 *  - 其余 → proceed
 */
export function evaluateGate(descriptor, ctx = {}) {
  const now = ctx.now ?? Date.now()
  if (!descriptor || typeof descriptor !== 'object') {
    return { decision: 'error', reason: '缺少能力描述符' }
  }
  if (descriptor.auth && ctx.authenticated !== true) {
    return { decision: 'login', auth: descriptor.auth, capability: descriptor.name, reason: `需要登录态 ${descriptor.auth}（未确认登录，暂停该步）` }
  }
  const needsConfirm = descriptor.confirm === true || descriptor.risk === 'high'
  if (needsConfirm) {
    if (ctx.mandate && mandateCovers(ctx.mandate, descriptor, { now, sessionId: ctx.sessionId, artifactIds: ctx.artifactIds })) {
      return { decision: 'proceed', mandateId: ctx.mandate.mandateId, capability: descriptor.name }
    }
    return {
      decision: 'confirm',
      capability: descriptor.name,
      gate: Object.freeze({
        gateId: id('gate'), kind: 'confirm', capability: descriptor.name,
        risk: descriptor.risk ?? 'low', sessionId: ctx.sessionId ?? null, stepId: ctx.stepId ?? null,
        preview: ctx.preview ?? null, createdAt: now,
      }),
      reason: '不可逆/高风险动作：执行前强制用户确认',
    }
  }
  return { decision: 'proceed', capability: descriptor.name }
}

/**
 * 不可变授权（用户在确认闸上「接受」后签发）。一旦签发不可修改；
 * 过期/换会话/换产物即失效。scope.artifactIds 非空时把授权钉死在具体产物上。
 */
export function createMandate({ capability, grantedBy, sessionId, scope = {}, ttlMs = null, now = Date.now() } = {}) {
  if (typeof capability !== 'string' || !capability) throw new Error('createMandate: capability 必填')
  if (typeof grantedBy !== 'string' || !grantedBy) throw new Error('createMandate: grantedBy 必填（谁授的权）')
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('createMandate: sessionId 必填（授权不跨会话）')
  if (ttlMs != null && (!Number.isFinite(ttlMs) || ttlMs <= 0)) throw new Error('createMandate: ttlMs 必须为正数或 null')
  return Object.freeze({
    mandateId: id('mdt'),
    capability,
    grantedBy,
    sessionId,
    scope: Object.freeze({ ...scope }),
    grantedAt: now,
    expiresAt: ttlMs == null ? null : now + ttlMs,
  })
}

/** Mandate 是否覆盖本次调用：能力对得上 + 同会话 + 未过期 + 产物在授权范围内。 */
export function mandateCovers(mandate, descriptor, { now = Date.now(), sessionId = null, artifactIds = [] } = {}) {
  if (!mandate || !descriptor) return false
  if (mandate.capability !== descriptor.name && mandate.capability !== descriptor.capability) return false
  if (mandate.sessionId && sessionId && mandate.sessionId !== sessionId) return false
  if (mandate.expiresAt != null && now >= mandate.expiresAt) return false
  const scoped = mandate.scope?.artifactIds
  if (Array.isArray(scoped) && scoped.length > 0) {
    if (!Array.isArray(artifactIds) || artifactIds.length === 0) return false
    if (!artifactIds.every((a) => scoped.includes(a))) return false
  }
  return true
}

/** 统一事件流（§C.5）：接口步骤与浏览器步骤同构，都发这种事件到会话视图。 */
export function createEvent({ kind, sessionId = null, stepId = null, capability = null, payload = null, now = Date.now() } = {}) {
  if (!EVENT_KINDS.includes(kind)) throw new Error(`createEvent: kind 必须是 ${EVENT_KINDS.join('|')}，收到: ${kind}`)
  return Object.freeze({ eventId: id('evt'), kind, sessionId, stepId, capability, payload, at: now })
}

/** 步骤模型（§C.2）：能力调用 + 输入/输出引用 + 状态。两种操控模式同构。 */
export function createStep({ capability, controlMode, inputs = [], outputs = [], sessionId = null, status = 'pending' } = {}) {
  if (typeof capability !== 'string' || !capability) throw new Error('createStep: capability 必填')
  return Object.freeze({
    stepId: id('step'), capability, controlMode: controlMode ?? null,
    inputs: Object.freeze([...inputs]), outputs: Object.freeze([...outputs]),
    sessionId, status,
  })
}
