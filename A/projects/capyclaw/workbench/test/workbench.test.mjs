/* capyclaw-workbench 集成测试：真 tool-host + service-host，fake 会话端口。
 * 验证 HTTP 路由 / MCP 工具面 / 描述符发布与发现 / 嵌入客户端 / 错误码。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { validateCapabilityDescriptor } from '@capyclaw/suite-kit/capability'
import { createCapyclawWorkbench } from '../lib/workbench.mjs'

function fakeSessionPort() {
  const sessions = new Map()
  const settingsStore = {}
  return {
    available: true,
    services: { sessionController: true, sessionQuery: true, settings: true },
    async createSession({ cwd, workspaceId, agentPreset } = {}) {
      if (cwd && workspaceId) { const e = new Error('互斥'); e.code = 'ARG_INVALID'; throw e }
      const id = 'session-' + Math.random().toString(16).slice(2, 10)
      sessions.set(id, { sessionId: id, cwd: cwd || null, agentPreset: agentPreset || null, events: [] })
      return { sessionId: id, agentPreset: agentPreset || null }
    },
    async prompt({ sessionId, text, mode = 'queue' } = {}) {
      const s = sessions.get(sessionId)
      if (!s) { const e = new Error('会话不存在'); e.code = 'ARG_INVALID'; throw e }
      s.events.push({ type: 'text', text: String(text ?? ''), mode })
      return { accepted: true, sessionId }
    },
    async listSessions() { return [...sessions.values()] },
    async readSession(id) { return sessions.get(id) || null },
    async cancel(id) { return { sessionId: id, cancelled: true } },
    async describeSettings() { return { ...settingsStore } },
    async updateSettings({ ns, patch }) { settingsStore[ns] = { ...(settingsStore[ns] || {}), ...patch }; return settingsStore[ns] },
  }
}

async function setup(t) {
  const toolHost = createToolHost({})
  const serviceHost = createServiceHost({})
  const sessionPort = fakeSessionPort()
  const wb = createCapyclawWorkbench({ toolHost, serviceHost, sessionPort, config: { mountPath: '/capyclaw/capyclaw' } })
  const dir = mkdtempSync(path.join(tmpdir(), 'capyclaw-test-'))
  const listening = await wb.app.listen({ port: 0, hostDir: dir })
  t.after(() => wb.app.close())
  return { wb, toolHost, sessionPort, base: listening.url }
}

async function jfetch(base, route, { method = 'GET', body } = {}) {
  const opt = { method, headers: {} }
  if (body !== undefined) { opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body) }
  const res = await fetch(base + route, opt)
  let data = null
  try { data = await res.json() } catch { /* 非 JSON */ }
  return { status: res.status, data }
}

test('工具面：7 个 capyclaw_* 工具，2 个能力组', async (t) => {
  const { wb } = await setup(t)
  const names = wb.registry.TOOLS.map((x) => x.name).sort()
  assert.deepEqual(names, [
    'capyclaw_close_session', 'capyclaw_list_sessions', 'capyclaw_open_session',
    'capyclaw_send_message', 'capyclaw_session_transcript', 'capyclaw_settings_get', 'capyclaw_settings_set',
  ])
  assert.deepEqual(wb.registry.CAPABILITIES.map((c) => c.id).sort(), ['capyclaw.sessions', 'capyclaw.settings'])
})

test('HTTP 会话闭环：创建(带启动消息)→列表→追加消息→转录→关闭', async (t) => {
  const { base } = await setup(t)
  const created = await jfetch(base, '/api/sessions', { method: 'POST', body: { title: '调研', prompt: '开始调研' } })
  assert.equal(created.status, 200)
  assert.ok(created.data.sessionId)
  assert.equal(created.data.title, '调研')
  assert.equal(created.data.accepted, true)
  const id = created.data.sessionId

  const list = await jfetch(base, '/api/sessions')
  const item = list.data.items.find((x) => x.sessionId === id)
  assert.equal(item.title, '调研')
  assert.equal(item.parent, 'capyclaw')

  const prompted = await jfetch(base, '/api/sessions/prompt', { method: 'POST', body: { sessionId: id, text: '继续' } })
  assert.equal(prompted.data.accepted, true)

  const transcript = await jfetch(base, '/api/sessions/transcript?sessionId=' + encodeURIComponent(id))
  assert.equal(transcript.data.transcript.events.length, 2)

  const closed = await jfetch(base, '/api/sessions/close', { method: 'POST', body: { sessionId: id } })
  assert.equal(closed.data.closed, true)
  const after = await jfetch(base, '/api/sessions')
  assert.equal(after.data.items.find((x) => x.sessionId === id).closed, true)
})

test('HTTP 设置：读快照 + 稀疏合并更新', async (t) => {
  const { base } = await setup(t)
  const updated = await jfetch(base, '/api/settings', { method: 'POST', body: { ns: 'desktop', patch: { theme: 'dark' } } })
  assert.equal(updated.status, 200)
  assert.deepEqual(updated.data.value, { theme: 'dark' })
  const snap = await jfetch(base, '/api/settings')
  assert.deepEqual(snap.data.settings.desktop, { theme: 'dark' })
})

