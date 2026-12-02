import './_isolated-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createModeGate, createToolHost, createRegistry, createToolDispatcher, registerWithDsh,
} from '../src/index.mjs'

/**
 * 能力路由规范（docs/能力路由规范.md）的契约测试。
 *
 * 钉死的不变量：
 *   1. 未锁定会话的系统提示里必须有「有哪些领域、各自管什么、从哪个工具起步」的路由表；
 *   2. 锁定后路由表让位给锁定感知文本（锁定态只说当前工作台）；
 *   3. 领域卡片随 registry.ROUTING 自动声明，套件不需要额外接线；
 *   4. 缺卡的领域只警告一次、不阻断注册（规范靠测试与评审守，不靠运行时炸掉）。
 */

/* 假 work-store：终生固化语义（与 mode-gate.test.mjs 同构）。 */
function fakeWorkStore() {
  const modes = new Map()
  return {
    modes,
    getSessionMode(sid) { return modes.get(String(sid)) || null },
    claimSessionMode(sid, kind, claimedBy = '', opts = {}) {
      const cur = modes.get(String(sid))
      if (cur && cur.kind !== kind) return { ok: false, kind, lockedTo: cur.kind }
      if (!cur) { modes.set(String(sid), { kind, claimedBy, claimedAt: 't', explicit: !!opts.explicit }); return { ok: true, kind, fresh: true } }
      return { ok: true, kind, fresh: false }
    },
  }
}

/* 假 DSH systemPrompt：记录 section 注册项。 */
function fakeSystemPrompt() {
  const sections = []
  return {
    sections,
    section(reg) {
      sections.push(reg)
      return () => { const i = sections.indexOf(reg); if (i >= 0) sections.splice(i, 1) }
    },
  }
}

/* 假 DSH tools：记录注册项。 */
function fakeTools() {
  const registered = []
  return {
    registered,
    register(tool, options = {}) { registered.push({ ...tool, when: options.when }); return () => {} },
    guard() { return () => {} },
  }
}

const sectionOf = (sp) => sp.sections.find((s) => s.name === 'capyclaw:session-mode-lock')
const textAt = (sp, sid) => sectionOf(sp).text({ agent: { session: { id: sid } } })

const RSP_CARD = {
  title: 'RSP 屏幕操控',
  whenToUse: '屏幕上的动作——打开某个盘、点图标、看屏幕',
  triggers: ['打开我的电脑', '打开C盘'],
  entryTools: ['rsp_status', 'rsp_screen'],
  notFor: ['读写文件内容'],
  skill: 'remote-screen',
  order: 10,
}

const PPT_CARD = {
  title: 'PPT 工作台',
  whenToUse: '做幻灯片、改页、导出 pptx',
  entryTools: ['ppt_capabilities'],
  order: 30,
}

/* ---- declareRouting / routingText ---- */

test('没有声明任何领域时路由表为空串（空 section 自动消失，零开销）', () => {
  const gate = createModeGate({ getWorkStore: () => fakeWorkStore() })
  assert.equal(gate.routingText(), '')
  assert.deepEqual(gate.routingList(), [])
})

test('declareRouting 采纳完整卡片，缺 whenToUse 的卡片不采纳', () => {
  const gate = createModeGate({ getWorkStore: () => fakeWorkStore() })
  assert.equal(gate.declareRouting('rsp', RSP_CARD), true)
  assert.equal(gate.hasRouting('rsp'), true)
  assert.equal(gate.declareRouting('broken', { title: '没有说法的领域' }), false)
  assert.equal(gate.hasRouting('broken'), false)
  assert.equal(gate.declareRouting('', RSP_CARD), false, '空领域名不采纳')
})

test('路由表按 order 排序，并渲染领域、入口工具、技能与不适用项', () => {
  const gate = createModeGate({ getWorkStore: () => fakeWorkStore() })
  gate.declareRouting('ppt', PPT_CARD)
  gate.declareRouting('rsp', RSP_CARD)
  const text = gate.routingText()
  assert.match(text, /【能力路由表】/)
  assert.match(text, /- rsp（RSP 屏幕操控）：屏幕上的动作/)
  assert.match(text, /触发说法：打开我的电脑 \/ 打开C盘/)
  assert.match(text, /入口工具：rsp_status → rsp_screen/)
  assert.match(text, /先加载技能：remote-screen/)
  assert.match(text, /不适用：读写文件内容/)
  assert.match(text, /选择规则：/)
  /* order 10 的 rsp 必须排在 order 30 的 ppt 前面。 */
  assert.ok(text.indexOf('- rsp') < text.indexOf('- ppt'), '按 order 排序')
})

test('同一领域重复声明以最后一次为准（幂等，不会出现两行）', () => {
  const gate = createModeGate({ getWorkStore: () => fakeWorkStore() })
  gate.declareRouting('rsp', RSP_CARD)
  gate.declareRouting('rsp', { ...RSP_CARD, title: 'RSP 屏幕操控（新）' })
  const text = gate.routingText()
  assert.equal((text.match(/- rsp/g) || []).length, 1)
  assert.match(text, /RSP 屏幕操控（新）/)
})

