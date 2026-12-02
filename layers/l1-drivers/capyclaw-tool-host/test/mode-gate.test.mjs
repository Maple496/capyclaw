import './_isolated-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createModeGate, createToolHost, createRegistry, defineTool, defineCapability,
  registerWithDsh, runWithCallerSession, currentCallerSession,
} from '../src/index.mjs'
import { apply as driverApply } from '../lib/host.mjs'

/* 假 work-store：终生固化语义（异种类再认领返回 lockedTo）。 */
function fakeWorkStore() {
  const modes = new Map()
  let reads = 0
  return {
    modes,
    readCount: () => reads,
    getSessionMode(sid) { reads += 1; return modes.get(String(sid)) || null },
    claimSessionMode(sid, kind, claimedBy = '', opts = {}) {
      const cur = modes.get(String(sid))
      if (cur && cur.kind !== kind) return { ok: false, kind, lockedTo: cur.kind }
      if (!cur) { modes.set(String(sid), { kind, claimedBy, claimedAt: 't', explicit: !!opts.explicit }); return { ok: true, kind, fresh: true } }
      return { ok: true, kind, fresh: false }
    },
  }
}

/* 假 DSH tools 服务：register + guard。 */
function fakeTools() {
  const registered = []
  const guards = []
  return {
    registered,
    guards,
    register(tool, options = {}) { registered.push({ ...tool, when: options.when }); return () => {} },
    guard(g) { guards.push(g); return () => {} },
  }
}

const execFor = (sid, name) => ({ name, agent: { session: { id: sid } } })
const ctxFor = (sid) => ({ agent: { session: { id: sid } } })

/* ---- createModeGate 单元 ---- */

test('未锁定 / 无 sid → 恒可见，guard 放行', () => {
  const ws = fakeWorkStore()
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('browser', ['browser_navigate'])
  assert.equal(gate.isVisible('browser', 's1'), true)        // 未锁定
  assert.equal(gate.guard(execFor('s1', 'browser_navigate')), undefined)
  assert.equal(gate.whenFor('browser_navigate')(ctxFor('s1')), true)
  // 另一个会话：同一底座、不同 sid，同样放行（锁按会话隔离）
  ws.claimSessionMode('s2', 'rsp')
  assert.equal(gate.isVisible('browser', 's1'), true)
  assert.equal(gate.isVisible('browser', 's2'), false)
  assert.equal(gate.guard(execFor('s1', 'browser_navigate')), undefined)
})

test('锁定 rsp 后：browser 工具隐藏 + 硬拒，rsp 工具与无领域工具放行', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'rsp')
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('browser', ['browser_navigate', 'browser_click'])
  gate.declareTools('rsp', ['rsp_screen', 'rsp_mouse'])

  assert.equal(gate.isVisible('browser', 's1'), false)
  assert.equal(gate.isVisible('rsp', 's1'), true)
  assert.equal(gate.isVisible('', 's1'), true)               // 无领域恒可见

  assert.equal(gate.whenFor('browser_navigate')(ctxFor('s1')), false)
  assert.equal(gate.whenFor('rsp_screen')(ctxFor('s1')), true)
  assert.equal(gate.whenFor('mode_lock'), undefined)         // 未声明 → 不挂 when

  const denial = gate.guard(execFor('s1', 'browser_navigate'))
  assert.ok(denial)
  assert.equal(denial.info.code, 'SESSION_MODE_LOCKED')
  assert.match(denial.reason, /rsp/)
  assert.equal(gate.guard(execFor('s1', 'rsp_screen')), undefined)
  assert.equal(gate.guard(execFor('s1', 'mode_lock')), undefined)   // 核心工具不受限
  assert.equal(gate.guard(execFor('s1', 'read')), undefined)        // 内置工具零开销放行
})

test('未声明领域的工具 whenFor 返回 undefined；其他未锁定会话仍可见', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'rsp')
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('browser', ['browser_navigate'])
  assert.equal(gate.whenFor('browser_navigate')(ctxFor('s2')), true)  // s2 未锁定
  assert.equal(gate.guard(execFor('s2', 'browser_navigate')), undefined)
})

