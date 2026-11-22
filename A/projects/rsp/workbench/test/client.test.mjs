/**
 * RSP/1 客户端测试：纯函数单元 + 对 mock 被控端的协议集成。
 * 覆盖：hello/帧、seq/ack、bad_event 保持连接、401/4001 鉴权、403 禁用、
 * POST 降级、§5.5 断线补 up、screen 退避重连、move 限速、releaseAll。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RspClient, jpegSize, splitText, maskToken, normalizeBase, PROTOCOL } from '../lib/client.mjs'
import { createMockRspServer, makeJpeg } from './mock-server.mjs'

async function waitFor(fn, timeout = 4000, step = 20) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, step))
  }
  throw new Error('waitFor 超时')
}

// ---------- 纯函数 ----------

test('jpegSize 解析 SOF0 尺寸', () => {
  assert.deepEqual(jpegSize(makeJpeg(960, 540)), { width: 960, height: 540 })
  assert.deepEqual(jpegSize(makeJpeg(1920, 1080)), { width: 1920, height: 1080 })
  assert.equal(jpegSize(null), null)
  assert.equal(jpegSize(Buffer.from([1, 2, 3])), null)
  assert.equal(jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), null) // 无 SOF
})

test('splitText 按 4096 UTF-16 码元分片且不切代理对', () => {
  assert.deepEqual(splitText('你好'), ['你好'])
  const long = 'a'.repeat(9000)
  const chunks = splitText(long)
  assert.deepEqual(chunks.map((c) => c.length), [4096, 4096, 808])
  assert.equal(chunks.join(''), long)
  // 高位代理恰好落在切口：回退一格，emoji 完整保留到下一片
  const s = 'a'.repeat(4095) + '😀' + 'b'.repeat(100)
  const cs = splitText(s)
  assert.equal(cs[0].length, 4095)
  assert.ok(cs[1].startsWith('😀'))
  assert.equal(cs.join(''), s)
  for (const c of cs) assert.ok(c.length <= 4096)
})

test('normalizeBase 归一化基址', () => {
  assert.equal(normalizeBase({ url: 'http://192.168.1.5:8765/' }), 'http://192.168.1.5:8765')
  assert.equal(normalizeBase({ url: 'https://example.com/rsp/' }), 'https://example.com/rsp')
  assert.equal(normalizeBase({ host: '10.0.0.2' }), 'http://10.0.0.2:8765')
  assert.equal(normalizeBase({ host: '10.0.0.2', port: 9000 }), 'http://10.0.0.2:9000')
  assert.equal(normalizeBase({ host: '::1' }), 'http://[::1]:8765')
  assert.throws(() => normalizeBase({ url: 'ftp://x' }), (e) => e.code === 'bad_event')
  assert.throws(() => normalizeBase({}), (e) => e.code === 'bad_event')
})

test('maskToken 掩码', () => {
  assert.equal(maskToken(''), null)
  assert.equal(maskToken('short'), '****')
  assert.equal(maskToken('abcdefghijklmnop'), 'abcd…mnop')
})

// ---------- 协议集成 ----------

async function setup(t, opts = {}) {
  const mock = await createMockRspServer(opts)
  const client = new RspClient({ baseUrl: mock.url, token: mock.token })
  t.after(async () => { try { await client.disconnect() } catch { /* ignore */ } await mock.close() })
  return { mock, client }
}

test('connect：校验 rsp/1、收 hello 与 JPEG 帧、status 尺寸', async (t) => {
  const { mock, client } = await setup(t)
  const info = await client.connect()
  assert.equal(info.protocol, PROTOCOL)
  assert.equal(info.screen.format, 'jpeg')
  await waitFor(() => client.hello && client.lastFrame)
  const st = client.status()
  assert.equal(st.connected, true)
  assert.deepEqual(st.logical, { width: 1920, height: 1080 })
  assert.equal(st.lastFrame.width, 960)
  assert.equal(st.lastFrame.height, 540)
  assert.ok(st.frameCount > 0)
  assert.equal(st.token, maskToken(mock.token))
  assert.ok(client.lastFrame.bytes.length > 4)
})

test('sendEvent：mouse click 走 control.ws 并收 ack', async (t) => {
  const { mock, client } = await setup(t)
  await client.connect()
  const r = await client.sendEvent({ cmd: 'mouse', action: 'click', x: 960, y: 540, clicks: 2 })
  assert.equal(r.ok, true)
  assert.equal(r.via, 'ws')
  assert.equal(r.seq, 1)
  const ev = mock.events.find((e) => e.cmd === 'mouse')
  assert.equal(ev.action, 'click')
  assert.equal(ev.x, 960); assert.equal(ev.y, 540); assert.equal(ev.clicks, 2)
  assert.equal(ev.seq, 1)
})

test('bad_event：非法键位报错但连接保持', async (t) => {
  const { mock, client } = await setup(t)
  await client.connect()
  await assert.rejects(
    () => client.sendEvent({ cmd: 'key', action: 'down', code: 'Foo' }),
    (e) => e.code === 'bad_event' && /Foo/.test(e.message),
  )
  assert.equal(client.controlState, 'open')
  const r = await client.sendEvent({ cmd: 'key', action: 'down', code: 'KeyA' })
  assert.equal(r.ok, true)
  await client.sendEvent({ cmd: 'key', action: 'up', code: 'KeyA' })
  assert.deepEqual(client.status().pressedKeys, [])
})

