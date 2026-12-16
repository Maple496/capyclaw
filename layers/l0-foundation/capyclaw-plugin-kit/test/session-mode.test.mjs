/**
 * 会话模式写闸（标准实现）的契约测试。
 *
 * 存储用真实底座 `openSessionState({ file: <临时目录> })`——显式文件路径，不解析 DSH_HOME，
 * 测试绝不碰 ~/.dsh 下的 session-state.json；需要控制异常的场景用内存替身。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as sessionMode from '../src/store/session-mode.mjs'
import { openSessionState } from '../src/store/session-state.mjs'

const {
  createSessionModeRegistry, sessionModeMessage, claimSessionMode, claimOnActivate,
  assertSessionMode, bindToolsToSessionMode,
} = sessionMode

/** 真实底座存储，文件落在临时目录。 */
function realStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-session-mode-'))
  const store = openSessionState({ file: path.join(dir, 'session-state.json') })
  return { store, close: () => store.close() }
}

/** 与真实 claimSessionMode 同语义的内存替身；`before` 可注入故障（抛错/改返回值）。 */
function fakeStore(before) {
  const modes = new Map()
  const claims = []
  return {
    modes,
    claims,
    claimSessionMode(sid, kind, claimedBy = '', opts = {}) {
      claims.push({ sid, kind, claimedBy, opts })
      if (before) before(claims)
      const cur = modes.get(sid)
      if (cur && cur !== kind) return { ok: false, kind, lockedTo: cur, claimedAt: 7 }
      modes.set(sid, kind)
      const explicit = !!(opts && opts.explicit)
      return { ok: true, kind, fresh: cur === undefined, explicit }
    },
    getSessionMode: (sid) => (modes.has(sid) ? { kind: modes.get(sid) } : null),
  }
}

/** 非 ALS 宿主的注入：从 exec.agent.session.id 取调用者会话。 */
const fromExec = (exec) => String(exec?.agent?.session?.id || '').trim()
const execFor = (sid) => ({ agent: { session: { id: sid } } })

/** 两把工具一读一写的最小注册表（形状与 toolHost.createRegistry 一致）。 */
function makeRegistry() {
  const seen = []
  return {
    seen,
    TOOL_META: { demo_read: { kind: 'read' }, demo_write: { kind: 'write' }, demo_untyped: {} },
    TOOL_IMPL: {
      demo_read: async (args, exec) => `read:${args?.n}:${exec?.agent?.session?.id || ''}`,
      demo_write: async (args, exec) => { seen.push(exec?.agent?.session?.id || ''); return { echoed: args } },
      demo_untyped: async () => 'untyped',
    },
  }
}

test('导出面：恰好 6 个标准导出；没有 unlock / release / 切换模式能力（锁终生固化）', () => {
  assert.deepEqual(Object.keys(sessionMode).sort(), [
    'assertSessionMode', 'bindToolsToSessionMode', 'claimOnActivate', 'claimSessionMode',
    'createSessionModeRegistry', 'sessionModeMessage',
  ])
  assert.equal(sessionMode.unlock, undefined)
  assert.equal(sessionMode.release, undefined)
})

test('真实底座：未认领 → fresh:true；同种再认领 fresh:false；异种类硬拒 SESSION_MODE_LOCKED + lockedTo', () => {
  const { store, close } = realStore()
  try {
    const mode = createSessionModeRegistry(() => store, { claimedBy: 'ppt-workbench' })
    assert.deepEqual(claimSessionMode('s1', 'ppt', mode), { ok: true, kind: 'ppt', fresh: true, explicit: false })
    assert.deepEqual(claimSessionMode('s1', 'ppt', mode), { ok: true, kind: 'ppt', fresh: false, explicit: false })
    assert.deepEqual(mode.get('s1'), { kind: 'ppt', claimedAt: store.getSessionMode('s1').claimedAt, claimedBy: 'ppt-workbench' })
    assert.equal(mode.get('never'), null)
    const locked = claimSessionMode('s1', 'canvas', mode)
    assert.equal(locked.ok, false)
    assert.equal(locked.lockedTo, 'ppt')
    assert.equal(locked.kind, 'canvas')
    assert.equal(typeof locked.claimedAt, 'string', 'claimedAt 是存储记录的时间戳（ISO 字符串）')
    assert.equal(locked.claimedAt, store.getSessionMode('s1').claimedAt)
    assert.throws(() => assertSessionMode('s1', 'canvas', mode), (err) => {
      assert.equal(err.code, 'SESSION_MODE_LOCKED')
      assert.equal(err.lockedTo, 'ppt')
      assert.match(err.message, /已固化为「ppt」工作台/)
      assert.match(err.message, /新开一个会话/)
      return true
    })
    /* 同种：assert 原样放行 */
    assert.deepEqual(assertSessionMode('s1', 'ppt', mode), { ok: true, kind: 'ppt', fresh: false, explicit: false })
    assert.match(sessionModeMessage(locked), /已固化为「ppt」工作台.*「canvas」/)
  } finally {
    close()
  }
})

