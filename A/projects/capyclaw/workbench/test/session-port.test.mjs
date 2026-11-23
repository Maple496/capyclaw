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

/* 规则③（AI 派发标签）宿主侧待取队列：createSession 是唯一 AI 创建漏斗，
   成功即入队，drainAgentTabs 供固定端点取走。以下是该通道的行为契约。 */
test('规则③：createSession 成功入队，drainAgentTabs 取走即清空', async () => {
  const port = createSessionPort(fakeDsh())
  await port.createSession({ cwd: 'C:/w' })
  assert.deepEqual(port.drainAgentTabs(), { ids: ['session-abc'] }, '创建的会话进入待取队列')
  assert.deepEqual(port.drainAgentTabs(), { ids: [] }, '取走后清空，二次 drain 为空')
})

test('规则③：同一 sessionId 重复创建去重入队', async () => {
  const port = createSessionPort(fakeDsh())
  await port.createSession({ cwd: 'a' })
  await port.createSession({ cwd: 'b' })  // fake 恒返回 session-abc
  assert.deepEqual(port.drainAgentTabs(), { ids: ['session-abc'] }, '去重：只一条')
})

test('规则③：多个不同会话依序入队', async () => {
  let n = 0
  const controller = { async create() { n += 1; return { sessionId: 's-' + n } } }
  const port = createSessionPort({ sessionController: controller })
  await port.createSession({}); await port.createSession({}); await port.createSession({})
  assert.deepEqual(port.drainAgentTabs(), { ids: ['s-1', 's-2', 's-3'] })
})

test('规则③：create 失败不入队', async () => {
  const controller = { async create() { throw new Error('boom') } }
  const port = createSessionPort({ sessionController: controller })
  await assert.rejects(() => port.createSession({}))
  assert.deepEqual(port.drainAgentTabs(), { ids: [] }, '失败 ⇒ 不入队')
})

test('规则③：队列上限防无界增长（保留最近 200）', async () => {
  let n = 0
  const controller = { async create() { n += 1; return { sessionId: 's-' + n } } }
  const port = createSessionPort({ sessionController: controller })
  for (let i = 0; i < 205; i += 1) await port.createSession({})
  const { ids } = port.drainAgentTabs()
  assert.equal(ids.length, 200, '上限 200')
  assert.equal(ids[0], 's-6', '丢弃最旧 5 条')
  assert.equal(ids[ids.length - 1], 's-205', '保留最新')
})

/* 规则④（宿主新会话探测）宿主侧待取队列：session-watch 差分发现的新会话经
   noteHostTabs 入队，drainHostTabs 供固定端点 /host-pending 取走。与 agent 队列
   相互独立。以下是该通道的行为契约。 */
test('规则④：noteHostTabs 入队，drainHostTabs 取走即清空', () => {
  const port = createSessionPort(fakeDsh())
  port.noteHostTabs(['fork-1', 'fork-2'])
  assert.deepEqual(port.drainHostTabs(), { ids: ['fork-1', 'fork-2'] }, '探测到的新会话进入待取队列')
  assert.deepEqual(port.drainHostTabs(), { ids: [] }, '取走后清空，二次 drain 为空')
})

test('规则④：去重 + 过滤非法 id（非字符串/空串）', () => {
  const port = createSessionPort(fakeDsh())
  port.noteHostTabs(['fork-1', 'fork-1', '', null, 42, 'fork-2'])
  assert.deepEqual(port.drainHostTabs(), { ids: ['fork-1', 'fork-2'] }, '去重且只收非空字符串')
})

test('规则④：非数组入参安全忽略', () => {
  const port = createSessionPort(fakeDsh())
  port.noteHostTabs(null)
  port.noteHostTabs(undefined)
  port.noteHostTabs('fork-1')
  assert.deepEqual(port.drainHostTabs(), { ids: [] }, '非数组 ⇒ 不入队')
})

test('规则④：host 队列与 agent 队列相互独立', async () => {
  const port = createSessionPort(fakeDsh())
  await port.createSession({ cwd: 'C:/w' })   // agent 队列
  port.noteHostTabs(['fork-1'])               // host 队列
  assert.deepEqual(port.drainHostTabs(), { ids: ['fork-1'] }, 'host drain 只取 host')
  assert.deepEqual(port.drainAgentTabs(), { ids: ['session-abc'] }, 'agent drain 只取 agent')
})

test('规则④：队列上限防无界增长（保留最近 200）', () => {
  const port = createSessionPort(fakeDsh())
  const ids = []
  for (let i = 1; i <= 205; i += 1) ids.push('h-' + i)
  port.noteHostTabs(ids)
  const drained = port.drainHostTabs().ids
  assert.equal(drained.length, 200, '上限 200')
  assert.equal(drained[0], 'h-6', '丢弃最旧 5 条')
  assert.equal(drained[drained.length - 1], 'h-205', '保留最新')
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
