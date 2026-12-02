/**
 * 编排闸 / Mandate / 统一事件测试（Phase3）。
 * 跑法：node --test --test-isolation=none test/orchestration.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  evaluateGate, createMandate, mandateCovers, createEvent, createStep, EVENT_KINDS,
} from '../src/orchestration.mjs'

const publish = { name: 'bilibili.publish', capability: 'external.publish', controlMode: 'browser', kind: 'write', risk: 'high', confirm: true, auth: 'bilibili:login' }
const exportPptx = { name: 'ppt_export_pptx', capability: 'artifact.export', controlMode: 'interface', kind: 'write', risk: 'low', confirm: false, auth: null }
const readTool = { name: 'browser_snapshot', capability: 'page.observe', controlMode: 'browser', kind: 'read', risk: 'low', confirm: false, auth: null }

test('低风险读能力直接 proceed', () => {
  assert.equal(evaluateGate(readTool, {}).decision, 'proceed')
  assert.equal(evaluateGate(exportPptx, {}).decision, 'proceed')
})

test('高风险无授权 → confirm 闸（带预览，不悄悄执行）', () => {
  const r = evaluateGate(publish, { authenticated: true, sessionId: 's1', preview: { title: 'demo' } })
  assert.equal(r.decision, 'confirm')
  assert.equal(r.gate.kind, 'confirm')
  assert.equal(r.gate.capability, 'bilibili.publish')
  assert.deepEqual(r.gate.preview, { title: 'demo' })
  assert.ok(r.gate.gateId.startsWith('gate_'))
})

test('auth 必需且未登录 → login（暂停该步，不崩链）', () => {
  const r = evaluateGate(publish, { authenticated: false })
  assert.equal(r.decision, 'login')
  assert.equal(r.auth, 'bilibili:login')
  // 登录状态未知也按未登录处理（安全默认）
  assert.equal(evaluateGate(publish, {}).decision, 'login')
})

test('有效 Mandate 覆盖高风险 → proceed 并带 mandateId', () => {
  const m = createMandate({ capability: 'bilibili.publish', grantedBy: 'user', sessionId: 's1' })
  const r = evaluateGate(publish, { authenticated: true, sessionId: 's1', mandate: m })
  assert.equal(r.decision, 'proceed')
  assert.equal(r.mandateId, m.mandateId)
})

test('Mandate 不可变：冻结，改写抛错', () => {
  const m = createMandate({ capability: 'x', grantedBy: 'user', sessionId: 's1' })
  assert.ok(Object.isFrozen(m))
  assert.ok(Object.isFrozen(m.scope))
  assert.throws(() => { m.capability = 'y' }, TypeError)
})

test('createMandate 必填校验', () => {
  assert.throws(() => createMandate({}), /capability/)
  assert.throws(() => createMandate({ capability: 'x' }), /grantedBy/)
  assert.throws(() => createMandate({ capability: 'x', grantedBy: 'u' }), /sessionId/)
  assert.throws(() => createMandate({ capability: 'x', grantedBy: 'u', sessionId: 's', ttlMs: -1 }), /ttlMs/)
})

test('mandateCovers：能力/会话/过期/产物范围', () => {
  const now = 1_000_000
  const m = createMandate({ capability: 'bilibili.publish', grantedBy: 'u', sessionId: 's1', scope: { artifactIds: ['art_a'] }, ttlMs: 60_000, now })
  assert.equal(mandateCovers(m, publish, { now, sessionId: 's1', artifactIds: ['art_a'] }), true)
  // 能力对不上（按 capability 字段匹配也可以）
  assert.equal(mandateCovers(m, { name: 'other', capability: 'bilibili.publish' }, { now, sessionId: 's1', artifactIds: ['art_a'] }), true)
  assert.equal(mandateCovers(m, { name: 'other', capability: 'other' }, { now, sessionId: 's1' }), false)
  // 换会话失效
  assert.equal(mandateCovers(m, publish, { now, sessionId: 's2', artifactIds: ['art_a'] }), false)
  // 过期失效
  assert.equal(mandateCovers(m, publish, { now: now + 60_000, sessionId: 's1', artifactIds: ['art_a'] }), false)
  // 产物不在授权范围
  assert.equal(mandateCovers(m, publish, { now, sessionId: 's1', artifactIds: ['art_b'] }), false)
  assert.equal(mandateCovers(m, publish, { now, sessionId: 's1', artifactIds: [] }), false)
  // 无范围限制的 mandate 不查产物
  const wide = createMandate({ capability: 'bilibili.publish', grantedBy: 'u', sessionId: 's1', now })
  assert.equal(mandateCovers(wide, publish, { now, sessionId: 's1' }), true)
})

test('统一事件：kind 词表 + 冻结 + 字段', () => {
  assert.deepEqual([...EVENT_KINDS], ['progress', 'artifact', 'confirm', 'login', 'result', 'error'])
  const e = createEvent({ kind: 'artifact', sessionId: 's1', stepId: 'st1', capability: 'ppt_export_pptx', payload: { artifactId: 'art_a' } })
  assert.ok(e.eventId.startsWith('evt_'))
  assert.equal(e.kind, 'artifact')
  assert.ok(Object.isFrozen(e))
  assert.throws(() => createEvent({ kind: 'bogus' }), /kind/)
})

test('步骤模型：两种操控模式同构', () => {
  const s1 = createStep({ capability: 'ppt_export_pptx', controlMode: 'interface', inputs: ['artifact:deck'], outputs: ['artifact:file/pptx'], sessionId: 's1' })
  const s2 = createStep({ capability: 'browser_upload', controlMode: 'browser', inputs: ['artifact:file/pptx'], sessionId: 's1' })
  assert.ok(s1.stepId.startsWith('step_'))
  assert.equal(s1.status, 'pending')
  assert.equal(s2.controlMode, 'browser')
  assert.ok(Object.isFrozen(s1.inputs))
  assert.throws(() => createStep({}), /capability/)
})
