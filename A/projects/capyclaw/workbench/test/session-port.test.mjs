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
  assert.deepEqual(port.services, { sessionController: false, sessionQuery: false, settings: false })
  await assert.rejects(() => port.createSession({}), (e) => e.code === 'SESSION_SERVICE_UNAVAILABLE')
  await assert.rejects(() => port.listSessions(), (e) => e.code === 'SESSION_SERVICE_UNAVAILABLE')
  await assert.rejects(() => port.describeSettings(), (e) => e.code === 'SESSION_SERVICE_UNAVAILABLE')
})

test('只有 sessions.list 时 listSessions 退回活会话面', async () => {
  const port = createSessionPort({ sessionController: fakeDsh().sessionController, sessions: { async list() { return [{ id: 'live-1' }] } } })
  const items = await port.listSessions()
  assert.equal(items[0].id, 'live-1')
})
