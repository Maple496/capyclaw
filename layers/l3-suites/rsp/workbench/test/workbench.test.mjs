/**
 * rsp-workbench 集成测试：工具面（rsp_*）+ HTTP/MCP 能力面 + 查看器代理 + 描述符发布。
 * 对 mock 被控端跑完整链路：connect → screen → 坐标换算操控 → batch → 断连。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import os, { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { validateCapabilityDescriptor } from '@capyclaw/suite-kit/capability'
import { createRspWorkbench } from '../lib/workbench.mjs'
import { RspManager, PERSISTENT_BUCKET, isSelfLoopTarget, isConnectRefused } from '../lib/manager.mjs'
import { jpegSize } from '../lib/client.mjs'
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

async function setup(t, opts = {}) {
  const mock = await createMockRspServer(opts)
  const hostDir = mkdtempSync(path.join(tmpdir(), 'rsp-wb-test-'))
  const toolHost = createToolHost({})
  const serviceHost = createServiceHost({})
  const manager = new RspManager({ hostDir })
  const wb = createRspWorkbench({ toolHost, serviceHost, manager, config: { hostDir } })
  const l = await wb.app.listen({ port: 0, hostDir })
  wb.publishDescriptors(l.url, { validate: validateCapabilityDescriptor })
  t.after(async () => { await wb.close(); await mock.close() })
  const call = (name, args = {}) => wb.registry.TOOL_IMPL[name](args)
  const textOf = (r) => r.content.find((b) => b.type === 'text')?.text ?? ''
  const jfetch = async (route, { method = 'GET', body } = {}) => {
    const res = await fetch(l.url + route, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers }
  }
  const connect = async () => {
    const r = await call('rsp_connect', { url: mock.url, token: mock.token, name: 'mock' })
    assert.equal(r.isError, false, textOf(r))
    await waitFor(() => manager.connected && manager.client.lastFrame)
  }
  return { mock, wb, manager, toolHost, l, call, textOf, jfetch, connect, hostDir }
}

test('HTTP 基面：config/status/静态查看器', async (t) => {
  const { jfetch, l } = await setup(t)
  const cfg = await jfetch('/api/config')
  assert.equal(cfg.status, 200)
  assert.equal(cfg.body.mountPath, '/capyclaw/rsp')
  assert.equal(cfg.body.protocol, 'rsp/1')
  const st = await jfetch('/api/status')
  assert.equal(st.body.ok, true)
  assert.equal(st.body.configured, false)
  // 表面握手由 workbench@1 适配器（os.workbench.attachSurfaceFace）统一装配，
  // 业务 app 不再自挂 /api/surface（2026-12-02 单一真源收敛）。
  assert.equal((await jfetch('/api/surface')).status, 404)
  const page = await fetch(l.url + '/')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /RSP/)
})

test('rsp_connect：校验协议、持久化目标、错误令牌 401', async (t) => {
  const { mock, manager, call, textOf, jfetch, hostDir } = await setup(t)
  const bad = await jfetch('/api/connect', { method: 'POST', body: { url: mock.url, token: 'wrong' } })
  assert.equal(bad.status, 401)
  assert.equal(bad.body.code, 'unauthorized')
  const r = await call('rsp_connect', { url: mock.url, token: mock.token, name: 'mock' })
  assert.equal(r.isError, false)
  const out = JSON.parse(textOf(r))
  assert.equal(out.info.protocol, 'rsp/1')
  assert.equal(out.info.screen.width, 1920)
  await waitFor(() => manager.connected)
  assert.ok(existsSync(path.join(hostDir, 'targets.json')))
  // 新 manager 从持久化恢复并无参重连
  const m2 = new RspManager({ hostDir })
  assert.equal(m2.status().configured, true)
  assert.equal(m2.status().target.name, 'mock')
  await m2.connect()
  await waitFor(() => m2.connected)
  await m2.close()
})

test('rsp_capabilities / GET /api/capabilities：契约 12 工具', async (t) => {
  const { call, textOf, jfetch, connect } = await setup(t)
  await connect()
  const r = await call('rsp_capabilities')
  const out = JSON.parse(textOf(r))
  assert.equal(out.protocol, 'rsp/1')
  assert.equal(out.contract.toolCount, 12)
  assert.equal(out.status.configured, true)
  const http = await jfetch('/api/capabilities')
  assert.equal(http.body.contract.toolCount, 12)
})

test('rsp_screen：内联 JPEG + 落盘 + 帧/逻辑尺寸与换算比例', async (t) => {
  const { call, connect } = await setup(t)
  await connect()
  const r = await call('rsp_screen')
  assert.equal(r.isError, false)
  const img = r.content.find((b) => b.type === 'image')
  assert.ok(img, '应内联 image 块')
  assert.equal(img.mimeType, 'image/jpeg')
  const bytes = Buffer.from(img.data, 'base64')
  assert.deepEqual(jpegSize(bytes), { width: 960, height: 540 })
  const meta = JSON.parse(r.content.find((b) => b.type === 'text').text)
  assert.deepEqual(meta.frame.width, 960)
  assert.deepEqual(meta.logical, { width: 1920, height: 1080 })
  assert.deepEqual(meta.frameToLogicalScale, { x: 2, y: 2 })
  assert.ok(meta.path && existsSync(meta.path))
})

test('rsp_mouse：frame 像素→逻辑点换算、logical 直传、钳制', async (t) => {
  const { mock, call, textOf, connect } = await setup(t)
  await connect()
  const r = await call('rsp_mouse', { action: 'click', x: 480, y: 270 })
  assert.equal(r.isError, false, textOf(r))
  const out = JSON.parse(textOf(r))
  assert.equal(out.injected.x, 960)
  assert.equal(out.injected.y, 540)
  assert.equal(out.via, 'ws')
  const ev = mock.events.filter((e) => e.cmd === 'mouse').pop()
  assert.equal(ev.x, 960); assert.equal(ev.y, 540)
  // logical 直传
  await call('rsp_mouse', { action: 'move', x: 100, y: 200, space: 'logical' })
  const ev2 = mock.events.filter((e) => e.cmd === 'mouse').pop()
  assert.equal(ev2.x, 100); assert.equal(ev2.y, 200)
  // 越界钳制到逻辑边界
  await call('rsp_mouse', { action: 'click', x: 99999, y: -5 })
  const ev3 = mock.events.filter((e) => e.cmd === 'mouse').pop()
  assert.equal(ev3.x, 1920); assert.equal(ev3.y, 0)
  // scroll 不需要坐标
  const s = await call('rsp_mouse', { action: 'scroll', dy: 120 })
  assert.equal(s.isError, false)
  const ev4 = mock.events.filter((e) => e.cmd === 'mouse').pop()
  assert.equal(ev4.action, 'scroll'); assert.equal(ev4.dy, 120)
})

test('rsp_key：物理键位 + modifiers 成对注入', async (t) => {
  const { mock, call, connect } = await setup(t)
  await connect()
  const down = await call('rsp_key', { action: 'down', code: 'KeyC', modifiers: ['cmd'] })
  assert.equal(down.isError, false)
  await call('rsp_key', { action: 'up', code: 'KeyC', modifiers: ['cmd'] })
  // modifiers 现在展开为真实修饰键事件（被控端助手只认物理键码）：
  // down=先修饰键后主键；up=先主键后修饰键（逆序）。
  const keys = mock.events.filter((e) => e.cmd === 'key').map((e) => `${e.action}:${e.code}`)
  assert.deepEqual(keys, ['down:MetaLeft', 'down:KeyC', 'up:KeyC', 'up:MetaLeft'])
  const bad = await call('rsp_key', { action: 'down', code: 'KeyC', modifiers: ['win'] })
  assert.equal(bad.isError, true)
})

test('rsp_text：长文本自动分片（9000 → 4096+4096+808）', async (t) => {
  const { mock, call, textOf, connect } = await setup(t)
  await connect()
  const r = await call('rsp_text', { text: 'x'.repeat(9000) })
  assert.equal(r.isError, false)
  const out = JSON.parse(textOf(r))
  assert.equal(out.chars, 9000)
  assert.equal(out.chunks, 3)
  const texts = mock.events.filter((e) => e.cmd === 'text')
  assert.deepEqual(texts.map((e) => e.text.length), [4096, 4096, 808])
})

test('rsp_drag：一次 paced batch 执行 down→插值 move→up，坐标换算', async (t) => {
  const { mock, call, textOf, connect } = await setup(t)
  await connect()
  const r = await call('rsp_drag', { fromX: 100, fromY: 50, toX: 300, toY: 150, steps: 4 })
  assert.equal(r.isError, false, textOf(r))
  const batches = mock.events.filter((e) => e.cmd === 'batch')
  assert.equal(batches.length, 1, 'drag should use one batch ACK')
  assert.equal(batches[0].moveIntervalMs, 16)
  assert.equal(batches[0].events.length, 6, 'one batch contains the complete drag')
  const seq = batches[0].events.filter((e) => e.cmd === 'mouse')
  assert.equal(seq.length, 6) // down + 4 move + up
  assert.equal(seq[0].action, 'down')
  assert.equal(seq[0].x, 200); assert.equal(seq[0].y, 100)
  assert.equal(seq[5].action, 'up')
  assert.equal(seq[5].x, 600); assert.equal(seq[5].y, 300)
  for (let i = 1; i <= 4; i++) {
    assert.equal(seq[i].action, 'move')
    assert.equal(seq[i].x, 200 + 100 * i)
    assert.equal(seq[i].y, 100 + 50 * i)
  }
})

test('rsp_batch：多事件顺序注入 + 末尾截图', async (t) => {
  const { mock, call, textOf, connect } = await setup(t)
  await connect()
  const r = await call('rsp_batch', {
    events: [
      { action: 'click', x: 10, y: 10 },
      { cmd: 'key', action: 'down', code: 'KeyA' },
      { cmd: 'key', action: 'up', code: 'KeyA' },
      { cmd: 'text', text: '你好' },
    ],
    screenshot: true,
  })
  assert.equal(r.isError, false, textOf(r))
  const head = JSON.parse(r.content[0].text)
  assert.equal(head.count, 4)
  assert.deepEqual(head.injected, ['mouse:click', 'key:down', 'key:up', 'text'])
  const batches = mock.events.filter((e) => e.cmd === 'batch')
  assert.equal(batches.length, 1, 'gapMs=0 应只发一个 batch 请求/ack')
  assert.equal(batches[0].events.length, 4)
  assert.deepEqual(batches[0].events.map((e) => e.cmd), ['mouse', 'key', 'key', 'text'])
  assert.ok(r.content.some((b) => b.type === 'image'), 'screenshot=true 应回图像块')
  assert.equal(batches[0].events.filter((e) => e.cmd === 'text').pop().text, '你好')
  const empty = await call('rsp_batch', { events: [] })
  assert.equal(empty.isError, true)
})

test('抓帧预算：rsp_mouse screenshot=true 动作后自带一帧（capturedAfterAction）', async (t) => {
  const { manager, call, textOf, connect } = await setup(t)
  await connect()
  const r = await call('rsp_mouse', { action: 'click', x: 10, y: 10, screenshot: true, waitMs: 1000 })
  assert.equal(r.isError, false, textOf(r))
  const head = JSON.parse(r.content[0].text)
  assert.equal(head.via, 'ws')
  assert.ok(manager.client.lastInjectAt > 0, '注入后应记录 lastInjectAt')
  assert.ok(r.content.some((b) => b.type === 'image'), '动作+观察应一次回图像块')
  const meta = JSON.parse(r.content.filter((b) => b.type === 'text').pop().text)
  assert.equal(meta.capturedAfterAction, true)
})

test('抓帧预算：同一帧不重复内联（unchanged），redeliver=true 才重看', async (t) => {
  const { mock, call, connect } = await setup(t)
  await connect()
  const first = await call('rsp_screen')
  assert.ok(first.content.some((b) => b.type === 'image'))
  mock.stopFrames()
  await new Promise((r) => setTimeout(r, 80)) // 让已在传输中的帧落地，之后 lastFrame 稳定
  const again = await call('rsp_screen')
  assert.equal(again.content.some((b) => b.type === 'image'), false, '同一帧不应重复内联')
  const meta = JSON.parse(again.content.find((b) => b.type === 'text').text)
  assert.equal(meta.unchanged, true)
  const redeliv = await call('rsp_screen', { redeliver: true })
  assert.ok(redeliv.content.some((b) => b.type === 'image'), 'redeliver=true 应重新内联')
})

test('抓帧预算：动作后的 rsp_screen 不把动作前的旧帧当验证结果', async (t) => {
  const { mock, call, connect } = await setup(t)
  await connect()
  await call('rsp_screen')
  mock.stopFrames()
  await new Promise((r) => setTimeout(r, 80))
  await call('rsp_mouse', { action: 'click', x: 5, y: 5 })
  const r = await call('rsp_screen', { waitMs: 300 })
  assert.equal(r.isError, false)
  const meta = JSON.parse(r.content.find((b) => b.type === 'text').text)
  assert.equal(meta.capturedAfterAction, false)
  assert.ok(meta.staleNote, '应提示这是动作前的旧帧')
})

test('抓帧预算：帧龄超过 3s 时提示画面可能停滞', async (t) => {
  const { manager, call, connect } = await setup(t)
  await connect()
  manager.client.lastFrame.at = Date.now() - 5000
  const r = await call('rsp_screen')
  assert.equal(r.isError, false)
  const meta = JSON.parse(r.content.filter((b) => b.type === 'text').pop().text)
  assert.equal(meta.frameStale, true)
  assert.ok(meta.frameStaleNote && meta.frameStaleNote.includes('未更新'), '应给出可行动的停滞提示')
})

test('rsp_batch moveIntervalMs：一条 paced batch/ack 且保序；时长超限预拒绝', async (t) => {
  const { mock, call, textOf, connect } = await setup(t)
  await connect()
  const r = await call('rsp_batch', {
    events: [
      { action: 'down', x: 100, y: 100 },
      { action: 'move', x: 110, y: 110, button: 'left' },
      { action: 'move', x: 120, y: 120, button: 'left' },
      { action: 'up', x: 120, y: 120 },
    ],
    moveIntervalMs: 12,
  })
  assert.equal(r.isError, false, textOf(r))
  const batch = mock.events.find((e) => e.cmd === 'batch')
  assert.equal(batch.moveIntervalMs, 12)
  assert.deepEqual(batch.events.map((e) => e.action), ['down', 'move', 'move', 'up'])
  assert.equal(mock.events.filter((e) => e.cmd === 'batch').length, 1)
  const over = await call('rsp_batch', { events: Array(40).fill(0).map((_, i) => ({ action: 'move', x: i, y: i })), moveIntervalMs: 60 })
  assert.equal(over.isError, true)
  assert.match(textOf(over), /2000ms/)
})

test('未连接错误与断开：not_connected / no_target / disconnect', async (t) => {
  const { call, textOf, connect, manager } = await setup(t)
  const noTarget = await call('rsp_connect', {})
  assert.equal(noTarget.isError, true)
  assert.match(textOf(noTarget), /^\[no_target\]/)
  const mouse = await call('rsp_mouse', { action: 'click', x: 1, y: 1 })
  assert.equal(mouse.isError, true)
  assert.match(textOf(mouse), /^\[not_connected\]/)
  await connect()
  const ok = await call('rsp_mouse', { action: 'click', x: 1, y: 1 })
  assert.equal(ok.isError, false)
  const disc = await call('rsp_disconnect', {})
  assert.equal(disc.isError, false)
  assert.equal(manager.connected, false)
  const after = await call('rsp_screen')
  assert.equal(after.isError, true)
})

test('GET /api/frame 与 /api/screen.mjpg 代理（令牌不下发）', async (t) => {
  const { l, connect, manager } = await setup(t)
  const early = await fetch(l.url + '/api/frame')
  assert.equal(early.status, 503)
  await connect()
  const frame = await fetch(l.url + '/api/frame')
  assert.equal(frame.status, 200)
  assert.equal(frame.headers.get('content-type'), 'image/jpeg')
  const bytes = Buffer.from(await frame.arrayBuffer())
  assert.deepEqual(jpegSize(bytes), { width: 960, height: 540 })
  assert.deepEqual(bytes, manager.client.lastFrame.bytes)
  // MJPEG 代理：multipart 边界 + JPEG SOI；URL 不含 token
  const ac = new AbortController()
  const res = await fetch(l.url + '/api/screen.mjpg', { signal: ac.signal })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /multipart\/x-mixed-replace/)
  const reader = res.body.getReader()
  let buf = Buffer.alloc(0)
  while (buf.length < 300) {
    const { value, done } = await reader.read()
    if (done) break
    buf = Buffer.concat([buf, Buffer.from(value)])
  }
  ac.abort()
  assert.ok(buf.includes(Buffer.from('--rspframe')), '应含 MJPEG 边界')
  assert.ok(buf.includes(Buffer.from([0xff, 0xd8])), '应含 JPEG SOI')
})

test('MCP 面：initialize / tools/list / tools/call（保留图像块）', async (t) => {
  const { l, connect } = await setup(t)
  await connect()
  const mcp = async (method, params, id = 1) => {
    const res = await fetch(l.url + '/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    return res.json()
  }
  const init = await mcp('initialize', { protocolVersion: '2024-11-05' })
  assert.equal(init.result.serverInfo.name, 'rsp-workbench')
  const list = await mcp('tools/list', {})
  assert.equal(list.result.tools.length, 12)
  assert.ok(list.result.tools.some((x) => x.name === 'rsp_screen'))
  assert.ok(list.result.tools.some((x) => x.name === 'rsp_wake'))
  const st = await mcp('tools/call', { name: 'rsp_status', arguments: {} })
  assert.equal(st.result.isError, false)
  assert.equal(JSON.parse(st.result.content[0].text).configured, true)
  const shot = await mcp('tools/call', { name: 'rsp_screen', arguments: {} })
  assert.ok(shot.result.content.some((b) => b.type === 'image'), 'MCP 应保留图像块')
  const badArgs = await mcp('tools/call', { name: 'rsp_mouse', arguments: { action: 'nope' } })
  assert.equal(badArgs.result.isError, true)
})

test('能力描述符发布：12 个 rsp.* 通过校验', async (t) => {
  const { toolHost } = await setup(t)
  const catalog = toolHost.capabilityCatalog().map((e) => e.descriptor)
  const rsp = catalog.filter((d) => d.name.startsWith('rsp.'))
  assert.equal(rsp.length, 12)
  assert.ok(rsp.every((d) => d.controlMode === 'interface'))
  assert.ok(rsp.some((d) => d.name === 'rsp.screen.capture' && d.produces.includes('artifact:image/jpeg')))
  assert.ok(rsp.some((d) => d.name === 'rsp.control.wake' && d.tool === 'rsp_wake'))
  const surfaces = toolHost.listSurfaces()
  assert.ok(surfaces.some((s) => s.path === '/capyclaw/rsp/' && s.suite === 'rsp'))
})

test('会话隔离：/s/<sid>/ 段（req.sessionId）各自看各自的桶，互不串台', async (t) => {
  const { mock, manager, jfetch, l } = await setup(t)
  // 会话 A 经嵌入地址连接（service-host 剥 /s/<sid> 段后注入 req.sessionId）
  const ca = await jfetch('/s/sess-aaa/api/connect', { method: 'POST', body: { url: mock.url, token: mock.token, name: 'mock-a' } })
  assert.equal(ca.status, 200, JSON.stringify(ca.body))
  await waitFor(() => manager.clients.get('sess-aaa')?.lastFrame)
  // 会话 B 尚未连接：它的查看器必须看到「未连接」，而不是 A 的画面
  const sb = await jfetch('/s/sess-bbb/api/status')
  assert.equal(sb.body.connected, false)
  assert.equal(sb.body.session, 'sess-bbb')
  const fb = await fetch(l.url + '/s/sess-bbb/api/frame')
  assert.equal(fb.status, 503)
  // 会话 A 的查看器看到自己的连接
  const sa = await jfetch('/s/sess-aaa/api/status')
  assert.equal(sa.body.connected, true)
  assert.equal(sa.body.session, 'sess-aaa')
  const fa = await fetch(l.url + '/s/sess-aaa/api/frame')
  assert.equal(fa.status, 200)
  assert.equal(fa.headers.get('content-type'), 'image/jpeg')
  // B 连接同一 mock 不影响 A；A 断开也不影响 B
  const cb = await jfetch('/s/sess-bbb/api/connect', { method: 'POST', body: { url: mock.url, token: mock.token, name: 'mock-b' } })
  assert.equal(cb.status, 200)
  await waitFor(() => manager.clients.get('sess-bbb')?.lastFrame)
  assert.equal((await jfetch('/s/sess-aaa/api/status')).body.connected, true)
  await jfetch('/s/sess-aaa/api/disconnect', { method: 'POST', body: {} })
  assert.equal((await jfetch('/s/sess-aaa/api/status')).body.connected, false)
  assert.equal((await jfetch('/s/sess-bbb/api/status')).body.connected, true)
  // 显式指定优先于路径段：body.session / ?session= / x-rsp-session 都能覆盖
  const override = await jfetch('/s/sess-aaa/api/status?session=sess-bbb')
  assert.equal(override.body.connected, true)
  const hdr = await fetch(l.url + '/s/sess-aaa/api/status', { headers: { 'x-rsp-session': 'sess-bbb' } })
  assert.equal((await hdr.json()).connected, true)
  const bodyOverride = await jfetch('/s/sess-aaa/api/disconnect', { method: 'POST', body: { session: 'sess-bbb' } })
  assert.equal(bodyOverride.status, 200)
  assert.equal((await jfetch('/s/sess-bbb/api/status')).body.connected, false)
})

test('isSelfLoopTarget：loopback / 本机名算自控，远端地址与坏 URL 不算', () => {
  assert.equal(isSelfLoopTarget('http://127.0.0.1:8797'), true)
  assert.equal(isSelfLoopTarget('http://localhost:8765'), true)
  assert.equal(isSelfLoopTarget('http://[::1]:8765'), true)
  assert.equal(isSelfLoopTarget(`http://${os.hostname()}:8765`), true)
  assert.equal(isSelfLoopTarget('http://10.0.0.5:8765'), false)
  assert.equal(isSelfLoopTarget('not a url'), false)
})

test('isConnectRefused：只认「还没开始监听」，鉴权/协议错误不重试', () => {
  const refused = new TypeError('fetch failed'); refused.cause = { code: 'ECONNREFUSED' }
  assert.equal(isConnectRefused(refused), true)
  const direct = new Error('connect ECONNREFUSED 127.0.0.1:8797'); direct.code = 'ECONNREFUSED'
  assert.equal(isConnectRefused(direct), true)
  const bare = new TypeError('fetch failed')
  assert.equal(isConnectRefused(bare), true)   // undici 有时不带 cause
  const unauthorized = new Error('令牌缺失或错误（401）'); unauthorized.code = 'unauthorized'
  assert.equal(isConnectRefused(unauthorized), false)
  const protocol = new Error('被控端协议为 rsp/0'); protocol.code = 'protocol_mismatch'
  assert.equal(isConnectRefused(protocol), false)
  assert.equal(isConnectRefused(null), false)
})

test('自控建连：agent 稍后才监听 → 重试窗口内连上；一直连不上 → agent_starting（不是裸 fetch failed）', async () => {
  const mgr = new RspManager({ hostDir: null, selfLoopConnectWaitMs: 1500 })
  let attempts = 0
  const client = {
    connect: async () => {
      attempts++
      if (attempts <= 2) { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e }
      return { protocol: 'rsp/1', screen: { width: 1920, height: 1080, format: 'jpeg' } }
    },
  }
  const info = await mgr._connectClient(client, 'http://127.0.0.1:8797')
  assert.equal(attempts, 3)
  assert.equal(info.protocol, 'rsp/1')

  // 一直不监听：等待窗口用尽后给出可行动的 code，并把原始错误挂在 cause 上
  const dead = new RspManager({ hostDir: null, selfLoopConnectWaitMs: 150 })
  const always = { connect: async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e } }
  await assert.rejects(() => dead._connectClient(always, 'http://127.0.0.1:8797'), (e) => e.code === 'agent_starting' && e.cause?.cause?.code === 'ECONNREFUSED')

  // 远端目标不重试：第一次失败就把真实错误抛出去
  const remote = new RspManager({ hostDir: null, selfLoopConnectWaitMs: 5000 })
  let remoteAttempts = 0
  const refusedClient = { connect: async () => { remoteAttempts++; const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e } }
  await assert.rejects(() => remote._connectClient(refusedClient, 'http://10.0.0.5:8797'), /fetch failed/)
  assert.equal(remoteAttempts, 1)
})

test('未连接诊断：给出可行动的原因（agent 没监听 / 401 / 引擎没就绪 / 无目标）', async () => {
  // 没监听：探测会立刻吃到 ECONNREFUSED
  const refusedMgr = new RspManager({ hostDir: null })
  refusedMgr.bindings.set('__default__', { name: 'dead', baseUrl: 'http://127.0.0.1:9', token: 'x' })
  const d1 = await refusedMgr.diagnose()
  assert.equal(d1.code, 'agent_not_listening')
  assert.match(d1.message, /没有 agent 在监听/)
  assert.match(d1.hint, /agent/)
  // status 未连接时把诊断带出来（UI/工具都靠它显示「为什么」）
  const st = refusedMgr.status()
  assert.equal(st.connected, false)
  assert.equal(st.diagnosis.code, 'agent_not_listening')

  // 令牌被拒
  const unauthorizedMgr = new RspManager({ hostDir: null, fetchImpl: async () => ({ status: 401, ok: false }) })
  unauthorizedMgr.bindings.set('__default__', { name: 'x', baseUrl: 'http://127.0.0.1:9', token: 'y' })
  assert.equal((await unauthorizedMgr.diagnose()).code, 'unauthorized')

  // 在监听但引擎没就绪（ffmpeg / 桌面会话问题）
  const engineMgr = new RspManager({ hostDir: null, fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ engine: { ready: false } }) }) })
  engineMgr.bindings.set('__default__', { name: 'x', baseUrl: 'http://127.0.0.1:9', token: 'y' })
  assert.equal((await engineMgr.diagnose()).code, 'engine_unavailable')

  // 在监听、引擎就绪，但本会话屏幕通道没建
  const closedMgr = new RspManager({ hostDir: null, fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ engine: { ready: true } }) }) })
  closedMgr.bindings.set('__default__', { name: 'x', baseUrl: 'http://127.0.0.1:9', token: 'y' })
  assert.equal((await closedMgr.diagnose()).code, 'screen_closed')

  // 还没配目标
  const plain = new RspManager({ hostDir: null })
  assert.equal((await plain.diagnose()).code, 'no_target')
})

test('已连接时不给陈旧诊断：常驻复用不经过 connect()，旧「screen_closed」必须作废', () => {
  // 磁盘诊断探测挂起（不写缓存），避免后台 diagnose 与断言抢时序
  const mgr = new RspManager({ hostDir: null, fetchImpl: () => new Promise(() => {}) })
  mgr.bindings.set('__default__', { name: 'local', baseUrl: 'http://127.0.0.1:8797', token: 'x' })
  // 宿主刚重启、常驻还没连上时的瞬时诊断
  mgr._diag.set('__default__', { at: Date.now(), result: { code: 'screen_closed', message: 'm', hint: 'h' } })
  assert.equal(mgr.status().diagnosis.code, 'screen_closed')

  // 常驻连上后本会话通过 viaPersistent 复用，从不经过 connect() 的 _diag.delete(sid)
  const client = { closed: false, screenState: 'open', selfLoop: true, status: () => ({ screenState: 'open' }), lastFrame: null }
  mgr.clients.set(PERSISTENT_BUCKET, client)
  const st = mgr.status()
  assert.equal(st.connected, true)
  assert.equal(st.viaPersistent, true)
  assert.equal(st.diagnosis, null, 'connected 时不得回放旧诊断')
  assert.equal(mgr._diag.has('__default__'), false, '旧诊断条目应被清掉')
})

test('自控 401：本机 agent 换过令牌 → 自动读本机令牌重连并记住', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rsp-token-'))
  const file = path.join(dir, 'agent.json')
  writeFileSync(file, JSON.stringify({ token: 'fresh-token' }))
  const seen = []
  const mgr = new RspManager({
    hostDir: null,
    agentTokenFile: file,
    // 自愈前会先用新令牌探 /info：只有真的能通过鉴权才写回库
    fetchImpl: async (url) => ({ ok: String(url).includes('fresh-token'), status: 200, json: async () => ({}) }),
    clientFactory: (opts) => {
      seen.push(opts.token)
      return {
        closed: false, screenState: 'open', selfLoop: false,
        on() { return this },
        async connect() {
          if (opts.token !== 'fresh-token') { const e = new Error('令牌缺失或错误（401）'); e.code = 'unauthorized'; throw e }
          return { protocol: 'rsp/1', screen: { width: 1920, height: 1080, format: 'jpeg' }, features: {} }
        },
        async disconnect() {},
        status() { return {} },
      }
    },
  })
  await mgr.connect({ url: 'http://127.0.0.1:8797', token: 'stale-token' })
  assert.deepEqual(seen, ['stale-token', 'fresh-token'])
  assert.equal(mgr.bindings.get('__default__').token, 'fresh-token')
})

test('本机自控：JPEG 压到快照档；人眼查看器接入才升档，离开后回快照档', async (t) => {
  const { manager, mock, connect } = await setup(t)
  await connect()
  const st = manager.status()
  assert.equal(st.selfLoop, true)
  assert.equal(st.selfLoopTuned.applied, true)
  assert.equal(st.selfLoopTuned.jpegFps, 12)
  await waitFor(() => mock.events.some((e) => e.cmd === 'quality' && e.jpegFps === 12))
  const client = manager.client
  manager.noteLiveViewers(client, +1)
  assert.equal(manager.liveViewerCount(client), 1)
  await waitFor(() => mock.events.some((e) => e.cmd === 'quality' && e.jpegFps === 30))
  manager.noteLiveViewers(client, -1)
  assert.equal(manager.liveViewerCount(client), 0)
  await waitFor(() => mock.events.filter((e) => e.cmd === 'quality' && e.jpegFps === 12).length >= 2)
})

test('查看器页面：从 URL 认领会话 + postMessage 就地换桶', async (t) => {
  const { l } = await setup(t)
  const page = await fetch(l.url + '/s/sess-xyz/')
  assert.equal(page.status, 200)
  const html = await page.text()
  // 页面 JS 必须从自身地址认领 /s/<sid>/ 段（与 service-host 规则一致），并响应主区换会话消息
  assert.ok(html.includes(String.raw`/\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/`), '应含会话段正则')
  assert.match(html, /sidFromUrl/)
  assert.match(html, /capyclaw:workbench:session/)
  assert.match(html, /capyclaw:workbench:session-ack/)
})

/* 字符串断言抓不住「脚本一加载就抛错」这类 bug（曾出现 watchSid 初始化先于 SESSION_RE
   声明的 TDZ ReferenceError，整页脚本瘫痪）。这里真的把内联脚本跑起来验证初始化。 */
