/**
 * 可见性订阅回归（表面生命周期标准 §4/§5，ppt/canvas 共享桥）：
 *  - 订阅器：宿主 message → onState + ack（同源/类型校验、非法 state 归一化）；
 *    独立打开兜底 visibilitychange；嵌入时忽略自身 visibilitychange；stop 摘除不泄漏。
 *  - createEditorClient 集成：onVisibility 被调、visibilityState 投影、stop 对称拆卸；
 *    hidden 时桥接面（claimLoop/pump/心跳/pushState）节奏不变（P2/P3 不节流）。
 *
 * 全部用假 win/document stub，不依赖真实浏览器。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  VISIBILITY_MESSAGE,
  VISIBILITY_ACK_MESSAGE,
  VISIBILITY_STATES,
  normalizeVisibilityState,
  createVisibilitySubscriber,
} from '../src/client/visibility.mjs'
import { createEditorClient, createVisibilitySubscriber as reExported } from '../src/client/index.mjs'
import * as foundation from '@capyclaw/foundation/abi'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---- 最小 DOM stub（照 client-singleton.test.mjs 的 fakeWindow 风格） ---- */

function fakeTarget() {
  const handlers = new Map()
  return {
    handlers,
    addEventListener(t, h) { if (!handlers.has(t)) handlers.set(t, new Set()); handlers.get(t).add(h) },
    removeEventListener(t, h) { handlers.get(t)?.delete(h) },
    count(t) { return handlers.get(t)?.size || 0 },
    emit(t, e) { for (const h of [...(handlers.get(t) || [])]) h(e) },
  }
}

function fakeWin({ embedded = false, origin = 'https://workbench.test' } = {}) {
  const win = fakeTarget()
  win.location = { origin }
  win.document = fakeTarget()
  win.document.hidden = false
  /* parent === win ⇔ 独立打开；嵌入时 parent 是别的窗口对象。 */
  win.parent = embedded ? {} : win
  return win
}

function fakeSource() {
  return {
    posted: [],
    postMessage(msg, targetOrigin) { this.posted.push({ msg, targetOrigin }) },
  }
}

/* 构造一条宿主信号；source 缺省给一个可断言的回执收集器。 */
function hostSignal(win, state, { sid = 's1', origin = win.location.origin, source = fakeSource() } = {}) {
  return { event: { origin, source, data: { type: VISIBILITY_MESSAGE, state, sid } }, source }
}

/* ---- 订阅器：信号通道 ---- */

test('合法 message → onState + ack（type/state/sid/targetOrigin 全对）', () => {
  const win = fakeWin({ embedded: true })
  const seen = []
  const sub = createVisibilitySubscriber({ onState: (s, data) => seen.push([s, data]), win })
  assert.equal(sub.state, 'foreground', '初始 foreground')
  sub.start()
  const { event, source } = hostSignal(win, 'hidden', { sid: 'sess-42' })
  win.emit('message', event)
  assert.equal(sub.state, 'hidden')
  assert.equal(seen.length, 1)
  assert.equal(seen[0][0], 'hidden')
  assert.equal(seen[0][1], event.data, '原始 data 透传给回调')
  assert.equal(source.posted.length, 1, '回执一条')
  assert.deepEqual(source.posted[0].msg, { type: VISIBILITY_ACK_MESSAGE, state: 'hidden', sid: 'sess-42' })
  assert.equal(source.posted[0].targetOrigin, win.location.origin, '回执 targetOrigin 同源')
  sub.stop()
})

test('origin 不符 / type 不符 / data 为空 → 一律忽略', () => {
  const win = fakeWin({ embedded: true })
  const seen = []
  const sub = createVisibilitySubscriber({ onState: (s) => seen.push(s), win })
  sub.start()
  const evil = hostSignal(win, 'hidden', { origin: 'https://evil.example' })
  win.emit('message', evil.event)
  assert.equal(evil.source.posted.length, 0, '跨源不回执')
  const wrongType = { origin: win.location.origin, source: fakeSource(), data: { type: 'capyclaw:workbench:session', sid: 'x' } }
  win.emit('message', wrongType)
  win.emit('message', { origin: win.location.origin, source: fakeSource(), data: null })
  win.emit('message', { origin: win.location.origin, source: fakeSource(), data: 'plain-string' })
  assert.deepEqual(seen, [], '非法消息不触发回调')
  assert.equal(sub.state, 'foreground', '状态不变')
  sub.stop()
})

test('非法 state 归一化为 foreground（宁可多渲染，不可假挂起）', () => {
  const win = fakeWin({ embedded: true })
  const seen = []
  const sub = createVisibilitySubscriber({ onState: (s) => seen.push(s), win })
  sub.start()
  win.emit('message', hostSignal(win, 'hidden').event)
  const bogus = hostSignal(win, 'bogus-state')
  win.emit('message', bogus.event)
  assert.equal(sub.state, 'foreground')
  assert.deepEqual(seen, ['hidden', 'foreground'])
  assert.equal(bogus.source.posted[0].msg.state, 'foreground', 'ack 带归一化后的 state')
  sub.stop()
})

