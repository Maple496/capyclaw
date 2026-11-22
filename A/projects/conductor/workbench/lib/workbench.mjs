/**
 * conductor-workbench 可单测核心：会话级编排控制台（计划/闸/事件）+ MCP/HTTP 能力面。
 * 服务全部注入（toolHost/serviceHost/discovery/dispatcher/workStore），不依赖 cordis ctx。
 * 编排器作品化：workStore 存在时计划落 work-store（suite:'conductor',kind:'plan'）。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { send, readBody } from '@capyclaw/plugin-kit/service/http'
import { attachSurface } from '@capyclaw/suite-kit/surface'
import { createDiscovery } from './discovery.mjs'
import { createDispatcher } from './dispatch.mjs'
import { createPlanStore } from './plan-store.mjs'
import { createConductorEngine } from './engine.mjs'
import { createConductorCapabilities } from './tools.mjs'
import { registerConductorDescriptors, CONDUCTOR_CONTRACT_VERSION } from './descriptors.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_UI_DIR = path.join(HERE, '..', 'ui')

function statusFor(code) {
  if (code === 'ARG_INVALID' || code === 'BAD_JSON') return 400
  if (code === 'PLAN_NOT_FOUND' || code === 'STEP_NOT_FOUND' || code === 'CAPABILITY_NOT_FOUND') return 404
  if (code === 'STEP_NOT_GATED') return 409
  if (code === 'DESCRIPTOR_FACE_UNAVAILABLE') return 503
  if (code === 'DISPATCH_FAILED') return 502
  return 500
}

/**
 * @param {{ toolHost:object, serviceHost:object, workStore?:object|null,
 *           discovery?:object, dispatcher?:object,
 *           config?:{ mountPath?:string, version?:string, uiDir?:string, authenticated?:boolean } }} deps
 */
export function createConductorWorkbench({ toolHost, serviceHost, workStore = null, discovery, dispatcher, config = {} }) {
  const mountPath = config.mountPath || '/capyclaw/conductor'
  const version = config.version || '0.1.0'
  const uiDir = config.uiDir || DEFAULT_UI_DIR

  const disc = discovery || createDiscovery(toolHost)
  const disp = dispatcher || createDispatcher({})
  const store = createPlanStore({ workStore })
  const engine = createConductorEngine({ discovery: disc, dispatcher: disp, store, authenticated: !!config.authenticated })

  const capabilities = createConductorCapabilities({ toolHost, engine, store })
  const registry = toolHost.createRegistry(capabilities)
  const mcpHandler = toolHost.createMcpHandler({
    tools: registry.TOOLS,
    callTool: async (name, args, context) => {
      const out = await registry.TOOL_IMPL[name](args, context)
      const text = typeof out === 'string' ? out : JSON.stringify(out ?? null)
      return { content: [{ type: 'text', text }] }
    },
    serverInfo: { name: 'conductor-workbench', version },
    instructions: toolHost.buildInstructions({
      title: 'Conductor 编排工作台',
      intro: '跨套件编排：发现能力 → 计划 → 闸控执行 → 全程可见。可借 capyclaw-suite 发起子代理对话。',
      capabilities: registry.CAPABILITIES,
      rules: ['高风险步骤无 Mandate 停在确认闸，绝不悄悄执行。', '先 conductor_guide 做能力路由（注册表驱动），再 conductor_discover/编排，不硬编码套件。'],
    }),
  })

  const app = serviceHost.createApp({
    id: 'conductor-workbench',
    title: 'Conductor 编排工作台',
    version,
    contractVersion: CONDUCTOR_CONTRACT_VERSION,
  })

  const guard = (handler) => async (req, res, u) => {
    try { await handler(req, res, u) } catch (err) {
      send(req, res, statusFor(err?.code), { ok: false, error: err?.message || String(err), code: err?.code || 'INTERNAL' })
    }
  }

  app.get('/api/plans', guard(async (req, res) => send(req, res, 200, { ok: true, items: store.list() })))
  app.post('/api/plans', guard(async (req, res) => {
    const body = await readBody(req)
    const p = store.create({ title: body.title, sessionId: body.sessionId || req.sessionId || null, steps: body.steps })
    send(req, res, 200, { ok: true, plan: p })
  }))
  app.get('/api/plan', guard(async (req, res, u) => {
    const p = store.require(u.searchParams.get('planId'))
    send(req, res, 200, { ok: true, plan: p })
  }))
  app.post('/api/plans/run', guard(async (req, res) => {
    const body = await readBody(req)
    const r = body.stepId
      ? await engine.runStep(body.planId, body.stepId, { authenticated: body.authenticated })
      : await engine.runPlan(body.planId, { authenticated: body.authenticated })
    send(req, res, 200, { ok: true, ...r })
  }))
  app.post('/api/plans/gate', guard(async (req, res) => {
    const body = await readBody(req)
    const r = await engine.gate(body.planId, body.stepId, body)
    send(req, res, 200, { ok: true, ...r })
  }))
  app.get('/api/events', guard(async (req, res, u) => {
    const planId = u.searchParams.get('planId')
    const since = Number(u.searchParams.get('since') || 0)
    send(req, res, 200, { ok: true, ...store.events(planId, since) })
  }))
  app.get('/api/discover', guard(async (req, res, u) => {
    const q = {}
    for (const key of ['name', 'suite', 'produces', 'consumes', 'kind', 'controlMode']) {
      const v = u.searchParams.get(key)
      if (v) q[key] = v
    }
    send(req, res, 200, { ok: true, items: engine.discover(q) })
  }))
  app.get('/api/guide', guard(async (req, res, u) => {
    const q = {}
    for (const key of ['name', 'suite', 'produces', 'consumes', 'kind', 'controlMode']) {
      const v = u.searchParams.get(key)
      if (v) q[key] = v
    }
    const out = await registry.TOOL_IMPL.conductor_guide(q, { sessionId: req.sessionId || null })
    send(req, res, 200, out)
  }))
  app.post('/api/spawn', guard(async (req, res) => {
    const body = await readBody(req)
    send(req, res, 200, await engine.spawnSubsession(body))
  }))
  app.get('/api/capabilities', guard(async (req, res) => send(req, res, 200, { ok: true, contract: registry.ctx.contract.report(mountPath) })))
  app.get('/api/config', guard(async (req, res) => send(req, res, 200, { ok: true, mountPath, version, persisted: !!workStore })))
  app.post('/mcp', guard(async (req, res) => { await mcpHandler(req, res) }))
  attachSurface(app, { suite: 'conductor', embedPath: mountPath })
  app.static('/', uiDir)

  return {
    app, registry, store, engine, mountPath,
    publishDescriptors(baseUrl, { validate } = {}) {
      return registerConductorDescriptors(toolHost, { baseUrl, validate })
    },
  }
}
