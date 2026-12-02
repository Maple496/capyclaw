/**
 * 渲染面可见性（表面生命周期标准 §2/§5）RSP UI 线回归：
 *   hidden/detached → 状态轮询(1.5s)/帧龄(250ms) 全停 + UI 侧屏幕流 abort
 *   （MJPEG img.src 摘除 → 服务端代理 cleanup → 上游 /screen 订阅取消；
 *    H.264 fetch abort + decoder.close）；foreground/background → 重建；
 *   快速切换不叠重复定时器（句柄 null-guard）；消息校验同源/类型/状态，ack 形状与 abi 一致。
 *
 * 关键正确性（标准 P1）：UI 隐藏只停 UI 侧代理流；服务端常驻 screen.ws/control.ws
 * 是 AI 无头观察/操控通道，绝不因隐藏而关 —— 下方 client 级集成测试对 mock 被控端
 * 直接证明：abort 掉 UI 的 MJPEG 上游后，常驻 screen.ws 仍喂帧、control.ws 仍可注入。
 *
 * ui/index.html 是无构建单文件（workbench.mjs app.static 原样拷贝），抽出内联 <script>
 * 用 node:vm 跑：假定时器 Map 可数可清、fetch stub 供状态、假 VideoDecoder 记实例与关闭。
 * 协议常量与 foundation/abi/visibility.mjs 做静态 parity（内联订阅器的真源守护）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import {
  VISIBILITY_MESSAGE, VISIBILITY_ACK_MESSAGE, VISIBILITY_STATES,
} from '../../../../../layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs'
import { RspClient } from '../lib/client.mjs'
import { createMockRspServer } from './mock-server.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_SRC = path.join(HERE, '..', 'ui', 'index.html')
const html = fs.readFileSync(UI_SRC, 'utf8')
const src = html.match(/<script>([\s\S]*?)<\/script>/)[1]
const ORIGIN = 'http://127.0.0.1'

const flush = () => new Promise((r) => setTimeout(r, 20))

function makeEl() {
  return {
    addEventListener() {}, removeEventListener() {},
    style: {}, hidden: false, dataset: {},
    value: '', textContent: '', innerHTML: '', className: '', open: false,
    options: [], src: null, width: 0, height: 0,
    setAttribute() {}, getAttribute() { return this.src },
    removeAttribute(name) { if (name === 'src') this.src = null },
    getContext() { return { drawImage() {} } },
    onload: null, onerror: null, onclick: null, onchange: null,
  }
}

/* vm 里的 URL 要带 createObjectURL/revokeObjectURL（快照层用）。 */
class FakeURL extends URL {
  static createObjectURL() { return 'blob:fake' }
  static revokeObjectURL() {}
}

/* H.264 头 + 一个 IDR：SPS(7)/PPS(8)/IDR(5)， Annex-B 起始码。 */
const H264_HEAD = new Uint8Array([
  0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f,
  0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
  0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00,
  // 尾部再跟一个起始码 + delta NAL：UI 的 NAL 解析「看到下一个起始码才算完整」，
  // 缺了它 IDR 会一直留在 buf 不送解，configure 永不触发。
  0, 0, 0, 1, 0x41, 0x9a, 0x00,
])

