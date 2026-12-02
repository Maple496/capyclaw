/* session-port 单测：fake DSH 服务注入，验证收敛口径与优雅降级。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionPort } from '../lib/session-port.mjs'

function fakeDsh() {
  const calls = { create: [], prompt: [], cancel: [], update: [] }
  const sessionController = {
    async create(request) { calls.create.push(request); return { sessionId: 'session-abc', agentPreset: request.agentPreset } },
    async prompt(request, signal) { calls.prompt.push(request); return { accepted: true } },
    async cancel(request) { calls.cancel.push(request) },
  }
  const sessionQuery = {
    async listSessions() { return [{ sessionId: 'session-abc', title: '旧会话' }] },
    async readSession(id) { return { sessionId: id, events: [{ type: 'text', text: 'hi' }] } },
  }
  const settings = {
    async describe(options) { return { snapshot: true, options } },
    async update(ns, patch, rev) { calls.update.push({ ns, patch, rev }); return { ns, merged: patch, revision: 'r2' } },
  }
  return { sessionController, sessionQuery, settings, calls }
}

test('createSession 透传 cwd/agentPreset，返回 sessionId', async () => {
  const dsh = fakeDsh()
  const port = createSessionPort(dsh)
  assert.equal(port.available, true)
  const r = await port.createSession({ cwd: 'C:/work', agentPreset: 'coder' })
  assert.equal(r.sessionId, 'session-abc')
  assert.deepEqual(dsh.calls.create[0], { cwd: 'C:/work', agentPreset: 'coder' })
})

test('cwd 与 workspaceId 互斥 → ARG_INVALID', async () => {
  const port = createSessionPort(fakeDsh())
  await assert.rejects(() => port.createSession({ cwd: 'a', workspaceId: 'b' }), (e) => e.code === 'ARG_INVALID')
})

test('prompt 自铸 requestId，content 规范化为 text 块', async () => {
  const dsh = fakeDsh()
  const port = createSessionPort(dsh)
  const r = await port.prompt({ sessionId: 'session-abc', text: '干活' })
  assert.equal(r.accepted, true)
  const req = dsh.calls.prompt[0]
  assert.ok(req.requestId && req.requestId.length >= 32)
  assert.equal(req.sessionId, 'session-abc')
  assert.equal(req.mode, 'queue')
  assert.deepEqual(req.content, [{ type: 'text', text: '干活' }])
})

test('prompt 缺 sessionId → ARG_INVALID', async () => {
  const port = createSessionPort(fakeDsh())
  await assert.rejects(() => port.prompt({ text: 'x' }), (e) => e.code === 'ARG_INVALID')
})

test('listSessions 优先 sessionQuery；readSession 透传', async () => {
  const port = createSessionPort(fakeDsh())
  const items = await port.listSessions()
  assert.equal(items[0].sessionId, 'session-abc')
  const t = await port.readSession('session-abc')
  assert.equal(t.events.length, 1)
})

test('cancel best-effort：无 cancel 方法也返回 cancelled', async () => {
  const dsh = fakeDsh()
  delete dsh.sessionController.cancel
  const port = createSessionPort(dsh)
  const r = await port.cancel('session-abc')
  assert.equal(r.cancelled, true)
})

test('设置 describe/update 透传 ns/patch/revision', async () => {
  const dsh = fakeDsh()
  const port = createSessionPort(dsh)
  const snap = await port.describeSettings({ ns: 'desktop' })
  assert.equal(snap.snapshot, true)
  const r = await port.updateSettings({ ns: 'desktop', patch: { theme: 'dark' }, expectedRevision: 'r1' })
  assert.equal(r.revision, 'r2')
  assert.deepEqual(dsh.calls.update[0], { ns: 'desktop', patch: { theme: 'dark' }, rev: 'r1' })
})

test('updateSettings 缺 ns → ARG_INVALID', async () => {
  const port = createSessionPort(fakeDsh())
  await assert.rejects(() => port.updateSettings({ patch: {} }), (e) => e.code === 'ARG_INVALID')
})

test('宿主缺服务 → SESSION_SERVICE_UNAVAILABLE（不静默假成功）', async () => {
  const port = createSessionPort({})
  assert.equal(port.available, false)
  assert.deepEqual(port.services, { sessionController: false, sessionQuery: false, settings: false, workspaceRegistry: false })
  await assert.rejects(() => port.createSession({}), (e) => e.code === 'SESSION_SERVICE_UNAVAILABLE')
  await assert.rejects(() => port.listSessions(), (e) => e.code === 'SESSION_SERVICE_UNAVAILABLE')
  await assert.rejects(() => port.describeSettings(), (e) => e.code === 'SESSION_SERVICE_UNAVAILABLE')
})

test('只有 sessions.list 时 listSessions 退回活会话面', async () => {
  const port = createSessionPort({ sessionController: fakeDsh().sessionController, sessions: { async list() { return [{ id: 'live-1' }] } } })
  const items = await port.listSessions()
  assert.equal(items[0].id, 'live-1')
})

/* 规则③（AI 派发标签）：createSession 是唯一 AI 创建漏斗，成功后直接以 'agent'
   来源写宿主唯一真源（admitTab）。2026-11-25 收敛真源后不再有队列+drain 中转。 */
