/**
 * 健壮性 / 不变量测试（2026-12-01 事故后补）。
 *
 * 事故：`guard()` 在分发路径上顺手 `restrict()`，一步之内换限制层 → DSH 分发时的身份校验
 * 判成 `unknown tool`，模型只看到工具凭空消失，一个真实会话连吃 4 次、11 次派发全废。
 *
 * 这里钉死四条不变量，任何一条被破坏都会把「工具消失」重新引回来：
 *   A. guard 是纯判定：无论什么工具、什么锁定状态，调用 guard 前后工具面必须逐字节不变。
 *   B. 同一把锁下工具面**单调不减**（只许变大）：看错了名单抖动就重建 → 在飞调用被打断。
 *   C. 换锁（kind 变化）才重新计算，且旧限制层必须先释放（否则层叠 + 泄漏）。
 *   D. 名单构造失败（读不到运行时视图 / 算成空）→ 一律不收窄：砖化比放行危险。
 */
import './_isolated-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

import { createModeGate } from '../src/mode-gate.mjs'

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

/** 记录每次 restrict 的 allow、dispose 调用；模拟「未知工具名会抛错」的真实行为。 */
function fakeTools(names) {
  const registered = new Map(names.map((n) => [n, { name: n }]))
  const restricted = []
  let liveLayers = 0
  return {
    definitions: () => [...registered.values()],
    restrict(filter) {
      for (const name of filter.allow ?? []) {
        if (!registered.has(name)) throw new Error(`unknown tool ${name}`)
      }
      const entry = { allow: [...(filter.allow ?? [])], disposed: false }
      restricted.push(entry)
      liveLayers += 1
      return () => {
        if (!entry.disposed) { entry.disposed = true; liveLayers -= 1 }
      }
    },
    register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) },
    restricted,
    get liveLayers() { return liveLayers },
    registered,
  }
}

function fakeAgent(id, tools) {
  return { id, session: { id }, ctx: { tools } }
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

function gateWith(ws) {
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('ppt', ['ppt_outline', 'ppt_write', 'ppt_export_pptx', 'ppt_screenshot'])
  gate.declareTools('canvas', ['canvas_write_document', 'canvas_read'])
  gate.declareTools('browser', ['browser_navigate', 'browser_snapshot'])
  return gate
}

/* ---------- A. guard 是纯判定 ---------- */

test('A1. guard 对任何工具都不改工具面（未锁定 / 同领域 / 异领域全矩阵）', () => {
  const ws = fakeWorkStore()
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, { on() { return () => {} } })

  // 未锁定：所有工具调用都不该留下 restrict
  const unlocked = fakeAgent('s-free', tools)
  for (const name of UNIVERSE) gate.guard({ name, agent: unlocked, sessionId: 's-free' })
  assert.equal(tools.restricted.length, 0, '未锁定会话一次 restrict 都不该发生')

  // 中途锁定：此后 guard 只能拒绝，绝不能自己收窄
  ws.claimSessionMode('s-free', 'ppt')
  for (const name of UNIVERSE) gate.guard({ name, agent: unlocked, sessionId: 's-free' })
  assert.equal(tools.restricted.length, 0, 'guard 在分发路径上不许改工具面（事故根因）')

  // 收窄只发生在回合边界
  assert.equal(gate.syncAgentSurface(unlocked), true)
  assert.equal(tools.restricted.length, 1)
  // 收窄之后继续 guard，同样不许改
  for (const name of UNIVERSE) gate.guard({ name, agent: unlocked, sessionId: 's-free' })
  assert.equal(tools.restricted.length, 1)
})

test('A2. 锁定会话的异领域工具仍然被拒（收窄没有把拦截放松）', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'ppt')
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, { on() { return () => {} } })
  const agent = fakeAgent('s1', tools)

  const cross = gate.guard({ name: 'browser_navigate', agent, sessionId: 's1' })
  assert.ok(cross, '异领域工具必须被拒')
  assert.equal(cross.info.code, 'SESSION_MODE_LOCKED')
  assert.match(cross.reason, /subagent/)

  assert.equal(gate.guard({ name: 'ppt_write', agent, sessionId: 's1' }), undefined, '同领域放行')
  assert.equal(gate.guard({ name: 'read', agent, sessionId: 's1' }), undefined, '地基放行')
})