function bootUi({ withVideoDecoder = true, h264 = false, connected = true, selfLoop = false, diagnosis = null } = {}) {
  const winListeners = {}
  const timers = new Map()
  let nextTimerId = 1
  const fetchCalls = []
  const acks = []
  const mjpegOpens = []
  const decoders = []
  const els = {}
  els.screen = makeEl()
  Object.defineProperty(els.screen, 'src', {
    get() { return this._src ?? null },
    set(v) { this._src = v; if (v) mjpegOpens.push(String(v)) },
  })
  class FakeVideoDecoder {
    constructor(cb) { this.cb = cb; this.closed = false; this.configured = false; this.decoded = 0; decoders.push(this) }
    configure() { this.configured = true }
    decode() { this.decoded++ }
    close() { this.closed = true }
  }
  const status = {
    ok: true, connected,
    diagnosis,
    selfLoop,
    target: connected ? { name: 'mock', baseUrl: 'http://127.0.0.1:1', token: '****' } : null,
    remembered: { targets: [], sessions: {} },
    client: {
      screenState: connected ? 'open' : 'idle', h264, h264State: h264 ? 'open' : 'idle',
      h264Capable: h264,
      controlState: connected ? 'open' : 'idle', controlMode: 'ws',
      logical: { width: 1920, height: 1080 },
      lastFrame: connected ? { width: 960, height: 540, at: Date.now() } : null,
      frameCount: connected ? 1 : 0,
      engine: { ready: true, axTrusted: true, screenCapture: true },
    },
  }
  const sandbox = {
    document: {
      getElementById: (id) => (els[id] = els[id] || makeEl()),
      fullscreenElement: null,
      body: {
        _classes: new Set(),
        classList: {
          add(c) { sandbox.document.body._classes.add(c) },
          remove(c) { sandbox.document.body._classes.delete(c) },
          contains(c) { return sandbox.document.body._classes.has(c) },
          toggle(c, on) { if (on) sandbox.document.body._classes.add(c); else sandbox.document.body._classes.delete(c) },
        },
      },
    },
    location: { origin: ORIGIN, pathname: '/capyclaw/rsp/', search: '' },
    setInterval(fn, ms) { const id = nextTimerId++; timers.set(id, { fn, ms, kind: 'interval' }); return id },
    clearInterval(id) { timers.delete(id) },
    setTimeout(fn, ms) { const id = nextTimerId++; timers.set(id, { fn, ms, kind: 'timeout' }); return id },
    clearTimeout(id) { timers.delete(id) },
    fetch(url) {
      const u = String(url)
      fetchCalls.push(u)
      if (u.startsWith('api/status')) return Promise.resolve({ ok: true, json: async () => status })
      if (u.startsWith('api/sessions')) return Promise.resolve({ ok: true, json: async () => ({ sessions: [] }) })
      if (u.startsWith('api/frame')) return Promise.resolve({ ok: true, blob: async () => ({}) })
      if (u.startsWith('api/screen.h264')) {
        let first = true
        return Promise.resolve({
          ok: true,
          body: {
            getReader() {
              return {
                read() {
                  if (first) { first = false; return Promise.resolve({ done: false, value: H264_HEAD }) }
                  return new Promise(() => {}) // 直播流挂起等下一块；abort 由 stopH264 直接收口
                },
              }
            },
          },
        })
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) })
    },
    URL: FakeURL,
    URLSearchParams,
    AbortController,
    EncodedVideoChunk: class { constructor(opts) { Object.assign(this, opts) } },
    performance: { now: () => Date.now() },
    console,
    addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn) },
    removeEventListener(ev, fn) {
      const arr = winListeners[ev] || []
      const i = arr.indexOf(fn)
      if (i >= 0) arr.splice(i, 1)
    },
  }
  sandbox.window = sandbox
  if (withVideoDecoder) sandbox.VideoDecoder = FakeVideoDecoder
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox)

  function sendVisibility(state, { origin = ORIGIN, sid = 's1', type = VISIBILITY_MESSAGE } = {}) {
    const ev = {
      origin,
      data: { type, state, sid },
      source: { postMessage: (msg, targetOrigin) => { acks.push({ msg, targetOrigin }) } },
    }
    for (const fn of [...(winListeners.message || [])]) fn(ev)
  }
  function sendSession(sid) {
    const ev = {
      origin: ORIGIN,
      data: { type: 'capyclaw:workbench:session', sid },
      source: { postMessage: (msg, targetOrigin) => { acks.push({ msg, targetOrigin }) } },
    }
    for (const fn of [...(winListeners.message || [])]) fn(ev)
  }
  const intervals = () => [...timers.values()].filter((t) => t.kind === 'interval')
  const visAcks = () => acks.filter((a) => a.msg.type === VISIBILITY_ACK_MESSAGE)
  return { timers, intervals, fetchCalls, acks, visAcks, mjpegOpens, decoders, els, winListeners, sendVisibility, sendSession, document: sandbox.document }
}

/* ---- 启动与挂起/恢复 ---- */

test('启动：状态轮询 1.5s + 帧龄 250ms，MJPEG 屏幕流打开', async () => {
  const ui = bootUi()
  await flush()
  const iv = ui.intervals()
  assert.equal(iv.length, 2)
  assert.deepEqual(iv.map((t) => t.ms).sort((a, b) => a - b), [250, 1500])
  assert.equal(ui.mjpegOpens.length, 1)
  assert.ok(ui.mjpegOpens[0].startsWith('api/screen.mjpg'))
  assert.ok(ui.els.screen.src, 'MJPEG img 应持有 src（实时层在拉流）')
})