test('锁终生固化后缓存：落定后不再读 store', () => {
  const ws = fakeWorkStore()
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('browser', ['browser_navigate'])
  ws.claimSessionMode('s1', 'rsp')
  gate.isVisible('browser', 's1')                 // 首次读 store 并缓存
  const before = ws.readCount()
  gate.isVisible('browser', 's1')
  gate.guard(execFor('s1', 'browser_navigate'))
  gate.whenFor('browser_navigate')(ctxFor('s1'))
  assert.equal(ws.readCount(), before)            // 命中缓存，无新增读
})

test('install 幂等：多次调用只挂一个 guard、核心工具只注册一次', () => {
  const gate = createModeGate({})
  const tools = fakeTools()
  gate.install(tools)
  gate.install(tools)
  assert.equal(tools.guards.length, 1)
  assert.equal(tools.registered.filter((t) => t.name === 'mode_lock').length, 1)
  assert.equal(tools.registered.filter((t) => t.name === 'mode_status').length, 1)
})

test('filterEntries：锁定会话剔除异领域描述符（按 tool 与按 suite），保留无领域', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'rsp')
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('browser', ['browser_navigate'], 'browser')
  gate.declareTools('rsp', ['rsp_screen'], 'rsp')
  const entries = [
    { suite: 'browser', descriptor: { name: 'browser_navigate', tool: 'browser_navigate' } },
    { suite: 'rsp', descriptor: { name: 'rsp_screen', tool: 'rsp_screen' } },
    { suite: 'conductor', descriptor: { name: 'conductor_discover', tool: 'conductor_discover' } }, // 无领域
  ]
  const filtered = gate.filterEntries(entries, 's1')
  assert.deepEqual(filtered.map((e) => e.suite), ['rsp', 'conductor'])
  assert.deepEqual(gate.filterEntries(entries, 's2'), entries)   // 未锁定 → 原样
})

/* ---- createToolHost 服务级自动接线 ---- */

test('服务级 registerWithDsh 自动挂 when + 装 guard（套件零接线）', () => {
  const ws = fakeWorkStore()
  const host = createToolHost({ getWorkStore: () => ws })
  const tools = fakeTools()
  const cap = defineCapability({
    id: 'browser.nav', domain: 'browser',
    tools: [defineTool({ name: 'browser_navigate', handler: () => 'nav' })],
  })
  const registry = createRegistry([cap])
  assert.equal(registry.TOOL_META.browser_navigate.domain, 'browser')
  host.registerWithDsh({ tools }, registry)
  assert.equal(tools.guards.length, 1)                       // guard 已装
  const reg = tools.registered.find((r) => r.name === 'browser_navigate')
  assert.equal(typeof reg.when, 'function')                  // when 已挂
  ws.claimSessionMode('s1', 'rsp')
  assert.equal(reg.when(ctxFor('s1')), false)                // 锁 rsp → browser 隐藏
  assert.equal(reg.when(ctxFor('s2')), true)
  assert.equal(tools.guards[0](execFor('s1', 'browser_navigate')).info.code, 'SESSION_MODE_LOCKED')
})

test('createRegistry 兜底 domain：工具/能力未声明时用 registry 级 domain', () => {
  const cap = defineCapability({ id: 'x', tools: [defineTool({ name: 'x_tool', handler: () => 1 })] })
  const registry = createRegistry([cap], { domain: 'rsp' })
  assert.equal(registry.TOOL_META.x_tool.domain, 'rsp')
})

test('discoverCapabilities 按调用者会话过滤（ALS 自动 / query.sessionId 显式）', () => {
  const ws = fakeWorkStore()
  const host = createToolHost({ getWorkStore: () => ws })
  host.modeGate.declareTools('browser', ['browser_navigate'], 'browser')
  host.modeGate.declareTools('rsp', ['rsp_screen'], 'rsp')
  const d = (name, suite) => host.registerCapabilityDescriptor(
    { name, suite, capability: name, tool: name, controlMode: 'interface', kind: 'write', produces: [], consumes: [] },
    { baseUrl: 'http://x' },
  )
  d('browser_navigate', 'browser')
  d('rsp_screen', 'rsp')
  ws.claimSessionMode('s1', 'rsp')

  // 显式 sessionId
  assert.deepEqual(host.discoverCapabilities({ sessionId: 's1' }).map((e) => e.suite), ['rsp'])
  // 管理面无会话 → 不过滤
  assert.equal(host.discoverCapabilities({}).length, 2)
  // ALS：原生工具调用上下文里自动取会话
  const inside = runWithCallerSession('s1', () => host.discoverCapabilities({}).map((e) => e.suite))
  assert.deepEqual(inside, ['rsp'])
  assert.equal(currentCallerSession(), '')                   // 退出后清空
})

