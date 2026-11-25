/**
 * RSP/1 控制端客户端（Remote Screen Protocol，第 1 版）。
 *
 * 严格实现 RSP/1 规范的控制端侧：
 *  - 画面通道：/screen.ws（TEXT hello + BINARY JPEG 帧），常驻 + 退避 1s→5s 重连；
 *    另提供 /screen MJPEG 上游打开方法供查看器代理。
 *  - 操控通道：/control.ws（seq/ack，顺序注入）优先，POST /control 降级。
 *  - 鉴权：?token= 查询参数；401 / 关闭码 4001 → auth-error。
 *  - 坐标：上线一律逻辑点（hello width/height）；帧像素→逻辑点换算在工具层做。
 *
 * 无 cordis 依赖，纯 Node（fetch + ws），可单测。
 */
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'

export const PROTOCOL = 'rsp/1'
export const MAX_TEXT_UNITS = 4096      // §5.3 text 上限（UTF-16 码元）
export const MAX_EVENT_BYTES = 64 * 1024 // §5.4 单事件上限
const ACK_TIMEOUT_MS = 5000
const MOVE_MIN_GAP_MS = 16              // §5.1 合并 move ≤ 60/s
const RECONNECT_MIN_MS = 1000           // §8 退避 1s→5s
const RECONNECT_MAX_MS = 5000
const KEY_CODES = new Set([
  ...Array.from({ length: 26 }, (_, i) => 'Key' + String.fromCharCode(65 + i)),
  ...Array.from({ length: 10 }, (_, i) => 'Digit' + i),
  'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backquote',
  'Enter', 'Tab', 'Space', 'Backspace', 'Escape', 'CapsLock', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
  ...Array.from({ length: 20 }, (_, i) => 'F' + (i + 1)), ...Array.from({ length: 10 }, (_, i) => 'Numpad' + i),
  'NumpadDivide', 'NumpadMultiply', 'NumpadSubtract', 'NumpadAdd', 'NumpadEnter', 'NumpadDecimal',
])

// S4: 自动降档阶梯（低→高）。运行时调参只动 h264 通道三参；被控端按 features.quality 门控。
export const QUALITY_LADDER = [
  { bitrateKbps: 500, h264Fps: 15, h264MaxWidth: 960 },    // low
  { bitrateKbps: 1000, h264Fps: 30, h264MaxWidth: 1280 },  // smooth
  { bitrateKbps: 2000, h264Fps: 30, h264MaxWidth: 1920 },  // balanced
  { bitrateKbps: 4000, h264Fps: 60, h264MaxWidth: 1920 },  // hd
  { bitrateKbps: 8000, h264Fps: 60, h264MaxWidth: 3840 },  // uhd
]

/** 从 JPEG 字节解析像素尺寸（扫 SOF 段），无需图像库。返回 {width,height} 或 null。 */
export function jpegSize(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
  let i = 2
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue }
    // 跳过填充 FF
    while (i < buf.length && buf[i] === 0xff) i++
    const marker = buf[i++]
    if (marker === 0xd9 || marker === 0xda) break // EOI / SOS：尺寸必在 SOS 之前
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) continue //  stuffed / RST
    if (i + 2 > buf.length) break
    const len = buf.readUInt16BE(i)
    // SOF0..SOF15（除 C4/DHT、C8/JPG、CC/DAC）携带尺寸
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (i + 7 > buf.length) break
      const height = buf.readUInt16BE(i + 3)
      const width = buf.readUInt16BE(i + 5)
      return { width, height }
    }
    i += len
  }
  return null
}

/** 把长文本按 UTF-16 码元 ≤4096 分片（不切断代理对）。 */
export function splitText(text, limit = MAX_TEXT_UNITS) {
  const out = []
  let s = String(text)
  while (s.length > limit) {
    let cut = limit
    // 避免在高位代理处切断
    const code = s.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1
    out.push(s.slice(0, cut))
    s = s.slice(cut)
  }
  if (s.length) out.push(s)
  return out
}

function maskToken(token) {
  if (!token) return null
  const s = String(token)
  if (s.length <= 8) return '****'
  return s.slice(0, 4) + '…' + s.slice(-4)
}

