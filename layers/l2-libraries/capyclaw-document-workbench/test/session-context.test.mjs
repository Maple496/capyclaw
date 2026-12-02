/**
 * 共享会话上下文（F1 单一真源）：ALS 会话缝入 + 工具绑定 + 路由分发。
 * 三个 bridge 共用本模块；这里钉住通用语义，领域 store 门面由各 bridge 自带。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  runWithSession, currentSession, sessionFromExec,
  bindToolsToCallerSession, createSessionDispatch,
} from '../src/session/context.mjs'

test('runWithSession/currentSession：await 链继承会话，链外为空', async () => {
  assert.equal(currentSession(), '', '不在请求里时为空串')
  await runWithSession('session-A', async () => {
    assert.equal(currentSession(), 'session-A')
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(currentSession(), 'session-A', '定时器/await 后仍继承')
    /* 嵌套会话：内层覆盖，退出后恢复外层。 */
    await runWithSession('session-B', async () => {
      assert.equal(currentSession(), 'session-B')
    })
    assert.equal(currentSession(), 'session-A')
  })
  assert.equal(currentSession(), '', '退出后回到空')
})

test('sessionFromExec：取 exec.agent.session.id，缺失/非串返回空', () => {
  assert.equal(sessionFromExec({ agent: { session: { id: ' s1 ' } } }), 's1', 'trim')
  assert.equal(sessionFromExec({ agent: { session: { id: 123 } } }), '')
  assert.equal(sessionFromExec({ agent: {} }), '')
  assert.equal(sessionFromExec(null), '')
  assert.equal(sessionFromExec(undefined), '')
})

test('bindToolsToCallerSession：工具落到调用者会话而非 active；幂等不重复包', async () => {
  const seen = []
  const registry = { TOOL_IMPL: { demo: async () => { seen.push(currentSession()) } } }
  bindToolsToCallerSession(registry)
  bindToolsToCallerSession(registry) /* 第二次不应再包一层 */
  await registry.TOOL_IMPL.demo({}, { agent: { session: { id: 'session-A' } } })
  await registry.TOOL_IMPL.demo({}, {}) /* 无 exec → 空会话上下文 */
  assert.deepEqual(seen, ['session-A', ''])
})

test('createSessionDispatch：打开编辑器页设 active，轮询不抢；按序跑到第一个接手', async () => {
  const active = { value: '' }
  const stores = { setActive: (sid) => { active.value = sid } }
  const order = []
  const handlers = [
    async (req, res, u) => { order.push('first:' + currentSession()); return u.pathname === '/take' },
    async (req, res, u) => { order.push('second:' + currentSession()); return true },
  ]
  const dispatch = createSessionDispatch(handlers, stores)
  /* 打开编辑器首页 → 设 active。 */
  await dispatch({ sessionId: 'session-A' }, {}, { pathname: '/', sessionId: 'session-A' })
  assert.equal(active.value, 'session-A')
  /* 轮询路径不设 active。 */
  await dispatch({ sessionId: 'session-B' }, {}, { pathname: '/watch', sessionId: 'session-B' })
  assert.equal(active.value, 'session-A', '轮询不抢当前会话')
  /* 第一个接手即停。 */
  order.length = 0
  const handled = await dispatch({ sessionId: 'session-C' }, {}, { pathname: '/take', sessionId: 'session-C' })
  assert.equal(handled, true)
  assert.deepEqual(order, ['first:session-C'], '第一个接手后不再跑后续')
})