test('同态重复信号：回调只一次，ack 每次都发（宿主 liveness 兜底）', () => {
  const win = fakeWin({ embedded: true })
  const seen = []
  const sub = createVisibilitySubscriber({ onState: (s) => seen.push(s), win })
  sub.start()
  const a = hostSignal(win, 'hidden')
  const b = hostSignal(win, 'hidden')
  win.emit('message', a.event)
  win.emit('message', b.event)
  assert.deepEqual(seen, ['hidden'], '状态未变不重复回调')
  assert.equal(a.source.posted.length, 1)
  assert.equal(b.source.posted.length, 1, '重复信号仍回执')
  sub.stop()
})

test('sendAck=false 或无 e.source → 不回执且不抛', () => {
  const win = fakeWin({ embedded: true })
  const sub = createVisibilitySubscriber({ onState: () => {}, win, sendAck: false })
  sub.start()
  const { event, source } = hostSignal(win, 'hidden')
  win.emit('message', event)
  assert.equal(source.posted.length, 0, 'sendAck=false 不回执')
  assert.equal(sub.state, 'hidden', '状态照常迁移')
  sub.stop()

  const sub2 = createVisibilitySubscriber({ win })
  sub2.start()
  win.emit('message', hostSignal(win, 'background', { source: null }).event)
  assert.equal(sub2.state, 'background', '无 source 也迁移，不抛')
  sub2.stop()
})

/* ---- 订阅器：独立打开兜底 vs 嵌入 ---- */

test('独立模式（parent===win）：visibilitychange 生效，无 ack', () => {
  const win = fakeWin({ embedded: false })
  const seen = []
  const sub = createVisibilitySubscriber({ onState: (s, data) => seen.push([s, data]), win })
  sub.start()
  assert.equal(win.document.count('visibilitychange'), 1, '独立打开挂 document 兜底')
  win.document.hidden = true
  win.document.emit('visibilitychange')
  assert.equal(sub.state, 'hidden')
  assert.deepEqual(seen[0], ['hidden', undefined], '兜底路径无 data、无 ack')
  win.document.hidden = false
  win.document.emit('visibilitychange')
  assert.deepEqual(seen.map(([s]) => s), ['hidden', 'foreground'])
  sub.stop()
})

test('嵌入模式（parent!==win）：忽略自身 visibilitychange，宿主消息仍是真源', () => {
  const win = fakeWin({ embedded: true })
  const seen = []
  const sub = createVisibilitySubscriber({ onState: (s) => seen.push(s), win })
  sub.start()
  assert.equal(win.document.count('visibilitychange'), 0, '嵌入不挂自身 visibilitychange')
  win.document.hidden = true
  win.document.emit('visibilitychange')
  assert.deepEqual(seen, [], '自身 tab 隐藏不代表表面隐藏')
  assert.equal(sub.state, 'foreground')
  win.emit('message', hostSignal(win, 'hidden').event)
  assert.deepEqual(seen, ['hidden'], '宿主信号照常驱动')
  sub.stop()
})

/* ---- 订阅器：装填/拆卸对称 ---- */

test('stop 摘除全部监听（再发 message 不触发），幂等；start 幂等且可重启', () => {
  const win = fakeWin({ embedded: false })
  const seen = []
  const sub = createVisibilitySubscriber({ onState: (s) => seen.push(s), win })
  sub.start()
  sub.start()
  assert.equal(win.count('message'), 1, '重复 start 不叠加监听')
  win.emit('message', hostSignal(win, 'hidden').event)
  sub.stop()
  sub.stop() /* 幂等 */
  assert.equal(win.count('message'), 0)
  assert.equal(win.document.count('visibilitychange'), 0)
  win.emit('message', hostSignal(win, 'foreground').event)
  win.document.hidden = false
  win.document.emit('visibilitychange')
  assert.deepEqual(seen, ['hidden'], 'stop 后任何事件都不再触发')
  sub.start() /* 对称重启 */
  win.emit('message', hostSignal(win, 'background').event)
  assert.deepEqual(seen, ['hidden', 'background'])
  sub.stop()
})

test('协议常量 re-export 与 foundation 唯一真源一致；index 也透出订阅器', () => {
  assert.equal(VISIBILITY_MESSAGE, foundation.VISIBILITY_MESSAGE)
  assert.equal(VISIBILITY_ACK_MESSAGE, foundation.VISIBILITY_ACK_MESSAGE)
  assert.deepEqual(VISIBILITY_STATES, foundation.VISIBILITY_STATES)
  assert.equal(normalizeVisibilityState, foundation.normalizeVisibilityState)
  assert.equal(reExported, createVisibilitySubscriber, 'client/index re-export 同一实现')
})

/* ---- createEditorClient 集成 ---- */

const baseAdapter = { load: async () => {}, dump: async () => ({ pages: [] }), apply: async () => 0 }

