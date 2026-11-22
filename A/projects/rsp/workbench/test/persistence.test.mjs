/**
 * 连接态持久化（目标保险库 + 每会话独立连接）专项测试。
 * 对标 browser-suite login-vault 语义：共享记忆、不共享连接；懒自动重连；原子写；v1 迁移。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { RspManager, loadVault, saveVault, VAULT_VERSION, DEFAULT_BUCKET } from '../lib/manager.mjs'
import { createMockRspServer } from './mock-server.mjs'

async function waitFor(fn, timeout = 4000, step = 20) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, step))
  }
  throw new Error('waitFor 超时')
}

function tmpHost() { return mkdtempSync(path.join(tmpdir(), 'rsp-vault-test-')) }

test('loadVault：缺失/损坏/未知版本收敛为空库；v1 自动迁移', () => {
  const dir = tmpHost()
  const file = path.join(dir, 'targets.json')
  assert.deepEqual(loadVault(file).targets, {})
  writeFileSync(file, '{ broken json')
  assert.deepEqual(loadVault(file).targets, {})
  writeFileSync(file, JSON.stringify({ version: 99, targets: { x: {} } }))
  assert.deepEqual(loadVault(file).targets, {})
  writeFileSync(file, JSON.stringify({ active: { name: 'mac', baseUrl: 'http://1.2.3.4:8765', token: 'tok' }, updatedAt: '2026-01-01T00:00:00.000Z' }))
  const v = loadVault(file)
  assert.equal(v.version, VAULT_VERSION)
  assert.equal(v.active, 'mac')
  assert.equal(v.targets.mac.token, 'tok')
  assert.equal(v.targets.mac.baseUrl, 'http://1.2.3.4:8765')
})

test('saveVault：原子写 + 版本戳；DSH_RSP_TARGET_VAULT=false 关闭', () => {
  const dir = tmpHost()
  const file = path.join(dir, 'targets.json')
  const v = { version: VAULT_VERSION, targets: {}, sessions: {}, active: null, updatedAt: null }
  assert.equal(saveVault(file, v), true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, VAULT_VERSION)
  assert.ok(!existsSync(file + '.tmp'), 'tmp 应被 rename 掉')
  process.env.DSH_RSP_TARGET_VAULT = 'false'
  try {
    assert.equal(saveVault(file, { ...v, active: 'x' }), false)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).active, null)
  } finally { delete process.env.DSH_RSP_TARGET_VAULT }
})

test('多目标合并记忆：连 A 再连 B 不丢 A；同基址免 token；name 选用', async (t) => {
  const a = await createMockRspServer()
  const b = await createMockRspServer()
  t.after(async () => { await a.close(); await b.close() })
  const hostDir = tmpHost()
  const m = new RspManager({ hostDir })
  t.after(() => m.close())
  await m.connect({ url: a.url, token: a.token, name: 'A' }, 's1')
  await m.connect({ url: b.url, token: b.token, name: 'B' }, 's1')
  const rem = m.remembered()
  assert.deepEqual(rem.targets.map((x) => x.name).sort(), ['A', 'B'])
  assert.equal(rem.active, 'B')
  assert.ok(rem.targets.every((x) => !x.token.includes(a.token) && !x.token.includes(b.token)), 'remembered 令牌必须掩码')
  // 同基址再连可省略 token（复用记忆令牌）
  await m.connect({ url: a.url }, 's2')
  assert.equal(m.bindings.get('s2').name, 'A')
  // name 选用已记住目标
  await m.connect({ name: 'B' }, 's3')
  assert.equal(m.bindings.get('s3').baseUrl, b.url)
  // 未知别名 → no_target
  await assert.rejects(() => m.connect({ name: 'nope' }, 's4'), (e) => e.code === 'no_target')
  // 新基址无 token → bad_event
  await assert.rejects(() => m.connect({ url: 'http://127.0.0.1:1' }, 's4'), (e) => e.code === 'bad_event')
  // 落盘 v2 且含会话绑定
  const disk = JSON.parse(readFileSync(path.join(hostDir, 'targets.json'), 'utf8'))
  assert.equal(disk.version, VAULT_VERSION)
  assert.equal(disk.sessions.s1, 'B')
  assert.equal(disk.sessions.s2, 'A')
  assert.equal(disk.sessions.s3, 'B')
})

test('会话隔离：两个会话各自连同一被控端，互不抢画面；断一个不影响另一个', async (t) => {
  const mock = await createMockRspServer()
  t.after(() => mock.close())
  const m = new RspManager({ hostDir: tmpHost() })
  t.after(() => m.close())
  await m.connect({ url: mock.url, token: mock.token, name: 'mac' }, 'sess-A')
  await m.connect({ url: mock.url, token: mock.token, name: 'mac' }, 'sess-B')
  const ca = m.clients.get('sess-A')
  const cb = m.clients.get('sess-B')
  assert.ok(ca && cb && ca !== cb, '每会话独立 client')
  await waitFor(() => ca.lastFrame && cb.lastFrame)
  await m.disconnect({}, 'sess-A')
  assert.equal(m.clients.has('sess-A'), false)
  assert.ok(m.clients.get('sess-B') && !m.clients.get('sess-B').closed, 'B 不受 A 断开影响')
  assert.equal(m.status('sess-B').connected, true)
  // A 显式断开后不懒自动重连（尊重断开意图）
  await assert.rejects(() => m.requireClient('sess-A'), (e) => e.code === 'not_connected')
  // B 仍可直接取用
  assert.equal(await m.requireClient('sess-B'), cb)
})

test('跨进程恢复：新 manager 按会话绑定懒自动重连（登录态注入语义）', async (t) => {
  const mock = await createMockRspServer()
  t.after(() => mock.close())
  const hostDir = tmpHost()
  const m1 = new RspManager({ hostDir })
  await m1.connect({ url: mock.url, token: mock.token, name: 'mac' }, 'sess-X')
  await m1.close()
  const m2 = new RspManager({ hostDir })
  t.after(() => m2.close())
  assert.equal(m2.clients.size, 0, '新进程无活连接')
  assert.equal(m2.status('sess-X').configured, true)
  const c = await m2.requireClient('sess-X')   // 首次动作懒重连
  assert.ok(c && !c.closed)
  await waitFor(() => c.lastFrame)
  assert.equal(m2.bindings.get('sess-X').name, 'mac')
  // 无绑定会话回落 vault.active
  const c2 = await m2.requireClient('sess-unknown')
  assert.ok(c2 && !c2.closed)
})

test('forget：解除本会话绑定；目标无其它引用才删；有引用保留', async (t) => {
  const mock = await createMockRspServer()
  t.after(() => mock.close())
  const hostDir = tmpHost()
  const m = new RspManager({ hostDir })
  t.after(() => m.close())
  await m.connect({ url: mock.url, token: mock.token, name: 'mac' }, 's1')
  await m.connect({ name: 'mac' }, 's2')
  await m.disconnect({ forget: true }, 's1')
  assert.ok(m.vault.targets.mac, 's2 仍引用 → 目标保留')
  assert.equal(m.vault.sessions.s1, undefined)
  await m.disconnect({ forget: true }, 's2')
  assert.equal(m.vault.targets.mac, undefined, '无引用 → 删除')
  const disk = JSON.parse(readFileSync(path.join(hostDir, 'targets.json'), 'utf8'))
  assert.deepEqual(disk.targets, {})
})

test('persist:false 不写盘；DEFAULT_BUCKET 兜底无会话调用', async (t) => {
  const mock = await createMockRspServer()
  t.after(() => mock.close())
  const hostDir = tmpHost()
  const m = new RspManager({ hostDir })
  t.after(() => m.close())
  await m.connect({ url: mock.url, token: mock.token, name: 'tmp', persist: false })
  assert.ok(!existsSync(path.join(hostDir, 'targets.json')))
  assert.ok(m.clients.get(DEFAULT_BUCKET))
  assert.equal(m.activeSession, DEFAULT_BUCKET)
  assert.equal(m.client, m.clients.get(DEFAULT_BUCKET))
})

test('clientFor / sessions / status 的会话视图', async (t) => {
  const mock = await createMockRspServer()
  t.after(() => mock.close())
  const m = new RspManager({ hostDir: tmpHost() })
  t.after(() => m.close())
  await m.connect({ url: mock.url, token: mock.token, name: 'mac' }, 's1')
  await m.connect({ url: mock.url, token: mock.token, name: 'mac' }, 's2')
  assert.equal(m.clientFor('s1'), m.clients.get('s1'))
  assert.equal(m.clientFor(), m.clients.get(DEFAULT_BUCKET) || null, '缺省看无会话桶，与 connect/disconnect 的缺省桶一致')
  const st0 = m.status()
  assert.equal(st0.session, null)
  assert.equal(st0.connected, false, '无会话桶未连接时不冒领其它会话的连接')
  assert.equal(st0.target.name, 'mac', 'configured 回落记忆库 active')
  const list = await waitFor(() => { const l = m.sessions(); return l.length === 2 && l.every((x) => x.connected) ? l : null })
  assert.ok(list.every((x) => x.target === 'mac' && x.connected))
  const st = m.status('s1')
  assert.equal(st.session, 's1')
  assert.equal(st.activeSession, 's2')
  assert.equal(st.target.name, 'mac')
  assert.ok(st.remembered.targets.length === 1)
})
