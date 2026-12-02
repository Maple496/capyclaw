/**
 * 契约测试：锁定会话的工具面收窄（第五道闸，2026-12-01 用户要求）。
 *
 * 规则（改代码前先读）：
 *   1. 锁定的会话只暴露「本领域工具 + 跨领域地基」；未锁定的会话不受影响（全工具面）。
 *   2. 地基**不含** write / edit / pwsh / office_*——这些是「干活」的工具，归各领域自己。
 *      理由：pwsh 能写文件、跑脚本、起浏览器，留它等于没收窄。
 *   3. 名单只能取运行时真实存在的工具名（`restrict` 遇到未知名字会抛错），且绝不能算成空：
 *      空名单等于把会话彻底砖化（连 read 都没有）。
 *   4. 收窄按 agent 生效、幂等：名单没变就跳过，agent 销毁时释放。
 *   5. 子代理不继承父锁：每个子代理在自己的领域认领后才收窄（各自算各自的）。
 */
import './_isolated-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

import { createModeGate } from '../src/mode-gate.mjs'

/** 一个够用的假 work-store：getSessionMode 返回 `{ kind }`（与 @capyclaw/work-store 一致）。 */
function fakeWorkStore() {
  const modes = new Map()
  return {
    getSessionMode: (sid) => (modes.has(sid) ? { kind: modes.get(sid) } : null),
    claimSessionMode: (sid, kind) => {
      if (modes.has(sid)) return { ok: modes.get(sid) === kind, lockedTo: modes.get(sid) }
      modes.set(sid, kind)
      return { ok: true, kind }
    },
    releaseSessionMode: (sid) => modes.delete(sid),
  }
}

/** 假 tools：定义表 + restrict 记录 + guard。 */
function fakeTools(names) {
  const registered = new Map(names.map((n) => [n, { name: n }]))
  const restricted = []
  return {
    definitions: () => [...registered.values()],
    restrict(filter) {
      for (const name of filter.allow ?? []) {
        if (!registered.has(name)) throw new Error(`unknown tool ${name}`)
      }
      const entry = { allow: [...(filter.allow ?? [])] }
      restricted.push(entry)
      return () => { entry.disposed = true }
    },
    guard: () => () => {},
    register: (tool) => { registered.set(tool.name, tool); return () => registered.delete(tool.name) },
    restricted,
    registered,
  }
}

/** 假 agent：只有收窄真正需要的那几个面（DSH 运行时 agent 带 .ctx 与 .session）。 */
function fakeAgent(id, tools, ctx = {}) {
  return {
    id,
    session: { id },          // sessionIdOf 读 agent.session.id
    ctx: {
      tools,
      ...ctx,
    },
  }
}

function fakeHostCtx() {
  const handlers = new Map()
  return {
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const idx = list.indexOf(handler)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    emit(event, payload) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload)
    },
    handlers,
  }
}

const UNIVERSE = [
  'read', 'write', 'edit', 'grep', 'glob', 'pwsh',
  'file_put', 'file_path', 'file_list', 'todo_write', 'compress', 'decompress',
  'search_context', 'acp_status', 'skill', 'present', 'ask_user_question',
  'subagent', 'subagent_fork', 'send_message', 'list_agents', 'mode_lock', 'mode_status',
  'tool_search', 'web_search', 'web_fetch',
  'ppt_outline', 'ppt_write', 'ppt_export_pptx', 'ppt_screenshot',
  'canvas_write_document', 'canvas_read',
  'browser_navigate', 'browser_snapshot',
  'office_docx_create',
]

test('allowListFor：地基 + 本领域，绝不含通用干活工具', () => {
  const gate = createModeGate({})
  gate.declareTools('ppt', ['ppt_outline', 'ppt_write', 'ppt_export_pptx'])
  gate.declareTools('canvas', ['canvas_write_document', 'canvas_read'])

  const allow = gate.allowListFor('ppt', new Set(UNIVERSE))
  assert.ok(allow.includes('ppt_write'), '本领域工具在名单里')
  assert.ok(allow.includes('read'), '地基在名单里')
  assert.ok(!allow.includes('canvas_read'), '别的领域工具不在名单里')
  assert.ok(!allow.includes('write'), 'write 不是地基')
  assert.ok(!allow.includes('edit'), 'edit 不是地基')
  assert.ok(!allow.includes('pwsh'), 'pwsh 不是地基（留它等于没封）')
  assert.ok(!allow.includes('mode_lock'), '已锁会话不能再 lock')
  assert.ok(!allow.includes('office_docx_create'), '未声明领域的工具不会被带进来')
})