test('hidden：渲染循环全停、MJPEG abort、H.264 不动控制面，ack 形状与 abi 一致', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('hidden')
  assert.equal(ui.timers.size, 0, 'hidden 后不得残留任何渲染面定时器')
  assert.equal(ui.els.screen.src, null, 'MJPEG img.src 必须摘除（abort 上游 /screen 订阅）')
  assert.equal(ui.visAcks().length, 1)
  /* ack 对象产自 vm realm（原型不同），逐字段比对而非 deepStrictEqual。 */
  assert.equal(ui.acks[0].msg.type, VISIBILITY_ACK_MESSAGE)
  assert.equal(ui.acks[0].msg.state, 'hidden')
  assert.equal(ui.acks[0].msg.sid, 's1')
  assert.equal(ui.acks[0].targetOrigin, ORIGIN)
  /* 控制面/权威面不受表面隐藏影响（标准 P1/P2）：不得触发任何连接/断开/操控请求。 */
  assert.ok(!ui.fetchCalls.some((u) => /api\/(connect|disconnect|control|inject)/.test(u)),
    'hidden 只停屏幕流，不得触碰控制/连接路由')
})

test('foreground：循环与屏幕流重建（恰好 2 个定时器 + 新 MJPEG），并立即补一次状态', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('hidden')
  const statusBefore = ui.fetchCalls.filter((u) => u.startsWith('api/status')).length
  ui.sendVisibility('foreground')
  await flush()
  const iv = ui.intervals()
  assert.equal(iv.length, 2, '恢复后不得叠出重复定时器')
  assert.deepEqual(iv.map((t) => t.ms).sort((a, b) => a - b), [250, 1500])
  assert.equal(ui.mjpegOpens.length, 2, '应重开一条新 MJPEG 流')
  assert.ok(ui.els.screen.src)
  assert.ok(ui.fetchCalls.filter((u) => u.startsWith('api/status')).length > statusBefore,
    '回前台应立即 refresh（隐藏期可能已换会话/断连）')
})

test('detached 与 hidden 同效；快速切换不叠定时器；同态幂等但 ack 照回', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('detached')
  assert.equal(ui.timers.size, 0)
  assert.equal(ui.els.screen.src, null)
  /* 同步连发：hidden→foreground→hidden→foreground，句柄 guard 必须幂等。 */
  ui.sendVisibility('hidden')
  ui.sendVisibility('foreground')
  ui.sendVisibility('hidden')
  ui.sendVisibility('foreground')
  await flush()
  assert.equal(ui.intervals().length, 2, '快速切换后仍恰好 2 个循环')
  assert.equal(ui.mjpegOpens.length, 2, 'boot 1 条 + 快速切换的两次恢复经 streaming 去重合并为 1 条，不多开')
  /* 同态重复消息不重启/重停，但 ack 照回（宿主可重发）。 */
  ui.sendVisibility('foreground')
  await flush()
  assert.equal(ui.intervals().length, 2)
  assert.equal(ui.mjpegOpens.length, 2)
  ui.sendVisibility('hidden')
  ui.sendVisibility('hidden')
  assert.equal(ui.timers.size, 0)
  /* detached+hidden+fg+hidden+fg+fg+hidden+hidden = 8 条消息，每条都回 ack。 */
  assert.equal(ui.visAcks().length, 8)
})

test('background 仍可见：渲染面保持运转，只回 ack', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('background')
  assert.equal(ui.intervals().length, 2)
  assert.ok(ui.els.screen.src, 'background 只是失焦，屏幕流保持')
  assert.equal(ui.visAcks().length, 1)
  assert.equal(ui.acks[0].msg.state, 'background')
})

test('消息校验：跨源 / 错类型 / 非法状态一律丢弃且不回 ack', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('hidden', { origin: 'http://evil.example' })
  ui.sendVisibility('hidden', { type: 'capyclaw:workbench:bogus' })
  ui.sendVisibility('bogus')
  assert.equal(ui.visAcks().length, 0)
  assert.equal(ui.intervals().length, 2, '非法消息不得影响渲染面')
  assert.ok(ui.els.screen.src)
})

test('hidden 期间换会话：不得拉起屏幕流；回前台后按新会话重开', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('hidden')
  const opensBefore = ui.mjpegOpens.length
  ui.sendSession('s2')
  await flush()
  assert.equal(ui.timers.size, 0, '换会话触发的 refresh 不得重建渲染循环')
  assert.equal(ui.mjpegOpens.length, opensBefore, '隐藏期 renderStatus 的开流必须被 guard 挡住')
  assert.equal(ui.els.screen.src, null)
  ui.sendVisibility('foreground')
  await flush()
  assert.equal(ui.mjpegOpens.length, opensBefore + 1)
  assert.ok(ui.mjpegOpens.at(-1).includes('session=s2'), '恢复后应按新观看会话拉流')
})

