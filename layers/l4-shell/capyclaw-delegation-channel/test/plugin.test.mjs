import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * 插件接线测试：apply() 只做三件事——挂提示段、挂 toolGuard、可完全卸载。
 * 用假 ctx 钉死不变量：
 *   1. 段名/order 正确，且 text 回调按会话动态求值（DSH 每步 assemble 都会调）；
 *   2. guard 真的进了 tools.guard，且对「子代理 × 父锁领域」返回 denial；
 *   3. 停用/卸载后两道闸都退出（不留悬空注册）；
 *   4. 服务缺席时不炸（profile 里可以单独启用本插件）。
 *
 * 会话模式锁跑的是**真实实现**（plugin-kit 的共享会话状态文件），不再用假对象：
 * 状态从「挂载的服务」降级成模块之后注入点没了，测试改为把 DSH_HOME 指到临时目录
 * 再写真实状态——锁语义（含终生固化）因此是被真代码验证的。
 */
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-channel-test-'))
process.env.DSH_HOME = TMP_HOME

const { sessionState, resetSessionState } = await import('@capyclaw/plugin-kit/store/session-state')
const { apply } = await import('../index.js')

const STATE_FILE = path.join(TMP_HOME, 'capyclaw', 'session-state.json')

/** 每个用例从干净状态开始：删文件 + 丢掉进程级单例。 */
function resetModes() {
  resetSessionState()
  for (const f of [STATE_FILE, `${STATE_FILE}.lock`]) {
    try { fs.rmSync(f, { force: true }) } catch { /* 不存在 */ }
  }
}

/** 预先写入会话模式（等价于「用户已经把这个会话锁成某领域」）。 */
function seedModes(modes = {}) {
  resetModes()
  for (const [sid, kind] of Object.entries(modes)) {
    sessionState().claimSessionMode(sid, kind, 'test', { explicit: true })
  }
}

const DOMAINS = { ppt_write: 'ppt', browser_click: 'browser' }

function fakeTools() {
  const guards = []
  const registered = []
  return {
    guards,
    registered,
    guard(fn) {
      guards.push(fn)
      return () => { const i = guards.indexOf(fn); if (i >= 0) guards.splice(i, 1) }
    },
    register(tool) {
      registered.push(tool)
      return () => {}
    },
  }
}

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

function fakeCtx({ withTools = true, withPrompt = true, withToolHost = true } = {}) {
  const tools = fakeTools()
  const systemPrompt = fakeSystemPrompt()
  const ctx = {}
  if (withTools) ctx.tools = tools
  if (withPrompt) ctx.systemPrompt = systemPrompt
  if (withToolHost) ctx.toolHost = { modeGate: { domainOf: (tool) => DOMAINS[String(tool)] || '' } }
  return { ctx, tools, systemPrompt }
}

/* 插件 apply 会打一行 ready 日志；测试里静音，避免与 TAP 输出混在一起。 */
function quiet(fn) {
  const original = console.log
  console.log = () => {}
  try { return fn() } finally { console.log = original }
}

const sectionOf = (sp) => sp.sections.find((s) => s.name === 'capyclaw:delegation-channel')

test.after(() => {
  resetSessionState()
  try { fs.rmSync(TMP_HOME, { recursive: true, force: true }) } catch { /* 忽略 */ }
})

test('apply 注册一个独立提示段（order 910，不动 mode-gate 的段）', () => {
  seedModes()
  const { ctx, systemPrompt } = fakeCtx()
  const dispose = quiet(() => apply(ctx))
  assert.equal(systemPrompt.sections.length, 1)
  const section = sectionOf(systemPrompt)
  assert.ok(section, '缺少 capyclaw:delegation-channel 段')
  assert.equal(section.name, 'capyclaw:delegation-channel')
  assert.equal(section.order, 910)
  assert.equal(section.interpolate, false)
  assert.equal(typeof section.text, 'function')
  dispose()
  assert.equal(systemPrompt.sections.length, 0, '卸载后段必须退出')
})

