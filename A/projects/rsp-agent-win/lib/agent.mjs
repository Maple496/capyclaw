// RSP/1 agent core: HTTP + WebSocket server wiring capture (read-only screen)
// and input (write-only control) together, with token auth, §5 event validation,
// §5.5 release-on-close, and a /stats diagnostics endpoint.
//
// createAgent({ token, host, port, controlEnabled, input, capture, logger, ... })
//   input  : InputEngine-like { ready, screen, inject(ev,{wait}), stats(), start(), stop() }
//   capture: CaptureEngine-like { available, encoder, jpeg:{last}, subscribe(ch,cb,onHead), stats(), start(), stop() }
// Returns { server, start(), close(), stats(), setControlEnabled(v), url, port }.

import http from 'node:http';
import { WsConn } from './ws.mjs';
import { validateEvent, tokenOf } from './protocol.mjs';

const SERVICE = 'rsp-agent-win';

export function createAgent(opts = {}) {
  const token = opts.token ?? 'rsp-agent-token';
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 8765;
  const serviceVersion = opts.serviceVersion ?? '0.1.0';
  const input = opts.input;
  const capture = opts.capture;
  const logger = opts.logger ?? console;
  const maxWidth = opts.maxWidth ?? capture?.maxWidth ?? 1280;
  const jpegFps = opts.jpegFps ?? capture?.jpegFps ?? 30; // 与 lib/pipeline.mjs 默认对齐（旧兜底 15 造成默认值漂移）
  const h264Fps = opts.h264Fps ?? capture?.h264Fps ?? 30;
  let controlEnabled = opts.controlEnabled ?? true;

  const screenViewers = new Set();   // jpeg ws + mjpeg consumers
  const allWs = new Set();
  const startedAt = Date.now();
  let injectedTotal = 0;

  const logical = () => ({ width: input?.screen?.width ?? 1920, height: input?.screen?.height ?? 1080 });
  const engineReady = () => !!(input?.ready && capture?.available);
  const authOk = (req) => tokenOf(req) === token;
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const err = (res, code, c, message) => json(res, code, { error: { code: c, message } });

  function info() {
    const { width, height } = logical();
    const codecs = ['jpeg'];
    if (capture?.encoder) codecs.push('h264');
    return {
      protocol: 'rsp/1', service: SERVICE, serviceVersion,
      screen: { width, height, format: 'jpeg', fps: jpegFps, maxWidth, codecs },
      control: { enabled: controlEnabled },
      viewers: screenViewers.size,
      engine: { ready: engineReady(), axTrusted: true, screenCapture: !!capture?.available, input: !!input?.ready, encoder: capture?.encoder ?? null, gpuDirect: !!capture?.gpuDirect, h264Fps: capture?.h264Fps ?? h264Fps },
    };
  }

  async function injectAndAck(ev) {
    injectedTotal++;
    const r = await input.inject(ev, { wait: true });
    return r;
  }

  // ---------- HTTP ----------
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;

    if (p === '/') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`RSP/1 agent (${SERVICE}) ready=${engineReady()} viewers=${screenViewers.size}\n`);
      return;
    }
    if (p === '/info') {
      if (!authOk(req)) return err(res, 401, 'unauthorized', 'bad token');
      return json(res, 200, info());
    }
    if (p === '/stats') {
      if (!authOk(req)) return err(res, 401, 'unauthorized', 'bad token');
      return json(res, 200, {
        uptimeMs: Date.now() - startedAt,
        viewers: screenViewers.size,
        injectedTotal,
        controlEnabled,
        input: input?.stats?.() ?? null,
        capture: capture?.stats?.() ?? null,
      });
    }
    if (p === '/screen') {
      if (!authOk(req)) return err(res, 401, 'unauthorized', 'bad token');
      if (!engineReady()) return err(res, 503, 'engine_unavailable', 'engine not ready');
      res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=rspframe', 'cache-control': 'no-store', 'connection': 'close' });
      const sendFrame = (jpg) => {
        if (res.writableLength > 2 * 1024 * 1024) return; // drop for slow consumer
        res.write(`--rspframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`);
        res.write(jpg);
        res.write('\r\n');
      };
      const marker = { mjpeg: true };
      screenViewers.add(marker);
      if (capture?.jpeg?.last) sendFrame(capture.jpeg.last);
      const off = capture.subscribe('jpeg', sendFrame);
      req.on('close', () => { off(); screenViewers.delete(marker); });
      return;
    }
    if (p === '/control' && req.method === 'POST') {
      if (!authOk(req)) return err(res, 401, 'unauthorized', 'bad token');
      if (!controlEnabled) return err(res, 403, 'forbidden', 'control disabled');
      if (!engineReady()) return err(res, 503, 'engine_unavailable', 'engine not ready');
      let body = '';
      let aborted = false;
      req.on('data', (c) => {
        body += c;
        if (body.length > 65536 && !aborted) { aborted = true; err(res, 413, 'too_large', 'body too large'); req.destroy(); }
      });
      req.on('end', async () => {
        if (aborted) return;
        let ev; try { ev = JSON.parse(body); } catch { return err(res, 400, 'bad_event', 'bad json'); }
        const bad = validateEvent(ev);
        if (bad) return err(res, 400, bad.code, bad.message);
        const r = await injectAndAck(ev);
        if (r && r.ok === false) return err(res, 503, 'engine_unavailable', r.error || 'injection failed');
        json(res, 200, { ok: true });
      });
      return;
    }
    err(res, 404, 'not_found', 'unknown path ' + p);
  });

  server.on('connection', (sock) => { sock.setNoDelay(true); });

  // ---------- WebSocket upgrade ----------
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;
    const ok = authOk(req);

    if (p === '/screen.ws') {
      const ws = WsConn.upgrade(req, socket, head, { heartbeatMs: 30000 });
      if (!ws) return;
      allWs.add(ws);
      // Cover every path (incl. unauthorized close) so a client RST is logged,
      // never an unhandled 'error' throw. See ws.mjs socket error handler.
      ws.on('error', (e) => logger.warn(`[rsp-agent-win] ws error: ${e?.message ?? e}`));
      if (!ok) { ws.close(4001, 'unauthorized'); return; }
      setupScreenWs(ws);
      return;
    }
    if (p === '/screen.h264.ws') {
      if (!capture?.encoder) { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
      const ws = WsConn.upgrade(req, socket, head, { heartbeatMs: 30000 });
      if (!ws) return;
      allWs.add(ws);
      // Cover every path (incl. unauthorized close) so a client RST is logged,
      // never an unhandled 'error' throw. See ws.mjs socket error handler.
      ws.on('error', (e) => logger.warn(`[rsp-agent-win] ws error: ${e?.message ?? e}`));
      if (!ok) { ws.close(4001, 'unauthorized'); return; }
      setupH264Ws(ws);
      return;
    }
    if (p === '/control.ws') {
      const ws = WsConn.upgrade(req, socket, head, { heartbeatMs: 30000, maxPayload: 1024 * 1024 });
      if (!ws) return;
      allWs.add(ws);
      // Cover every path (incl. unauthorized close) so a client RST is logged,
      // never an unhandled 'error' throw. See ws.mjs socket error handler.
      ws.on('error', (e) => logger.warn(`[rsp-agent-win] ws error: ${e?.message ?? e}`));
      if (!controlEnabled) { ws.close(4003, 'control disabled'); return; }
      if (!ok) { ws.close(4001, 'unauthorized'); return; }
      setupControlWs(ws);
      return;
    }
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  function setupScreenWs(ws) {
    const { width, height } = logical();
    ws.sendText(JSON.stringify({ protocol: 'rsp/1', kind: 'hello', width, height, fps: jpegFps, format: 'jpeg' }));
    const marker = { ws };
    screenViewers.add(marker);
    if (capture?.jpeg?.last) ws.sendBinary(capture.jpeg.last);
    const off = capture.subscribe('jpeg', (jpg) => { ws.sendBinaryDroppable(jpg); });
    ws.on('message', () => { /* §4.1.7 ignore client messages */ });
    ws.on('close', () => { off(); screenViewers.delete(marker); allWs.delete(ws); });
  }

  function setupH264Ws(ws) {
    const { width, height } = logical();
    // Report the ACTUAL channel fps: CaptureEngine lifts h264Fps to 60 for gpuDirect
    // after the agent was constructed, so read it live rather than the stale ctor value.
    ws.sendText(JSON.stringify({ protocol: 'rsp/1', kind: 'hello', format: 'h264', width, height, fps: capture?.h264Fps ?? h264Fps }));
    // Zero-drop delivery: NEVER terminate on backpressure. Terminating mid-GOP
    // forces a reconnect + IDR replay = visible stutter and lost frames (the
    // "same-machine screen share drops frames" bug). Every NAL is sent in order;
    // the socket buffers brief bursts. A 64MB ceiling is a last-resort safety valve
    // for a genuinely dead/stalled peer (loopback viewers drain in microseconds).
    const BP_LIMIT = 64 * 1024 * 1024;
    const sendNal = (nal) => {
      if (ws.bufferedAmount > BP_LIMIT) { ws.terminate(); return; }
      ws.sendBinary(nal);
    };
    const off = capture.subscribe('h264', sendNal, (headNal) => { ws.sendBinary(headNal); });
    ws.on('message', () => { /* ignore */ });
    ws.on('close', () => { off(); allWs.delete(ws); });
  }

  function setupControlWs(ws) {
    const pressedKeys = new Set();
    const pressedButtons = new Set();
    ws.on('message', async (data, isBinary) => {
      if (isBinary) { ws.close(4004, 'binary not allowed'); return; }
      const text = data.toString('utf8');
      if (Buffer.byteLength(text) > 65536) { ws.close(4004, 'too large'); return; }
      let ev; try { ev = JSON.parse(text); } catch { ws.sendText(JSON.stringify({ kind: 'error', code: 'bad_event', message: 'bad json' })); return; }
      const bad = validateEvent(ev);
      if (bad) { ws.sendText(JSON.stringify({ kind: 'error', ...bad })); return; }
      if (ev.cmd === 'key') { ev.action === 'down' ? pressedKeys.add(ev.code) : pressedKeys.delete(ev.code); }
      if (ev.cmd === 'mouse' && (ev.action === 'down' || ev.action === 'up')) { const b = ev.button || 'left'; ev.action === 'down' ? pressedButtons.add(b) : pressedButtons.delete(b); }
      const r = await injectAndAck(ev);
      if (ev.seq != null && ws.readyState === 1) {
        if (r && r.ok === false) ws.sendText(JSON.stringify({ kind: 'error', code: 'engine_unavailable', message: r.error || 'injection failed' }));
        else ws.sendText(JSON.stringify({ kind: 'ack', seq: ev.seq }));
      }
    });
    ws.on('close', () => {
      // §5.5 release everything still held by this connection.
      for (const code of pressedKeys) input.inject({ cmd: 'key', action: 'up', code }, { wait: false });
      for (const button of pressedButtons) input.inject({ cmd: 'mouse', action: 'up', x: 0, y: 0, button }, { wait: false });
      pressedKeys.clear(); pressedButtons.clear();
      allWs.delete(ws);
    });
  }

  async function start() {
    if (input?.start) await input.start();
    if (capture?.start) await capture.start();
    await new Promise((resolve, reject) => {
      const onErr = (e) => { server.removeListener('error', onErr); reject(e); };
      server.once('error', onErr);
      server.listen(port, host, () => { server.removeListener('error', onErr); resolve(); });
    });
    const addr = server.address();
    const actualPort = typeof addr === 'object' ? addr.port : port;
    return { url: `http://${host}:${actualPort}`, port: actualPort };
  }

  async function close() {
    for (const ws of allWs) { try { ws.terminate(); } catch {} }
    allWs.clear();
    screenViewers.clear();
    await new Promise((r) => server.close(r));
    if (capture?.stop) capture.stop();
    if (input?.stop) input.stop();
  }

  function stats() {
    return {
      uptimeMs: Date.now() - startedAt,
      viewers: screenViewers.size,
      injectedTotal,
      controlEnabled,
      engineReady: engineReady(),
      input: input?.stats?.() ?? null,
      capture: capture?.stats?.() ?? null,
    };
  }

  return {
    server, start, close, stats, info,
    setControlEnabled(v) { controlEnabled = !!v; },
    get controlEnabled() { return controlEnabled; },
    get url() { return `http://${host}:${port}`; },
    get port() { const a = server.address(); return typeof a === 'object' ? a.port : port; },
  };
}
