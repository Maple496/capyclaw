import './_isolated-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createModeGate, createToolHost, createRegistry, defineTool, defineCapability,
} from '../src/index.mjs'
import { apply as driverApply } from '../lib/host.mjs'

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

/* 假 DSH systemPrompt 服务：section 注册 + disposer 摘除。 */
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

/* 假 DSH tools 服务。 */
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

const ctxFor = (sid) => ({ agent: { session: { id: sid } } })
const sectionOf = (sp) => sp.sections.find((s) => s.name === 'capyclaw:session-mode-lock')

/* ---- installPrompt 单元 ---- */

test('未锁定 / 无 sid / 无底座 → 感知文本为空（空 section 自动消失）', () => {
  const ws = fakeWorkStore()
  const gate = createModeGate({ getWorkStore: () => ws })
  const sp = fakeSystemPrompt()
  gate.installPrompt(sp)
  const section = sectionOf(sp)
  assert.ok(section, 'section 已注册')
  assert.equal(typeof section.text, 'function', 'text 是动态回调')
  assert.equal(section.text(ctxFor('s1')), '')          // 未锁定
  assert.equal(section.text({}), '')                    // 无 agent
  assert.equal(section.text(undefined), '')             // 无 context
  const noStore = createModeGate({})
  const sp2 = fakeSystemPrompt()
  noStore.installPrompt(sp2)
  assert.equal(sectionOf(sp2).text(ctxFor('s1')), '')   // 底座缺席
})

test('锁定后 → 感知文本含领域、主区交付与绕过禁令；按会话隔离', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s1', 'canvas')
  const gate = createModeGate({ getWorkStore: () => ws })
  const sp = fakeSystemPrompt()
  gate.installPrompt(sp)
  const text = sectionOf(sp).text(ctxFor('s1'))
  assert.match(text, /canvas/)
  assert.match(text, /主区/)
  assert.match(text, /canvas_\*/)
  // 2026-12-01：工具面收窄后文案不再只是「禁令」，而是陈述事实（这些工具已不在面上）。
  assert.match(text, /工具面/)
  assert.match(text, /不在工具面上/)
  assert.doesNotMatch(text, /不得改用/)   // 旧文案：只靠禁令，工具面已收窄后不成立
  assert.equal(sectionOf(sp).text(ctxFor('s2')), '')    // 其他会话未锁定，不受影响
})

test('锁定文案取路由卡里的真名，不编 <kind>_* 前缀（2026-11-30 事故回归）', () => {
  const ws = fakeWorkStore()
  ws.claimSessionMode('s9', 'unkernel')                 // 空态选择器按套件 slug 认领
  ws.claimSessionMode('s10', 'ghost-domain')            // 没有路由卡的领域
  const gate = createModeGate({ getWorkStore: () => ws })
  gate.declareRouting('unkernel', {
    title: 'Linux 沙箱',
    whenToUse: '在宿主进程里的真 Linux 上跑命令',
    entryTools: ['linux_term_exec'],
    skill: 'linux-sandbox',
    notFor: ['启动桌面 GUI'],
    order: 50,
  })
  const sp = fakeSystemPrompt()
  gate.installPrompt(sp)

  // 事故现场：锁 kind 是 unkernel，文案却说「必须用 unkernel_* 专用工具」——
  // 那个命名空间不存在，模型白试 skill、翻源码，最后自己写 HTTP 绕过去。
  const text = sectionOf(sp).text(ctxFor('s9'))
  assert.match(text, /linux_term_exec/)                  // 入口工具来自卡
  assert.match(text, /linux-sandbox/)                    // 技能名来自卡
  assert.match(text, /不存在「unkernel_\*」/)             // 只用于否定
  assert.doesNotMatch(text, /必须用 unkernel_\*/)         // 绝不下命令去用一个不存在的命名空间

  // 没有卡的领域：明说以工具列表为准，同样不编前缀
  const ghost = sectionOf(sp).text(ctxFor('s10'))
  assert.match(ghost, /没有声明路由卡/)
  assert.match(ghost, /ghost-domain_\*/)
  assert.doesNotMatch(ghost, /必须用 ghost-domain_\*/)
})

