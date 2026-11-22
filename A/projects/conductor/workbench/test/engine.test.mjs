/* conductor 引擎单测：fake discovery/dispatcher，验证闸是唯一入口、停链、Mandate、子会话发现。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPlanStore } from '../lib/plan-store.mjs'
import { createConductorEngine } from '../lib/engine.mjs'

function fakeDiscovery(descriptors) {
  const entries = descriptors.map((d) => ({ descriptor: d, suite: d.suite || 'demo', baseUrl: 'http://127.0.0.1:9', registeredAt: Date.now() }))
  const match = (list, type) => list.some((t) => t === type || (t.endsWith('/*') && type.startsWith(t.slice(0, -1))))
  return {
    discover(q = {}) {
      return entries.filter((e) => {
        const d = e.descriptor
        if (q.name && d.name !== q.name) return false
        if (q.suite && d.suite !== q.suite) return false
        if (q.produces && !match(d.produces || [], q.produces)) return false
        if (q.consumes && !match(d.consumes || [], q.consumes)) return false
        return true
      })
    },
    catalog() { return [...entries] },
  }
}

function fakeDispatcher() {
  const calls = []
  return {
    calls,
    async callCapability(entry, args) {
      calls.push({ name: entry.descriptor.name, args })
      return { ok: true, echo: entry.descriptor.name, args }
    },
  }
}

const lowRisk = { name: 'demo.read', capability: 'read', suite: 'demo', controlMode: 'interface', kind: 'read', produces: ['result:data'], risk: 'low', confirm: false }
const highRisk = { name: 'demo.publish', capability: 'publish', suite: 'demo', controlMode: 'interface', kind: 'write', produces: ['result:url'], risk: 'high', confirm: true }
const loginNeeded = { name: 'demo.post', capability: 'post', suite: 'demo', controlMode: 'browser', kind: 'write', auth: 'browser:session', risk: 'low', confirm: false }

function setup(descriptors = [lowRisk, highRisk], opts = {}) {
  const store = createPlanStore({ workStore: opts.workStore || null })
  const dispatcher = fakeDispatcher()
  const engine = createConductorEngine({ discovery: fakeDiscovery(descriptors), dispatcher, store, authenticated: opts.authenticated })
  return { store, dispatcher, engine }
}

test('resolve：名字 > 产出类型 > 语义能力；找不到诚实报错', () => {
  const { engine } = setup()
  assert.equal(engine.resolve({ name: 'demo.publish' }).descriptor.name, 'demo.publish')
  assert.equal(engine.resolve({ produces: 'result:url' }).descriptor.name, 'demo.publish')
  assert.equal(engine.resolve({ capability: 'publish' }).descriptor.name, 'demo.publish')
  assert.throws(() => engine.resolve({ name: 'nope' }), (e) => e.code === 'CAPABILITY_NOT_FOUND')
})

test('低风险步骤直接执行；高风险无 Mandate 停在确认闸（调度器零调用）', async () => {
  const { store, dispatcher, engine } = setup()
  const plan = store.create({ title: 't', steps: [{ name: 'demo.read', args: { q: 1 } }, { name: 'demo.publish', args: { url: 'x' }, preview: '发布到外站' }] })
  const r = await engine.runPlan(plan.planId)
  assert.equal(r.results[0].decision, 'proceed')
  assert.equal(r.results[1].decision, 'confirm')
  assert.equal(r.plan.status, 'gated')
  assert.equal(dispatcher.calls.length, 1) // 只跑了低风险那步
  assert.equal(r.plan.steps[1].gate.capability, 'demo.publish')
  assert.equal(r.plan.steps[1].gate.preview, '发布到外站')
})

test('approve 签发不可变 Mandate 并续跑；reject 跳过', async () => {
  const { store, dispatcher, engine } = setup()
  const plan = store.create({ title: 't', sessionId: 'sess-1', steps: [{ name: 'demo.publish', args: {} }] })
  const stepId = plan.steps[0].stepId
  await engine.runStep(plan.planId, stepId)
  const approved = await engine.gate(plan.planId, stepId, { action: 'approve', grantedBy: 'user' })
  assert.equal(approved.decision, 'proceed')
  assert.ok(approved.mandate.mandateId.startsWith('mdt_'))
  assert.equal(approved.mandate.sessionId, 'sess-1')
  assert.ok(Object.isFrozen(approved.mandate))
  assert.equal(dispatcher.calls.length, 1)
  assert.equal(store.get(plan.planId).status, 'done')

  const plan2 = store.create({ title: 't2', steps: [{ name: 'demo.publish', args: {} }] })
  await engine.runStep(plan2.planId, plan2.steps[0].stepId)
  const rejected = await engine.gate(plan2.planId, plan2.steps[0].stepId, { action: 'reject' })
  assert.equal(rejected.step.status, 'skipped')
  assert.equal(dispatcher.calls.length, 1) // reject 不触发调度
  assert.equal(store.get(plan2.planId).status, 'done')
})

test('不在闸上的步骤 approve → STEP_NOT_GATED；Mandate 钉产物：产物不符仍 gated', async () => {
  const { store, engine } = setup()
  const plan = store.create({ title: 't', steps: [{ name: 'demo.read', args: {} }] })
  await assert.rejects(() => engine.gate(plan.planId, plan.steps[0].stepId, { action: 'approve' }), (e) => e.code === 'STEP_NOT_GATED')

  const plan2 = store.create({ title: 't2', steps: [{ name: 'demo.publish', args: {}, artifactIds: ['art_b'] }] })
  const sid = plan2.steps[0].stepId
  await engine.runStep(plan2.planId, sid)
  // 授权只钉 art_a，但步骤要 art_b → mandate 不覆盖 → 仍 gated
  await engine.gate(plan2.planId, sid, { action: 'approve', scope: { artifactIds: ['art_a'] }, run: true })
  assert.equal(store.get(plan2.planId).steps[0].status, 'gated')
})

test('登录闸：未登录暂停（login），登录后重跑 proceed；不崩链', async () => {
  const { store, dispatcher, engine } = setup([loginNeeded, lowRisk])
  const plan = store.create({ title: 't', steps: [{ name: 'demo.post', args: {} }, { name: 'demo.read', args: {} }] })
  const r1 = await engine.runPlan(plan.planId)
  assert.equal(r1.results[0].decision, 'login')
  assert.equal(r1.plan.status, 'login')
  assert.equal(dispatcher.calls.length, 0)
  const r2 = await engine.runPlan(plan.planId, { authenticated: true })
  assert.equal(r2.results[0].decision, 'proceed')
  assert.equal(r2.results[1].decision, 'proceed')
  assert.equal(store.get(plan.planId).status, 'done')
})

test('调度失败 → error 事件 + 停链；done 步骤重跑跳过', async () => {
  const store = createPlanStore()
  const dispatcher = { async callCapability() { const e = new Error('上游 500'); e.code = 'DISPATCH_FAILED'; throw e } }
  const engine = createConductorEngine({ discovery: fakeDiscovery([lowRisk]), dispatcher, store })
  const plan = store.create({ title: 't', steps: [{ name: 'demo.read', args: {} }, { name: 'demo.read', args: {} }] })
  const r = await engine.runPlan(plan.planId)
  assert.equal(r.results[0].decision, 'error')
  assert.equal(r.plan.status, 'error')
  assert.ok(plan.events.some((e) => e.kind === 'error'))
  // 手动置 done 后重跑应跳过
  store.setStep(plan.planId, plan.steps[0].stepId, { status: 'done' })
  const again = await engine.runStep(plan.planId, plan.steps[0].stepId)
  assert.equal(again.skipped, true)
})

test('spawnSubsession：按 session:subsession 发现，不硬编码套件名', async () => {
  const subsessionProvider = { name: 'any.session.open', capability: 'session.open', suite: 'whatever', controlMode: 'interface', kind: 'control', produces: ['session:subsession'], risk: 'low', confirm: false }
  const { dispatcher, engine } = setup([subsessionProvider])
  const r = await engine.spawnSubsession({ title: '调研', prompt: '开始', cwd: 'C:/tmp' })
  assert.equal(r.ok, true)
  assert.equal(r.suite, 'whatever')
  assert.equal(dispatcher.calls[0].name, 'any.session.open')
  assert.equal(dispatcher.calls[0].args.prompt, '开始')
  await assert.rejects(() => engine.spawnSubsession({ title: 'x' }), (e) => e.code === 'ARG_INVALID')
  const empty = createConductorEngine({ discovery: fakeDiscovery([]), dispatcher, store: createPlanStore() })
  await assert.rejects(() => empty.spawnSubsession({ prompt: 'x' }), (e) => e.code === 'CAPABILITY_NOT_FOUND')
})

test('计划存储：校验/事件游标/状态重算/作品化镜像', () => {
  const journal = []
  const works = new Map()
  const fakeWorkStore = {
    ensureWork(w) { works.set(w.id, w); return w },
    writeState(id, doc) { works.get(id).state = doc },
    appendJournal(id, ev) { journal.push({ id, ...ev }) },
  }
  const store = createPlanStore({ workStore: fakeWorkStore })
  assert.throws(() => store.create({ steps: [] }), (e) => e.code === 'ARG_INVALID')
  assert.throws(() => store.create({ steps: [{ args: {} }] }), (e) => e.code === 'ARG_INVALID')
  const plan = store.create({ title: '作品化', sessionId: 's1', steps: [{ name: 'demo.read', args: {} }] })
  assert.ok(works.has(plan.planId))
  assert.equal(works.get(plan.planId).suite, 'conductor')
  assert.equal(works.get(plan.planId).kind, 'plan')
  const ev1 = store.events(plan.planId, 0)
  assert.equal(ev1.cursor, 1)
  assert.equal(store.events(plan.planId, ev1.cursor).events.length, 0)
  store.setStep(plan.planId, plan.steps[0].stepId, { status: 'gated' })
  assert.equal(store.get(plan.planId).status, 'gated')
  store.setStep(plan.planId, plan.steps[0].stepId, { status: 'done' })
  assert.equal(store.get(plan.planId).status, 'done')
  assert.ok(journal.some((j) => j.type === 'conductor.progress'))
  assert.throws(() => store.require('plan_nope'), (e) => e.code === 'PLAN_NOT_FOUND')
})