function admitSpy() {
  const admitted = []
  return { admitted, admitTab: () => (id, source) => admitted.push({ id, source }) }
}

test('规则③：createSession 成功 ⇒ 直接以 agent 来源写真源', async () => {
  const spy = admitSpy()
  const port = createSessionPort({ ...fakeDsh(), admitTab: spy.admitTab })
  await port.createSession({ cwd: 'C:/w' })
  assert.deepEqual(spy.admitted, [{ id: 'session-abc', source: 'agent' }])
})

test('规则③：多个会话依序写真源，来源恒为 agent', async () => {
  let n = 0
  const controller = { async create() { n += 1; return { sessionId: 's-' + n } } }
  const spy = admitSpy()
  const port = createSessionPort({ sessionController: controller, admitTab: spy.admitTab })
  await port.createSession({}); await port.createSession({}); await port.createSession({})
  assert.deepEqual(spy.admitted.map(a => a.id), ['s-1', 's-2', 's-3'])
  assert.ok(spy.admitted.every(a => a.source === 'agent'), '来源只能是 agent')
})

test('规则③：create 失败 ⇒ 不写真源', async () => {
  const controller = { async create() { throw new Error('boom') } }
  const spy = admitSpy()
  const port = createSessionPort({ sessionController: controller, admitTab: spy.admitTab })
  await assert.rejects(() => port.createSession({}))
  assert.deepEqual(spy.admitted, [])
})

test('规则③：真源写入抛错不影响创建结果（best-effort）', async () => {
  const port = createSessionPort({ ...fakeDsh(), admitTab: () => () => { throw new Error('store down') } })
  const r = await port.createSession({ cwd: 'C:/w' })
  assert.equal(r.sessionId, 'session-abc')
})

test('规则③：无真源（admitTab 缺席）⇒ 创建照常，不崩', async () => {
  const port = createSessionPort(fakeDsh())
  const r = await port.createSession({ cwd: 'C:/w' })
  assert.equal(r.sessionId, 'session-abc')
})

test('规则③：不再暴露 drainAgentTabs 中转面', () => {
  const port = createSessionPort(fakeDsh())
  assert.equal(typeof port.drainAgentTabs, 'undefined', '队列中转已删除')
})

/* 工作区登记：只传 cwd 的创建 DSH 不登记工作区成员（落「未分组」），createSession
   成功后按 cwd 补登记进匹配的已存在工作区。以下是该行为契约。 */
function fakeRegistry(path = 'C:/work/dev') {
  const attached = []
  const ws = { path, sessionIds: [], attachSession: async (id) => { attached.push(id); ws.sessionIds.push(id) } }
  return { registry: { list: () => [ws] }, ws, attached }
}

