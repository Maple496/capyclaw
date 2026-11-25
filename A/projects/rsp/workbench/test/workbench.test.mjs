/**
 * rsp-workbench 集成测试：工具面（rsp_*）+ HTTP/MCP 能力面 + 查看器代理 + 描述符发布。
 * 对 mock 被控端跑完整链路：connect → screen → 坐标换算操控 → batch → 断连。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { validateCapabilityDescriptor } from '@capyclaw/suite-kit/capability'
import { createRspWorkbench } from '../lib/workbench.mjs'
import { RspManager } from '../lib/manager.mjs'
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

test('HTTP 基面：config/status/surface/静态查看器', async (t) => {
  const { jfetch, l } = await setup(t)
  const cfg = await jfetch('/api/config')
  assert.equal(cfg.status, 200)
  assert.equal(cfg.body.mountPath, '/capyclaw/rsp')
  assert.equal(cfg.body.protocol, 'rsp/1')
  const st = await jfetch('/api/status')
  assert.equal(st.body.ok, true)
  assert.equal(st.body.configured, false)
  const surf = await jfetch('/api/surface')
  assert.equal(surf.body.suite, 'rsp')
  assert.equal(surf.body.embeddable, true)
  assert.equal(surf.body.embedPath, '/capyclaw/rsp')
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