test('无会话身份（currentSession 返回空 / registry 缺席）→ 不认领、不报错', async () => {
  const store = fakeStore()
  const mode = createSessionModeRegistry(() => store)
  assert.deepEqual(claimSessionMode('', 'ppt', mode), { ok: true, skipped: true })
  assert.deepEqual(claimSessionMode('   ', 'ppt', mode), { ok: true, skipped: true })
  assert.deepEqual(claimOnActivate(null, 'ppt', mode), { ok: true, skipped: true })
  assert.deepEqual(assertSessionMode(undefined, 'ppt', mode), { ok: true, skipped: true })
  assert.deepEqual(claimSessionMode('s1', 'ppt', null), { ok: true, skipped: true })
  assert.deepEqual(claimSessionMode('s1', 'ppt', {}), { ok: true, skipped: true })
  const registry = bindToolsToSessionMode(makeRegistry(), { kind: 'ppt', modeRegistry: mode, currentSession: () => '' })
  assert.deepEqual(await registry.TOOL_IMPL.demo_write({ n: 1 }, execFor('s1')), { echoed: { n: 1 } })
  assert.equal(store.claims.length, 0, '没有会话身份绝不认领')
})

test('幂等：重复绑定不叠加（__modeBound），第二次返回同一个函数引用', () => {
  const mode = createSessionModeRegistry(() => fakeStore())
  const registry = bindToolsToSessionMode(makeRegistry(), { kind: 'ppt', modeRegistry: mode, currentSession: fromExec })
  const boundWrite = registry.TOOL_IMPL.demo_write
  assert.equal(boundWrite.__modeBound, true)
  const again = bindToolsToSessionMode(registry, { kind: 'ppt', modeRegistry: mode, currentSession: fromExec })
  assert.equal(again, registry)
  assert.equal(registry.TOOL_IMPL.demo_write, boundWrite)
  /* 形状不适配：缺席 / 无 TOOL_IMPL / 无 modeRegistry → 原样返回，不硬改 */
  assert.equal(bindToolsToSessionMode(null, { kind: 'ppt', modeRegistry: mode, currentSession: fromExec }), null)
  const custom = { id: 'reg' }
  assert.equal(bindToolsToSessionMode(custom, { kind: 'ppt', modeRegistry: mode, currentSession: fromExec }), custom)
  const plain = makeRegistry()
  assert.equal(bindToolsToSessionMode(plain, { kind: 'ppt', currentSession: fromExec }), plain)
  assert.equal(plain.TOOL_IMPL.demo_write.__modeBound, undefined)
})

test('降级：存储抛错 / getWorkStore 抛错 / store 缺 claimSessionMode → 三种都 skipped、不阻断', async () => {
  const boom = () => { throw new Error('works.db busy') }
  assert.deepEqual(claimOnActivate('s1', 'ppt', createSessionModeRegistry(() => ({ claimSessionMode: boom }))), { ok: true, skipped: true })
  assert.deepEqual(claimOnActivate('s1', 'ppt', createSessionModeRegistry(boom)), { ok: true, skipped: true })
  assert.deepEqual(claimOnActivate('s1', 'ppt', createSessionModeRegistry(() => ({}))), { ok: true, skipped: true })
  assert.deepEqual(claimOnActivate('s1', 'ppt', createSessionModeRegistry(null)), { ok: true, skipped: true })
  assert.deepEqual(claimOnActivate('s1', 'ppt', createSessionModeRegistry(() => ({ claimSessionMode: () => 'garbage' }))), { ok: true, skipped: true })
  assert.deepEqual(assertSessionMode('s1', 'ppt', createSessionModeRegistry(boom)), { ok: true, skipped: true })
  /* kind 非法由存储层抛错 → 同样降级，本模块不另写正则 */
  assert.deepEqual(claimSessionMode('s1', 'PpT', createSessionModeRegistry(() => ({ claimSessionMode: () => { throw new TypeError('kind 非法') } }))), { ok: true, skipped: true })
  assert.equal(createSessionModeRegistry(boom).get('s1'), null)
  assert.equal(createSessionModeRegistry(() => ({})).get('s1'), null)
  /* 写闸里：任何存储异常都不阻断，工具照常执行 */
  const registry = bindToolsToSessionMode(makeRegistry(), { kind: 'ppt', modeRegistry: createSessionModeRegistry(boom), currentSession: fromExec })
  assert.deepEqual(await registry.TOOL_IMPL.demo_write({ n: 2 }, execFor('s1')), { echoed: { n: 2 } })
  /* 注入的 currentSession 自身出错也不阻断 */
  const flaky = bindToolsToSessionMode(makeRegistry(), {
    kind: 'ppt', modeRegistry: createSessionModeRegistry(() => fakeStore()), currentSession: () => { throw new Error('no ctx') },
  })
  assert.deepEqual(await flaky.TOOL_IMPL.demo_write({}, execFor('s1')), { echoed: {} })
})