/* ---- 框架核心 mode_lock / mode_status（经 driver apply） ---- */

function applyDriver() {
  const ws = fakeWorkStore()
  const tools = fakeTools()
  const provided = {}
  const ctx = {
    provide(name, svc) { provided[name] = svc; return () => {} },
    reflect: { get(name) { if (name === 'tools') return tools; return null } },
  }
  // 会话状态是模块，不再是可挂的服务：测试用注入式配置把假底座递给 gate。
  driverApply(ctx, { getWorkStore: () => ws })
  const byName = Object.fromEntries(tools.registered.map((t) => [t.name, t]))
  return { ws, tools, provided, byName }
}

test('driver 注册 mode_lock/mode_status 且提供 toolHost（含 modeGate）', () => {
  const { provided, byName } = applyDriver()
  assert.ok(provided.toolHost)
  assert.ok(provided.toolHost.modeGate)
  assert.ok(byName.mode_lock)
  assert.ok(byName.mode_status)
})

test('mode_lock 显式锁定本会话；异种类再锁被拒（终生固化）', async () => {
  const { ws, byName } = applyDriver()
  const ok = await byName.mode_lock.execute({ kind: 'rsp' }, execFor('s1', 'mode_lock'))
  assert.equal(ok.ok, true)
  assert.equal(ok.kind, 'rsp')
  assert.equal(ws.modes.get('s1').kind, 'rsp')
  assert.equal(ws.modes.get('s1').explicit, true)
  const conflict = await byName.mode_lock.execute({ kind: 'browser' }, execFor('s1', 'mode_lock'))
  assert.equal(conflict.ok, false)
  assert.equal(conflict.lockedTo, 'rsp')
})

test('mode_status 反映锁定状态；未锁定返回 locked:false', async () => {
  const { byName } = applyDriver()
  const free = await byName.mode_status.execute({}, execFor('s2', 'mode_status'))
  assert.equal(free.locked, false)
  await byName.mode_lock.execute({ kind: 'rsp' }, execFor('s2', 'mode_lock'))
  const locked = await byName.mode_status.execute({}, execFor('s2', 'mode_status'))
  assert.equal(locked.locked, true)
  assert.equal(locked.kind, 'rsp')
})

test('mode_lock 缺 kind / 无会话 / 无底座 → 优雅报错', async () => {
  const { byName } = applyDriver()
  assert.equal((await byName.mode_lock.execute({}, execFor('s1', 'mode_lock'))).ok, false)
  assert.equal((await byName.mode_lock.execute({ kind: 'rsp' }, {})).ok, false)
})

test('核心 mode_* 工具无领域：锁定后仍可见、guard 放行', () => {
  const { ws, tools } = applyDriver()
  ws.claimSessionMode('s1', 'rsp')
  const guard = tools.guards[0]
  assert.equal(guard(execFor('s1', 'mode_lock')), undefined)
  assert.equal(guard(execFor('s1', 'mode_status')), undefined)
})

test('加载顺序鲁棒：apply 时 tools 缺席，套件稍后 install 仍补注册核心工具 + guard', () => {
  const ws = fakeWorkStore()
  const provided = {}
  const ctxNoTools = {
    provide(name, svc) { provided[name] = svc; return () => {} },
    reflect: { get(name) { if (name === 'workStore') return ws; return null } }, // tools 缺席
  }
  driverApply(ctxNoTools, {})
  assert.ok(provided.toolHost)
  const lateTools = fakeTools()
  assert.equal(lateTools.registered.length, 0)
  // 首个套件注册时调 install（此刻 tools 已就绪）→ 补上核心工具 + guard
  provided.toolHost.modeGate.install(lateTools)
  const names = lateTools.registered.map((t) => t.name)
  assert.ok(names.includes('mode_lock'))
  assert.ok(names.includes('mode_status'))
  assert.equal(lateTools.guards.length, 1)
})