function runViewerInit({ pathname, search = '' }) {
  const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui')
  const html = readFileSync(path.join(uiDir, 'index.html'), 'utf8')
  const js = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const el = () => ({
    style: {}, className: '', textContent: '', innerHTML: '', value: '', open: false,
    options: [], src: '', onload: null, onerror: null,
    setAttribute() {}, removeAttribute() {}, getContext() { return null }, addEventListener() {},
  })
  const elements = {}
  const sandbox = {
    console, URLSearchParams, URL, AbortController, Uint8Array, DataView, performance,
    document: {
      getElementById: (id) => elements[id] || (elements[id] = el()),
      createElement: () => el(), fullscreenElement: null, exitFullscreen() {},
    },
    location: { pathname, search, origin: 'http://127.0.0.1' },
    fetch: async () => ({ ok: true, json: async () => ({ sessions: [] }), blob: async () => ({}) }),
    setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, clearInterval() {},
    requestAnimationFrame: () => 0,
  }
  sandbox.window = sandbox
  sandbox.window.addEventListener = () => {}
  sandbox.URL.createObjectURL = () => 'blob:x'
  sandbox.URL.revokeObjectURL = () => {}
  vm.createContext(sandbox)
  vm.runInContext(js + '\n;globalThis.__watchSid = watchSid;', sandbox, { filename: 'rsp-ui.js' })
  return sandbox.__watchSid
}

test('查看器脚本可真实初始化：URL 认领 / 独立打开 / query 兜底（防 TDZ 回归）', () => {
  assert.equal(runViewerInit({ pathname: '/capyclaw/rsp/s/sess-abc/' }), 'sess-abc')
  assert.equal(runViewerInit({ pathname: '/capyclaw/rsp/' }), null)
  assert.equal(runViewerInit({ pathname: '/capyclaw/rsp/', search: '?session=sess-q' }), 'sess-q')
  assert.equal(runViewerInit({ pathname: '/capyclaw/rsp/s/sess-abc/', search: '?session=other' }), 'sess-abc')
})