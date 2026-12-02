/**
 * 进程级常驻连接（持久化连接态）专项测试。
 * 语义：激活即连 vault.active；未知会话 status/clientFor/requireClient 回落常驻；
 * 显式 disconnect 的会话不回落；瞬态错误退避重试、永久错误停止；connect 换目标时常驻跟随。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { RspManager, PERSISTENT_BUCKET, DEFAULT_BUCKET, VAULT_VERSION } from '../lib/manager.mjs'
import { createMockRspServer } from './mock-server.mjs'

async function waitFor(fn, timeout = 5000, step = 20) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, step))
  }
  throw new Error('waitFor 超时')
}

function tmpHost() { return mkdtempSync(path.join(tmpdir(), 'rsp-persistent-test-')) }

/** 预置保险库：一个 active 目标（模拟「上次记住的连接」）。 */
function seedVault(hostDir, target) {
  writeFileSync(path.join(hostDir, 'targets.json'), JSON.stringify({
    version: VAULT_VERSION,
    targets: { [target.name]: { ...target, savedAt: '2026-01-01T00:00:00.000Z', lastUsedAt: '2026-01-01T00:00:00.000Z' } },
    sessions: {}, active: target.name, updatedAt: '2026-01-01T00:00:00.000Z',
  }))
}

/** 假 client：connect 按脚本失败/成功，用于离线重试与永久错误分支（不依赖真实端口）。 */
class FakeClient extends EventEmitter {
  constructor(script) { super(); this.script = [...script]; this.closed = false; this.screenState = 'closed'; this._authFailed = false; this.connectCalls = 0 }
  async connect() {
    this.connectCalls++
    const step = this.script.shift() || { ok: true }
    if (step.ok) { this.closed = false; this.screenState = 'open'; return { protocol: 'rsp/1' } }
    const e = new Error(step.message || 'fake connect failure'); e.code = step.code; throw e
  }
  async disconnect() { this.closed = true; this.screenState = 'closed' }
  status() { return { screenState: this.screenState } }
}

test('激活即连：startPersistent 连上记住的 active；未知会话 status/clientFor 回落常驻', async (t) => {
  const mock = await createMockRspServer()
  t.after(async () => { await mock.close() })
  const hostDir = tmpHost()
  seedVault(hostDir, { name: 'mac', baseUrl: mock.url, token: mock.token })
  const m = new RspManager({ hostDir })
  t.after(async () => { await m.close() })
  assert.equal(m.status().connected, false, '激活前应未连接')
  m.startPersistent()
  await waitFor(() => m.status().persistent.connected)
  const st = m.status('brand-new-session')
  assert.equal(st.connected, true, '新会话缺省即已连接')
  assert.equal(st.viaPersistent, true)
  assert.equal(st.target.baseUrl, mock.url)
  assert.ok(m.clientFor('brand-new-session'), '查看器按未知 sid 也能取到画面源')
  assert.equal(m.clientFor('brand-new-session'), m.clients.get(PERSISTENT_BUCKET))
  assert.equal(m.connected, false, '兼容 getter 不含常驻回落（disconnect 语义）')
})

test('常驻桶也认自控：JPEG 压到快照档、H.264 不预开（UI 走的就是这条连接）', async (t) => {
  const mock = await createMockRspServer()
  t.after(async () => { await mock.close() })
  const hostDir = tmpHost()
  seedVault(hostDir, { name: 'local', baseUrl: mock.url, token: mock.token })  // 127.0.0.1:port = 自控
  const m = new RspManager({ hostDir })
  t.after(async () => { await m.close() })
  m.startPersistent()
  await waitFor(() => m.status().persistent.connected)
  const st = m.status('brand-new-session')
  assert.equal(st.selfLoop, true, '常驻连接必须标记自控，否则主区会铺整块实时舞台')
  assert.equal(st.selfLoopTuned?.applied, true)
  assert.equal(st.client.quality.jpegFps, 12)
  assert.equal(st.client.h264State, 'idle', '没人看实时画面时不应预开 H.264')
  assert.ok(mock.events.some((e) => e.cmd === 'quality' && e.jpegFps === 12), '自控降档要真的下发')
})


test('requireClient 复用常驻：不重复建通道；显式 disconnect 的会话不回落', async (t) => {
  const mock = await createMockRspServer()
  t.after(async () => { await mock.close() })
  const hostDir = tmpHost()
  seedVault(hostDir, { name: 'mac', baseUrl: mock.url, token: mock.token })
  const m = new RspManager({ hostDir })
  t.after(async () => { await m.close() })
  m.startPersistent()
  await waitFor(() => m.status().persistent.connected)
  const c = await m.requireClient('sess-new')
  assert.equal(c, m.clients.get(PERSISTENT_BUCKET), '同目标直接复用常驻连接')
  assert.equal(m.clients.get('sess-new'), undefined, '不为复用会话另建 client')
  await m.disconnect({}, 'sess-new')
  await assert.rejects(() => m.requireClient('sess-new'), (e) => e.code === 'not_connected')
  assert.equal(m.status('sess-new').connected, false, '显式断开后不冒领常驻连接')
  assert.equal(m.status('sess-new').viaPersistent, false)
  assert.equal(m.status('other-session').connected, true, '其它会话仍回落常驻')
})

