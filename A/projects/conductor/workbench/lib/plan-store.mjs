/**
 * 编排计划存储 + 会话级事件流（标准 §C.5）。
 * 编排器作品化（§C.8）：有 workStore 时，计划即「作品」——ensureWork(suite:'conductor',kind:'plan')
 * + writeState 镜像 + appendJournal 事件；无 workStore 时纯内存，不阻塞编排。
 */
import { randomBytes } from 'node:crypto'
import { createEvent, createMandate } from '@capyclaw/suite-kit/orchestration'

const planId = () => 'plan_' + randomBytes(10).toString('hex')
const stepId = () => 'step_' + randomBytes(8).toString('hex')

function err(code, message) { const e = new Error(message); e.code = code; return e }

/** 步骤 spec 必须能用「名字 / 语义能力 / 产出类型」之一去发现提供方。 */
function normalizeSpec(spec) {
  if (!spec || typeof spec !== 'object') throw err('ARG_INVALID', '步骤必须是 object')
  const key = spec.name || spec.capability || spec.produces
  if (!key) throw err('ARG_INVALID', '步骤需要 name / capability / produces 之一（用于发现提供方）')
  return {
    name: spec.name || null,
    capability: spec.capability || null,
    produces: spec.produces || null,
    args: spec.args && typeof spec.args === 'object' ? spec.args : {},
    preview: spec.preview ?? null,
    artifactIds: Array.isArray(spec.artifactIds) ? [...spec.artifactIds] : [],
  }
}

function recomputeStatus(plan) {
  const s = plan.steps.map((x) => x.status)
  if (s.includes('gated')) plan.status = 'gated'
  else if (s.includes('login')) plan.status = 'login'
  else if (s.includes('error')) plan.status = 'error'
  else if (s.includes('running')) plan.status = 'running'
  else if (s.every((x) => x === 'done' || x === 'skipped')) plan.status = 'done'
  else plan.status = 'pending'
}

export function createPlanStore({ workStore = null } = {}) {
  const plans = new Map()

  /** 作品化镜像：best-effort，持久化失败不影响编排。 */
  function mirror(plan) {
    if (!workStore) return
    try {
      workStore.ensureWork({ suite: 'conductor', kind: 'plan', sessionId: plan.sessionId || undefined, id: plan.planId, title: plan.title, brief: '编排计划（conductor）' })
      workStore.writeState(plan.planId, plan)
    } catch { /* 持久化降级 */ }
  }

  function require(planId_) {
    const plan = plans.get(planId_)
    if (!plan) throw err('PLAN_NOT_FOUND', `计划不存在: ${planId_}`)
    return plan
  }
  function requireStep(plan, stepId_) {
    const step = plan.steps.find((s) => s.stepId === stepId_)
    if (!step) throw err('STEP_NOT_FOUND', `步骤不存在: ${stepId_}`)
    return step
  }

  return {
    create({ title, sessionId = null, steps } = {}) {
      if (!Array.isArray(steps) || steps.length === 0) throw err('ARG_INVALID', 'steps 必须是非空数组')
      const plan = {
        planId: planId(),
        title: title || '未命名计划',
        sessionId: sessionId || null,
        status: 'pending',
        steps: steps.map((spec) => ({ stepId: stepId(), spec: normalizeSpec(spec), status: 'pending', gate: null, mandate: null, result: null, error: null })),
        events: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      plans.set(plan.planId, plan)
      this.addEvent(plan.planId, createEvent({ kind: 'progress', sessionId, payload: { message: `计划已创建：${plan.title}（${plan.steps.length} 步）` } }))
      return plan
    },
    get(id) { return plans.get(id) || null },
    require,
    requireStep,
    list() { return [...plans.values()].sort((a, b) => b.createdAt - a.createdAt) },
    setStep(id, stepId_, patch) {
      const plan = require(id)
      const step = requireStep(plan, stepId_)
      Object.assign(step, patch)
      recomputeStatus(plan)
      plan.updatedAt = Date.now()
      mirror(plan)
      return step
    },
    addEvent(id, event) {
      const plan = require(id)
      plan.events.push(event)
      plan.updatedAt = Date.now()
      mirror(plan)
      if (workStore) { try { workStore.appendJournal(id, { type: `conductor.${event.kind}`, payload: event }) } catch { /* 降级 */ } }
      return event
    },
    /** 事件游标：UI 轮询 since=已读条数。 */
    events(id, since = 0) {
      const plan = require(id)
      const start = Math.max(0, Number(since) || 0)
      return { events: plan.events.slice(start), cursor: plan.events.length }
    },
    /** 用户在确认闸上「接受」→ 签发不可变 Mandate（不跨会话、可过期、可钉产物）。 */
    grant(id, stepId_, { grantedBy = 'user', scope = {}, ttlMs = null, capability } = {}) {
      const plan = require(id)
      const step = requireStep(plan, stepId_)
      const mandate = createMandate({
        capability: capability || step.spec.name || step.spec.capability || step.spec.produces,
        grantedBy,
        sessionId: plan.sessionId || `plan:${id}`,
        scope,
        ttlMs,
      })
      return mandate
    },
  }
}
