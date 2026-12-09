/**
 * 会话模式守卫（F）单元测试：工具写闸 + 认领断言 + 底座懒解析。
 * 用 fake registry 模拟 work-store 语义（首认领/同种类放行/异种类硬拒）；
 * 真实 works.db 端到端在 ppt 集成测试里钉。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createSessionModeRegistry, claimSessionMode, assertSessionMode,
  bindToolsToSessionMode, sessionModeMessage, claimOnActivate,
} from '../src/session/mode.mjs'
import { bindToolsToCallerSession, currentSession } from '../src/session/context.mjs'

function fakeMode() {
  const modes = new Map()
  return {
    modes,
    claim(sid, kind) {
      const cur = modes.get(sid)
      if (cur && cur !== kind) return { ok: false, kind, lockedTo: cur }
      const fresh = !cur
      if (!cur) modes.set(sid, kind)
      return { ok: true, kind, fresh }
    },
    get(sid) { const k = modes.get(sid); return k ? { kind: k } : null },
  }
}

function makeRegistry() {
  const calls = []
  return {
    calls,
    TOOL_META: { 'ppt_write': { kind: 'write' }, 'ppt_get_deck': { kind: 'read' } },
    TOOL_IMPL: {
      ppt_write: async () => { calls.push(['write', currentSession()]) },
      ppt_get_deck: async () => { calls.push(['read', currentSession()]) },
    },
  }
}

test('工具写闸：非 read 工具认领调用者会话；read 不认领', async () => {
  const mode = fakeMode()
  const reg = makeRegistry()
  bindToolsToSessionMode(reg, { kind: 'ppt', modeRegistry: mode, currentSession })
  bindToolsToCallerSession(reg)
  await reg.TOOL_IMPL.ppt_write({}, { agent: { session: { id: 's1' } } })
  assert.equal(mode.modes.get('s1'), 'ppt', 'write 认领调用者会话')
  assert.deepEqual(reg.calls[0], ['write', 's1'], '守卫跑在调用者 ALS 上下文里')
  await reg.TOOL_IMPL.ppt_get_deck({}, { agent: { session: { id: 's2' } } })
  assert.equal(mode.modes.get('s2'), undefined, 'read 不认领（读不受限）')
})

test('工具写闸：会话已固化为别种 → 硬拒 SESSION_MODE_LOCKED，实现不执行', async () => {
  const mode = fakeMode()
  mode.modes.set('s3', 'canvas')
  const reg = makeRegistry()
  bindToolsToSessionMode(reg, { kind: 'ppt', modeRegistry: mode, currentSession })
  bindToolsToCallerSession(reg)
  await assert.rejects(
    () => reg.TOOL_IMPL.ppt_write({}, { agent: { session: { id: 's3' } } }),
    (e) => e.code === 'SESSION_MODE_LOCKED' && e.lockedTo === 'canvas' && /请新开一个会话/.test(e.message),
  )
  assert.equal(reg.calls.length, 0, '被拒时实现不执行')
  /* read 仍放行（读不受限）。 */
  await reg.TOOL_IMPL.ppt_get_deck({}, { agent: { session: { id: 's3' } } })
  assert.deepEqual(reg.calls[0], ['read', 's3'])
})

test('无执行上下文（MCP 传输）→ 无会话身份，守卫跳过，实现照常', async () => {
  const mode = fakeMode()
  const reg = makeRegistry()
  bindToolsToSessionMode(reg, { kind: 'ppt', modeRegistry: mode, currentSession })
  bindToolsToCallerSession(reg)
  await reg.TOOL_IMPL.ppt_write({}, {})
  assert.equal(mode.modes.size, 0, '无会话不认领')
  assert.deepEqual(reg.calls[0], ['write', ''])
})

test('assertSessionMode/claimSessionMode：无 registry 或无会话 → skipped', () => {
  assert.equal(assertSessionMode('s1', 'ppt', null).skipped, true)
  assert.equal(assertSessionMode('', 'ppt', fakeMode()).skipped, true)
  const mode = fakeMode()
  assert.equal(assertSessionMode('s1', 'ppt', mode).fresh, true)
  assert.throws(() => assertSessionMode('s1', 'canvas', mode), /SESSION_MODE|固化/)
})

test('createSessionModeRegistry：底座缺席 skipped；懒解析器委托真实底座', () => {
  assert.equal(createSessionModeRegistry(() => null).claim('s1', 'ppt').skipped, true)
  assert.equal(createSessionModeRegistry(null).get('s1'), null)
  const mode = fakeMode()
  const ws = { claimSessionMode: (s, k) => mode.claim(s, k), getSessionMode: (s) => mode.get(s) }
  const reg = createSessionModeRegistry(() => ws)
  assert.equal(reg.claim('s1', 'ppt').ok, true)
  assert.equal(reg.get('s1').kind, 'ppt')
  assert.equal(reg.claim('s1', 'canvas').ok, false)
})

test('sessionModeMessage：指明已固化种类 + 请新开会话', () => {
  const msg = sessionModeMessage({ lockedTo: 'canvas', kind: 'ppt' })
  assert.match(msg, /canvas/)
  assert.match(msg, /请新开一个会话/)
})

/* ── 归属即认领：/activate 上报顺手把会话固化到本工作台 ─────────────────────── */
test('claimOnActivate：首次上报即认领，已固化为别种则回 lockedTo，底座缺席/抛错都降级 skipped', () => {
  const mode = fakeMode()
  assert.equal(claimOnActivate('s1', 'ppt', mode).ok, true, '首次上报就认领')
  assert.equal(mode.modes.get('s1'), 'ppt', '锁已落到这个会话')
  assert.equal(claimOnActivate('s1', 'ppt', mode).fresh, false, '再报一次不算新认领')

  const other = claimOnActivate('s1', 'canvas', mode)
  assert.equal(other.ok, false, '已固化为 ppt 时不能再认领 canvas')
  assert.equal(other.lockedTo, 'ppt')
  assert.equal(mode.modes.get('s1'), 'ppt', '锁不被改写')

  assert.equal(claimOnActivate('s2', 'ppt', null).skipped, true, '无 registry → skipped，不抛')
  assert.equal(claimOnActivate('', 'ppt', mode).skipped, true, '无会话身份 → skipped')
  /* registry 抛错（底座瞬时故障）不许把归属上报打断：降级为 skipped（存储异常不阻断）。 */
  const boom = { claim() { throw new Error('works.db busy') } }
  const caught = claimOnActivate('s3', 'ppt', boom)
  assert.deepEqual(caught, { ok: true, skipped: true }, '存储抛错 → 不认领、不阻断、视为 skipped')
})