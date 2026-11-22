/**
 * capyclaw-workbench 可单测核心：会话控制台 + 套娃呈现 + MCP/HTTP 能力面。
 * 不依赖 cordis ctx；服务（toolHost/serviceHost/sessionPort）全部注入。
 * host.mjs 负责把它接进 DSH（listen + registerWithDsh + 描述符发布）。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { send, readBody } from '@capyclaw/plugin-kit/service/http'
import { attachSurface } from '@capyclaw/suite-kit/surface'
import { createCapyclawCapabilities } from './tools.mjs'
import { registerCapyclawDescriptors, CAPYCLAW_CONTRACT_VERSION } from './descriptors.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_UI_DIR = path.join(HERE, '..', 'ui')

/** 子会话账本：标题/来源/closed 标记（DSH create 不收 title，这里补记）。 */
export function createLedger() {
  const map = new Map()
  return {
    record(id, meta) { map.set(id, { ...map.get(id), ...meta, createdAt: map.get(id)?.createdAt || Date.now() }) },
    get(id) { return map.get(id) || null },
    markClosed(id) { if (map.has(id)) map.set(id, { ...map.get(id), closed: true }) },
    all() { return [...map.entries()].map(([id, m]) => ({ sessionId: id, ...m })) },
  }
}

function statusFor(code) {
  if (code === 'ARG_INVALID' || code === 'BAD_JSON') return 400
  if (code === 'SESSION_SERVICE_UNAVAILABLE') return 503
  return 500
}

/**
 * @param {{ toolHost:object, serviceHost:object, sessionPort:object,
 *           config?:{ mountPath?:string, guiUrl?:string, version?:string, uiDir?:string } }} deps
 */
export function createCapyclawWorkbench({ toolHost, serviceHost, sessionPort, config = {} }) {
  const mountPath = config.mountPath || '/capyclaw/capyclaw'
  const guiUrl = config.guiUrl || '/'
  const version = config.version || '0.1.0'
  const uiDir = config.uiDir || DEFAULT_UI_DIR
  const ledger = createLedger()

  const capabilities = createCapyclawCapabilities({ toolHost, sessionPort, ledger, mountPath, guiUrl })
  const registry = toolHost.createRegistry(capabilities)
  const mcpHandler = toolHost.createMcpHandler({
    tools: registry.TOOLS,
    // 结构化结果序列化为 JSON 文本：编排器（conductor）经 HTTP MCP tools/call
    // 拿到的必须是可解析的 {ok,sessionId,...}，而不是默认包装的 "ok"。
    callTool: async (name, args, context) => {
      const out = await registry.TOOL_IMPL[name](args, context)
      const text = typeof out === 'string' ? out : JSON.stringify(out ?? null)
      return { content: [{ type: 'text', text }] }
    },
    serverInfo: { name: 'capyclaw-workbench', version },
    instructions: toolHost.buildInstructions({
      title: 'CapyClaw 子会话工作台',
      intro: '在同一宿主进程内创建/驱动 DSH 子会话（俄罗斯套娃），并可读写 DSH 设置。',
      capabilities: registry.CAPABILITIES,
      rules: ['GUI 无会话深链：新会话自动进 GUI 列表；用 sessionId 驱动与查转录。', 'settings_set 为高风险，需确认。'],
    }),
  })

  const app = serviceHost.createApp({
    id: 'capyclaw-workbench',
    title: 'CapyClaw 子会话工作台',
    version,
    contractVersion: CAPYCLAW_CONTRACT_VERSION,
  })

  const guard = (handler) => async (req, res, u) => {
    try { await handler(req, res, u) } catch (err) {
      send(req, res, statusFor(err?.code), { ok: false, error: err?.message || String(err), code: err?.code || 'INTERNAL' })
    }
  }
  const mergeList = async () => {
    let records = []
    try { records = await sessionPort.listSessions() } catch { records = [] }
    const byId = new Map()
    for (const rec of Array.isArray(records) ? records : []) {
      const id = rec.sessionId || rec.id
      byId.set(id, { sessionId: id, ...rec, ...(ledger.get(id) || {}) })
    }
    for (const entry of ledger.all()) if (!byId.has(entry.sessionId)) byId.set(entry.sessionId, entry)
    return [...byId.values()]
  }

  app.get('/api/sessions', guard(async (req, res) => send(req, res, 200, { ok: true, items: await mergeList() })))
  app.post('/api/sessions', guard(async (req, res) => {
    const body = await readBody(req)
    const { sessionId, agentPreset } = await sessionPort.createSession({ cwd: body.cwd, workspaceId: body.workspaceId, agentPreset: body.agentPreset })
    const title = body.title || `子会话 ${sessionId.slice(0, 8)}`
    ledger.record(sessionId, { title, cwd: body.cwd || null, agentPreset, parent: 'capyclaw' })
    let accepted = null
    if (body.prompt) accepted = (await sessionPort.prompt({ sessionId, text: body.prompt })).accepted
    send(req, res, 200, { ok: true, sessionId, title, accepted })
  }))
  app.post('/api/sessions/prompt', guard(async (req, res) => {
    const body = await readBody(req)
    send(req, res, 200, { ok: true, ...(await sessionPort.prompt({ sessionId: body.sessionId, text: body.text, mode: body.mode })) })
  }))
  app.get('/api/sessions/transcript', guard(async (req, res, u) => {
    const sessionId = u.searchParams.get('sessionId')
    send(req, res, 200, { ok: true, sessionId, transcript: await sessionPort.readSession(sessionId) })
  }))
  app.post('/api/sessions/close', guard(async (req, res) => {
    const body = await readBody(req)
    const r = await sessionPort.cancel(body.sessionId)
    ledger.markClosed(body.sessionId)
    send(req, res, 200, { ok: true, ...r, closed: true })
  }))
  app.get('/api/settings', guard(async (req, res) => send(req, res, 200, { ok: true, settings: await sessionPort.describeSettings() })))
  app.post('/api/settings', guard(async (req, res) => {
    const body = await readBody(req)
    send(req, res, 200, { ok: true, value: await sessionPort.updateSettings({ ns: body.ns, patch: body.patch, expectedRevision: body.expectedRevision }) })
  }))
  app.get('/api/capabilities', guard(async (req, res) => send(req, res, 200, {
    ok: true, contract: registry.ctx.contract.report(mountPath), available: sessionPort.services,
  })))
  app.get('/api/config', guard(async (req, res) => send(req, res, 200, { ok: true, mountPath, guiUrl, version, available: sessionPort.services })))
  app.post('/mcp', guard(async (req, res) => { await mcpHandler(req, res) }))
  // 呈现面接线（标准 §C.7）：/embed.js 握手客户端 + /api/surface 自描述，单一真源在 suite-kit。
  attachSurface(app, { suite: 'capyclaw', embedPath: mountPath })
  app.static('/', uiDir)

  return {
    app, registry, ledger, mountPath, guiUrl, sessionPort,
    /** listen 后由 host 调：把描述符 + 调用地址登记进公共注册表。 */
    publishDescriptors(baseUrl, { validate } = {}) {
      return registerCapyclawDescriptors(toolHost, { baseUrl, validate })
    },
  }
}