test('会话中途认领的锁，下一次组装即感知（null 不缓存）', () => {
  const ws = fakeWorkStore()
  const gate = createModeGate({ getWorkStore: () => ws })
  const sp = fakeSystemPrompt()
  gate.installPrompt(sp)
  const section = sectionOf(sp)
  assert.equal(section.text(ctxFor('s1')), '')
  ws.claimSessionMode('s1', 'ppt')                      // 墙上点选发生在会话中途
  assert.match(section.text(ctxFor('s1')), /ppt/)
})

test('installPrompt 幂等 + 引用计数：共享一份注册，最后释放才摘除', () => {
  const ws = fakeWorkStore()
  const gate = createModeGate({ getWorkStore: () => ws })
  const sp = fakeSystemPrompt()
  const d1 = gate.installPrompt(sp)
  const d2 = gate.installPrompt(sp)
  assert.equal(sp.sections.length, 1)                   // 幂等：只注册一份
  d1()
  assert.equal(sp.sections.length, 1)                   // 还有安装方，不摘
  d1()                                                  // 重复释放无效
  assert.equal(sp.sections.length, 1)
  d2()
  assert.equal(sp.sections.length, 0)                   // 最后释放才摘
  const d3 = gate.installPrompt(sp)                     // 摘除后可重新安装
  assert.equal(sp.sections.length, 1)
  d3()
  assert.equal(sp.sections.length, 0)
})

test('systemPrompt 缺席 / 不支持 section → 降级 no-op，不抛错', () => {
  const gate = createModeGate({})
  const d1 = gate.installPrompt(null)
  const d2 = gate.installPrompt({})
  const d3 = gate.installPrompt({ section: () => { throw new Error('boom') } })
  assert.equal(typeof d1, 'function')
  d1(); d2(); d3()                                      // 均安全释放
})

/* ---- 服务级 / driver 自动接线 ---- */

test('registerWithDsh 自动补挂感知闸，反注册时释放', () => {
  const ws = fakeWorkStore()
  const host = createToolHost({ getWorkStore: () => ws })
  const tools = fakeTools()
  const sp = fakeSystemPrompt()
  const cap = defineCapability({
    id: 'canvas.doc', domain: 'canvas',
    tools: [defineTool({ name: 'canvas_write_document', handler: () => 'ok' })],
  })
  const registry = createRegistry([cap])
  const unregister = host.registerWithDsh({ tools, systemPrompt: sp }, registry)
  assert.ok(sectionOf(sp), '感知闸已挂')
  ws.claimSessionMode('s1', 'canvas')
  assert.match(sectionOf(sp).text(ctxFor('s1')), /canvas/)
  unregister()
  assert.equal(sp.sections.length, 0, '反注册释放感知闸')
})

test('driver apply 挂感知闸；systemPrompt 缺席时降级且卸载安全', () => {
  const ws = fakeWorkStore()
  const tools = fakeTools()
  const sp = fakeSystemPrompt()
  const provided = {}
  const ctx = {
    provide(name, svc) { provided[name] = svc; return () => {} },
    reflect: { get(name) { if (name === 'tools') return tools; if (name === 'systemPrompt') return sp; return null } },
  }
  const dispose = driverApply(ctx, { getWorkStore: () => ws })
  assert.ok(sectionOf(sp), 'driver 已挂感知闸')
  ws.claimSessionMode('s1', 'canvas')
  assert.match(sectionOf(sp).text(ctxFor('s1')), /canvas/)
  dispose()
  assert.equal(sp.sections.length, 0, 'driver 卸载释放感知闸')

  // systemPrompt 缺席：降级不抛错，卸载安全
  const ctxNoPrompt = {
    provide(name, svc) { provided[name] = svc; return () => {} },
    reflect: { get(name) { if (name === 'tools') return tools; return null } },
  }
  const dispose2 = driverApply(ctxNoPrompt, { getWorkStore: () => ws })
  dispose2()
})
