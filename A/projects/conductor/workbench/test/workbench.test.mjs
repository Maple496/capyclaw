/* conductor 集成测试：真 tool-host + service-host + work-store，真 capyclaw-workbench 同宿主共存。
 * 端到端：conductor 借描述符发现 capyclaw → HTTP MCP 发起子会话；高风险发布停在确认闸 → approve 才执行。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createWorkStore } from '@capyclaw/work-store/src'
import { validateCapabilityDescriptor } from '@capyclaw/suite-kit/capability'
import { readBody, send } from '@capyclaw/plugin-kit/service/http'
import { createConductorWorkbench } from '../lib/workbench.mjs'
import { createCapyclawWorkbench } from '../../../capyclaw/workbench/lib/workbench.mjs'

function fakeSessionPort() {
  const sessions = new Map()
  return {
    available: true,
    services: { sessionController: true, sessionQuery: true, settings: true },
    async createSession({ cwd, agentPreset } = {}) {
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
    async describeSettings() { return {} },
    async updateSettings({ ns, patch }) { return patch },
  }
}

async function jfetch(base, route, { method = 'GET', body } = {}) {
  const opt = { method, headers: {} }
  if (body !== undefined) { opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body) }
  const res = await fetch(base + route, opt)
  let data = null
  try { data = await res.json() } catch { /* 非 JSON */ }
  return { status: res.status, data }
}

/** 假「发布套件」：一个记录调用的 MCP 端点，用来验证确认闸真的挡住了执行。 */
async function fakePublisher(serviceHost, t) {
  const calls = []
  const app = serviceHost.createApp({ id: 'demo-publisher', title: 'demo', version: '0.1.0', contractVersion: '0.1.0' })
  app.post('/mcp', async (req, res) => {
    const body = await readBody(req)
    calls.push(body.params)
    send(req, res, 200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, published: true, url: 'https://example.com/post/1' }) }] } })
  })
  const dir = mkdtempSync(path.join(tmpdir(), 'conductor-pub-'))
  const listening = await app.listen({ port: 0, hostDir: dir })
  t.after(() => app.close())
  return { calls, url: listening.url }
}

async function setup(t, { withWorkStore = true } = {}) {
  const toolHost = createToolHost({})
  const serviceHost = createServiceHost({})
  const sessionPort = fakeSessionPort()
  const workStore = withWorkStore ? createWorkStore({ dir: mkdtempSync(path.join(tmpdir(), 'conductor-ws-')) }) : null
  t.after(() => workStore?.close?.())

  const capyclaw = createCapyclawWorkbench({ toolHost, serviceHost, sessionPort })
  const conductor = createConductorWorkbench({ toolHost, serviceHost, workStore })
  const l1 = await capyclaw.app.listen({ port: 0, hostDir: mkdtempSync(path.join(tmpdir(), 'conductor-capy-')) })
  const l2 = await conductor.app.listen({ port: 0, hostDir: mkdtempSync(path.join(tmpdir(), 'conductor-cond-')) })
  t.after(() => capyclaw.app.close())
  t.after(() => conductor.app.close())
  capyclaw.publishDescriptors(l1.url, { validate: validateCapabilityDescriptor })
  conductor.publishDescriptors(l2.url, { validate: validateCapabilityDescriptor })
  return { toolHost, serviceHost, workStore, sessionPort, capyclaw, conductor, capyBase: l1.url, condBase: l2.url }
}

test('工具面：7 个 conductor_* 工具；MCP tools/list 一致', async (t) => {
  const { conductor, condBase } = await setup(t)
  assert.deepEqual(conductor.registry.TOOLS.map((x) => x.name).sort(), [
    'conductor_discover', 'conductor_gate', 'conductor_guide', 'conductor_plan', 'conductor_run', 'conductor_spawn_subsession', 'conductor_status',
  ])
  const r = await jfetch(condBase, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } })
  assert.equal(r.data.result.tools.length, 7)
})

