/**
 * RSP/1 被控端 mock（测试夹具）。严格按规范实现服务端侧，用于验证控制端：
 *  - GET /info（鉴权）、GET /screen（MJPEG）、POST /control（鉴权/禁用/校验）
 *  - WS /screen.ws（TEXT hello + BINARY JPEG 帧）、WS /control.ws（seq/ack、error、§5.5 断线补 up）
 *  - 鉴权失败：HTTP 401；WS 握手后关闭码 4001。操控禁用：WS 4003 / POST 403。
 * 记录所有注入事件到 events[]，供断言。
 */
import http from 'node:http'
import { WebSocketServer } from 'ws'

/** 构造携带 SOF0 尺寸的最小 JPEG（jpegSize 可解析；非可解码图，测试只验字节/尺寸）。 */
export function makeJpeg(w, h) {
  return Buffer.from([
    0xff, 0xd8,                                           // SOI
    0xff, 0xc0, 0x00, 0x0b, 0x08,                         // SOF0, len=11, precision=8
    (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff, // height, width
    0x01, 0x01, 0x11, 0x00,                               // 1 component
    0xff, 0xd9,                                           // EOI
  ])
}

const KEY_CODES = new Set([
  ...Array.from({ length: 26 }, (_, i) => 'Key' + String.fromCharCode(65 + i)),
  ...Array.from({ length: 10 }, (_, i) => 'Digit' + i),
  'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backquote',
  'Enter', 'Tab', 'Space', 'Backspace', 'Escape', 'CapsLock', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
  ...Array.from({ length: 20 }, (_, i) => 'F' + (i + 1)),
  ...Array.from({ length: 10 }, (_, i) => 'Numpad' + i),
  'NumpadDivide', 'NumpadMultiply', 'NumpadSubtract', 'NumpadAdd', 'NumpadEnter', 'NumpadDecimal',
])

/** 轻量事件校验（镜像 §5）。返回 null=合法，否则 {code,message}。 */
export function validateEvent(ev) {
  if (!ev || typeof ev !== 'object') return { code: 'bad_event', message: 'event must be object' }
  if (ev.cmd === 'mouse') {
    if (!['move', 'down', 'up', 'click', 'scroll'].includes(ev.action)) return { code: 'bad_event', message: 'bad mouse action: ' + ev.action }
    if (ev.action !== 'scroll' && (typeof ev.x !== 'number' || typeof ev.y !== 'number')) return { code: 'bad_event', message: 'mouse x/y required' }
    if (ev.button && !['left', 'right', 'middle'].includes(ev.button)) return { code: 'bad_event', message: 'bad button' }
    return null
  }
  if (ev.cmd === 'key') {
    if (!['down', 'up'].includes(ev.action)) return { code: 'bad_event', message: 'bad key action' }
    if (!KEY_CODES.has(ev.code)) return { code: 'bad_event', message: 'unknown key code: ' + ev.code }
    return null
  }
  if (ev.cmd === 'text') {
    if (typeof ev.text !== 'string') return { code: 'bad_event', message: 'text must be string' }
    if (ev.text.length > 4096) return { code: 'bad_event', message: 'text too long' }
    return null
  }
  return { code: 'bad_event', message: 'unknown cmd: ' + ev.cmd }
}

function tokenOf(req) {
  const u = new URL(req.url, 'http://localhost')
  const q = u.searchParams.get('token')
  if (q) return q
  const h = req.headers.authorization || ''
  const m = /^Bearer\s+(.+)$/i.exec(h)
  return m ? m[1] : null
}

export async function createMockRspServer(opts = {}) {
  const token = opts.token ?? 'mock-token-abcdefghijklmnop'
  const logical = { width: opts.width ?? 1920, height: opts.height ?? 1080 }
  const frame = { width: opts.frameWidth ?? 960, height: opts.frameHeight ?? 540 }
  const fps = opts.fps ?? 30
  let controlEnabled = opts.controlEnabled ?? true
  let engineReady = opts.engineReady ?? true
  const controlWsEnabled = opts.controlWs !== false   // false=拒绝 /control.ws 升级（测 POST 降级）
  const events = []                 // 所有注入事件（ws + post）
  const releasedOnClose = []        // §5.5 断线自动补发的 up
  const screenClients = new Set()
  const timers = new Set()

  const info = () => ({
    protocol: 'rsp/1', service: 'remote-screen', serviceVersion: '0.1.0-mock',
    screen: { width: logical.width, height: logical.height, format: 'jpeg', fps, maxWidth: logical.width },
    control: { enabled: controlEnabled },
    viewers: screenClients.size,
    engine: { ready: engineReady, axTrusted: true, screenCapture: true },
  })
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  const authOk = (req) => tokenOf(req) === token

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost')
    const p = u.pathname
    if (p === '/') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('mock rsp viewer'); return }
    if (p === '/info') {
      if (!authOk(req)) return json(res, 401, { error: { code: 'unauthorized', message: 'bad token' } })
      return json(res, 200, info())
    }
    if (p === '/screen') {
      if (!authOk(req)) return json(res, 401, { error: { code: 'unauthorized', message: 'bad token' } })
      if (!engineReady) return json(res, 503, { error: { code: 'engine_unavailable', message: 'engine not ready' } })
      res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=rspframe', 'cache-control': 'no-store' })
      const t = setInterval(() => {
        const jpg = makeJpeg(frame.width, frame.height)
        res.write(`--rspframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`)
        res.write(jpg); res.write('\r\n')
      }, Math.max(20, 1000 / fps))
      timers.add(t)
      req.on('close', () => { clearInterval(t); timers.delete(t) })
      return
    }
    if (p === '/control' && req.method === 'POST') {
      if (!authOk(req)) return json(res, 401, { error: { code: 'unauthorized', message: 'bad token' } })
      if (!controlEnabled) return json(res, 403, { error: { code: 'forbidden', message: 'control disabled' } })
      if (!engineReady) return json(res, 503, { error: { code: 'engine_unavailable', message: 'engine not ready' } })
      let body = ''
      req.on('data', (c) => { body += c; if (body.length > 65536) { json(res, 413, { error: { code: 'too_large', message: 'body too large' } }); req.destroy() } })
      req.on('end', () => {
        let ev; try { ev = JSON.parse(body) } catch { return json(res, 400, { error: { code: 'bad_event', message: 'bad json' } }) }
        const bad = validateEvent(ev)
        if (bad) return json(res, 400, { error: bad })
        events.push(ev)
        json(res, 200, { ok: true })
      })
      return
    }
    json(res, 404, { error: { code: 'not_found', message: 'unknown path ' + p } })
  })

  const wssScreen = new WebSocketServer({ noServer: true })
  const wssControl = new WebSocketServer({ noServer: true })

  function setupScreen(ws) {
    screenClients.add(ws)
    ws.send(JSON.stringify({ protocol: 'rsp/1', kind: 'hello', width: logical.width, height: logical.height, fps, format: 'jpeg' }))
    const t = setInterval(() => { if (ws.readyState === 1) ws.send(makeJpeg(frame.width, frame.height)) }, Math.max(20, 1000 / fps))
    timers.add(t)
    ws.on('message', () => { /* §4.1.7 忽略客户端消息 */ })
    ws.on('close', () => { screenClients.delete(ws); clearInterval(t); timers.delete(t) })
  }

  function setupControl(ws) {
    const pressedKeys = new Set(), pressedButtons = new Set()
    ws.on('message', (data, isBinary) => {
      if (isBinary) { ws.close(4004, 'binary not allowed'); return }
      const text = data.toString()
      if (Buffer.byteLength(text) > 65536) { ws.close(4004, 'too large'); return }
      let ev; try { ev = JSON.parse(text) } catch { ws.send(JSON.stringify({ kind: 'error', code: 'bad_event', message: 'bad json' })); return }
      const bad = validateEvent(ev)
      if (bad) { ws.send(JSON.stringify({ kind: 'error', ...bad })); return }
      events.push(ev)
      if (ev.cmd === 'key') { ev.action === 'down' ? pressedKeys.add(ev.code) : pressedKeys.delete(ev.code) }
      if (ev.cmd === 'mouse') { const b = ev.button || 'left'; ev.action === 'down' ? pressedButtons.add(b) : pressedButtons.delete(b) }
      if (ev.seq != null) ws.send(JSON.stringify({ kind: 'ack', seq: ev.seq }))
    })
    ws.on('close', () => {
      // §5.5 断线自动补 up
      for (const code of pressedKeys) { const up = { cmd: 'key', action: 'up', code }; events.push(up); releasedOnClose.push(up) }
      for (const button of pressedButtons) { const up = { cmd: 'mouse', action: 'up', x: 0, y: 0, button }; events.push(up); releasedOnClose.push(up) }
    })
  }

  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://localhost')
    const ok = authOk(req)
    if (u.pathname === '/screen.ws') {
      wssScreen.handleUpgrade(req, socket, head, (ws) => { if (!ok) { ws.close(4001, 'unauthorized'); return } setupScreen(ws) })
    } else if (u.pathname === '/control.ws') {
      if (!controlWsEnabled) { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); socket.destroy(); return }
      if (!controlEnabled) { wssControl.handleUpgrade(req, socket, head, (ws) => ws.close(4003, 'control disabled')); return }
      wssControl.handleUpgrade(req, socket, head, (ws) => { if (!ok) { ws.close(4001, 'unauthorized'); return } setupControl(ws) })
    } else {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy()
    }
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const url = `http://127.0.0.1:${port}`

  async function close() {
    for (const t of timers) clearInterval(t)
    timers.clear()
    for (const ws of wssScreen.clients) ws.terminate()
    for (const ws of wssControl.clients) ws.terminate()
    await new Promise((r) => { wssScreen.close(() => wssControl.close(() => server.close(r))) })
  }

  return {
    server, url, port, token, events, releasedOnClose, logical, frame,
    get controlEnabled() { return controlEnabled },
    setControlEnabled(v) { controlEnabled = v },
    get engineReady() { return engineReady },
    setEngineReady(v) { engineReady = v },
    close,
  }
}