function normalizeBase({ url, host, port }) {
  if (url) {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw badArg('url 必须是 http/https')
    return (u.origin + u.pathname).replace(/\/+$/, '')
  }
  if (!host) throw badArg('需要 url 或 host')
  const p = port ?? 8765
  const h = String(host).replace(/^https?:\/\//, '').replace(/\/+$/, '')
  return `http://${h.includes(':') ? `[${h}]` : h}:${p}`
}

function badArg(message) { const e = new Error(message); e.code = 'bad_event'; return e }

export class RspClient extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.baseUrl  http://host:port
   * @param {string} o.token    bearer 令牌
   * @param {Function} [o.fetchImpl]
   * @param {Function} [o.WebSocketImpl]
   * @param {Function} [o.logger]
   */
  constructor({ baseUrl, token, fetchImpl, WebSocketImpl, logger } = {}) {
    super()
    if (!baseUrl) throw badArg('baseUrl 必填')
    if (!token) throw badArg('token 必填')
    this.baseUrl = String(baseUrl).replace(/\/+$/, '')
    this.token = String(token)
    this.fetch = fetchImpl || globalThis.fetch
    this.WS = WebSocketImpl || WebSocket
    this.log = logger || (() => {})
    this.closed = false
    this.info = null
    this.hello = null
    this.lastFrame = null            // {width,height,bytes,at}
    this.frameCount = 0
    this.screenWs = null
    this.controlWs = null
    this.screenState = 'idle'        // idle|connecting|open|reconnecting|closed|auth-error
    this.controlState = 'idle'
    this.controlMode = 'ws'          // ws|post
    this._seq = 0
    this._pending = new Map()        // seq -> {seq,resolve,reject,timer}（流水线多事件在途）
    this._pressedKeys = new Set()
    this._pressedButtons = new Set()
    this._lastMoveAt = 0
    // S4: 操控 ack 往返时延（EMA α=0.2），供 status() 与自动降档用。
    this._rttEma = 0
    this._rttLast = 0
    this._rttSamples = 0
    this._aq = null                    // 自动降档状态（enableAutoQuality 开启）
    this._screenRetry = 0
    this._screenTimer = null
    this._h264Retry = 0
    this._h264Timer = null
    this._h264EverOpen = false
    this._authFailed = false
    this.lastError = null
    // 实时 H.264 增量通道（RSP/1 §7.3/§7.6，可选；被控端不提供时自动回退 JPEG）
    this.h264Ws = null
    this.h264State = 'idle'          // idle|connecting|open|closed|unsupported
    this.h264Hello = null
    this.h264Head = []               // 最近 SPS/PPS/IDR，供新观众立即起播
    this.h264Bytes = 0               // h264 通道累计接收字节（诊断用）
    this.h264Nals = 0                // h264 通道累计 NAL 数（诊断用）
  }

  get wsBase() { return this.baseUrl.replace(/^http/, 'ws') }
  _url(path) { return `${this.baseUrl}${path}?token=${encodeURIComponent(this.token)}` }
  _wsUrl(path) { return `${this.wsBase}${path}?token=${encodeURIComponent(this.token)}` }

  /** 连接：拉 /info 校验协议，开 screen.ws（常驻）与 control.ws。返回 info。 */
  async connect() {
    if (this.closed) throw badArg('client 已关闭')
    this._authFailed = false
    const info = await this.fetchInfo()
    this.info = info
    if (info.protocol !== PROTOCOL) {
      const e = new Error(`被控端协议为 ${info.protocol}，本控制端仅支持 ${PROTOCOL}`)
      e.code = 'protocol_mismatch'; throw e
    }
    const fmt = info.screen?.format
    if (fmt && fmt !== 'jpeg') {
      const e = new Error(`不支持的画面格式 ${fmt}（v1 仅 jpeg）`); e.code = 'unsupported_format'; throw e
    }
    this._openScreen()
    this._openH264() // 尽力建立实时通道；失败/不支持则回退 JPEG，不致命
    await this._openControl().catch((err) => {
      // 操控 WS 建不起来不致命：降级 POST（sendEvent 时再试）
      this.log('control.ws 建立失败，降级 POST：' + err.message)
      this.controlMode = 'post'
      this.controlState = 'post'
    })
    return info
  }

  /** 实时 H.264 增量通道：WS /screen.h264.ws。被控端未实现时握手 404/失败→unsupported，回退 JPEG。 */
  _openH264() {
    if (this.closed || this._authFailed) return
    this.h264State = 'connecting'
    let ws
    try { ws = new this.WS(this._wsUrl('/screen.h264.ws')) } catch { this.h264State = 'unsupported'; return }
    ws.binaryType = 'nodebuffer'
    this.h264Ws = ws
    ws.on('open', () => { this.h264State = 'open'; this._h264Retry = 0; this._h264EverOpen = true; this.emit('h264-state', this.h264State) })
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        try {
          const msg = JSON.parse(data.toString())
          if (msg.kind === 'hello' && msg.format === 'h264') { this.h264Hello = msg; this.emit('h264-hello', msg) }
        } catch { /* ignore */ }
        return
      }
      const t = h264NalType(data)
      this.h264Bytes += data.length
      this.h264Nals++
      if (t === 7 || t === 8 || t === 5) {
        // 累积 SPS/PPS/IDR 各一，按 SPS,PPS,IDR 规范顺序，供新观众立即起播
        const rank = { 7: 0, 8: 1, 5: 2 }
        this.h264Head = [...this.h264Head.filter((b) => h264NalType(b) !== t), data]
          .sort((a, b) => rank[h264NalType(a)] - rank[h264NalType(b)])
      }
      this.emit('h264', data)
    })
    ws.on('close', (code) => {
      this.h264Ws = null
      if (this.closed) { this.h264State = 'closed'; this.emit('h264-state', this.h264State); return }
      if (code === 4001) { this._authFailed = true; this.h264State = 'closed'; this.emit('h264-state', this.h264State); return }
      // item5: a channel that once streamed must reconnect after a drop (the agent
      // terminates viewers on backpressure); a never-opened channel stays unsupported.
      if (this._h264EverOpen) {
        this.h264State = 'reconnecting'
        this.emit('h264-state', this.h264State)
        this._scheduleH264Reconnect()
      } else {
        this.h264State = 'unsupported'
        this.emit('h264-state', this.h264State)
      }
    })
    ws.on('error', () => { /* close 会跟进 */ })
  }

  _scheduleH264Reconnect() {
    if (this.closed || this._authFailed) return
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * Math.pow(2, this._h264Retry))
    this._h264Retry++
    this._h264Timer = setTimeout(() => { this._h264Timer = null; this._openH264() }, delay)
  }

  async fetchInfo() {
    const res = await this.fetch(this._url('/info'), { headers: { accept: 'application/json' } })
    if (res.status === 401) { const e = new Error('令牌缺失或错误（401）'); e.code = 'unauthorized'; throw e }
    if (!res.ok) { const e = new Error(`/info 返回 ${res.status}`); e.code = 'engine_unavailable'; throw e }
    return res.json()
  }

  // ---- 画面通道 ----
  _openScreen() {
    if (this.closed || this._authFailed) return
    this.screenState = 'connecting'
    const ws = new this.WS(this._wsUrl('/screen.ws'))
    ws.binaryType = 'nodebuffer'
    this.screenWs = ws
    ws.on('open', () => { this.screenState = 'open'; this._screenRetry = 0; this.emit('screen-state', this.screenState) })
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        try {
          const msg = JSON.parse(data.toString())
          if (msg.kind === 'hello') {
            this.hello = { width: msg.width, height: msg.height, fps: msg.fps, format: msg.format, protocol: msg.protocol }
            if (msg.format && msg.format !== 'jpeg') {
              this.lastError = { code: 'unsupported_format', message: `hello.format=${msg.format}` }
              this.emit('error', this.lastError)
            }
            this.emit('hello', this.hello)
          }
          // 未知 kind 忽略（§7）
        } catch (e) { this.log('screen TEXT 解析失败：' + e.message) }
        return
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      const size = jpegSize(buf) || { width: this.hello?.width ?? 0, height: this.hello?.height ?? 0 }
      this.lastFrame = { width: size.width, height: size.height, bytes: buf, at: Date.now() }
      this.frameCount++
      this.emit('frame', this.lastFrame)
    })
    ws.on('close', (code) => {
      this.screenWs = null
      if (this.closed) { this.screenState = 'closed'; this.emit('screen-state', this.screenState); return }
      if (code === 4001) { this._authFailed = true; this.screenState = 'auth-error'; this.emit('auth-error', { channel: 'screen' }); this.emit('screen-state', this.screenState); return }
      this.screenState = 'reconnecting'
      this.emit('screen-state', this.screenState)
      this._scheduleScreenReconnect()
    })
    ws.on('error', (err) => { this.log('screen.ws error: ' + err.message); this.lastError = { code: 'ws_error', message: err.message } })
    // ws 自动回 Pong（§4.1.6）
  }

  _scheduleScreenReconnect() {
    if (this.closed || this._authFailed) return
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * Math.pow(2, this._screenRetry))
    this._screenRetry++
    this._screenTimer = setTimeout(() => { this._screenTimer = null; this._openScreen() }, delay)
  }

  /** 打开上游 MJPEG 流（供查看器代理）。返回 {res, abort}；调用方负责 pipe 与清理。 */
  async openMjpeg() {
    const ac = new AbortController()
    const res = await this.fetch(this._url('/screen'), { signal: ac.signal, headers: { accept: 'multipart/x-mixed-replace' } })
    if (res.status === 401) { const e = new Error('令牌缺失或错误（401）'); e.code = 'unauthorized'; throw e }
    if (res.status === 503) { const e = new Error('引擎未就绪（503）'); e.code = 'engine_unavailable'; throw e }
    if (!res.ok) { const e = new Error(`/screen 返回 ${res.status}`); e.code = 'engine_unavailable'; throw e }
    return { res, abort: () => ac.abort() }
  }

  // ---- 操控通道 ----
  _openControl() {
    if (this.closed) return Promise.reject(badArg('client 已关闭'))
    if (this.info && this.info.control && this.info.control.enabled === false) {
      const e = new Error('操控通道被禁用（control.enabled=false）'); e.code = 'forbidden'; return Promise.reject(e)
    }
    return new Promise((resolve, reject) => {
      this.controlState = 'connecting'
      const ws = new this.WS(this._wsUrl('/control.ws'))
      this.controlWs = ws
      let settled = false
      const fail = (err) => { if (settled) return; settled = true; this.controlWs = null; this.controlState = 'idle'; reject(err) }
      ws.on('open', () => {
        if (settled) return; settled = true
        this.controlMode = 'ws'; this.controlState = 'open'
        this.emit('control-state', this.controlState)
        resolve()
      })
      ws.on('message', (data, isBinary) => {
        if (isBinary) return
        let msg; try { msg = JSON.parse(data.toString()) } catch { return }
        if (msg.kind === 'ack') {
          const p = this._pending.get(msg.seq)
          if (p) {
            this._pending.delete(msg.seq); clearTimeout(p.timer)
            const rttMs = p.t0 != null ? performance.now() - p.t0 : null
            if (rttMs != null) this._recordRtt(rttMs)
            // 透传 quality 快照（cmd:'quality' 的 ack 携带），供 rsp_quality 回显。
            p.resolve({ ok: true, seq: msg.seq, quality: msg.quality, batch: msg.batch, wake: msg.wake, rttMs })
          }
        } else if (msg.kind === 'error') {
          const err = new Error(msg.message || 'bad_event'); err.code = msg.code || 'bad_event'; if (msg.batch) err.batch = msg.batch
          // Error frames carry no seq: reject the oldest in-flight event (FIFO), which
          // is the one the agent rejected (it processes messages in arrival order).
          const oldest = this._pending.keys().next().value
          if (oldest != null) { const p = this._pending.get(oldest); this._pending.delete(oldest); clearTimeout(p.timer); p.reject(err) }
          else this.emit('error', { code: err.code, message: err.message })
        }
      })
      ws.on('close', (code) => {
        this.controlWs = null
        // §5.5 被控端按连接自动补 up；本地状态同步清空
        this._pressedKeys.clear(); this._pressedButtons.clear()
        if (this._pending.size) { for (const [, p] of this._pending) { clearTimeout(p.timer); p.reject(new Error(`control.ws 关闭（${code}）`)) } this._pending.clear() }
        if (this.closed) { this.controlState = 'closed'; return }
        if (code === 4001) { this._authFailed = true; this.controlState = 'auth-error'; this.emit('auth-error', { channel: 'control' }); return }
        if (code === 4003) { this.controlMode = 'post'; this.controlState = 'disabled'; return }
        this.controlState = 'idle' // 懒重连：下次 sendEvent 再建
        this.emit('control-state', this.controlState)
      })
      ws.on('error', (err) => { this.log('control.ws error: ' + err.message); fail(err) })
      // 握手被拒（4003/503/401）时 ws 触发 error+close
      setTimeout(() => { if (!settled) fail(new Error('control.ws 握手超时')) }, ACK_TIMEOUT_MS).unref?.()
    })
  }

  async _ensureControl() {
    if (this.controlMode === 'post') return 'post'
    if (this.controlWs && this.controlWs.readyState === 1) return 'ws'
    try { await this._openControl(); return 'ws' }
    catch (err) {
      if (err.code === 'forbidden') throw err
      this.controlMode = 'post'; this.controlState = 'post'
      return 'post'
    }
  }

  async sendBatch(events, options = {}) {
    if (!Array.isArray(events) || events.length < 1 || events.length > 64) throw badArg('batch events must contain 1..64 events')
    const moveIntervalMs = options.moveIntervalMs ?? 0
    if (!Number.isInteger(moveIntervalMs) || moveIntervalMs < 0 || moveIntervalMs > 100) throw badArg('batch moveIntervalMs must be an integer in [0,100]')
    const normalizeOne = (ev) => {
      if (ev?.cmd === 'key' && Array.isArray(ev.modifiers) && ev.modifiers.length) {
        const map = { cmd: 'MetaLeft', ctrl: 'ControlLeft', alt: 'AltLeft', shift: 'ShiftLeft' }
        const mods = ev.modifiers.map((m) => map[m]).filter(Boolean)
        if (!mods.length) return [ev]
        return ev.action === 'down'
          ? [...mods.map((code) => ({ cmd: 'key', action: 'down', code })), { cmd: 'key', action: 'down', code: ev.code }]
          : [{ cmd: 'key', action: 'up', code: ev.code }, ...[...mods].reverse().map((code) => ({ cmd: 'key', action: 'up', code }))]
      }
      return [ev]
    }
    const normalized = events.map(normalizeOne).flat()
    const pressed = new Set(this._pressedKeys)
    const buttons = new Set(this._pressedButtons)
    for (const ev of normalized) {
      if (!ev || !['key', 'mouse', 'text'].includes(ev.cmd)) throw badArg('unsupported batch event')
      if (ev.cmd === 'text' && (typeof ev.text !== 'string' || ev.text.length > MAX_TEXT_UNITS)) throw badArg('text too long')
      if (ev.cmd === 'key') {
        if (!['down', 'up'].includes(ev.action) || !KEY_CODES.has(ev.code)) throw badArg('bad key event')
        if (ev.action === 'down') pressed.add(ev.code); else pressed.delete(ev.code)
      }
      if (ev.cmd === 'mouse') {
        if (!['move', 'down', 'up', 'click', 'scroll'].includes(ev.action) || (ev.action !== 'scroll' && (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)))) throw badArg('bad mouse event')
        const b = ev.button || 'left'
        if (ev.action === 'down') buttons.add(b); else if (ev.action === 'up' || ev.action === 'click') buttons.delete(b)
      }
      const bytes = Buffer.byteLength(JSON.stringify(ev), 'utf8')
      if (bytes > MAX_EVENT_BYTES) throw badArg('事件超过 64KiB')
    }
    if (Buffer.byteLength(JSON.stringify({ events: normalized }), 'utf8') > 60000) throw badArg('batch payload exceeds 60KiB')
    if (this.closed || this._authFailed) throw badArg('client unavailable')
    // Preserve held-input tracking across a failed batch ack; the batch may have
    // reached the agent even if its response was lost.
    this._pressedKeys = pressed
    this._pressedButtons = buttons
    try {
      let result
      try {
        result = await this.sendEvent({ cmd: 'batch', events: normalized, ...(moveIntervalMs ? { moveIntervalMs } : {}) })
      } catch (err) {
        if (err.batch?.processed != null && err.batch.processed !== normalized.length) {
          err.code = 'partial_batch'
          err.message = `helper processed ${err.batch.processed}/${normalized.length} batch events${err.message ? `: ${err.message}` : ''}`
        }
        throw err
      }
      if (result.batch?.processed != null && result.batch.processed !== normalized.length) {
        const e = new Error(`helper processed ${result.batch.processed}/${normalized.length} batch events`)
        e.batch = result.batch
        e.code = 'partial_batch'
        throw e
      }
      return { ...result, count: normalized.length, batched: true }
    } catch (err) {
      // Older RSP/1 agents reject unknown cmd:'batch' before injection; safely
      // fall back only for that explicit validation response, never on timeout.
      if (err?.code !== 'bad_event') throw err
      for (const ev of normalized) await this.sendEvent(ev)
      return { ok: true, count: normalized.length, via: 'ws', batched: false, fallback: true }
    }
  }

  /** 注入一个事件（自包含）。mouse move 限速；key/mouse 记录按下态。返回 {ok,seq?,via}。 */
  async sendEvent(ev) {
    if (this.closed) throw badArg('client 已关闭')
    if (this._authFailed) { const e = new Error('鉴权失败，请重新提供令牌'); e.code = 'unauthorized'; throw e }
    if (!ev || typeof ev !== 'object' || !ev.cmd) throw badArg('事件必须含 cmd')
    // 快捷键修饰键展开：被控端助手只认物理键码（不解析 modifiers），所以控制端把
    // modifiers 拆成真实的修饰键 down/up 事件。down=先按修饰键再按主键；up=先抬主键
    // 再抬修饰键（逆序），与「down KeyA modifiers=[cmd] 再 up」的成对用法吻合。
    if (ev.cmd === 'key' && Array.isArray(ev.modifiers) && ev.modifiers.length) {
      const MODCODE = { cmd: 'MetaLeft', ctrl: 'ControlLeft', alt: 'AltLeft', shift: 'ShiftLeft' }
      const mods = ev.modifiers.map((m) => MODCODE[m]).filter(Boolean)
      const main = { cmd: 'key', action: ev.action, code: ev.code }
      if (ev.action === 'down') {
        for (const c of mods) await this.sendEvent({ cmd: 'key', action: 'down', code: c })
        return await this.sendEvent(main)
      }
      const r = await this.sendEvent(main)
      for (const c of [...mods].reverse()) await this.sendEvent({ cmd: 'key', action: 'up', code: c })
      return r
    }
    // move 限速（§5.1 ≤60/s）
    if (ev.cmd === 'mouse' && ev.action === 'move') {
      const wait = this._lastMoveAt + MOVE_MIN_GAP_MS - Date.now()
      if (wait > 0) await sleep(wait)
      this._lastMoveAt = Date.now()
    }
    const bytes = Buffer.byteLength(JSON.stringify(ev), 'utf8')
    if (bytes > MAX_EVENT_BYTES) { const e = new Error('事件超过 64KiB'); e.code = 'too_large'; throw e }

    const via = await this._ensureControl()
    let result
    if (via === 'ws') result = await this._sendWs(ev)
    else result = await this._sendPost(ev)
    this._trackPressed(ev)
    return { ...result, via }
  }

  _sendWs(ev) {
    const seq = ++this._seq
    const payload = { ...ev, seq }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const p = this._pending.get(seq)
        if (p) { this._pending.delete(seq); reject(new Error('ack 超时（5s）')) }
      }, ACK_TIMEOUT_MS)
      // Pipelined control: multiple events may be in flight at once, each matched by
      // seq. The old single _pending slot serialized bursts (a rapid move stream or
      // click+move waited one full ack RTT per event). The agent already processes
      // messages concurrently and acks per-seq, so a Map is safe and lowers RTT.
      this._pending.set(seq, { seq, resolve, reject, timer, t0: performance.now() })
      try { this.controlWs.send(JSON.stringify(payload)) }
      catch (err) { this._pending.delete(seq); clearTimeout(timer); reject(err) }
    })
  }

  async _sendPost(ev) {
    const t0 = performance.now()
    const res = await this.fetch(this._url('/control'), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ev),
    })
    let body = null; try { body = await res.json() } catch { /* ignore */ }
    this._recordRtt(performance.now() - t0)
    if (res.status === 200 && body && body.ok) return { ok: true, quality: body.quality, wake: body.wake }
    const code = body?.error?.code || httpCodeToError(res.status)
    const err = new Error(body?.error?.message || `POST /control 返回 ${res.status}`)
    err.code = code; throw err
  }

  _trackPressed(ev) {
    if (ev.cmd === 'key') {
      if (ev.action === 'down') this._pressedKeys.add(ev.code)
      else if (ev.action === 'up') this._pressedKeys.delete(ev.code)
    } else if (ev.cmd === 'mouse') {
      const b = ev.button || 'left'
      if (ev.action === 'down') this._pressedButtons.add(b)
      else if (ev.action === 'up' || ev.action === 'click') this._pressedButtons.delete(b)
    }
  }

  /** 尽力补发所有按下态的 up（POST 模式无服务端跟踪时尤其需要）。 */
  async releaseAll() {
    const keys = [...this._pressedKeys], buttons = [...this._pressedButtons]
    for (const code of keys) { try { await this.sendEvent({ cmd: 'key', action: 'up', code }) } catch { /* best effort */ } }
    for (const button of buttons) { try { await this.sendEvent({ cmd: 'mouse', action: 'up', x: 0, y: 0, button }) } catch { /* best effort */ } }
  }

  _recordRtt(ms) {
    if (!(ms >= 0)) return
    this._rttLast = ms
    this._rttSamples++
    this._rttEma = this._rttEma ? this._rttEma * 0.8 + ms * 0.2 : ms
  }

  /**
   * S1: 运行时画质调参（被控端原子换档，画面不中断）。仅 h264 通道三参 + jpeg 三参。
   * 被控端不支持（features.quality=false，旧版 agent）时抛 unsupported。返回 ack 的 quality 快照。
   */
  async setQuality(params = {}) {
    if (!this.info?.features?.quality) { const e = new Error('被控端不支持运行时调参（features.quality）'); e.code = 'unsupported'; throw e }
    const ev = { cmd: 'quality' }
    for (const k of ['bitrateKbps', 'h264Fps', 'h264MaxWidth', 'jpegFps', 'jpegQuality', 'maxWidth']) {
      if (typeof params[k] === 'number' && Number.isFinite(params[k])) ev[k] = params[k]
    }
    if (Object.keys(ev).length === 1) throw badArg('至少提供一个画质参数')
    const r = await this.sendEvent(ev)
    // Keep the cached info snapshot live so rsp_status/status() reflects the applied quality.
    if (r?.quality && this.info) this.info.quality = r.quality
    // 手动换档后同步自动降档的当前档位，避免 auto 从旧档继续阶梯。手动抬高时把基线
    // 也抬到新档（用户的手动选择成为新的恢复上限）；并清零延迟累计防止立刻误触发。
    if (this._aq && r?.quality && typeof r.quality.bitrateKbps === 'number') {
      const lvl = this._levelForBitrate(r.quality.bitrateKbps)
      this._aq.level = lvl
      if (lvl > this._aq.baselineLevel) this._aq.baselineLevel = lvl
      this._aq.highSince = 0
      this._aq.lowSince = 0
    }
    return r
  }

  /**
   * 强制唤醒被控端显示器（点亮已息屏/睡眠的屏幕）。需被控端 features.wake（新版 agent）。
   * 旧 agent 不支持时抛 unsupported。holdMs=点亮后保持唤醒的毫秒数（0..30000，默认 2000）。
   * 返回 { ok, wake:{platform,method,holdMs,ok,error?}, via }。
   */
  async wake(opts = {}) {
    if (!this.info?.features?.wake) { const e = new Error('被控端不支持强制唤醒（features.wake）'); e.code = 'unsupported'; throw e }
    const ev = { cmd: 'wake' }
    if (typeof opts.holdMs === 'number' && Number.isFinite(opts.holdMs)) ev.holdMs = opts.holdMs
    const r = await this.sendEvent(ev)
    return { ok: r?.wake?.ok !== false, wake: r?.wake ?? null, via: r.via }
  }

  /** 阶梯中码率不超过 bitrate 的最高档索引。 */
  _levelForBitrate(bitrate) {
    let lvl = 0
    for (let i = 0; i < QUALITY_LADDER.length; i++) if (QUALITY_LADDER[i].bitrateKbps <= bitrate) lvl = i
    return lvl
  }

  /**
   * S4: 自动降档（opt-in）。以操控 ack RTT 为信号：持续高延迟→沿阶梯降一档；持续健康→
   * 升回但不超过启用时的基线。仅在被控端支持 features.quality 时生效。RTT 由操控流量驱动，
   * 纯观看（无输入）时不更新——此时可手动 rsp_quality。
   */
  enableAutoQuality(opts = {}) {
    if (!this.info?.features?.quality) { const e = new Error('被控端不支持运行时调参，无法自动降档'); e.code = 'unsupported'; throw e }
    this.disableAutoQuality()
    const o = {
      highRttMs: opts.highRttMs ?? 200,
      lowRttMs: opts.lowRttMs ?? 120,
      degradeAfterMs: opts.degradeAfterMs ?? 5000,
      recoverAfterMs: opts.recoverAfterMs ?? 30000,
      tickMs: opts.tickMs ?? 1000,
    }
    const baseline = this.info?.quality ?? null
    // 基线档位：阶梯中码率不超过基线的最高档（无基线时从 balanced 起）。
    let baselineLevel = 2
    if (baseline && typeof baseline.bitrateKbps === 'number') baselineLevel = this._levelForBitrate(baseline.bitrateKbps)
    const aq = { opts: o, baseline, baselineLevel, level: baselineLevel, highSince: 0, lowSince: 0, changes: 0, timer: null }
    aq.timer = setInterval(() => this._aqTick(), o.tickMs)
    aq.timer.unref?.()
    this._aq = aq
    return { enabled: true, baselineLevel, level: aq.level }
  }

  disableAutoQuality() {
    if (this._aq?.timer) clearInterval(this._aq.timer)
    this._aq = null
  }

  _aqTick() {
    const aq = this._aq
    if (!aq || this.closed || this._authFailed) return
    const rtt = this._rttEma
    const step = aq.opts.tickMs
    if (rtt > aq.opts.highRttMs) aq.highSince += step; else aq.highSince = 0
    if (rtt > 0 && rtt < aq.opts.lowRttMs) aq.lowSince += step; else aq.lowSince = 0
    let next = null
    if (aq.highSince >= aq.opts.degradeAfterMs && aq.level > 0) { next = aq.level - 1; aq.highSince = 0 }
    else if (aq.lowSince >= aq.opts.recoverAfterMs && aq.level < aq.baselineLevel) { next = aq.level + 1; aq.lowSince = 0 }
    if (next == null) return
    aq.level = next
    aq.changes++
    this.setQuality(QUALITY_LADDER[next]).catch((e) => this.log('autoQuality 调参失败：' + e.message))
    this.emit('auto-quality', { level: next, quality: QUALITY_LADDER[next], rttEma: +rtt.toFixed(1) })
  }

  /** 等待一帧比 since 更新的帧（fresh 截图用）。超时返回最近帧。 */
  async waitFrame(since = Date.now(), timeoutMs = 2000) {
    if (this.lastFrame && this.lastFrame.at >= since) return this.lastFrame
    return new Promise((resolve) => {
      let done = false
      const finish = (f) => { if (done) return; done = true; clearTimeout(timer); this.off('frame', onFrame); resolve(f) }
      const onFrame = (f) => finish(f)
      const timer = setTimeout(() => finish(this.lastFrame), timeoutMs)
      this.on('frame', onFrame)
      if (this.lastFrame && this.lastFrame.at >= since) finish(this.lastFrame)
    })
  }

  status() {
    return {
      baseUrl: this.baseUrl,
      token: maskToken(this.token),
      protocol: this.info?.protocol ?? null,
      connected: this.screenState === 'open',
      screenState: this.screenState,
      controlState: this.controlState,
      controlMode: this.controlMode,
      controlEnabled: this.info?.control?.enabled ?? null,
      controlRttMs: { ema: +this._rttEma.toFixed(1), last: +this._rttLast.toFixed(1), samples: this._rttSamples },
      quality: this.info?.quality ?? null,
      features: this.info?.features ?? null,
      autoQuality: this._aq ? { enabled: true, level: this._aq.level, baselineLevel: this._aq.baselineLevel, changes: this._aq.changes } : { enabled: false },
      hello: this.hello,
      logical: this.hello ? { width: this.hello.width, height: this.hello.height } : (this.info?.screen ? { width: this.info.screen.width, height: this.info.screen.height } : null),
      lastFrame: this.lastFrame ? { width: this.lastFrame.width, height: this.lastFrame.height, at: this.lastFrame.at, ageMs: Date.now() - this.lastFrame.at, bytes: this.lastFrame.bytes.length } : null,
      frameCount: this.frameCount,
      viewers: this.info?.viewers ?? null,
      engine: this.info?.engine ?? null,
      pressedKeys: [...this._pressedKeys],
      pressedButtons: [...this._pressedButtons],
      authFailed: this._authFailed,
      lastError: this.lastError,
      h264: this.h264State === 'open',
      h264State: this.h264State,
      h264Hello: this.h264Hello,
      h264Bytes: this.h264Bytes,
      h264Nals: this.h264Nals,
    }
  }

  async disconnect() {
    if (this.closed) return
    this.disableAutoQuality()
    try { await this.releaseAll() } catch { /* best effort */ }
    this.closed = true
    if (this._screenTimer) { clearTimeout(this._screenTimer); this._screenTimer = null }
    if (this._h264Timer) { clearTimeout(this._h264Timer); this._h264Timer = null }
    if (this._pending.size) { for (const [, p] of this._pending) { clearTimeout(p.timer); p.reject(new Error('client 关闭')) } this._pending.clear() }
    try { this.screenWs?.close(1000) } catch { /* ignore */ }
    try { this.controlWs?.close(1000) } catch { /* ignore */ }
    try { this.h264Ws?.close(1000) } catch { /* ignore */ }
    this.screenWs = null; this.controlWs = null; this.h264Ws = null
    this.screenState = 'closed'; this.controlState = 'closed'; this.h264State = 'closed'
    this.emit('screen-state', this.screenState)
  }
}

/** Annex-B NAL 类型（跳过 3/4 字节起始码）。 */
function h264NalType(buf) {
  let i = 0
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 0 && buf[3] === 1) i = 4
  else if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1) i = 3
  return buf[i] & 0x1f
}

function httpCodeToError(status) {
  return ({ 401: 'unauthorized', 403: 'forbidden', 400: 'bad_event', 413: 'too_large', 404: 'not_found', 503: 'engine_unavailable' })[status] || 'engine_unavailable'
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

export { maskToken, normalizeBase }