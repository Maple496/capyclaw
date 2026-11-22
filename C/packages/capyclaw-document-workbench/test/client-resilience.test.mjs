/**
 * 连接韧性回归（平台级，ppt/canvas 等所有桥共用）：
 *  - 心跳 worker 消息协议：lost（被抢占）→ 回待命；fatal（连续失败）→ 降级主线程；
 *    瞬时 error → 保留 worker（抗节流）；recovered → 恢复徽标。
 *  - 唤醒机制：online/focus/visibilitychange 立即打断退避睡眠重试；stop() 摘除监听不泄漏。
 *
 * 这些行为保证「掉线自愈、用户无感」，不依赖具体编辑器。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createEditorClient } from '../src/client/index.mjs'

const baseAdapter = { load: async () => {}, dump: async () => ({ pages: [] }), apply: async () => 0 }

function makeClient({ workerFactory, api, intervals = {}, onStatus = () => {} } = {}) {
  return createEditorClient({
    api: api || (async () => ({})),
    clientId: 'test-client',
    adapter: baseAdapter,
    storage: null,
    workerFactory: workerFactory || null,
    intervals: { claimRetryMs: 1, heartbeatMs: 60000, ...intervals },
    onStatus,
    onNote: () => {},
  })
}

function fakeWorker() {
  return { postMessage() {}, terminate() {}, onmessage: null, onerror: null }
}

test('worker lost（租约被抢占）→ 回待命并清掉已停的 worker', () => {
  const worker = fakeWorker()
  const client = makeClient({ workerFactory: () => worker })
  client.state.active = true
  client.startHeartbeatWorker()
  assert.equal(client.state.heartbeatWorker, worker)
  worker.onmessage({ data: { type: 'lost', owner: 'other-window' } })
  assert.equal(client.state.active, false, '被抢占后不再认为自己是 owner')
  assert.equal(client.state.heartbeatWorker, null, '清掉 worker，重连后重建')
  client.stop()
})

test('worker fatal（连续失败）→ 降级到主线程心跳', () => {
  const worker = fakeWorker()
  const client = makeClient({ workerFactory: () => worker })
  client.state.active = true
  client.startHeartbeatWorker()
  worker.onmessage({ data: { type: 'fatal' } })
  assert.equal(client.state.heartbeatWorker, null, 'worker 已停')
  assert.ok(client.state.heartbeat, '降级为主线程 setInterval 心跳')
  client.stop()
  assert.equal(client.state.heartbeat, null, 'stop 清理降级心跳')
})

test('worker 瞬时 error → 保留 worker（不立即降级，抗标签页节流）', () => {
  const worker = fakeWorker()
  const client = makeClient({ workerFactory: () => worker })
  client.state.active = true
  client.startHeartbeatWorker()
  worker.onmessage({ data: { type: 'error', consecutiveFailures: 1, fatal: false } })
  assert.equal(client.state.heartbeatWorker, worker, '单次瞬时失败让 worker 自己重试')
  assert.equal(client.state.heartbeat, null, '未降级到主线程')
  client.stop()
})

test('worker recovered → 恢复 ok 徽标', () => {
  const worker = fakeWorker()
  const statuses = []
  const client = makeClient({ workerFactory: () => worker, onStatus: (text, kind) => statuses.push([text, kind]) })
  client.state.active = true
  client.startHeartbeatWorker()
  worker.onmessage({ data: { type: 'recovered' } })
  assert.ok(statuses.some(([t, k]) => t === '' && k === 'ok'), '恢复后清掉离线/待命徽标')
  client.stop()
})

test('stop() 摘除 online/focus/visibilitychange 唤醒监听（不泄漏）', async () => {
  const added = []
  const removed = []
  globalThis.window = {
    addEventListener: (t) => added.push(['window', t]),
    removeEventListener: (t) => removed.push(['window', t]),
  }
  globalThis.document = {
    hidden: false,
    addEventListener: (t) => added.push(['document', t]),
    removeEventListener: (t) => removed.push(['document', t]),
  }
  try {
    const client = makeClient({
      api: async (path, init) => {
        if (path === '/claim') return { ok: false, reason: 'standby' }
        if (path.startsWith('/watch')) {
          return new Promise((resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          })
        }
        return {}
      },
      intervals: { claimRetryMs: 5, claimRetryMaxMs: 20 },
    })
    const loop = client.claimLoop()
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(added.some(([s, t]) => s === 'window' && t === 'online'), '注册 online 唤醒')
    assert.ok(added.some(([s, t]) => s === 'window' && t === 'focus'), '注册 focus 唤醒')
    assert.ok(added.some(([s, t]) => s === 'document' && t === 'visibilitychange'), '注册可见性唤醒')
    await client.stop()
    await loop
    assert.ok(removed.some(([s, t]) => s === 'window' && t === 'online'), 'stop 摘除 online')
    assert.ok(removed.some(([s, t]) => s === 'window' && t === 'focus'), 'stop 摘除 focus')
    assert.ok(removed.some(([s, t]) => s === 'document' && t === 'visibilitychange'), 'stop 摘除 visibilitychange')
  } finally {
    delete globalThis.window
    delete globalThis.document
  }
})

test('online 事件立即唤醒待命重试（不等满退避间隔）', async () => {
  let claimCount = 0
  let onlineHandler = null
  globalThis.window = {
    addEventListener: (t, h) => { if (t === 'online') onlineHandler = h },
    removeEventListener: () => {},
  }
  try {
    const client = makeClient({
      api: async (path, init) => {
        if (path === '/claim') { claimCount += 1; return { ok: false } }
        if (path.startsWith('/watch')) {
          return new Promise((resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          })
        }
        return {}
      },
      /* 故意把退避拉得很长：若不唤醒，第二次 claim 要等 10s 以后。 */
      intervals: { claimRetryMs: 10000, claimRetryMaxMs: 60000 },
    })
    const loop = client.claimLoop()
    await new Promise((r) => setTimeout(r, 25))
    const before = claimCount
    assert.ok(before >= 1, '首次 claim 已发生')
    assert.equal(typeof onlineHandler, 'function', 'online 监听已注册')
    onlineHandler()
    await new Promise((r) => setTimeout(r, 25))
    assert.ok(claimCount > before, 'online 唤醒后立即重试，而非等满退避')
    await client.stop()
    await loop
  } finally {
    delete globalThis.window
  }
})
