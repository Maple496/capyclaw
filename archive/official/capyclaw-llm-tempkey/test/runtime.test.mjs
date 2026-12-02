/**
 * llm-tempkey 运行时回归（node --test）。
 * 覆盖本次审计修复：
 *  - C：stop→start 后轮换定时器必须恢复（own-server 重挂会再次 start，runtime 按 config 缓存复用）。
 *  - C：双 start 幂等，只装一个 interval。
 *  - A/计费：并发 refresh 串行化，只签发一次（避免双倍预扣积分）。
 *  - A/过期：到期 Key 触发重签，未到期复用。
 * 全部走注入 fetch + mock timers，无真实网络。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTempkeyRuntime } from '../lib/runtime.mjs'

const flush = () => new Promise((resolve) => setImmediate(resolve))
async function drain() { await flush(); await flush() }

/** 构造一个按路径分发的 fetch 桩，并统计 /api/me 与 /api/keys/issue 次数。 */
function makeFetchStub() {
  const calls = []
  const fetchImpl = async (url) => {
    const u = String(url)
    calls.push(u)
    const json = (status, obj) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => (obj === undefined ? '' : JSON.stringify(obj)),
    })
    if (u.includes('/api/me')) return json(200, { user_id: 'u1', points: { balance: 100 } })
    if (u.includes('/api/llm/config')) return json(404, undefined) // 平台未实现 → 回退静态上游
    if (u.includes('/api/keys/issue')) {
      return json(200, {
        api_key: 'sk-test-secret',
        key_prefix: 'sk-test',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        hold_id: 'h1',
        held_points: 10,
      })
    }
    return json(404, undefined)
  }
  return {
    fetchImpl,
    meCount: () => calls.filter((u) => u.includes('/api/me')).length,
    issueCount: () => calls.filter((u) => u.includes('/api/keys/issue')).length,
  }
}

function withFetch(t, stub) {
  const original = globalThis.fetch
  globalThis.fetch = stub.fetchImpl
  t.after(() => { globalThis.fetch = original })
}

const baseConfig = {
  sessionToken: 'tok',
  tokenEnv: 'DSH_TEST_ABSENT_TOKEN_XYZ',
  serverBase: 'https://ddr0.test/apps/port/8217',
  tickMs: 5000,
}

test('无 token：refresh 返回 false 且标记 no-token，不发任何请求', async (t) => {
  const stub = makeFetchStub()
  withFetch(t, stub)
  const rt = createTempkeyRuntime({ config: { ...baseConfig, sessionToken: '' } })
  const ok = await rt.service.refresh()
  assert.equal(ok, false)
  assert.equal(rt.state.login, 'no-token')
  assert.equal(stub.meCount(), 0)
  assert.equal(stub.issueCount(), 0)
})

test('过期清理：到期 Key 重签、未到期复用', async (t) => {
  const stub = makeFetchStub()
  withFetch(t, stub)
  const rt = createTempkeyRuntime({ config: baseConfig })
  assert.equal(await rt.service.refresh(), true)
  assert.equal(stub.issueCount(), 1)
  // 未到期 → 复用，不再签发
  assert.equal(await rt.service.refresh(), true)
  assert.equal(stub.issueCount(), 1)
  // 人为置为已过期 → 必须重签
  rt.state.expiresAt = Date.now() - 1000
  assert.equal(await rt.service.refresh(), true)
  assert.equal(stub.issueCount(), 2)
})

test('并发 refresh 串行化：只签发一次（防双倍预扣积分）', async (t) => {
  const stub = makeFetchStub()
  withFetch(t, stub)
  const rt = createTempkeyRuntime({ config: baseConfig })
  const [a, b] = await Promise.all([rt.service.refresh(), rt.service.refresh()])
  assert.equal(a, true)
  assert.equal(b, true)
  assert.equal(stub.issueCount(), 1, '并发两次 refresh 只应签发一次')
})

test('C 回归：stop→start 后轮换定时器恢复', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const stub = makeFetchStub()
  withFetch(t, stub)
  const rt = createTempkeyRuntime({ config: baseConfig })
  try {
    await rt.start({}); await drain()
    const c0 = stub.meCount()
    t.mock.timers.tick(5000); await drain()
    assert.ok(stub.meCount() > c0, 'start 后 tick 应触发轮换检查')

    rt.stop()
    const c1 = stub.meCount()
    t.mock.timers.tick(20000); await drain()
    assert.equal(stub.meCount(), c1, 'stop 后不应再有 tick')

    await rt.start({}); await drain()
    const c2 = stub.meCount()
    t.mock.timers.tick(5000); await drain()
    assert.ok(stub.meCount() > c2, '回归：stop→start 后 tick 必须恢复（旧实现 stopped 不复位导致永久失效）')
  } finally {
    rt.stop()
  }
})

test('C 回归：双 start 幂等，只装一个 interval', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const stub = makeFetchStub()
  withFetch(t, stub)
  const rt = createTempkeyRuntime({ config: baseConfig })
  try {
    await rt.start({}); await rt.start({}); await drain()
    const c0 = stub.meCount()
    t.mock.timers.tick(5000); await drain()
    assert.equal(stub.meCount() - c0, 1, '双 start 后每个 tick 只应触发一次轮换检查')
  } finally {
    rt.stop()
  }
})

test('stop 之后在途 boot 不得装回定时器', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const stub = makeFetchStub()
  withFetch(t, stub)
  const rt = createTempkeyRuntime({ config: baseConfig })
  // start 后立刻 stop（boot 异步链仍在途）
  const starting = rt.start({})
  rt.stop()
  await starting; await drain()
  const c0 = stub.meCount()
  t.mock.timers.tick(20000); await drain()
  assert.equal(stub.meCount(), c0, 'stop 后在途 boot 不应装回定时器')
})
