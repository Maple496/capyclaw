/**
 * 实时 H.264 增量通道（RSP/1 §7.3/§7.6）确定性测试：
 *  - 被控端未提供 /screen.h264.ws 时代理回 503（回退 JPEG，不致命）；
 *  - 代理 /api/screen.h264 先补 SPS/PPS/IDR head，再原样转发 live Annex-B chunk；
 *  - client._openH264 解析 hello 并缓存 SPS/PPS/IDR head。
 * 真实帧率/延迟由被控端 agent 的 pipeline 产出；设计见 docs/realtime.md。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createRspWorkbench } from '../lib/workbench.mjs'
import { RspManager } from '../lib/manager.mjs'
import { RspClient } from '../lib/client.mjs'
import { createMockRspServer } from './mock-server.mjs'

const SPS = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f, 0x00])
const PPS = Buffer.from([0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80])
const IDR = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x11])
const P = Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x22, 0x33])

async function waitFor(fn, timeout = 4000, step = 20) {
  const end = Date.now() + timeout
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, step)) }
  throw new Error('waitFor 超时')
}

async function setup(t) {
  const mock = await createMockRspServer({})
  const hostDir = mkdtempSync(path.join(tmpdir(), 'rsp-h264-test-'))
  const manager = new RspManager({ hostDir })
  const wb = createRspWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), manager, config: { hostDir } })
  const l = await wb.app.listen({ port: 0, hostDir })
  t.after(async () => { await wb.close(); await mock.close() })
  const connect = async () => {
    const r = await wb.registry.TOOL_IMPL.rsp_connect({ url: mock.url, token: mock.token, name: 'mock' })
    assert.equal(r.isError, false)
    await waitFor(() => manager.connected && manager.client.lastFrame)
  }
  return { mock, wb, manager, l, connect }
}

test('被控端无 h264 端点：代理 503，client 回退 unsupported', async (t) => {
  const { manager, l, connect } = await setup(t)
  await connect()
  // 实时通道惰性建立：连接后保持 idle，只有查看器真正接入时才握手。
  assert.equal(manager.client.h264State, 'idle')
  const res = await fetch(l.url + '/api/screen.h264')
  assert.equal(res.status, 503)
  const body = await res.json()
  assert.equal(body.code, 'engine_unavailable')
  assert.equal(manager.client.h264State, 'unsupported')
  // 60s 内不再重试：重复接入直接 503，不打空握手。
  const again = await fetch(l.url + '/api/screen.h264')
  assert.equal(again.status, 503)
})

test('代理先补 head 再转发 live chunk（字节级一致）', async (t) => {
  const { manager, l, connect } = await setup(t)
  await connect()
  const client = manager.client
  client.h264State = 'open'
  client.h264Head = [SPS, PPS, IDR]
  const ac = new AbortController()
  const res = await fetch(l.url + '/api/screen.h264', { signal: ac.signal })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-rsp-format'), 'h264')
  const reader = res.body.getReader()
  const chunks = []
  const readSome = async () => { const { value } = await reader.read(); if (value) chunks.push(Buffer.from(value)) }
  await readSome() // head
  // 回归：req 的 'close' 在 GET 请求体读完即触发；代理若误监听它，
  // 延迟到达的 live chunk 会丢。等 120ms 确保该事件已发生再注入。
  await new Promise((r) => setTimeout(r, 120))
  client.emit('h264', P)
  await readSome() // live
  ac.abort()
  const got = Buffer.concat(chunks)
  const want = Buffer.concat([SPS, PPS, IDR, P])
  assert.ok(got.subarray(0, want.length).equals(want), 'head+live 字节应一致')
})

test('client._openH264 解析 hello 并缓存 SPS/PPS/IDR', async (t) => {
  const wss = new WebSocketServer({ port: 0 })
  await new Promise((r) => wss.on('listening', r))
  const port = wss.address().port
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ protocol: 'rsp/1', kind: 'hello', format: 'h264', width: 1920, height: 1080, fps: 30 }))
    ws.send(SPS); ws.send(PPS); ws.send(IDR); ws.send(P)
  })
  t.after(() => new Promise((r) => wss.close(r)))
  const client = new RspClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'x' })
  t.after(() => client.disconnect())
  client._openH264()
  await waitFor(() => client.h264State === 'open' && client.h264Hello && client.h264Head.length >= 3)
  assert.equal(client.h264Hello.format, 'h264')
  assert.equal(client.h264Hello.width, 1920)
  const types = client.h264Head.map((b) => b[4] & 0x1f)
  assert.deepEqual(types, [7, 8, 5])
  await client.disconnect()
})

test('实时通道惰性：连接不预开；没有观众时不开；占用归零后窗口到期才关，之后可重开', async (t) => {
  const wss = new WebSocketServer({ port: 0 })
  await new Promise((r) => wss.on('listening', r))
  const port = wss.address().port
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ protocol: 'rsp/1', kind: 'hello', format: 'h264', width: 1920, height: 1080, fps: 30 }))
    ws.send(SPS); ws.send(PPS); ws.send(IDR); ws.send(P)
  })
  t.after(() => new Promise((r) => wss.close(r)))
  const client = new RspClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'x', h264IdleCloseMs: 60 })
  t.after(() => client.disconnect())
  assert.equal(client.h264State, 'idle', '没人看就不该开通道')
  assert.equal(client.h264Vendors, 0)
  client.retainH264()
  assert.equal(await client.ensureH264(), 'open')
  assert.equal(client.h264Vendors, 1)
  client.releaseH264()
  await waitFor(() => client.h264State === 'idle', 2000)
  assert.equal(client.h264Vendors, 0)
  // idle 窗口结束后关闭；再来观众应能重开（不是一次性通道）
  assert.equal(await client.ensureH264(), 'open')
  client.releaseH264()
  await waitFor(() => client.h264State === 'idle', 2000)
})

// item5 (rsp-capture-fix-plan): a channel that once streamed must reconnect after the
// agent terminates it (backpressure safety-valve), instead of staying dead forever.
test('item5: h264 断线后自动重连（曾 open 的通道，≤5s 恢复）', async (t) => {
  const wss = new WebSocketServer({ port: 0 })
  await new Promise((r) => wss.on('listening', r))
  const port = wss.address().port
  let conn = 0
  wss.on('connection', (ws) => {
    conn++
    ws.send(JSON.stringify({ protocol: 'rsp/1', kind: 'hello', format: 'h264', width: 1920, height: 1080, fps: 30 }))
    ws.send(SPS); ws.send(PPS); ws.send(IDR)
    if (conn === 1) setTimeout(() => ws.close(1000), 50) // simulate agent terminate after open
    else ws.send(P)
  })
  t.after(() => new Promise((r) => wss.close(r)))
  const client = new RspClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'x' })
  t.after(() => client.disconnect())
  client._openH264()
  await waitFor(() => client.h264State === 'open')
  await waitFor(() => conn >= 2 && client.h264State === 'open' && client.h264Nals >= 4, 6000)
  assert.ok(conn >= 2, 'client must reconnect after the drop')
  await client.disconnect()
})