test('mode_lock 拒未知 kind 并回 validKinds（防拼错砖化），拒绝后不落锁', async () => {
  const { byName } = applyDriver()
  const bad = await byName.mode_lock.execute({ kind: 'canvs' }, execFor('s1', 'mode_lock'))
  assert.equal(bad.ok, false)
  assert.match(bad.error, /未知的工作模式/)
  assert.ok(Array.isArray(bad.validKinds) && bad.validKinds.includes('canvas'))
  const free = await byName.mode_status.execute({}, execFor('s1', 'mode_status'))
  assert.equal(free.locked, false, '拒绝后不应落锁')
  const ok = await byName.mode_lock.execute({ kind: 'canvas' }, execFor('s1', 'mode_lock'))
  assert.equal(ok.ok, true)
})

test('knownKinds 与已注册 domain 取并集：容纳新增套件，拒未知', () => {
  const gate = createModeGate({})
  gate.declareTools('office', ['office_x'], 'office')
  assert.ok(gate.isKnownKind('office'))
  assert.ok(gate.knownKinds().includes('office'))
  assert.ok(gate.knownKinds().includes('rsp'), '规范白名单兜底')
  assert.equal(gate.isKnownKind('nope'), false)
})

/* ---- 调用现场形状容错（2026-11-27 会话实测回归） ----
 * session-13249a4b：已锁 ppt 的会话在 turn 4 step 13（模型切换后）把 18 个 browser_*
 * 工具重新加回工具面，下一个 turn 又消失。四个入口（when / guard / systemPrompt /
 * 描述符过滤）此前各自内联 `context?.agent?.session?.id`，任何一处拿到的 context 少一层
 * 形状，锁就「看起来不存在」——所有领域工具静默放行且无日志。 */
test('sessionIdOf：四种会话 id 形状都认，缺形状返回空串', () => {
  const gate = createModeGate({})
  assert.equal(gate.sessionIdOf({ agent: { session: { id: 's1' } } }), 's1')
  assert.equal(gate.sessionIdOf({ session: { id: 's2' } }), 's2')
  assert.equal(gate.sessionIdOf({ sessionId: 's3' }), 's3')
  assert.equal(gate.sessionIdOf({ agent: { sessionId: 's4' } }), 's4')
  assert.equal(gate.sessionIdOf({ agent: { session: 's5' } }), 's5')   // session 直接是字符串
  assert.equal(gate.sessionIdOf({}), '')
  assert.equal(gate.sessionIdOf(null), '')
})

test('when/guard 按 sessionIdOf 判定：非 agent.session 形状也照样屏蔽', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'ppt')
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareTools('browser', ['browser_navigate'])
  const when = gate.whenFor('browser_navigate')
  assert.equal(when({ agent: { session: { id: 's1' } } }), false)
  assert.equal(when({ session: { id: 's1' } }), false, 'session 形状也必须屏蔽')
  assert.equal(when({ sessionId: 's1' }), false, 'sessionId 形状也必须屏蔽')
  assert.equal(when({ agent: { sessionId: 's1' } }), false, 'agent.sessionId 形状也必须屏蔽')
  assert.equal(gate.guard({ name: 'browser_navigate', sessionId: 's1' }).info.code, 'SESSION_MODE_LOCKED')
  assert.equal(gate.guard({ name: 'browser_navigate', session: { id: 's1' } }).info.code, 'SESSION_MODE_LOCKED')
})

test('读锁抛错不再静默：告警一次，之后同会话不重复刷日志', () => {
  let reads = 0
  const boom = {
    getSessionMode() { reads += 1; throw new Error('works.db is locked') },
    claimSessionMode() { return { ok: true } },
  }
  const gate = createModeGate({ getWorkStore: () => boom })
  const warnings = []
  const orig = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    assert.equal(gate.isVisible('browser', 's9'), true)   // 读不到 → 按未锁定放行
    assert.equal(gate.isVisible('browser', 's9'), true)
  } finally { console.warn = orig }
  assert.equal(reads >= 1, true)
  assert.equal(warnings.length, 1, '同一会话只告警一次')
  assert.match(warnings[0], /读会话模式锁失败/)
})