test('allowListFor：名单只取运行时真实存在的名字，且永远不返回「封闭空集」', () => {
  const gate = createModeGate({})
  gate.declareTools('ppt', ['ppt_write', 'ppt_not_installed'])
  const allow = gate.allowListFor('ppt', new Set(['read', 'write']))
  assert.deepEqual(allow, ['read'], '不存在的领域工具被剔除，剩地基')
  // 读不到运行时视图时交回空数组，由 syncAgentSurface 决定「不收窄」（不在这里硬塞地基）
  assert.equal(gate.allowListFor('ppt', null).length, 0)
})

test('未锁定的会话：不调用 restrict，工具面全开', () => {
  const gate = createModeGate({ getWorkStore: () => fakeWorkStore() })
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, fakeHostCtx())
  const agent = fakeAgent('session-1', tools)
  assert.equal(gate.syncAgentSurface(agent), false)
  assert.equal(tools.restricted.length, 0)
  assert.deepEqual(gate.agentSurfaces(), [])
})

test('锁定的会话：收窄到本领域 + 地基，幂等且可释放', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('session-1', 'ppt')
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('ppt', ['ppt_outline', 'ppt_write', 'ppt_export_pptx'])
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, fakeHostCtx())
  const agent = fakeAgent('session-1', tools)

  assert.equal(gate.syncAgentSurface(agent), true)
  assert.equal(tools.restricted.length, 1)
  const allow = tools.restricted[0].allow
  assert.ok(allow.includes('ppt_write'))
  assert.ok(allow.includes('read'))
  assert.ok(!allow.includes('write'))
  assert.ok(!allow.includes('pwsh'))

  // 幂等：名单没变 → 不再调用 restrict（返回 false 表示「没有应用新限制」）
  assert.equal(gate.syncAgentSurface(agent), false)
  assert.equal(tools.restricted.length, 1)

  // 声明了新工具 → 刷新名单（迟到的领域工具必须补进名单）
  gate.declareTools('ppt', ['ppt_screenshot'])
  // scheduleSurfaceRefresh 走 queueMicrotask；这里直接同步调一次验证名单变化
  assert.equal(gate.syncAgentSurface(agent), true)
  assert.equal(tools.restricted.length, 2)
  assert.ok(tools.restricted[1].allow.includes('ppt_screenshot'))

  const [surface] = gate.agentSurfaces()
  assert.equal(surface.kind, 'ppt')

  gate.releaseAgentSurface(agent)
  assert.deepEqual(gate.agentSurfaces(), [])
})

test('名单算空（运行时读不到工具名）→ 不收窄，避免把会话砖化', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('session-1', 'ppt')
  const gate = createModeGate({ getWorkStore: () => ws })
  const tools = {
    definitions: () => null,          // 拿不到全局视图
    restrict() { throw new Error('不该被调用') },
    guard: () => () => {},
    register: () => () => {},
  }
  gate.install(tools, fakeHostCtx())
  const agent = fakeAgent('session-1', tools)
  assert.equal(gate.syncAgentSurface(agent), false)
})

test('restrict 抛错 → 降级放行，不打断会话', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('session-1', 'ppt')
  const gate = createModeGate({ getWorkStore: () => ws })
  const tools = {
    definitions: () => UNIVERSE.map((name) => ({ name })),
    restrict() { throw new Error('boom') },
    guard: () => () => {},
    register: () => () => {},
  }
  gate.install(tools, fakeHostCtx())
  const agent = fakeAgent('session-1', tools)
  assert.equal(gate.syncAgentSurface(agent), false)   // 失败不抛
  assert.deepEqual(gate.agentSurfaces(), [])          // 也不记成已收窄
})