test('conductor_guide：注册表驱动路由（direct/bridgeStep/域/模式可见性/ suites），不硬编码', async (t) => {
  const { condBase, toolHost, serviceHost } = await setup(t)
  const pub = await fakePublisher(serviceHost, t)
  toolHost.registerCapabilityDescriptor({
    name: 'demo.publish', capability: 'publish', suite: 'demo', controlMode: 'interface', kind: 'write',
    tool: 'demo_do', produces: ['result:url'], risk: 'high', confirm: true, description: '发布到外站',
  }, { suite: 'demo', baseUrl: pub.url })

  const g = await jfetch(condBase, '/api/guide?suite=demo')
  assert.equal(g.status, 200)
  assert.equal(g.data.ok, true)
  assert.equal(g.data.mode, null) // 未锁定
  const item = g.data.items.find((x) => x.name === 'demo.publish')
  assert.ok(item)
  assert.equal(item.call.direct, 'demo_do')
  assert.deepEqual(item.call.bridgeStep, { name: 'demo.publish' })
  assert.equal(item.modeVisible, true)
  assert.ok(g.data.suites.demo)
  assert.ok(g.data.howto.includes('bridgeStep'))

  // 全量 guide 应包含 conductor 自身与 capyclaw（注册表里有什么就报什么）
  const all = await jfetch(condBase, '/api/guide')
  assert.ok(all.data.suites.conductor)
  assert.ok(all.data.suites.capyclaw)
  assert.ok(all.data.items.some((x) => x.tool === 'conductor_guide'))
})

test('端到端：conductor 借 capyclaw 发起子代理对话（HTTP MCP，零硬依赖）', async (t) => {
  const { condBase, capyBase, sessionPort } = await setup(t)
  const spawned = await jfetch(condBase, '/api/spawn', { method: 'POST', body: { title: '调研子代理', prompt: '去调研 AI 浏览器' } })
  assert.equal(spawned.status, 200)
  assert.equal(spawned.data.ok, true)
  assert.equal(spawned.data.suite, 'capyclaw')
  assert.equal(spawned.data.via, 'capyclaw.session.open')
  assert.ok(spawned.data.sessionId)
  // 子会话真的出现在 capyclaw（同宿主），且启动消息已投递
  const sessions = await jfetch(capyBase, '/api/sessions')
  const s = sessions.data.items.find((x) => x.sessionId === spawned.data.sessionId)
  assert.equal(s.title, '调研子代理')
  const transcript = await sessionPort.readSession(spawned.data.sessionId)
  assert.equal(transcript.events[0].text, '去调研 AI 浏览器')
  // MCP 工具面同样可达
  const viaMcp = await jfetch(condBase, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'conductor_spawn_subsession', arguments: { prompt: '第二条指令' } } } })
  const payload = JSON.parse(viaMcp.data.result.content[0].text)
  assert.equal(payload.ok, true)
})