test('错误令牌：/info 401 → unauthorized', async (t) => {
  const mock = await createMockRspServer()
  t.after(() => mock.close())
  const client = new RspClient({ baseUrl: mock.url, token: 'wrong-token' })
  await assert.rejects(() => client.connect(), (e) => e.code === 'unauthorized')
})

test('操控禁用：画面可连，注入 → forbidden', async (t) => {
  const { client } = await setup(t, { controlEnabled: false })
  const info = await client.connect()
  assert.equal(info.control.enabled, false)
  await waitFor(() => client.lastFrame)
  await assert.rejects(
    () => client.sendEvent({ cmd: 'mouse', action: 'click', x: 1, y: 1 }),
    (e) => e.code === 'forbidden',
  )
})

test('control.ws 不可用：降级 POST /control', async (t) => {
  const { mock, client } = await setup(t, { controlWs: false })
  await client.connect()
  assert.equal(client.controlMode, 'post')
  const r = await client.sendEvent({ cmd: 'mouse', action: 'click', x: 100, y: 200 })
  assert.equal(r.ok, true)
  assert.equal(r.via, 'post')
  const ev = mock.events.find((e) => e.cmd === 'mouse')
  assert.equal(ev.x, 100); assert.equal(ev.y, 200)
  assert.equal(ev.seq, undefined) // POST 不带 seq
})

test('§5.5 防卡键：control.ws 异常断开，被控端自动补 up', async (t) => {
  const { mock, client } = await setup(t)
  await client.connect()
  await client.sendEvent({ cmd: 'key', action: 'down', code: 'KeyA' })
  await client.sendEvent({ cmd: 'mouse', action: 'down', x: 10, y: 10, button: 'left' })
  assert.deepEqual(client.status().pressedKeys, ['KeyA'])
  assert.deepEqual(client.status().pressedButtons, ['left'])
  client.controlWs.terminate() // 模拟控制端掉线（不走 releaseAll）
  await waitFor(() => mock.releasedOnClose.length >= 2)
  const ups = mock.releasedOnClose
  assert.ok(ups.some((e) => e.cmd === 'key' && e.action === 'up' && e.code === 'KeyA'))
  assert.ok(ups.some((e) => e.cmd === 'mouse' && e.action === 'up' && e.button === 'left'))
})

test('disconnect 主动补发按下态的 up（releaseAll）', async (t) => {
  const { mock, client } = await setup(t)
  await client.connect()
  await client.sendEvent({ cmd: 'key', action: 'down', code: 'ShiftLeft' })
  await client.disconnect()
  await waitFor(() => mock.events.some((e) => e.cmd === 'key' && e.action === 'up' && e.code === 'ShiftLeft'))
})

test('screen.ws 断开后退避重连', async (t) => {
  const { client } = await setup(t)
  await client.connect()
  await waitFor(() => client.lastFrame)
  const before = client.frameCount
  client.screenWs.terminate()
  await waitFor(() => client.screenState === 'reconnecting' || client.screenState === 'connecting')
  await waitFor(() => client.screenState === 'open', 5000)
  await waitFor(() => client.frameCount > before, 3000)
})

test('WS 关闭码 4001 → auth-error，注入拒绝', async (t) => {
  const mock = await createMockRspServer()
  t.after(() => mock.close())
  const info = { protocol: 'rsp/1', screen: { width: 1920, height: 1080, format: 'jpeg' }, control: { enabled: true }, engine: { ready: true } }
  const client = new RspClient({
    baseUrl: mock.url, token: 'wrong-token',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => info }), // /info 假装通过，WS 真鉴权
  })
  t.after(async () => { try { await client.disconnect() } catch { /* ignore */ } })
  let authErr = null
  client.on('auth-error', (d) => { authErr = d })
  await client.connect()
  await waitFor(() => authErr)
  assert.equal(client.screenState, 'auth-error')
  await assert.rejects(() => client.sendEvent({ cmd: 'mouse', action: 'click', x: 1, y: 1 }), (e) => e.code === 'unauthorized')
})

test('move 限速 ≤60/s（间隔 ≥16ms）', async (t) => {
  const { client } = await setup(t)
  await client.connect()
  const t0 = Date.now()
  for (let i = 0; i < 3; i++) await client.sendEvent({ cmd: 'mouse', action: 'move', x: i, y: i })
  assert.ok(Date.now() - t0 >= 25, '3 次 move 应至少间隔 2×16ms')
})

test('waitFrame 等到新帧', async (t) => {
  const { client } = await setup(t)
  await client.connect()
  await waitFor(() => client.lastFrame)
  const since = Date.now()
  const f = await client.waitFrame(since, 2000)
  assert.ok(f.at >= since)
})

test('超大事件 → too_large（客户端侧拦截）', async (t) => {
  const { client } = await setup(t)
  await client.connect()
  await assert.rejects(
    () => client.sendEvent({ cmd: 'text', text: 'x'.repeat(70000) }),
    (e) => e.code === 'too_large',
  )
})