test('install(tools, ctx)：挂 agent/created、agent/status、agent/disposed 三个钩子', () => {
  const ws = fakeWorkStore()
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('ppt', ['ppt_write'])
  const tools = fakeTools(UNIVERSE)
  const host = fakeHostCtx()
  const dispose = gate.install(tools, host)

  const events = [...host.handlers.keys()].sort()
  assert.deepEqual(events, ['agent/created', 'agent/disposed', 'agent/status'])
  for (const list of host.handlers.values()) assert.equal(list.length, 1, '每个事件只挂一次')

  // created：会话已锁 → 立即收窄
  ws.claimSessionMode('session-1', 'ppt')
  const agent = fakeAgent('session-1', tools)
  host.emit('agent/created', { agent })
  assert.equal(tools.restricted.length, 1)

  // disposed：释放
  host.emit('agent/disposed', { agent })
  assert.deepEqual(gate.agentSurfaces(), [])

  // status=running：新一轮 turn 只重算一次（签名没变则不重复 restrict）
  host.emit('agent/status', { agent, status: 'running' })
  assert.equal(tools.restricted.length, 2)

  dispose()
  assert.equal(host.handlers.get('agent/created').length, 0, '释放后钩子摘干净')
})

test('重复 install 不会重复挂钩子（引用计数）', () => {
  const gate = createModeGate({ getWorkStore: () => fakeWorkStore() })
  const tools = fakeTools(UNIVERSE)
  const host = fakeHostCtx()
  const a = gate.install(tools, host)
  const b = gate.install(tools, host)
  assert.equal(host.handlers.get('agent/created').length, 1)
  a()
  assert.equal(host.handlers.get('agent/created').length, 1, '还没归零，钩子留着')
  b()
  assert.equal(host.handlers.get('agent/created').length, 0)
})

test('guard 兜底：会话在本回合中途才认领时，只拒绝、不改工具面（改了会打断在飞的调用）', () => {
  const ws = fakeWorkStore()
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('ppt', ['ppt_write'])
  gate.declareTools('browser', ['browser_navigate'])
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, fakeHostCtx())
  const agent = fakeAgent('session-1', tools)

  // 回合开始时还没锁：when 已求值、工具面全开
  assert.equal(gate.guard({ name: 'read', agent, sessionId: 'session-1' }), undefined)
  assert.equal(tools.restricted.length, 0)

  // 中途认领（实际是套件在自己的第一次写入里 claim 的）
  ws.claimSessionMode('session-1', 'ppt')
  /* 2026-12-01 事故后定下的约束：guard 在分发路径上，**不得**在这里 restrict。
   * 一步之内换限制层，同批次调用会被身份校验判成 unknown tool（实测连吃 4 次，
   * 模型只看到工具凭空消失）。所以这里断言「拒绝照旧、但工具面不动」。 */
  const denial = gate.guard({ name: 'browser_navigate', agent, sessionId: 'session-1' })
  assert.ok(denial, '异领域工具照样被拒')
  assert.equal(denial.info.code, 'SESSION_MODE_LOCKED')
  assert.equal(tools.restricted.length, 0, 'guard 不许改工具面')

  // 同领域调用放行，也不触发 restrict
  assert.equal(gate.guard({ name: 'ppt_write', agent, sessionId: 'session-1' }), undefined)
  assert.equal(tools.restricted.length, 0)

  // 收窄只发生在回合边界：agent/status → running
  gate.syncAgentSurface(agent)
  assert.equal(tools.restricted.length, 1, '回合边界收窄')
  // 再同步一次不重复 restrict（名单没变大）
  gate.syncAgentSurface(agent)
  assert.equal(tools.restricted.length, 1)
})

test('子代理各算各的：父锁 ppt，子代理未认领时仍是全工具面', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('parent', 'ppt')
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('ppt', ['ppt_write'])
  gate.declareTools('browser', ['browser_navigate'])

  const parentTools = fakeTools(UNIVERSE)
  const childTools = fakeTools(UNIVERSE)
  gate.install(parentTools, fakeHostCtx())
  const parent = fakeAgent('parent', parentTools)
  const child = fakeAgent('child', childTools)

  gate.syncAgentSurface(parent)
  gate.syncAgentSurface(child)
  assert.equal(parentTools.restricted.length, 1)
  assert.equal(childTools.restricted.length, 0, '子代理会话未锁 → 不收窄（DSH scope 也不继承）')

  // 子代理按【领域】认领后自动收窄到它自己的领域
  ws.claimSessionMode('child', 'browser')
  gate.syncAgentSurface(child)
  const allow = childTools.restricted[0].allow
  assert.ok(allow.includes('browser_navigate'))
  assert.ok(!allow.includes('ppt_write'))
})