test('端到端确认闸：高风险发布先 gated（零执行）→ approve 签发 Mandate 才执行', async (t) => {
  const { condBase, toolHost, serviceHost, workStore } = await setup(t)
  const pub = await fakePublisher(serviceHost, t)
  toolHost.registerCapabilityDescriptor({
    name: 'demo.publish', capability: 'publish', suite: 'demo', controlMode: 'interface', kind: 'write',
    produces: ['result:url'], risk: 'high', confirm: true, description: '发布到外站（不可逆）',
  }, { suite: 'demo', baseUrl: pub.url })

  const created = await jfetch(condBase, '/api/plans', { method: 'POST', body: { title: '做 PPT 并发布', sessionId: 'sess-e2e', steps: [{ name: 'demo.publish', args: { title: 'AI 浏览器' }, preview: '发布到 example.com' }] } })
  assert.equal(created.status, 200)
  const planId = created.data.plan.planId
  const stepId = created.data.plan.steps[0].stepId

  const ran = await jfetch(condBase, '/api/plans/run', { method: 'POST', body: { planId } })
  assert.equal(ran.data.results[0].decision, 'confirm')
  assert.equal(ran.data.plan.status, 'gated')
  assert.equal(pub.calls.length, 0) // 闸真的挡住了执行

  const events1 = await jfetch(condBase, `/api/events?planId=${planId}&since=0`)
  assert.ok(events1.data.events.some((e) => e.kind === 'confirm'))

  const approved = await jfetch(condBase, '/api/plans/gate', { method: 'POST', body: { planId, stepId, action: 'approve', grantedBy: 'user' } })
  assert.equal(approved.status, 200)
  assert.equal(approved.data.decision, 'proceed')
  assert.ok(approved.data.mandate.mandateId.startsWith('mdt_'))
  assert.equal(pub.calls.length, 1) // 点头之后才执行
  assert.equal(pub.calls[0].name, 'demo.publish')
  assert.deepEqual(pub.calls[0].arguments, { title: 'AI 浏览器' })

  const final = await jfetch(condBase, `/api/plan?planId=${planId}`)
  assert.equal(final.data.plan.status, 'done')
  assert.equal(final.data.plan.steps[0].result.published, true)

  // 编排器作品化：计划是 work-store 里的作品，事件进 journal
  const works = workStore.listWorks({ suite: 'conductor' })
  assert.ok(works.items.some((w) => w.id === planId))
  const journal = workStore.journalTail(planId, 50)
  assert.ok(journal.some((j) => j.type === 'conductor.confirm'))
  assert.ok(journal.some((j) => j.type === 'conductor.result'))
})

test('HTTP 错误码与发现面：404/409、discover、config、surface、embed、UI', async (t) => {
  const { condBase } = await setup(t)
  assert.equal((await jfetch(condBase, '/api/plan?planId=plan_nope')).status, 404)
  const created = await jfetch(condBase, '/api/plans', { method: 'POST', body: { steps: [{ name: 'capyclaw.session.list', args: {} }] } })
  const planId = created.data.plan.planId
  const notGated = await jfetch(condBase, '/api/plans/gate', { method: 'POST', body: { planId, stepId: created.data.plan.steps[0].stepId, action: 'approve' } })
  assert.equal(notGated.status, 409)
  // 未知能力 → 步骤 error（诚实报错，不猜）
  const bad = await jfetch(condBase, '/api/plans', { method: 'POST', body: { steps: [{ name: 'no.such.capability', args: {} }] } })
  const badRun = await jfetch(condBase, '/api/plans/run', { method: 'POST', body: { planId: bad.data.plan.planId } })
  assert.equal(badRun.data.results[0].decision, 'error')
  assert.equal(badRun.data.plan.status, 'error')

  const found = await jfetch(condBase, '/api/discover?produces=session:subsession')
  // capyclaw（原生提供方）+ conductor（委托产出）都声明该类型；spawn 会排除自己防递归
  assert.equal(found.data.items.length, 2)
  assert.ok(found.data.items.some((e) => e.descriptor.suite === 'capyclaw'))
  const cfg = await jfetch(condBase, '/api/config')
  assert.equal(cfg.data.persisted, true)
  const surface = await jfetch(condBase, '/api/surface')
  assert.equal(surface.data.suite, 'conductor')
  assert.equal(surface.data.embeddable, true)
  const embed = await fetch(condBase + '/embed.js')
  assert.match(await embed.text(), /CapyclawEmbed/)
  const ui = await fetch(condBase + '/')
  assert.match(await ui.text(), /Conductor/)
})

test('无 work-store 时纯内存编排不阻塞（persisted:false）', async (t) => {
  const { condBase } = await setup(t, { withWorkStore: false })
  const cfg = await jfetch(condBase, '/api/config')
  assert.equal(cfg.data.persisted, false)
  const created = await jfetch(condBase, '/api/plans', { method: 'POST', body: { steps: [{ name: 'capyclaw.session.list', args: {} }] } })
  const ran = await jfetch(condBase, '/api/plans/run', { method: 'POST', body: { planId: created.data.plan.planId } })
  assert.equal(ran.data.plan.status, 'done')
})