test('会话显式 connect 不同目标 → 独立 client；常驻跟随 active 目标切换', async (t) => {
  const a = await createMockRspServer()
  const b = await createMockRspServer()
  t.after(async () => { await a.close(); await b.close() })
  const hostDir = tmpHost()
  seedVault(hostDir, { name: 'a', baseUrl: a.url, token: a.token })
  const m = new RspManager({ hostDir })
  t.after(async () => { await m.close() })
  m.startPersistent()
  await waitFor(() => m.status().persistent.connected)
  await m.connect({ url: b.url, token: b.token, name: 'b' }, 'sess-B')
  assert.ok(m.clients.get('sess-B'), '不同目标单独建连')
  assert.notEqual(m.clients.get('sess-B'), m.clients.get(PERSISTENT_BUCKET))
  await waitFor(() => m.bindings.get(PERSISTENT_BUCKET)?.baseUrl === b.url)
  assert.equal(m.status('sess-B').viaPersistent, false)
  assert.equal(m.status('sess-B').target.baseUrl, b.url)
})

test('瞬态错误退避重试：离线启动 → 恢复后自动连上', async (t) => {
  const hostDir = tmpHost()
  seedVault(hostDir, { name: 'mac', baseUrl: 'http://127.0.0.1:9', token: 'tok' })
  const fake = new FakeClient([{ ok: false, code: 'ECONNREFUSED' }, { ok: false, code: 'ECONNREFUSED' }, { ok: true }])
  const m = new RspManager({ hostDir, clientFactory: () => fake })
  t.after(async () => { await m.close() })
  m.startPersistent()
  await waitFor(() => m.status().persistent.connected, 8000)
  assert.equal(fake.connectCalls, 3, '前两次瞬态失败后第三次成功')
  assert.equal(m._persistentRetry, 0, '成功后重试计数清零')
  assert.equal(m.status().persistent.wanted, true)
})

test('永久错误停止：unauthorized 不再重试；stopPersistent/disconnect 常驻桶可手动停', async (t) => {
  const hostDir = tmpHost()
  seedVault(hostDir, { name: 'mac', baseUrl: 'http://127.0.0.1:9', token: 'bad' })
  const fake = new FakeClient([{ ok: false, code: 'unauthorized' }])
  const m = new RspManager({ hostDir, clientFactory: () => fake })
  t.after(async () => { await m.close() })
  m.startPersistent()
  await waitFor(() => m._persistentWanted === false)
  assert.equal(fake.connectCalls, 1, '永久错误只试一次')
  assert.equal(m._persistentTimer, null, '不留重试定时器')
  assert.equal(m.status().persistent.connected, false)
  // 手动停：恢复 wanted 后再经 disconnect(PERSISTENT_BUCKET) 停止
  m._persistentWanted = true
  await m.disconnect({}, PERSISTENT_BUCKET)
  assert.equal(m._persistentWanted, false)
  assert.equal(m.clients.get(PERSISTENT_BUCKET), undefined)
})

test('DSH_RSP_TARGET_VAULT=false：startPersistent 不生效（整机关闭持久化）', async (t) => {
  const hostDir = tmpHost()
  seedVault(hostDir, { name: 'mac', baseUrl: 'http://127.0.0.1:9', token: 'tok' })
  const m = new RspManager({ hostDir })
  t.after(async () => { await m.close() })
  process.env.DSH_RSP_TARGET_VAULT = 'false'
  try {
    m.startPersistent()
    assert.equal(m._persistentWanted, false)
    assert.equal(m.status().persistent.connected, false)
  } finally { delete process.env.DSH_RSP_TARGET_VAULT }
})

test('无记忆目标：requireClient 立即 not_connected（不空等 6s）；connect 后常驻跟随', async (t) => {
  const mock = await createMockRspServer()
  t.after(async () => { await mock.close() })
  const m = new RspManager({ hostDir: tmpHost() })
  t.after(async () => { await m.close() })
  const t0 = Date.now()
  await assert.rejects(() => m.requireClient('sess-x'), (e) => e.code === 'not_connected')
  assert.ok(Date.now() - t0 < 2000, '无目标应立即报错而非轮询等待')
  await m.connect({ url: mock.url, token: mock.token, name: 'mac' }, DEFAULT_BUCKET)
  await waitFor(() => m.status().persistent.connected)
  assert.equal(m.bindings.get(PERSISTENT_BUCKET).baseUrl, mock.url)
})