test('真实卸载（pagehide 非 persisted）：清循环/屏幕流并摘 visibility 监听；bfcache 保持原样', async () => {
  const ui = bootUi()
  await flush()
  const messageListenersBefore = (ui.winListeners.message || []).length
  for (const fn of [...(ui.winListeners.pagehide || [])]) fn({ persisted: true })
  assert.equal(ui.intervals().length, 2, 'bfcache 冻结不清理')
  assert.equal((ui.winListeners.message || []).length, messageListenersBefore)
  for (const fn of [...(ui.winListeners.pagehide || [])]) fn({ persisted: false })
  assert.equal(ui.timers.size, 0)
  assert.equal(ui.els.screen.src, null)
  assert.equal((ui.winListeners.message || []).length, messageListenersBefore - 1, '卸载应摘掉 visibility 订阅')
})

/* ---- H.264 实时层 ---- */

test('H.264 在播：hidden 关 decoder/abort fetch 且兜底不得回拉 MJPEG；foreground 重建', async () => {
  const ui = bootUi({ h264: true })
  await flush()
  assert.equal(ui.decoders.length, 1, '应建一个 VideoDecoder')
  assert.ok(ui.decoders[0].configured, 'SPS/PPS 到齐后应 configure')
  assert.ok(ui.decoders[0].decoded > 0, 'IDR 应送解')
  ui.sendVisibility('hidden')
  assert.equal(ui.decoders[0].closed, true, 'hidden 必须 close decoder')
  assert.equal(ui.timers.size, 0)
  assert.equal(ui.els.screen.src, null, 'stopH264 的 MJPEG 兜底在隐藏期必须被 guard 挡住')
  ui.sendVisibility('foreground')
  await flush()
  assert.equal(ui.decoders.length, 2, '恢复应重建 decoder（h264 尽力）')
  assert.equal(ui.decoders[1].closed, false)
  assert.equal(ui.intervals().length, 2)
})

test('无 WebCodecs：回退 JPEG，hidden 一样全停', async () => {
  const ui = bootUi({ withVideoDecoder: false, h264: true })
  await flush()
  assert.equal(ui.decoders.length, 0)
  assert.equal(ui.mjpegOpens.length, 1, '无 VideoDecoder 应回退 MJPEG')
  ui.sendVisibility('hidden')
  assert.equal(ui.timers.size, 0)
  assert.equal(ui.els.screen.src, null)
  ui.sendVisibility('foreground')
  await flush()
  assert.equal(ui.mjpegOpens.length, 2)
  assert.equal(ui.intervals().length, 2)
})

test('本机自控：默认不建任何画面管线（无 MJPEG/H.264），主区收成状态条，点「开启实时画面」才建，可再关掉', async () => {
  const ui = bootUi({ h264: true, selfLoop: true })
  await flush()
  assert.equal(ui.mjpegOpens.length, 0, '自控默认不拉 MJPEG')
  assert.equal(ui.decoders.length, 0, '自控默认不建 decoder（被控端也不必起 H.264 编码）')
  assert.ok(ui.els.liveToggle.textContent === '开启实时画面')
  // 自控默认形态：主区收成状态条（body.self-min 由 CSS 隐藏空舞台），不铺黑舞台。
  assert.equal(ui.els.selfbarText.textContent, '本机自控 · http://127.0.0.1:1 · 实时画面已关闭（你自己正看着这台机器）。')
  assert.equal(ui.document.body.classList.contains('self-min'), true, '自控默认收起主区舞台')
  ui.els.liveToggle.onclick()
  await flush()
  assert.ok(ui.decoders.length === 1 || ui.mjpegOpens.length >= 1, '开口后才起人眼管线')
  assert.equal(ui.document.body.classList.contains('self-min'), false, '开口后主区恢复舞台')
  ui.els.liveToggle.onclick()
  await flush()
  assert.ok(ui.decoders[0]?.closed, '关掉后 decoder 应 close')
  assert.equal(ui.els.liveToggle.textContent, '开启实时画面')
  assert.equal(ui.document.body.classList.contains('self-min'), true, '关掉后回到状态条形态')
})