function makeClient(opts = {}) {
  return createEditorClient({
    api: async (path, init) => {
      if (path === '/claim') return { ok: false, reason: 'standby' }
      if (path.startsWith('/watch')) {
        return new Promise((resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return {}
    },
    clientId: 'c-vis',
    adapter: baseAdapter,
    storage: null,
    workerFactory: null,
    intervals: { claimRetryMs: 5, claimRetryMaxMs: 20, heartbeatMs: 60000, stateDebounceMs: 10 },
    onStatus: () => {},
    onNote: () => {},
    ...opts,
  })
}

test('集成：宿主信号 → onVisibility + visibilityState，stop 对称摘除订阅', async () => {
  const win = fakeWin({ embedded: true })
  globalThis.window = win
  globalThis.document = win.document
  const seen = []
  try {
    const client = makeClient({ onVisibility: (s) => seen.push(s) })
    assert.equal(client.visibilityState, 'foreground', '初始投影 foreground')
    const loop = client.claimLoop()
    await sleep(20)
    assert.equal(win.count('message'), 1, 'claimLoop 注册可见性订阅')
    const hidden = hostSignal(win, 'hidden')
    win.emit('message', hidden.event)
    assert.deepEqual(seen, ['hidden'], 'onVisibility 被调')
    assert.equal(client.visibilityState, 'hidden', 'visibilityState getter 迁移')
    assert.equal(hidden.source.posted[0].msg.type, VISIBILITY_ACK_MESSAGE, '集成路径回执宿主')
    win.emit('message', hostSignal(win, 'foreground').event)
    assert.deepEqual(seen, ['hidden', 'foreground'])
    assert.equal(client.visibilityState, 'foreground')
    await client.stop()
    await loop
    assert.equal(win.count('message'), 0, 'stop 摘除 message 监听')
    win.emit('message', hostSignal(win, 'hidden').event)
    assert.deepEqual(seen, ['hidden', 'foreground'], 'stop 后不再回调')
  } finally {
    delete globalThis.window
    delete globalThis.document
  }
})

test('集成：hidden 时桥接面节奏不变（P2/P3：claimLoop/pump/心跳/pushState 不节流）', async () => {
  const win = fakeWin({ embedded: true })
  globalThis.window = win
  globalThis.document = win.document
  let claims = 0
  let watches = 0
  let statePushes = 0
  const worker = { postMessage() {}, terminate() { this.terminated = true }, onmessage: null, onerror: null }
  let changeCb = null
  const adapter = {
    ...baseAdapter,
    isMounted: () => true,
    onChange: (cb) => { changeCb = cb; return () => { changeCb = null } },
  }
  try {
    const client = makeClient({
      adapter,
      workerFactory: () => worker,
      api: async (path) => {
        if (path === '/claim') { claims += 1; return { ok: false } }
        if (path.startsWith('/watch')) { watches += 1; await sleep(5); return {} }
        if (path === '/state') { statePushes += 1; return {} }
        return {}
      },
      intervals: { claimRetryMs: 5, claimRetryMaxMs: 10, stateDebounceMs: 10 },
    })
    const loop = client.claimLoop()
    await sleep(30)

    /* 阶段一：待命（claim 一直被拒）——hidden 后 claim 重试与 pump 长轮询照常。 */
    const claimsBefore = claims
    const watchesBefore = watches
    win.emit('message', hostSignal(win, 'hidden').event)
    assert.equal(client.visibilityState, 'hidden')
    await sleep(60)
    assert.ok(claims > claimsBefore, 'hidden 时 claimLoop 仍按原节奏重试')
    assert.ok(watches > watchesBefore, 'hidden 时 pump 长轮询不断')

    /* 阶段二：active——心跳 Worker 保留（不 terminate、不降级），pushState 防抖照发。
     * Worker 内部 3000ms 节奏（真源 plugin-kit/editor/heartbeat HEARTBEAT_INTERVAL_MS）在 plugin-kit/heartbeat-worker.js，客户端侧的保证是
     * 「hidden 不动它」；主线程降级定时器也不得因 hidden 被创建/清除。 */
    client.state.active = true
    client.startHeartbeatWorker()
    client.watch()
    assert.equal(client.state.heartbeatWorker, worker)
    changeCb() /* 编辑器 change → 防抖后应仍 POST /state */
    await sleep(60)
    assert.ok(statePushes >= 1, 'hidden 时 pushState 仍推送镜像')
    assert.equal(client.state.heartbeatWorker, worker, '心跳 Worker 未被停')
    assert.equal(worker.terminated, undefined, '未 terminate')
    assert.equal(client.state.heartbeat, null, '未降级主线程心跳')

    /* 回到前台：渲染面恢复信号照常，桥接面本就一直在跑。 */
    win.emit('message', hostSignal(win, 'foreground').event)
    assert.equal(client.visibilityState, 'foreground')
    await client.stop()
    await loop
  } finally {
    delete globalThis.window
    delete globalThis.document
  }
})