test('HTTP 错误码：ARG_INVALID→400，服务不可用→503', async (t) => {
  const { base } = await setup(t)
  const bad = await jfetch(base, '/api/sessions/prompt', { method: 'POST', body: { sessionId: 'nope', text: 'x' } })
  assert.equal(bad.status, 400)
  assert.equal(bad.data.code, 'ARG_INVALID')

  const toolHost = createToolHost({})
  const serviceHost = createServiceHost({})
  const unavailablePort = {
    available: false, services: { sessionController: false, sessionQuery: false, settings: false },
    async listSessions() { const e = new Error('无服务'); e.code = 'SESSION_SERVICE_UNAVAILABLE'; throw e },
    async describeSettings() { const e = new Error('无服务'); e.code = 'SESSION_SERVICE_UNAVAILABLE'; throw e },
    async createSession() { const e = new Error('无服务'); e.code = 'SESSION_SERVICE_UNAVAILABLE'; throw e },
    async prompt() { const e = new Error('无服务'); e.code = 'SESSION_SERVICE_UNAVAILABLE'; throw e },
    async readSession() { const e = new Error('无服务'); e.code = 'SESSION_SERVICE_UNAVAILABLE'; throw e },
    async cancel() { const e = new Error('无服务'); e.code = 'SESSION_SERVICE_UNAVAILABLE'; throw e },
    async updateSettings() { const e = new Error('无服务'); e.code = 'SESSION_SERVICE_UNAVAILABLE'; throw e },
  }
  const wb2 = createCapyclawWorkbench({ toolHost, serviceHost, sessionPort: unavailablePort })
  const dir = mkdtempSync(path.join(tmpdir(), 'capyclaw-test-'))
  const l2 = await wb2.app.listen({ port: 0, hostDir: dir })
  t.after(() => wb2.app.close())
  const un = await jfetch(l2.url, '/api/settings')
  assert.equal(un.status, 503)
  assert.equal(un.data.code, 'SESSION_SERVICE_UNAVAILABLE')
})

test('MCP：tools/list 7 工具；tools/call 返回可解析 JSON（含 sessionId）', async (t) => {
  const { base } = await setup(t)
  const rpc = (method, params, id = 1) => jfetch(base, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id, method, params } })
  const listed = await rpc('tools/list', {})
  assert.equal(listed.data.result.tools.length, 7)
  const called = await rpc('tools/call', { name: 'capyclaw_open_session', arguments: { title: '子任务', prompt: '跑起来' } }, 2)
  assert.ok(!called.data.result.isError)
  const payload = JSON.parse(called.data.result.content[0].text)
  assert.equal(payload.ok, true)
  assert.ok(payload.sessionId)
  assert.equal(payload.accepted, true)
})

test('描述符发布→按 produces 发现（conductor 的接线点）', async (t) => {
  const { wb, toolHost, base } = await setup(t)
  const registered = wb.publishDescriptors(base, { validate: validateCapabilityDescriptor })
  assert.equal(registered.length, 7)
  const found = toolHost.discoverCapabilities({ produces: 'session:subsession' })
  assert.equal(found.length, 1)
  assert.equal(found[0].descriptor.name, 'capyclaw.session.open')
  assert.equal(found[0].descriptor.tool, 'capyclaw_open_session')
  assert.equal(found[0].baseUrl, base)
  const settingsHigh = toolHost.discoverCapabilities({ suite: 'capyclaw', kind: 'write' })
  assert.ok(settingsHigh.some((e) => e.descriptor.name === 'capyclaw.settings.set' && e.descriptor.confirm === true))
  // 幂等覆盖：重复发布不产生重复条目
  wb.publishDescriptors(base, { validate: validateCapabilityDescriptor })
  assert.equal(toolHost.capabilityCatalog().length, 7)
})

test('呈现面：/api/config、/embed.js 握手客户端、静态 UI', async (t) => {
  const { base } = await setup(t)
  const cfg = await jfetch(base, '/api/config')
  assert.equal(cfg.data.mountPath, '/capyclaw/capyclaw')
  assert.equal(cfg.data.available.sessionController, true)
  const embed = await fetch(base + '/embed.js')
  assert.equal(embed.status, 200)
  assert.match(embed.headers.get('content-type'), /javascript/)
  assert.match(await embed.text(), /CapyclawEmbed/)
  const ui = await fetch(base + '/')
  assert.equal(ui.status, 200)
  assert.match(await ui.text(), /capyclaw/i)
})

test('能力报告：/api/capabilities 含契约与可用性', async (t) => {
  const { base } = await setup(t)
  const r = await jfetch(base, '/api/capabilities')
  assert.equal(r.status, 200)
  assert.ok(r.data.contract)
  assert.equal(r.data.available.sessionController, true)
})