/* ---- 协议常量 parity（内联订阅器真源守护） ---- */

test('静态 parity：内联常量与 foundation/abi/visibility.mjs 一致', () => {
  assert.ok(src.includes(`'${VISIBILITY_MESSAGE}'`), 'VISIBILITY_MESSAGE 必须与 abi 一致')
  assert.ok(src.includes(`'${VISIBILITY_ACK_MESSAGE}'`), 'VISIBILITY_ACK_MESSAGE 必须与 abi 一致')
  for (const state of VISIBILITY_STATES) {
    assert.ok(src.includes(`'${state}'`), `状态 ${state} 必须在内联白名单里`)
  }
  assert.ok(src.includes('capyclaw-foundation/abi/visibility.mjs'), '应注释常量真源位置')
  assert.ok(src.includes('event.origin !== location.origin'), '必须校验同源')
})

/* ---- AI 无头采集/操控独立性（标准 P1，client 级对 mock 被控端集成） ----
   UI 的屏幕通道是服务端代理（/api/screen.mjpg → client.openMjpeg() 上游 GET /screen；
   /api/screen.h264 → 扇出常驻 h264Ws）。AI 工具走的是常驻 screen.ws（lastFrame/waitFrame）
   与 control.ws（sendEvent）。本测试模拟「表面 hidden → UI abort 屏幕流」，证明常驻通道不受影响。 */

async function waitFor(fn, timeout = 4000, step = 20) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, step))
  }
  throw new Error('waitFor 超时')
}

test('UI 屏幕流 abort 后：常驻 screen.ws 仍喂帧、control.ws 仍可注入（AI 无头不受表面隐藏影响）', async (t) => {
  const mock = await createMockRspServer()
  const client = new RspClient({ baseUrl: mock.url, token: mock.token })
  t.after(async () => { try { await client.disconnect() } catch { /* ignore */ } await mock.close() })
  await client.connect()
  await waitFor(() => client.lastFrame)

  /* UI 观看时服务端代理开的上游 MJPEG（= 被控端的一个额外 viewer）。 */
  const upstream = await client.openMjpeg()
  const reader = upstream.res.body.getReader()
  const first = await reader.read()
  assert.equal(first.done, false, 'MJPEG 上游应在出帧')

  /* 表面 hidden：UI abort img → 代理 req/res close → upstream.abort()。 */
  upstream.abort()
  await waitFor(async () => {
    try { const r = await reader.read(); return r.done === true } catch { return true }
  }, 2000)

  /* 常驻 screen.ws（AI 观察通道）不关：状态仍 open，帧继续来。 */
  assert.equal(client.screenState, 'open', 'UI 隐藏不得关闭常驻 screen.ws')
  const before = client.frameCount
  await waitFor(() => client.frameCount > before, 3000)
  const since = Date.now()
  const f = await client.waitFrame(since, 2000)
  assert.ok(f && f.at >= since, 'rsp_screen 的 waitFrame 路径在 UI 隐藏后仍拿到新帧')

  /* 控制通道（AI 点击/打字/快捷键）不关：仍可注入并收 ack。 */
  assert.equal(client.controlState, 'open', 'UI 隐藏不得关闭 control.ws')
  const r = await client.sendEvent({ cmd: 'mouse', action: 'click', x: 100, y: 200 })
  assert.equal(r.ok, true)
  assert.equal(r.via, 'ws')
  assert.ok(mock.events.some((e) => e.cmd === 'mouse' && e.action === 'click' && e.x === 100 && e.y === 200))
  const k = await client.sendEvent({ cmd: 'key', action: 'down', code: 'KeyA' })
  assert.equal(k.ok, true)
  await client.sendEvent({ cmd: 'key', action: 'up', code: 'KeyA' })
})

test('未连接时面板说清原因：诊断写进占位层与状态药丸', async () => {
  const ui = bootUi({
    connected: false,
    diagnosis: { code: 'agent_not_listening', message: '127.0.0.1:8797 上没有 agent 在监听', hint: '确认被控端 agent 已挂载并重启宿主。' },
  })
  await flush()
  assert.match(ui.els.placeholder.innerHTML, /被控端 agent 没在监听/)
  assert.match(ui.els.placeholder.innerHTML, /重启宿主/)
  assert.equal(ui.els.pillText.textContent, '未连接 · 被控端 agent 没在监听')
  assert.equal(ui.mjpegOpens.length, 0, '未连接不得开任何画面管线')
})
