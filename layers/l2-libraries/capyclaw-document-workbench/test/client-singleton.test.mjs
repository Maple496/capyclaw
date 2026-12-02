/**
 * 单例选举回归（ppt/canvas 共享桥）：
 *  - claimLoop 的 storage 监听必须登记进 wakeListeners，stop() 摘除 ⇒ 就地换会话
 *    反复 create/stop 不泄漏监听（旧匿名监听会连同整个 st/截图缓存留在 window 上）。
 *  - 单例键只进不出会让 localStorage 键随会话数无界累积（ppt 每会话一个键）：
 *    stop() 时键仍归本 client 则删除；归别的窗口则不动；影子不写不删。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createEditorClient } from '../src/client/index.mjs'

const baseAdapter = { load: async () => {}, dump: async () => ({ pages: [] }), apply: async () => 0 }

function fakeWindow() {
  const handlers = new Map()
  return {
    handlers,
    addEventListener(t, h) { if (!handlers.has(t)) handlers.set(t, new Set()); handlers.get(t).add(h) },
    removeEventListener(t, h) { handlers.get(t)?.delete(h) },
    count(t) { return handlers.get(t)?.size || 0 },
  }
}

function fakeStorage() {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    has: (k) => m.has(k),
  }
}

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
    clientId: 'c1',
    adapter: baseAdapter,
    workerFactory: null,
    intervals: { claimRetryMs: 5, claimRetryMaxMs: 20, heartbeatMs: 60000 },
    onStatus: () => {},
    onNote: () => {},
    ...opts,
  })
}

test('storage 单例监听 stop() 摘除，反复 create/stop 零累积', async () => {
  const win = fakeWindow()
  globalThis.window = win
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  try {
    for (let i = 0; i < 3; i++) {
      const client = makeClient({ storage: fakeStorage(), singletonKey: `ppt-workbench-singleton@s${i}` })
      const loop = client.claimLoop()
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(win.count('storage'), 1, `第 ${i + 1} 个 client 注册一个 storage 监听`)
      await client.stop()
      await loop
      assert.equal(win.count('storage'), 0, `第 ${i + 1} 个 client stop 后监听归零（不累积）`)
    }
  } finally {
    delete globalThis.window
    delete globalThis.document
  }
})

test('stop() 删除归本 client 所有的单例键；归别人则不动', async () => {
  const win = fakeWindow()
  globalThis.window = win
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  try {
    const storage = fakeStorage()
    const key = 'ppt-workbench-singleton@sX'
    const client = makeClient({ storage, singletonKey: key })
    await client.activate()
    assert.equal(storage.getItem(key), 'c1', 'activate 写入单例键')
    await client.stop()
    assert.equal(storage.has(key), false, 'stop 删除归自己的单例键（键不再随会话数累积）')

    const other = makeClient({ storage, singletonKey: key, clientId: 'c2' })
    storage.setItem(key, 'someone-else')
    const loop = other.claimLoop()
    await new Promise((r) => setTimeout(r, 20))
    await other.stop()
    await loop
    assert.equal(storage.getItem(key), 'someone-else', '键归别的窗口时 stop 不动它')
  } finally {
    delete globalThis.window
    delete globalThis.document
  }
})

test('影子不写不删单例键', async () => {
  const storage = fakeStorage()
  const key = 'ppt-workbench-singleton@shadow'
  storage.setItem(key, 'gui-window')
  const client = makeClient({ storage, singletonKey: key, shadow: true })
  await client.activate()
  assert.equal(storage.getItem(key), 'gui-window', '影子 activate 不写单例键')
  await client.stop()
  assert.equal(storage.getItem(key), 'gui-window', '影子 stop 不删单例键')
})

test('storage 事件（别的窗口写键）仍让本 client 回待命', async () => {
  const win = fakeWindow()
  globalThis.window = win
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  try {
    const key = 'ppt-workbench-singleton@sY'
    const client = makeClient({ storage: fakeStorage(), singletonKey: key })
    const loop = client.claimLoop()
    await new Promise((r) => setTimeout(r, 20))
    client.state.active = true
    const handler = [...win.handlers.get('storage')][0]
    handler({ key, newValue: 'other-window' })
    assert.equal(client.state.active, false, '被别的窗口抢占后回待命')
    await client.stop()
    await loop
  } finally {
    delete globalThis.window
    delete globalThis.document
  }
})
