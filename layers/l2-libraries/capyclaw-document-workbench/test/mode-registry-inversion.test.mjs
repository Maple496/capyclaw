/**
 * 依赖倒置验收：会话模式守卫只依赖「注册表抽象」，不依赖任何具体工作台/具体存储。
 *
 * 钉住四件事：
 *   1. 接口最小性：守卫只触碰 registry.claim/get，碰任何别的成员立即炸（Proxy 陷阱）；
 *   2. kind 是不透明字符串：从未在任何代码里出现过的新种类（whiteboard/sheet）
 *      走同一套守卫一样固化/互斥——证明没有硬编码种类名单；
 *   3. 写判定可注入（isWrite）：守卫不自己认定什么是写，依赖调用方给的谓词；
 *   4. 底座懒解析 + 结果原样透传：registry 只是 work-store 能力的薄包装，
 *      不重新解释语义（claimedBy/fresh/lockedTo 原样进出）。
 *
 * 本文件刻意不 import work-store：共享层测试不依赖具体存储，正是倒置的题中之义。
 * 真实 works.db 的跨桥矩阵/压力/持久化在 layers/l3-suites/browser/test/mode-switching.test.mjs。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createSessionModeRegistry, claimSessionMode, assertSessionMode,
  bindToolsToSessionMode, sessionModeMessage,
} from '../src/session/mode.mjs'
import { bindToolsToCallerSession, currentSession } from '../src/session/context.mjs'

/** 通用语义的桩注册表（与具体种类无关）：首认领固化、同种放行、异种硬拒。 */
function stubRegistry() {
  const modes = new Map()
  const claims = []
  return {
    modes,
    claims,
    claim(sid, kind, claimedBy = '') {
      claims.push({ sid, kind, claimedBy })
      const cur = modes.get(sid)
      if (cur && cur !== kind) return { ok: false, kind, lockedTo: cur }
      const fresh = !cur
      if (!cur) modes.set(sid, kind)
      return { ok: true, kind, fresh }
    },
    get(sid) { const k = modes.get(sid); return k ? { kind: k } : null },
  }
}

function toolRegistry() {
  const calls = []
  return {
    calls,
    TOOL_META: { 'x_write': { kind: 'write' }, 'x_read': { kind: 'read' } },
    TOOL_IMPL: {
      x_write: async () => { calls.push('write') },
      x_read: async () => { calls.push('read') },
    },
  }
}

const exec = (sid) => ({ agent: { session: { id: sid } } })

test('接口最小性：守卫只触碰 claim/get，触碰其它成员立即失败', async () => {
  const inner = stubRegistry()
  const allowed = new Set(['claim', 'get'])
  const trapped = new Proxy(inner, {
    get(target, prop) {
      if (typeof prop === 'string' && !allowed.has(prop)) {
        throw new Error(`守卫依赖了注册表抽象之外的成员: ${prop}`)
      }
      return target[prop]
    },
  })
  const reg = toolRegistry()
  bindToolsToSessionMode(reg, { kind: 'browser', modeRegistry: trapped, currentSession })
  bindToolsToCallerSession(reg)
  await reg.TOOL_IMPL.x_write({}, exec('s1'))
  await reg.TOOL_IMPL.x_read({}, exec('s1'))
  assert.equal(inner.modes.get('s1'), 'browser')
  assert.throws(() => assertSessionMode('s1', 'ppt', trapped), (e) => e.code === 'SESSION_MODE_LOCKED')
  /* 直接读接口也只用 get。 */
  assert.equal(trapped.get('s1').kind, 'browser')
})

test('kind 是不透明字符串：全新种类 whiteboard/sheet 无需改任何代码即互斥', async () => {
  const mode = stubRegistry()
  const wb = toolRegistry()
  const sh = toolRegistry()
  bindToolsToSessionMode(wb, { kind: 'whiteboard', modeRegistry: mode, currentSession })
  bindToolsToSessionMode(sh, { kind: 'sheet', modeRegistry: mode, currentSession })
  bindToolsToCallerSession(wb)
  bindToolsToCallerSession(sh)

  await wb.TOOL_IMPL.x_write({}, exec('s1'))
  assert.equal(mode.modes.get('s1'), 'whiteboard', '新种类首写即固化')
  await assert.rejects(
    () => sh.TOOL_IMPL.x_write({}, exec('s1')),
    (e) => e.code === 'SESSION_MODE_LOCKED' && e.lockedTo === 'whiteboard'
      && /whiteboard/.test(e.message) && /sheet/.test(e.message) && /请新开一个会话/.test(e.message),
  )
  /* 反向：另一个会话先固化 sheet，whiteboard 也被拒——互斥与种类名无关。 */
  await sh.TOOL_IMPL.x_write({}, exec('s2'))
  await assert.rejects(
    () => wb.TOOL_IMPL.x_write({}, exec('s2')),
    (e) => e.lockedTo === 'sheet',
  )
  /* 认领记录里的 kind 就是传入的字符串，没有被映射/归一化。 */
  assert.deepEqual(mode.claims[0], { sid: 's1', kind: 'whiteboard', claimedBy: '' })
})