test('段文本按会话动态求值：锁定会话 → 出口政策；子代理 → 子代理契约；未锁定 → 委派纪律', () => {
  seedModes({ s1: 'ppt', parent: 'ppt' })
  const { ctx, systemPrompt } = fakeCtx()
  const dispose = quiet(() => apply(ctx))
  const section = sectionOf(systemPrompt)
  const at = (id, parentSession) => section.text({ agent: { session: { id, header: parentSession ? { id, parentSession } : { id } } } })
  assert.match(at('s1'), /【委派通道（子代理）】/)
  assert.match(at('child', 'parent'), /【子代理通道】/)
  /* 旧断言是 ''（未锁 = 不下发）；取证显示这让 99.8% 的派发拿不到任何交接纪律。 */
  assert.match(at('plain'), /【委派纪律】/)
  dispose()
})

test('apply 挂全局 toolGuard：子代理调父锁领域被拒，其余放行', () => {
  seedModes({ parent: 'ppt' })
  const { ctx, tools } = fakeCtx()
  const dispose = quiet(() => apply(ctx))
  assert.equal(tools.guards.length, 1)
  const guard = tools.guards[0]
  const child = { id: 'child', header: { id: 'child', parentSession: 'parent' } }
  const denial = guard({ name: 'ppt_write', agent: { session: child } })
  assert.ok(denial)
  assert.equal(denial.info.code, 'DELEGATION_CHANNEL_BLOCKED')
  assert.equal(guard({ name: 'browser_click', agent: { session: child } }), undefined)
  assert.equal(guard({ name: 'ppt_write', agent: { session: { id: 'plain', header: { id: 'plain' } } } }), undefined)
  dispose()
  assert.equal(tools.guards.length, 0, '卸载后 guard 必须退出')
})

test('插件不注册任何工具（零工具面：不改路由表、不给模型新入口）', () => {
  seedModes()
  const { ctx, tools } = fakeCtx()
  const dispose = quiet(() => apply(ctx))
  assert.equal(tools.registered.length, 0)
  dispose()
})

test('config 开关：enabled=false 全关；guard=false 只留提示；prompt=false 只留硬闸', () => {
  seedModes()
  {
    const { ctx, tools, systemPrompt } = fakeCtx()
    const dispose = quiet(() => apply(ctx, { enabled: false }))
    assert.equal(tools.guards.length, 0)
    assert.equal(systemPrompt.sections.length, 0)
    dispose()
  }
  {
    const { ctx, tools, systemPrompt } = fakeCtx()
    const dispose = quiet(() => apply(ctx, { guard: false }))
    assert.equal(tools.guards.length, 0)
    assert.equal(systemPrompt.sections.length, 1)
    dispose()
  }
  {
    const { ctx, tools, systemPrompt } = fakeCtx()
    const dispose = quiet(() => apply(ctx, { prompt: false }))
    assert.equal(tools.guards.length, 1)
    assert.equal(systemPrompt.sections.length, 0)
    dispose()
  }
})

test('服务缺席时降级：没有 tools / systemPrompt 也能激活，且返回可调用的 disposer', () => {
  seedModes()
  const { ctx } = fakeCtx({ withTools: false, withPrompt: false, withToolHost: false })
  const dispose = quiet(() => apply(ctx))
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
})

test('空 ctx 不炸（最小 profile / 早期加载）', () => {
  seedModes()
  const dispose = quiet(() => apply({}))
  assert.equal(typeof dispose, 'function')
  dispose()
})

test('会话锁直接取自共享会话状态模块（不再摸 ctx.workStore / ctx.os.works）', () => {
  const child = { id: 'child', header: { id: 'child', parentSession: 'parent' } }

  /* 父会话在真实状态文件里被锁成 ppt → 子代理调 ppt_write 必须被拒，
     即使 ctx 上根本没有任何 workStore 服务（这正是降级后的形态）。 */
  {
    seedModes({ parent: 'ppt' })
    const { ctx, tools } = fakeCtx()
    assert.equal(ctx.workStore, undefined)
    assert.equal(ctx.os, undefined)
    const dispose = quiet(() => apply(ctx))
    const denial = tools.guards[0]({ name: 'ppt_write', agent: { session: child } })
    assert.ok(denial, '父锁必须从共享会话状态里读到')
    assert.equal(denial.info.code, 'DELEGATION_CHANNEL_BLOCKED')
    dispose()
  }

  /* 同一 ctx 下把状态换成「没锁」→ 放行：证明读的是状态而不是缓存。 */
  {
    seedModes()
    const { ctx, tools } = fakeCtx()
    const dispose = quiet(() => apply(ctx))
    assert.equal(tools.guards[0]({ name: 'ppt_write', agent: { session: child } }), undefined)
    dispose()
  }
})