/* ---------- B. 同锁下单调不减 ---------- */

test('B1. 名单抖动不会触发重建（只增不减）', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'ppt')
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, { on() { return () => {} } })
  const agent = fakeAgent('s1', tools)

  assert.equal(gate.syncAgentSurface(agent), true)
  assert.equal(tools.restricted.length, 1)

  // 模拟 definitions() 抖动：注册表里多一个新的非本领域工具，名单不变 → 不许重建
  tools.register({ name: 'later_tool' })
  assert.equal(gate.syncAgentSurface(agent), false, '名单没变大 → 跳过')
  assert.equal(tools.restricted.length, 1)

  // 真正变大（迟到的本领域工具）→ 允许重建一次，且旧层先释放
  gate.declareTools('ppt', ['ppt_screenshot_v2'])
  tools.register({ name: 'ppt_screenshot_v2' })
  assert.equal(gate.syncAgentSurface(agent), true)
  assert.equal(tools.restricted.length, 2)
  assert.equal(tools.restricted[0].disposed, true, '旧限制层必须先释放，不能层叠')
  assert.equal(tools.liveLayers, 1, '任何时候只能有一层生效')
})

test('B2. 重复同步不产生新层（幂等）', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'ppt')
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, { on() { return () => {} } })
  const agent = fakeAgent('s1', tools)

  assert.equal(gate.syncAgentSurface(agent), true)
  for (let i = 0; i < 50; i += 1) assert.equal(gate.syncAgentSurface(agent), false)
  assert.equal(tools.restricted.length, 1)
  assert.equal(tools.liveLayers, 1)
})

/* ---------- C. 换锁重算 / 释放 ---------- */

test('C1. 锁终生固化：再次 claim 别的领域被拒，工具面不重建', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'ppt')
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, { on() { return () => {} } })
  const agent = fakeAgent('s1', tools)

  assert.equal(gate.syncAgentSurface(agent), true)
  assert.equal(tools.restricted.length, 1)

  // 第二次 claim 换领域：work-store 拒绝（锁只写一次），缓存与工具面都不动
  const again = ws.claimSessionMode('s1', 'canvas')
  assert.equal(again.ok, false)
  assert.equal(again.lockedTo, 'ppt')
  assert.equal(gate.syncAgentSurface(agent), false, '锁没变 → 不重建')
  assert.equal(tools.restricted.length, 1)
  assert.equal(tools.restricted[0].disposed, false)
})

test('C2. agent/disposed 释放记录并拆掉限制层；同名重建后重新收窄', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'ppt')
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, { on() { return () => {} } })
  const agent = fakeAgent('s1', tools)

  assert.equal(gate.syncAgentSurface(agent), true)
  assert.equal(gate.agentSurfaces().length, 1)
  const layer = tools.restricted[0]

  gate.releaseAgentSurface(agent)
  assert.equal(gate.agentSurfaces().length, 0, '记录被丢掉')
  assert.equal(layer.disposed, true, '限制层必须一起拆掉（否则重建时叠层）')
  assert.equal(tools.liveLayers, 0)

  // 会话恢复：同一个 id、新的对象 → 必须能重新收窄
  const revived = fakeAgent('s1', tools)
  assert.equal(gate.syncAgentSurface(revived), true)
  assert.equal(tools.restricted.length, 2)
  assert.equal(tools.liveLayers, 1)
})

/* ---------- D. 绝不砖化 ---------- */

test('D1. 读不到运行时工具视图 → 不收窄（宁可全开，不能封死）', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'ppt')
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  tools.definitions = () => null // 底座形状不符
  gate.install(tools, { on() { return () => {} } })
  const agent = fakeAgent('s1', tools)

  assert.equal(gate.syncAgentSurface(agent), false)
  assert.equal(tools.restricted.length, 0, '算不出名单时不收窄')
})