test('写判定依赖注入：isWrite 谓词说了算，守卫不自行认定', async () => {
  const mode = stubRegistry()
  mode.modes.set('s1', 'canvas')
  const reg = toolRegistry()
  /* meta 说 write，但谓词说不是写 → 不包，被锁会话也能执行。 */
  bindToolsToSessionMode(reg, { kind: 'ppt', modeRegistry: mode, isWrite: () => false, currentSession })
  bindToolsToCallerSession(reg)
  await reg.TOOL_IMPL.x_write({}, exec('s1'))
  assert.deepEqual(reg.calls, ['write'])
  assert.equal(mode.claims.length, 0, '谓词豁免的工具不认领')

  /* 反向：meta 说 read，谓词点名要包 → 照包。 */
  const reg2 = toolRegistry()
  bindToolsToSessionMode(reg2, { kind: 'ppt', modeRegistry: mode, isWrite: (name) => name === 'x_read', currentSession })
  bindToolsToCallerSession(reg2)
  await assert.rejects(() => reg2.TOOL_IMPL.x_read({}, exec('s1')), (e) => e.code === 'SESSION_MODE_LOCKED')
  await reg2.TOOL_IMPL.x_write({}, exec('s1'))
  assert.deepEqual(reg2.calls, ['write'])
})

test('重复绑定幂等：包两层也只认领一次（__modeBound 防重入）', async () => {
  const mode = stubRegistry()
  const reg = toolRegistry()
  bindToolsToSessionMode(reg, { kind: 'browser', modeRegistry: mode, currentSession })
  bindToolsToSessionMode(reg, { kind: 'browser', modeRegistry: mode, currentSession })
  bindToolsToCallerSession(reg)
  await reg.TOOL_IMPL.x_write({}, exec('s1'))
  assert.equal(mode.claims.length, 1, '一次调用只认领一次')
  assert.deepEqual(reg.calls, ['write'], '实现也只跑一次')
})

test('底座懒解析：每次认领现场取底座；底座后到/缺席都正确降级', () => {
  let resolves = 0
  const stub = stubRegistry()
  /* createSessionModeRegistry 委托的是 claimSessionMode/getSessionMode，
   * 所以桩要长成 work-store 的样子。 */
  const ws = {
    claimSessionMode: (sid, kind, by) => stub.claim(sid, kind, by),
    getSessionMode: (sid) => stub.get(sid),
  }
  let store = null
  const reg = createSessionModeRegistry(() => { resolves += 1; return store })
  assert.equal(reg.claim('s1', 'browser').skipped, true, '底座缺席 → 不启用')
  assert.equal(reg.get('s1'), null)
  store = ws
  assert.equal(reg.claim('s1', 'browser').ok, true, '底座后到 → 立即生效')
  assert.ok(resolves >= 2, '每次调用都现场解析，不缓存缺席结果')
  store = null
  assert.equal(reg.claim('s2', 'browser').skipped, true, '底座撤走 → 回到不启用')
})

test('结果原样透传：claimedBy/fresh/lockedTo 不被包装层重新解释', () => {
  const seen = []
  const ws = {
    claimSessionMode(sid, kind, claimedBy) {
      seen.push(claimedBy)
      return { ok: false, kind, lockedTo: 'canvas', claimedAt: 123, extra: 'verbatim' }
    },
    getSessionMode: () => ({ kind: 'canvas', claimedBy: 'wb' }),
  }
  const reg = createSessionModeRegistry(() => ws)
  const r = reg.claim('s1', 'ppt', 'audit-tag')
  assert.deepEqual(seen, ['audit-tag'], 'claimedBy 透传给底座')
  assert.equal(r.extra, 'verbatim', '底座返回对象原样出来')
  assert.equal(r.lockedTo, 'canvas')
  assert.deepEqual(reg.get('s1'), { kind: 'canvas', claimedBy: 'wb' })
})

test('错误形状与种类无关：任意 kind 都带 code/lockedTo/双种类文案', () => {
  const mode = stubRegistry()
  mode.modes.set('s1', 'whiteboard')
  try {
    assertSessionMode('s1', 'sheet', mode)
    assert.fail('应当硬拒')
  } catch (e) {
    assert.equal(e.code, 'SESSION_MODE_LOCKED')
    assert.equal(e.lockedTo, 'whiteboard')
    assert.match(e.message, /whiteboard/)
    assert.match(e.message, /sheet/)
    assert.match(e.message, /请新开一个会话/)
  }
  assert.equal(sessionModeMessage({ lockedTo: 'a', kind: 'b' }), sessionModeMessage({ lockedTo: 'a', kind: 'b' }))
})

test('缺席降级：无 registry / 无 modeRegistry / 无会话身份都不启用', async () => {
  assert.equal(bindToolsToSessionMode(null, { kind: 'ppt', modeRegistry: stubRegistry(), currentSession }), null)
  const reg = toolRegistry()
  const before = reg.TOOL_IMPL.x_write
  assert.equal(bindToolsToSessionMode(reg, { kind: 'ppt', modeRegistry: null, currentSession }), reg)
  assert.equal(reg.TOOL_IMPL.x_write, before, '无底座注册表 → 原样不包')
  assert.equal(claimSessionMode('s1', 'ppt', null).skipped, true)
  assert.equal(claimSessionMode('', 'ppt', stubRegistry()).skipped, true)
  assert.equal(assertSessionMode('s1', 'ppt', undefined).skipped, true)
})

test('读永不认领：被锁会话读放行，且认领计数零增长', async () => {
  const mode = stubRegistry()
  mode.modes.set('s1', 'canvas')
  const reg = toolRegistry()
  bindToolsToSessionMode(reg, { kind: 'ppt', modeRegistry: mode, currentSession })
  bindToolsToCallerSession(reg)
  const before = mode.claims.length
  await reg.TOOL_IMPL.x_read({}, exec('s1'))
  await reg.TOOL_IMPL.x_read({}, exec('s2'))
  assert.equal(mode.claims.length, before, '读路径完全不碰注册表')
  assert.deepEqual(reg.calls, ['read', 'read'])
})
