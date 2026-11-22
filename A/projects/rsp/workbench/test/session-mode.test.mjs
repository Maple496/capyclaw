import test from 'node:test'
import assert from 'node:assert/strict'
import {
  sessionFromExec,
  assertSessionMode,
  bindToolsToSessionMode,
} from '../lib/session-mode.mjs'

const exec = (sid) => ({ agent: { session: { id: sid } } })

function fakeWorkStore(behaviour) {
  const calls = []
  return {
    calls,
    claimSessionMode(sid, kind, by) {
      calls.push([sid, kind, by])
      if (behaviour === 'throw') throw new Error('db down')
      if (behaviour === 'locked') return { ok: false, kind, lockedTo: 'ppt' }
      return { ok: true, kind, fresh: true }
    },
  }
}

test('sessionFromExec：只有 exec.agent.session.id 才算调用者会话', () => {
  assert.equal(sessionFromExec(exec('s-1')), 's-1')
  assert.equal(sessionFromExec({ agent: {} }), '')
  assert.equal(sessionFromExec(undefined), '')
  assert.equal(sessionFromExec({ agent: { session: { id: '  s-2  ' } } }), 's-2')
})

test('assertSessionMode：底座缺席 / 无会话 → skipped，不报错', () => {
  assert.deepEqual(assertSessionMode('s1', 'rsp', null), { ok: true, skipped: true })
  assert.deepEqual(assertSessionMode('', 'rsp', fakeWorkStore()), { ok: true, skipped: true })
})

test('assertSessionMode：认领成功 → 透传 work-store 结果', () => {
  const ws = fakeWorkStore()
  const r = assertSessionMode('s1', 'rsp', () => ws)
  assert.equal(r.ok, true)
  assert.deepEqual(ws.calls, [['s1', 'rsp', 'rsp-workbench']])
})

test('assertSessionMode：已固化别种 → 抛 SESSION_MODE_LOCKED 且带 lockedTo', () => {
  let err
  try { assertSessionMode('s1', 'rsp', () => fakeWorkStore('locked')) } catch (e) { err = e }
  assert.ok(err, '应该抛错')
  assert.equal(err.code, 'SESSION_MODE_LOCKED')
  assert.equal(err.lockedTo, 'ppt')
  assert.match(err.message, /新开一个会话/)
})

test('assertSessionMode：存储故障降级为 skipped（不阻断操控）', () => {
  assert.deepEqual(assertSessionMode('s1', 'rsp', () => fakeWorkStore('throw')), { ok: true, skipped: true })
})

test('bindToolsToSessionMode：read 不包，非 read 执行前认领；args/返回值原样透传', async () => {
  const ws = fakeWorkStore()
  const seen = []
  const registry = {
    TOOL_META: {
      rsp_status: { kind: 'read' },
      rsp_mouse: { kind: 'write' },
    },
    TOOL_IMPL: {
      rsp_status: (args, e) => { seen.push(['read', args, e]); return 'status-ok' },
      rsp_mouse: (args, e) => { seen.push(['write', args, e]); return 'mouse-ok' },
    },
  }
  const rawStatus = registry.TOOL_IMPL.rsp_status
  bindToolsToSessionMode(registry, { getWorkStore: () => ws })

  assert.equal(registry.TOOL_IMPL.rsp_status, rawStatus, 'read 工具不该被包')

  const out = await registry.TOOL_IMPL.rsp_mouse({ action: 'click' }, exec('sess-9'))
  assert.equal(out, 'mouse-ok')
  assert.deepEqual(ws.calls, [['sess-9', 'rsp', 'rsp-workbench']])
  assert.equal(seen.at(-1)[1].action, 'click')

  /* 同一次调用里 exec 也要原样透传给实现体（未来工具要用执行上下文）。 */
  assert.equal(seen.at(-1)[2].agent.session.id, 'sess-9')
})

test('bindToolsToSessionMode：没有 exec（MCP/HTTP 形态）→ 不认领，绝不误锁', async () => {
  const ws = fakeWorkStore()
  const registry = {
    TOOL_META: { rsp_key: { kind: 'write' } },
    TOOL_IMPL: { rsp_key: () => 'ok' },
  }
  bindToolsToSessionMode(registry, { getWorkStore: () => ws })
  assert.equal(await registry.TOOL_IMPL.rsp_key({ action: 'down' }), 'ok')
  assert.equal(ws.calls.length, 0)
})

test('bindToolsToSessionMode：幂等，重复绑定不会叠加多层', async () => {
  const ws = fakeWorkStore()
  const registry = {
    TOOL_META: { rsp_drag: { kind: 'write' } },
    TOOL_IMPL: { rsp_drag: () => 'ok' },
  }
  bindToolsToSessionMode(registry, { getWorkStore: () => ws })
  const once = registry.TOOL_IMPL.rsp_drag
  bindToolsToSessionMode(registry, { getWorkStore: () => ws })
  assert.equal(registry.TOOL_IMPL.rsp_drag, once)
  await registry.TOOL_IMPL.rsp_drag({}, exec('s1'))
  assert.equal(ws.calls.length, 1, '一次调用只认领一次')
})

test('bindToolsToSessionMode：锁定会话时工具调用直接抛错（不偷偷写错工作台）', async () => {
  const registry = {
    TOOL_META: { rsp_text: { kind: 'write' } },
    TOOL_IMPL: { rsp_text: () => 'ok' },
  }
  bindToolsToSessionMode(registry, { getWorkStore: () => fakeWorkStore('locked') })
  await assert.rejects(() => registry.TOOL_IMPL.rsp_text({ text: 'x' }, exec('s1')), (err) => {
    assert.equal(err.code, 'SESSION_MODE_LOCKED')
    return true
  })
})