test('D2. 名单算成空 → 不收窄（空名单 = 连 read 都没有）', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'ppt')
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, { on() { return () => {} } })
  /* install 会注册 mode_lock / mode_status，所以正常路径下名单不可能空。这里模拟最坏情况：
   * 运行时一个工具都读不到（底座投影为空）→ 名单空 → 必须拒绝收窄。 */
  tools.definitions = () => []
  const agent = fakeAgent('s1', tools)

  assert.equal(gate.syncAgentSurface(agent), false)
  assert.equal(tools.restricted.length, 0)
})

test('D3. restrict 抛错（底座不接受该名单）→ 吞掉并保持全开，不砖化', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'ppt')
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  tools.restrict = () => { throw new Error('boom') }
  gate.install(tools, { on() { return () => {} } })
  const agent = fakeAgent('s1', tools)

  assert.equal(gate.syncAgentSurface(agent), false)
})

/* ---------- E. 多 agent 隔离 ---------- */

test('E1. 父锁定 / 子未锁定：各算各的，子代理保持全工具面', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('parent', 'ppt')
  const gate = gateWith(ws)
  const parentTools = fakeTools(UNIVERSE)
  const childTools = fakeTools(UNIVERSE)
  gate.install(parentTools, { on() { return () => {} } })
  const parent = fakeAgent('parent', parentTools)
  const child = fakeAgent('child', childTools)

  assert.equal(gate.syncAgentSurface(parent), true)
  assert.equal(gate.syncAgentSurface(child), false)
  assert.equal(childTools.restricted.length, 0, '子代理不继承父锁')
  assert.equal(parentTools.restricted.length, 1)
})

/* ---------- F. 随机序列下的不变量 ---------- */

test('F1. 随机事件序列：同锁不乱建、层不泄漏、名单永远 ⊆ 运行时', () => {
  const ws = fakeWorkStore()
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, { on() { return () => {} } })
  const agents = ['a1', 'a2', 'a3'].map((id) => fakeAgent(id, tools))

  // 固定种子，失败可复现
  let seed = 20261201
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  const kinds = ['ppt', 'canvas', 'browser']

  for (let step = 0; step < 400; step += 1) {
    const r = rand()
    const agent = agents[Math.floor(rand() * agents.length)]
    if (r < 0.35) {
      const kind = kinds[Math.floor(rand() * kinds.length)]
      ws.claimSessionMode(agent.id, kind)
      gate.syncAgentSurface(agent)
    } else if (r < 0.7) {
      gate.syncAgentSurface(agent)
    } else if (r < 0.85) {
      gate.guard({ name: UNIVERSE[Math.floor(rand() * UNIVERSE.length)], agent, sessionId: agent.id })
    } else {
      gate.releaseAgentSurface(agent)
    }
  }

  // 不变量 1：任何时刻每个 agent 至多一层生效
  assert.ok(tools.liveLayers <= agents.length)
  // 不变量 2：名单永远只含真实注册的工具
  for (const entry of tools.restricted) {
    for (const name of entry.allow) assert.ok(tools.registered.has(name), `${name} 必须真实存在`)
  }
  // 不变量 3：实际生效的层一定非空（空名单等于砖化）
  for (const entry of tools.restricted) {
    if (!entry.disposed) assert.ok(entry.allow.length > 0)
  }
})

/* ---------- H. 事故重放：DSH 分发语义下的「工具消失」 ---------- */

/**
 * 复刻 DSH 分发的身份校验：把「这一步开始时看到的定义对象」拍成快照，dispatch 时要求
 * `当前定义 === 快照里的定义对象`，否则就是 `unknown tool`。真实内核的 register/resolve
 * 会重新投影定义对象，所以**一步之内任何 restrict 变更都会让快照失效**——这就是事故。
 */
function dshLikeTools(names) {
  const registered = new Map(names.map((n) => [n, { name: n }]))
  let layer = null
  const snapshot = () => {
    const visible = new Map()
    for (const [name, def] of registered) {
      if (layer && !layer.allow.includes(name)) continue
      visible.set(name, { ...def })   // 每步投影出**新的**定义对象（与内核一致）
    }
    return visible
  }
  return {
    registered,
    definitions: () => [...registered.values()].map((def) => ({ ...def })),
    restrict(filter) {
      for (const name of filter.allow ?? []) if (!registered.has(name)) throw new Error(`unknown tool ${name}`)
      const entry = { allow: [...filter.allow] }
      layer = entry
      return () => { if (layer === entry) layer = null }
    },
    get hasLayer() { return layer !== null },
    snapshot,
  }
}

