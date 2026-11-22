/**
 * conductor 编排引擎：发现 → 闸评估 → 调度 → 事件。
 * 闸是唯一入口（suite-kit evaluateGate）：高风险/不可逆动作没有 Mandate 绝不执行；
 * 需要登录的步骤暂停等登录，不崩链。编排器自己也是平级作品，受同一套约束。
 */
import { evaluateGate, createEvent } from '@capyclaw/suite-kit/orchestration'

function err(code, message) { const e = new Error(message); e.code = code; return e }

export function createConductorEngine({ discovery, dispatcher, store, authenticated: defaultAuthenticated = false, selfSuite = 'conductor' }) {
  /** 按 spec 发现提供方：名字 > 产出类型 > 语义能力。找不到 = 诚实报错，不猜。 */
  function resolve(spec) {
    let entries = []
    if (spec.name) entries = discovery.discover({ name: spec.name })
    else if (spec.produces) entries = discovery.discover({ produces: spec.produces })
    else if (spec.capability) entries = discovery.discover({ name: spec.capability })
    if (!entries.length && spec.capability) {
      entries = discovery.catalog().filter((e) => e.descriptor.capability === spec.capability)
    }
    if (!entries.length) {
      throw err('CAPABILITY_NOT_FOUND', `未找到能力（${spec.name || spec.produces || spec.capability}）：先让提供方套件注册描述符`)
    }
    return entries[0]
  }

  async function runStep(planId, stepId, { authenticated } = {}) {
    const plan = store.require(planId)
    const step = store.requireStep(plan, stepId)
    if (step.status === 'done' || step.status === 'skipped') return { skipped: true, decision: 'proceed', step }

    let entry
    try { entry = resolve(step.spec) } catch (e) {
      store.setStep(planId, stepId, { status: 'error', error: e.message })
      store.addEvent(planId, createEvent({ kind: 'error', sessionId: plan.sessionId, stepId, payload: { message: e.message, code: e.code } }))
      return { decision: 'error', error: e.message, code: e.code, step: store.requireStep(plan, stepId) }
    }

    const gate = evaluateGate(entry.descriptor, {
      authenticated: authenticated ?? defaultAuthenticated,
      mandate: step.mandate || null,
      sessionId: plan.sessionId,
      stepId,
      preview: step.spec.preview,
      artifactIds: step.spec.artifactIds,
    })

    if (gate.decision === 'confirm') {
      store.setStep(planId, stepId, { status: 'gated', gate: gate.gate })
      store.addEvent(planId, createEvent({ kind: 'confirm', sessionId: plan.sessionId, stepId, capability: entry.descriptor.name, payload: { gate: gate.gate, preview: step.spec.preview } }))
      return { decision: 'confirm', gate: gate.gate, step: store.requireStep(plan, stepId) }
    }
    if (gate.decision === 'login') {
      store.setStep(planId, stepId, { status: 'login', error: gate.reason })
      store.addEvent(planId, createEvent({ kind: 'login', sessionId: plan.sessionId, stepId, capability: entry.descriptor.name, payload: { auth: gate.auth, reason: gate.reason } }))
      return { decision: 'login', auth: gate.auth, reason: gate.reason, step: store.requireStep(plan, stepId) }
    }
    if (gate.decision === 'error') {
      store.setStep(planId, stepId, { status: 'error', error: gate.reason })
      store.addEvent(planId, createEvent({ kind: 'error', sessionId: plan.sessionId, stepId, payload: { message: gate.reason } }))
      return { decision: 'error', error: gate.reason, step: store.requireStep(plan, stepId) }
    }

    store.setStep(planId, stepId, { status: 'running' })
    store.addEvent(planId, createEvent({ kind: 'progress', sessionId: plan.sessionId, stepId, capability: entry.descriptor.name, payload: { message: `执行 ${entry.descriptor.name}（${entry.suite}）`, mandateId: gate.mandateId || null } }))
    try {
      const result = await dispatcher.callCapability(entry, step.spec.args)
      store.setStep(planId, stepId, { status: 'done', result, error: null })
      store.addEvent(planId, createEvent({ kind: 'result', sessionId: plan.sessionId, stepId, capability: entry.descriptor.name, payload: { result } }))
      return { decision: 'proceed', result, step: store.requireStep(plan, stepId) }
    } catch (e) {
      store.setStep(planId, stepId, { status: 'error', error: e.message })
      store.addEvent(planId, createEvent({ kind: 'error', sessionId: plan.sessionId, stepId, capability: entry.descriptor.name, payload: { message: e.message, code: e.code } }))
      return { decision: 'error', error: e.message, code: e.code, step: store.requireStep(plan, stepId) }
    }
  }

  /** 顺序跑计划：遇到闸/登录/错误即停链（不悄悄跳过确认）。 */
  async function runPlan(planId, { authenticated } = {}) {
    const plan = store.require(planId)
    const results = []
    for (const step of [...plan.steps]) {
      if (step.status === 'done' || step.status === 'skipped') continue
      const r = await runStep(planId, step.stepId, { authenticated })
      results.push({ stepId: step.stepId, decision: r.decision, skipped: !!r.skipped })
      if (!r.skipped && r.decision !== 'proceed') break
    }
    return { plan: store.get(planId), results }
  }

  /** 确认闸操作：approve 签发 Mandate（可选立即续跑）；reject 跳过该步。 */
  async function gate(planId, stepId, { action, grantedBy = 'user', scope = {}, ttlMs = null, run = true, authenticated } = {}) {
    const plan = store.require(planId)
    const step = store.requireStep(plan, stepId)
    if (action === 'reject') {
      store.setStep(planId, stepId, { status: 'skipped', gate: null })
      store.addEvent(planId, createEvent({ kind: 'progress', sessionId: plan.sessionId, stepId, payload: { message: '用户拒绝了该步骤，已跳过' } }))
      return { action: 'reject', step: store.requireStep(plan, stepId) }
    }
    if (action !== 'approve') throw err('ARG_INVALID', `action 必须是 approve|reject，收到: ${action}`)
    if (step.status !== 'gated' && step.status !== 'login') throw err('STEP_NOT_GATED', '该步骤不在闸上（无需授权）')
    const entry = resolve(step.spec)
    const mandate = store.grant(planId, stepId, { grantedBy, scope, ttlMs, capability: entry.descriptor.name })
    store.setStep(planId, stepId, { status: 'pending', mandate, gate: null, error: null })
    store.addEvent(planId, createEvent({ kind: 'progress', sessionId: plan.sessionId, stepId, capability: entry.descriptor.name, payload: { message: `已签发授权 ${mandate.mandateId}`, mandateId: mandate.mandateId } }))
    if (run) {
      const r = await runStep(planId, stepId, { authenticated })
      return { action: 'approve', mandate, ...r }
    }
    return { action: 'approve', mandate, step: store.requireStep(plan, stepId) }
  }

  /**
   * 借「子会话提供方」（如 capyclaw-suite）发起子代理对话。
   * 只按 produces:'session:subsession' 发现，不硬编码套件名。
   */
  async function spawnSubsession({ title, prompt, cwd, agentPreset, authenticated } = {}) {
    if (!prompt || typeof prompt !== 'string') throw err('ARG_INVALID', 'prompt 必填（子会话的第一条指令）')
    // 排除自己：编排器也声明 session:subsession（委托产出），若不排除会自我递归。
    const entries = discovery.discover({ produces: 'session:subsession' }).filter((e) => e.suite !== selfSuite)
    if (!entries.length) throw err('CAPABILITY_NOT_FOUND', '没有套件声明 session:subsession（安装 capyclaw-suite 后即可发起子会话）')
    const entry = entries[0]
    const gateResult = evaluateGate(entry.descriptor, { authenticated: authenticated ?? defaultAuthenticated })
    if (gateResult.decision !== 'proceed') {
      return { ok: false, decision: gateResult.decision, gate: gateResult.gate || null, auth: gateResult.auth || null, reason: gateResult.reason }
    }
    const result = await dispatcher.callCapability(entry, { title, prompt, cwd, agentPreset })
    return { ok: true, via: entry.descriptor.name, suite: entry.suite, ...(result && typeof result === 'object' ? result : { result }) }
  }

  return {
    resolve, runStep, runPlan, gate, spawnSubsession,
    discover(query = {}) { return discovery.discover(query) },
  }
}