/* ---- installPrompt：未锁定给路由表，锁定给感知文本 ---- */

test('未锁定会话的系统提示 = 能力路由表（这是「第一时间发现工具」的落点）', () => {
  const ws = fakeWorkStore()
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareRouting('rsp', RSP_CARD)
  const sp = fakeSystemPrompt()
  gate.installPrompt(sp)
  const text = textAt(sp, 's1')
  assert.match(text, /【能力路由表】/)
  assert.match(text, /- rsp（RSP 屏幕操控）/)
})

test('锁定后路由表让位给锁定感知文本（只说当前工作台）', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'rsp', 'test', { explicit: true })
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareRouting('rsp', RSP_CARD)
  gate.declareRouting('ppt', PPT_CARD)
  const sp = fakeSystemPrompt()
  gate.installPrompt(sp)
  const text = textAt(sp, 's1')
  assert.doesNotMatch(text, /【能力路由表】/, '锁定态不再展示跨领域路由表')
  assert.match(text, /rsp/, '锁定态仍说明当前领域的交付界面')
})

/* ---- registry.ROUTING 自动接线 ---- */

test('createRegistry 的 routing 选项 → registry.ROUTING（套件只写一次）', () => {
  const registry = createRegistry([], { domain: 'rsp', routing: RSP_CARD })
  assert.equal(registry.ROUTING, RSP_CARD)
})

test('registerWithDsh 自动把 registry.ROUTING 声明给 modeGate，无需套件额外调用', () => {
  const ws = fakeWorkStore()
  const gate = createModeGate({ getWorkStore: () => ws })
  const registry = registerFixture('rsp_tool', { domain: 'rsp', ROUTING: RSP_CARD })
  const ctx = { tools: fakeTools() }
  registerWithDsh(ctx, registry, { domain: 'rsp', modeGate: gate })
  assert.equal(gate.hasRouting('rsp'), true)
  assert.match(gate.routingText(), /- rsp（RSP 屏幕操控）/)
})

test('领域注册了工具但没声明卡片 → 只警告一次，注册照常完成', () => {
  const gate = createModeGate({ getWorkStore: () => fakeWorkStore() })
  const warnings = []
  const ctx = { tools: fakeTools() }
  const original = console.warn
  console.warn = (msg) => warnings.push(String(msg))
  try {
    const registry = registerFixture('bare_tool', { domain: 'bare' })
    registerWithDsh(ctx, registry, { domain: 'bare', modeGate: gate })
    registerWithDsh(ctx, registerFixture('bare_tool2', { domain: 'bare' }), { domain: 'bare', modeGate: gate })
  } finally {
    console.warn = original
  }
  const bare = ctx.tools.registered.filter((t) => t.name.startsWith('bare_tool'))
  assert.equal(bare.length, 2, '缺卡不阻断注册')
  assert.equal(warnings.filter((m) => m.includes('没声明 ROUTING')).length, 1, '同一领域只警告一次')
})

test('toolHost 暴露 declareRouting / routingList 直通入口（旧桥与脚本可用）', () => {
  const host = createToolHost({ getWorkStore: () => fakeWorkStore() })
  assert.equal(typeof host.declareRouting, 'function')
  assert.equal(typeof host.routingList, 'function')
  assert.equal(host.declareRouting('rsp', RSP_CARD), true)
  assert.deepEqual(host.routingList().map((c) => c.domain), ['rsp'])
  assert.match(host.modeGate.routingText(), /- rsp（RSP 屏幕操控）/)
})

/* ---- 同一进程多套件：卡片汇到同一张表 ---- */

test('多个套件各声明一张卡 → 同一张路由表里同时出现（单例 modeGate）', () => {
  const host = createToolHost({ getWorkStore: () => fakeWorkStore() })
  const gate = host.modeGate
  registerWithDsh({ tools: fakeTools() }, registerFixture('rsp_tool', { domain: 'rsp', ROUTING: RSP_CARD }), { domain: 'rsp', modeGate: gate })
  registerWithDsh({ tools: fakeTools() }, registerFixture('ppt_tool', { domain: 'ppt', ROUTING: PPT_CARD }), { domain: 'ppt', modeGate: gate })
  const text = gate.routingText()
  assert.match(text, /- rsp（RSP 屏幕操控）/)
  assert.match(text, /- ppt（PPT 工作台）/)
})

/* 最小 registry 夹具：一个工具 + 一个实现，可带 ROUTING 与领域元数据。 */
function registerFixture(toolName, { domain = 'demo', ROUTING = null } = {}) {
  const registry = {
    TOOLS: [{ name: toolName, description: '演示工具', inputSchema: { type: 'object', properties: {} } }],
    TOOL_IMPL: { [toolName]: () => ({ text: 'ok' }) },
    TOOL_META: { [toolName]: { domain } },
  }
  if (ROUTING) registry.ROUTING = ROUTING
  return registry
}

/* createToolDispatcher 不参与路由，但确保导出面没被改动 */
test('工具面导出保持完整（不要为路由改动拆掉既有出口）', () => {
  assert.equal(typeof createToolDispatcher, 'function')
})