test('H1. 事故重放：中途收窄会让同一步的后续调用变成 unknown tool（改前形状）', () => {
  const tools = dshLikeTools(UNIVERSE)
  const step = tools.snapshot()              // 这一步开始时模型看到的工具

  // 事故形状：guard 在分发路径上顺手 restrict
  tools.restrict({ allow: ['read', 'ppt_write'] })
  assert.ok(step.has('write'), '快照里 write 还在（分发按快照校验，模型也仍以为它可用）')
  assert.equal(tools.snapshot().has('write'), false, '收窄后重新投影，write 不在了')

  // 收窄后重新投影：身份变了 → 内核判 unknown tool
  const current = tools.snapshot()
  const stale = step.get('read')
  assert.notEqual(current.get('read'), stale, '定义对象每步重新投影 → 快照身份必然失效')
})

test('H2. 事故重放：guard 只拒绝、工具面不动 → 同一步的后续调用全部正常', () => {
  const ws = fakeWorkStore()
  const gate = gateWith(ws)
  const tools = dshLikeTools(UNIVERSE)
  // 让 gate 用同一份「内核」工具面
  tools.definitions = () => [...tools.registered.values()].map((def) => ({ ...def }))
  gate.install(tools, { on() { return () => {} } })

  const sid = 'replay-1'
  const agent = fakeAgent(sid, tools)
  const step = tools.snapshot()              // 本步开始：未锁定，全工具面

  // 中途认领（套件第一次写入时落锁）
  ws.claimSessionMode(sid, 'ppt')

  // 模型继续在这一步里调用：跨领域 → 只拒绝，不许动工具面
  const denied = gate.guard({ name: 'browser_navigate', agent, sessionId: sid })
  assert.ok(denied && denied.info.code === 'SESSION_MODE_LOCKED')
  assert.equal(tools.hasLayer, false, 'guard 不许改工具面（否则快照失效 → unknown tool）')

  // 同一步里的地基工具、本领域工具都还能正常分发
  for (const name of ['read', 'grep', 'file_put', 'subagent', 'list_agents', 'ppt_write']) {
    assert.ok(step.has(name), `${name} 仍在快照里`)
    assert.equal(gate.guard({ name, agent, sessionId: sid }), undefined, `${name} 放行`)
  }

  // 回合边界才收窄：下一步重新拍快照，面上只剩地基 + 本领域
  assert.equal(gate.syncAgentSurface(agent), true)
  const nextStep = tools.snapshot()
  assert.ok(nextStep.has('ppt_write'))
  assert.ok(nextStep.has('subagent'))
  assert.ok(!nextStep.has('browser_navigate'), '异领域工具从面上消失（这一步才开始生效）')
  assert.ok(!nextStep.has('pwsh'), 'pwsh 不在面上')
})

/* ---------- G. 地基完整性：收窄后「派发子代理」仍可用 ---------- */

test('G1. 收窄后的名单仍然包含派发子代理所需的工具（否则锁定会话无法转交）', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'ppt')
  const gate = gateWith(ws)
  const tools = fakeTools(UNIVERSE)
  gate.install(tools, { on() { return () => {} } })
  const agent = fakeAgent('s1', tools)
  gate.syncAgentSurface(agent)

  const allow = tools.restricted[0].allow
  for (const name of ['subagent', 'subagent_fork', 'list_agents', 'send_message']) {
    assert.ok(allow.includes(name), `${name} 必须在地基里：锁定会话唯一的出口就是派子代理`)
  }
  for (const name of ['read', 'grep', 'glob', 'file_put', 'skill', 'present', 'web_search', 'todo_write']) {
    assert.ok(allow.includes(name), `${name} 必须在地基里`)
  }
  for (const name of ['write', 'edit', 'pwsh']) {
    assert.ok(!allow.includes(name), `${name} 不许在地基里（留它等于没封）`)
  }
  assert.ok(!allow.includes('mode_lock'), '已锁会话不能再 lock')
  assert.ok(!allow.includes('mode_status') === false, 'mode_status 是只读自检，可以留')
})