test('read 类工具不包（isWrite 缺省按 TOOL_META.kind）、非 read 被包；args / exec / 返回值原样透传；claimedBy 可配', async () => {
  const store = fakeStore()
  const mode = createSessionModeRegistry(() => store, { claimedBy: 'demo-workbench' })
  const registry = bindToolsToSessionMode(makeRegistry(), { kind: 'demo', modeRegistry: mode, currentSession: fromExec })
  assert.equal(registry.TOOL_IMPL.demo_read.__modeBound, undefined, 'read 不包')
  assert.equal(registry.TOOL_IMPL.demo_write.__modeBound, true)
  assert.equal(registry.TOOL_IMPL.demo_untyped.__modeBound, true, '没标 kind 的默认当写')
  const exec = execFor(' sess-1 ')
  assert.equal(await registry.TOOL_IMPL.demo_read({ n: 1 }, exec), 'read:1: sess-1 ', 'read 原样透传（不认领、不 trim）')
  assert.deepEqual(await registry.TOOL_IMPL.demo_write({ n: 2 }, exec), { echoed: { n: 2 } })
  assert.deepEqual(registry.seen, [' sess-1 '], 'exec 原样透传给原实现')
  assert.deepEqual(store.claims, [{ sid: 'sess-1', kind: 'demo', claimedBy: 'demo-workbench', opts: {} }], '会话 id 已 trim；claimedBy 来自 registry 选项')
  /* 自定义 isWrite：只把名字带 write 的当写 */
  const only = bindToolsToSessionMode(makeRegistry(), { kind: 'demo', modeRegistry: mode, isWrite: (name) => name === 'demo_untyped', currentSession: fromExec })
  assert.equal(only.TOOL_IMPL.demo_write.__modeBound, undefined)
  assert.equal(only.TOOL_IMPL.demo_untyped.__modeBound, true)
  /* modeRegistry.claim 的 claimedBy 参数优先于选项 */
  assert.deepEqual(mode.claim('s2', 'demo', 'audit-tag'), { ok: true, kind: 'demo', fresh: true, explicit: false })
  assert.equal(store.claims.at(-1).claimedBy, 'audit-tag')
})

test('currentSession 缺失或不是函数 → TypeError，报错指明由工作台装配处注入', () => {
  const mode = createSessionModeRegistry(() => fakeStore())
  const registry = makeRegistry()
  for (const bad of [undefined, null, 'x', {}]) {
    assert.throws(
      () => bindToolsToSessionMode(registry, { kind: 'ppt', modeRegistry: mode, currentSession: bad }),
      (err) => err instanceof TypeError && /currentSession/.test(err.message) && /document-workbench/.test(err.message) && /装配处/.test(err.message),
    )
  }
  assert.throws(() => bindToolsToSessionMode(registry), TypeError)
  assert.equal(registry.TOOL_IMPL.demo_write.__modeBound, undefined, '抛错时不留半成品')
})

test('写闸与显式认领（explicit:true）并存：显式认领后写闸认领同种 → fresh:false、explicit:true；异种类仍硬拒', async () => {
  const { store, close } = realStore()
  try {
    assert.deepEqual(store.claimSessionMode('s1', 'ppt', 'app-store-workbench', { explicit: true }), { ok: true, kind: 'ppt', fresh: true, explicit: true })
    const mode = createSessionModeRegistry(() => store, { claimedBy: 'ppt-workbench' })
    const registry = bindToolsToSessionMode(makeRegistry(), { kind: 'ppt', modeRegistry: mode, currentSession: fromExec })
    assert.deepEqual(await registry.TOOL_IMPL.demo_write({}, execFor('s1')), { echoed: {} })
    assert.deepEqual(claimSessionMode('s1', 'ppt', mode), { ok: true, kind: 'ppt', fresh: false, explicit: true })
    assert.deepEqual(mode.get('s1'), { kind: 'ppt', claimedAt: store.getSessionMode('s1').claimedAt, claimedBy: 'app-store-workbench', explicit: true })
    await assert.rejects(
      () => bindToolsToSessionMode(makeRegistry(), { kind: 'canvas', modeRegistry: mode, currentSession: fromExec }).TOOL_IMPL.demo_write({}, execFor('s1')),
      (err) => err.code === 'SESSION_MODE_LOCKED' && err.lockedTo === 'ppt',
    )
  } finally {
    close()
  }
})