test('工作区登记：cwd 创建成功后登记进匹配的已存在工作区', async () => {
  const dsh = fakeDsh()
  const { registry, attached } = fakeRegistry('C:/work')
  const port = createSessionPort({ ...dsh, workspaceRegistry: registry })
  const r = await port.createSession({ cwd: 'C:/work' })
  assert.equal(r.sessionId, 'session-abc')
  assert.deepEqual(attached, ['session-abc'], '新会话被登记进 cwd 匹配的工作区')
  assert.equal(port.services.workspaceRegistry, true)
})

test('工作区登记：分隔符/尾斜杠差异仍匹配', async () => {
  const dsh = fakeDsh()
  const { registry, attached } = fakeRegistry('C:/work/dev')
  const port = createSessionPort({ ...dsh, workspaceRegistry: registry })
  await port.createSession({ cwd: 'C:\\work\\dev/' })
  assert.deepEqual(attached, ['session-abc'])
})

test('工作区登记：传 workspaceId 时不重复登记（DSH 已登记）', async () => {
  const dsh = fakeDsh()
  const { registry, attached } = fakeRegistry()
  const port = createSessionPort({ ...dsh, workspaceRegistry: registry })
  await port.createSession({ workspaceId: 'ws-1' })
  assert.deepEqual(attached, [], 'workspaceId 路径 ⇒ 不做补登记')
})

test('工作区登记：cwd 无匹配工作区 ⇒ 不登记、不新建，创建仍成功', async () => {
  const dsh = fakeDsh()
  const { registry, attached } = fakeRegistry('C:/other')
  const port = createSessionPort({ ...dsh, workspaceRegistry: registry })
  const r = await port.createSession({ cwd: 'C:/work' })
  assert.equal(r.sessionId, 'session-abc')
  assert.deepEqual(attached, [], '无匹配 ⇒ 保持未分组，不擅自新建工作区')
})

test('工作区登记：无 workspaceRegistry 服务 ⇒ 创建照常（优雅降级）', async () => {
  const port = createSessionPort(fakeDsh())
  const r = await port.createSession({ cwd: 'C:/work' })
  assert.equal(r.sessionId, 'session-abc')
  assert.equal(port.services.workspaceRegistry, false)
})

test('工作区登记：attachSession 抛错不阻断创建（best-effort）', async () => {
  const dsh = fakeDsh()
  const registry = { list: () => [{ path: 'C:/work', sessionIds: [], attachSession: async () => { throw new Error('cwd mismatch') } }] }
  const port = createSessionPort({ ...dsh, workspaceRegistry: registry })
  const r = await port.createSession({ cwd: 'C:/work' })
  assert.equal(r.sessionId, 'session-abc', '登记失败 ⇒ 创建结果不受影响')
})

test('服务懒解析：装配早于服务注册也不丢（resolver 函数，2026-11-23 回归）', async () => {
  const dsh = fakeDsh()
  let controllerReady = false
  let registryReady = false
  const attached = []
  const registry = { list: () => [{ path: 'C:/work', sessionIds: [], attachSession: async (id) => { attached.push(id) } }] }
  const port = createSessionPort({
    sessionController: () => (controllerReady ? dsh.sessionController : null),
    sessionQuery: () => dsh.sessionQuery,
    settings: () => dsh.settings,
    workspaceRegistry: () => (registryReady ? registry : null),
  })
  assert.equal(port.available, false, '服务未注册 ⇒ available=false')
  assert.equal(port.services.workspaceRegistry, false)
  await assert.rejects(() => port.createSession({ cwd: 'C:/work' }), (e) => e.code === 'SESSION_SERVICE_UNAVAILABLE')
  controllerReady = true
  registryReady = true
  assert.equal(port.available, true, '服务晚注册 ⇒ available 翻真（不被一次性快照定格）')
  assert.equal(port.services.workspaceRegistry, true)
  const r = await port.createSession({ cwd: 'C:/work' })
  assert.equal(r.sessionId, 'session-abc')
  assert.deepEqual(attached, ['session-abc'], '晚注册的 workspaceRegistry 也用于登记')
})
