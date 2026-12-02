// RSP/1 agent protocol-conformance tests.
// Drives the agent with the REAL workbench RspClient (../../rsp/workbench/lib/client.mjs)
// against stub input/capture engines, so the suite is hermetic (no ffmpeg/SendInput).
// Run: node --test --test-isolation=none test/agent.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { createAgent } from '../lib/agent.mjs';
import { RspClient, jpegSize } from '../../rsp/workbench/lib/client.mjs';
import { makeJpeg } from '../../rsp/workbench/test/mock-server.mjs';

const TOKEN = 'test-token-abcdefghijklmnop';

function nal(type) { return Buffer.from([0, 0, 0, 1, type]); }

function stubInput() {
  const events = [];
  return {
    ready: true,
    screen: { width: 1920, height: 1080, vx: 0, vy: 0, vw: 1920, vh: 1080 },
    events,
    async start() { return true; },
    async inject(ev) { events.push(ev); return { ok: true, us: 10, roundtripMs: 1 }; },
    async setPower(mode) { this.powerMode = mode; return { ok: true }; },
    stats() { return { ready: true, count: events.length }; },
    stop() {},
  };
}

function stubCapture() {
  const frame = makeJpeg(1280, 720);
  const jpegViewers = new Set();
  let jpegTimer = null;
  const h264Timers = new Set();
  const gopHead = [nal(7), nal(8), nal(5)];
  const qualityState = { bitrateKbps: 2000, h264Fps: 30, h264MaxWidth: 1920, jpegFps: 15, jpegQuality: 5, maxWidth: 1280 };
  return {
    available: true, encoder: 'libx264', maxWidth: 1280, jpegFps: 15, h264Fps: 30,
    jpeg: { last: frame },
    async start() { return { ffmpeg: 'stub', encoder: 'libx264' }; },
    setQuality(q) { for (const k of Object.keys(qualityState)) if (typeof q[k] === 'number') qualityState[k] = q[k]; return { ...qualityState }; },
    quality() { return { ...qualityState }; },
    subscribe(ch, cb, onHead) {
      if (ch === 'jpeg') {
        jpegViewers.add(cb);
        if (!jpegTimer) jpegTimer = setInterval(() => { for (const v of jpegViewers) v(frame); }, 30);
        return () => { jpegViewers.delete(cb); if (!jpegViewers.size && jpegTimer) { clearInterval(jpegTimer); jpegTimer = null; } };
      }
      if (onHead) for (const n of gopHead) onHead(n);
      const t = setInterval(() => cb(nal(1)), 30);
      h264Timers.add(t);
      return () => { clearInterval(t); h264Timers.delete(t); };
    },
    stats() { return { available: true, encoder: 'libx264' }; },
    stop() { if (jpegTimer) clearInterval(jpegTimer); for (const t of h264Timers) clearInterval(t); },
  };
}

async function startAgent(overrides = {}) {
  const input = stubInput();
  const capture = stubCapture();
  const agent = createAgent({ token: TOKEN, host: '127.0.0.1', port: 0, input, capture, ...overrides });
  const { url } = await agent.start();
  return { agent, input, capture, url };
}

async function withAgent(fn, overrides) {
  const ctx = await startAgent(overrides);
  try { await fn(ctx); } finally { await ctx.agent.close(); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rawWs(url, path, token = TOKEN) {
  return new WebSocket(`${url.replace(/^http/, 'ws')}${path}?token=${encodeURIComponent(token)}`);
}

function waitClose(ws, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('close timeout')), timeoutMs);
    ws.on('close', (code) => { clearTimeout(t); resolve(code); });
    ws.on('error', () => {});
  });
}

test('/info requires token and reports rsp/1 shape', async () => {
  await withAgent(async ({ url }) => {
    const bad = await fetch(`${url}/info`);
    assert.equal(bad.status, 401);
    const res = await fetch(`${url}/info?token=${TOKEN}`);
    assert.equal(res.status, 200);
    const info = await res.json();
    assert.equal(info.protocol, 'rsp/1');
    assert.equal(info.screen.format, 'jpeg');
    assert.equal(info.screen.width, 1920);
    assert.equal(info.screen.height, 1080);
    assert.equal(info.control.enabled, true);
    assert.equal(info.engine.ready, true);
    assert.deepEqual(info.screen.codecs, ['jpeg', 'h264']);
    // bearer auth also works
    const res2 = await fetch(`${url}/info`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res2.status, 200);
  });
});

test('screen.ws: hello + binary JPEG frames parse to frame size', async () => {
  await withAgent(async ({ url }) => {
    const client = new RspClient({ baseUrl: url, token: TOKEN });
    await client.connect();
    try {
      // hello arrives asynchronously after the WS opens; wait for it (and a frame).
      const end = Date.now() + 3000;
      while ((!client.hello || !client.lastFrame) && Date.now() < end) await sleep(15);
      assert.equal(client.hello.width, 1920);
      assert.equal(client.hello.height, 1080);
      assert.equal(client.hello.format, 'jpeg');
      const f = await client.waitFrame(Date.now(), 3000);
      assert.ok(f, 'expected a frame');
      assert.deepEqual(jpegSize(f.bytes), { width: 1280, height: 720 });
      assert.ok(client.frameCount >= 1);
    } finally { await client.disconnect(); }
  });
});

test('control.ws: seq/ack, events injected, via=ws', async () => {
  await withAgent(async ({ url, input }) => {
    const client = new RspClient({ baseUrl: url, token: TOKEN });
    await client.connect();
    try {
      const r1 = await client.sendEvent({ cmd: 'mouse', action: 'move', x: 100, y: 200 });
      assert.equal(r1.ok, true); assert.equal(r1.via, 'ws'); assert.ok(r1.seq >= 1);
      const r2 = await client.sendEvent({ cmd: 'key', action: 'down', code: 'KeyA' });
      assert.equal(r2.ok, true);
      await client.sendEvent({ cmd: 'key', action: 'up', code: 'KeyA' });
      await client.sendEvent({ cmd: 'text', text: 'hello 世界' });
      const cmds = input.events.map((e) => e.cmd);
      assert.ok(cmds.includes('mouse') && cmds.includes('key') && cmds.includes('text'));
      assert.ok(input.events.some((e) => e.cmd === 'text' && e.text === 'hello 世界'));
    } finally { await client.disconnect(); }
  });
});

test('control.ws batch: ordered validation and one helper invocation', async () => {
  await withAgent(async ({ url, input }) => {
    let batchCalls = 0
    input.injectBatch = async (events, options = {}) => { batchCalls++; input.batchOptions = options; input.events.push(...events); return { ok: true, batch: { processed: events.length, acceptedInputs: events.length } } }
    const client = new RspClient({ baseUrl: url, token: TOKEN })
    await client.connect()
    try {
      const r = await client.sendBatch([
        { cmd: 'key', action: 'down', code: 'ControlLeft' },
        { cmd: 'key', action: 'down', code: 'KeyA' },
        { cmd: 'key', action: 'up', code: 'KeyA' },
        { cmd: 'key', action: 'up', code: 'ControlLeft' },
      ])
      assert.equal(r.ok, true)
      assert.equal(r.count, 4)
      assert.equal(batchCalls, 1)
      assert.deepEqual(input.batchOptions, { moveIntervalMs: 0 })
      assert.deepEqual(input.events.map((e) => `${e.action}:${e.code}`), [
        'down:ControlLeft', 'down:KeyA', 'up:KeyA', 'up:ControlLeft',
      ])
      assert.equal(r.batch.acceptedInputs, 4)
      assert.deepEqual(r.batch, { processed: 4, acceptedInputs: 4 })
      const before = input.events.length
      await assert.rejects(client.sendEvent({ cmd: 'batch', moveIntervalMs: 60, events: Array(40).fill(0).map((_, i) => ({ cmd: 'mouse', action: 'move', x: i, y: i })) }), (e) => e.code === 'bad_event')
      assert.equal(input.events.length, before, 'over-budget paced batch must be rejected before injection')
      await assert.rejects(client.sendEvent({ cmd: 'batch', events: [
        { cmd: 'key', action: 'down', code: 'KeyB' },
        { cmd: 'key', action: 'sideways', code: 'KeyC' },
      ] }), (e) => e.code === 'bad_event')
      assert.equal(input.events.length, before, '整批校验失败不得产生部分注入')
    } finally { await client.disconnect() }
  })
})

test('control.ws paced batch forwards interval once and preserves event order', async () => {
  await withAgent(async ({ url, input }) => {
    let calls = 0
    input.injectBatch = async (events, options) => { calls++; input.batchOptions = options; input.events.push(...events); return { ok: true, batch: { processed: events.length, acceptedInputs: events.length } } }
    const client = new RspClient({ baseUrl: url, token: TOKEN })
    await client.connect()
    try {
      const r = await client.sendBatch([
        { cmd: 'mouse', action: 'down', x: 10, y: 20 },
        { cmd: 'mouse', action: 'move', x: 20, y: 30, button: 'left' },
        { cmd: 'mouse', action: 'move', x: 30, y: 40, button: 'left' },
        { cmd: 'mouse', action: 'up', x: 30, y: 40 },
      ], { moveIntervalMs: 12 })
      assert.equal(r.ok, true)
      assert.equal(calls, 1)
      assert.deepEqual(input.batchOptions, { moveIntervalMs: 12 })
      assert.deepEqual(input.events.map((e) => e.action), ['down', 'move', 'move', 'up'])
      assert.deepEqual(client.status().pressedButtons, [])
    } finally { await client.disconnect() }
  })
})

test('control.ws reports helper partial-batch diagnostics and does not ack success', async () => {
  await withAgent(async ({ url, input }) => {
    let calls = 0
    input.injectBatch = async (events) => {
      calls++
      input.events.push(...events.slice(0, 13))
      return { ok: false, error: 'SendInput accepted 13/26 events (error 5)', batch: { processed: 13, acceptedInputs: 13 } }
    }
    const client = new RspClient({ baseUrl: url, token: TOKEN })
    await client.connect()
    try {
      const events = Array.from({ length: 26 }, (_, i) => ({ cmd: 'mouse', action: 'move', x: 100 + i, y: 200 + i }))
      await assert.rejects(client.sendBatch(events, { moveIntervalMs: 8 }), (e) => e.code === 'partial_batch' && /13\/26/.test(e.message) && e.batch?.acceptedInputs === 13)
      assert.equal(calls, 1)
      assert.equal(input.events.length, 13)
      assert.deepEqual(client.status().pressedButtons, [])
    } finally { await client.disconnect() }
  })
})

test('bad_event keeps the control connection alive', async () => {
  await withAgent(async ({ url }) => {
    const client = new RspClient({ baseUrl: url, token: TOKEN });
    await client.connect();
    try {
      await assert.rejects(client.sendEvent({ cmd: 'key', action: 'down', code: 'NotAKey' }), (e) => e.code === 'bad_event');
      const r = await client.sendEvent({ cmd: 'mouse', action: 'move', x: 1, y: 2 });
      assert.equal(r.ok, true);
      await assert.rejects(client.sendEvent({ cmd: 'text', text: 'x'.repeat(4097) }), (e) => e.code === 'bad_event');
      const r2 = await client.sendEvent({ cmd: 'mouse', action: 'move', x: 3, y: 4 });
      assert.equal(r2.ok, true);
    } finally { await client.disconnect(); }
  });
});

test('§5.5 release-on-close injects ups for held key/button', async () => {
  await withAgent(async ({ url, input }) => {
    const client = new RspClient({ baseUrl: url, token: TOKEN });
    await client.connect();
    await client.sendEvent({ cmd: 'key', action: 'down', code: 'ShiftLeft' });
    await client.sendEvent({ cmd: 'mouse', action: 'down', x: 50, y: 60, button: 'left' });
    // Abrupt drop WITHOUT client-side releaseAll → server must补 up.
    client.controlWs.terminate();
    await sleep(150);
    assert.ok(input.events.some((e) => e.cmd === 'key' && e.action === 'up' && e.code === 'ShiftLeft'), 'key up released');
    assert.ok(input.events.some((e) => e.cmd === 'mouse' && e.action === 'up' && e.button === 'left'), 'mouse up released');
    await client.disconnect();
  });
});

test('POST /control fallback: ok / 400 / 401 / 403', async () => {
  await withAgent(async ({ url, input, agent }) => {
    const post = (body, token = TOKEN) => fetch(`${url}/control?token=${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const ok = await post({ cmd: 'mouse', action: 'click', x: 10, y: 20 });
    assert.equal(ok.status, 200); assert.deepEqual(await ok.json(), { ok: true });
    assert.ok(input.events.some((e) => e.cmd === 'mouse' && e.action === 'click'));
    const bad = await post({ cmd: 'key', action: 'down', code: 'Bogus' });
    assert.equal(bad.status, 400);
    const unauth = await post({ cmd: 'mouse', action: 'move', x: 0, y: 0 }, 'wrong');
    assert.equal(unauth.status, 401);
    agent.setControlEnabled(false);
    const forbidden = await post({ cmd: 'mouse', action: 'move', x: 0, y: 0 });
    assert.equal(forbidden.status, 403);
  });
});

test('WS auth failure closes 4001; disabled control closes 4003; binary control closes 4004', async () => {
  await withAgent(async ({ url, agent }) => {
    const wsBad = rawWs(url, '/screen.ws', 'wrong-token');
    assert.equal(await waitClose(wsBad), 4001);
    const wsBadCtl = rawWs(url, '/control.ws', 'wrong-token');
    assert.equal(await waitClose(wsBadCtl), 4001);

    agent.setControlEnabled(false);
    const wsDisabled = rawWs(url, '/control.ws');
    assert.equal(await waitClose(wsDisabled), 4003);
    agent.setControlEnabled(true);

    const wsBin = rawWs(url, '/control.ws');
    await new Promise((r) => wsBin.on('open', r));
    wsBin.send(Buffer.from([1, 2, 3]));
    assert.equal(await waitClose(wsBin), 4004);
  });
});

test('h264 channel: hello + GOP head replay + live NALs', async () => {
  await withAgent(async ({ url }) => {
    const client = new RspClient({ baseUrl: url, token: TOKEN });
    await client.connect();
    try {
      // 实时通道是惰性的：人眼查看器接入（retain + ensure）才打开。
      client.retainH264();
      assert.equal(await client.ensureH264(), 'open');
      const deadline = Date.now() + 3000;
      while (client.h264Nals < 4 && Date.now() < deadline) await sleep(20);
      assert.equal(client.h264State, 'open');
      assert.equal(client.h264Hello.format, 'h264');
      assert.ok(client.h264Nals >= 4, 'expected head + live nals');
      const types = client.h264Head.map((b) => b[4] & 0x1f);
      assert.deepEqual(types, [7, 8, 5]);
      assert.ok(client.h264Bytes > 0);
    } finally { await client.disconnect(); }
  });
});

test('h264 unavailable → upgrade rejected, client falls back to jpeg', async () => {
  const input = stubInput();
  const capture = stubCapture();
  capture.encoder = null;
  const agent = createAgent({ token: TOKEN, host: '127.0.0.1', port: 0, input, capture });
  const { url } = await agent.start();
  try {
    const client = new RspClient({ baseUrl: url, token: TOKEN });
    await client.connect();
    await sleep(200);
    assert.notEqual(client.h264State, 'open');
    const f = await client.waitFrame(Date.now(), 3000);
    assert.ok(f);
    await client.disconnect();
  } finally { await agent.close(); }
});

test('MJPEG /screen streams multipart frames', async () => {
  await withAgent(async ({ url }) => {
    const client = new RspClient({ baseUrl: url, token: TOKEN });
    const { res, abort } = await client.openMjpeg();
    try {
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /multipart\/x-mixed-replace/);
      const reader = res.body.getReader();
      const { value } = await reader.read();
      const text = Buffer.from(value).toString('latin1');
      assert.ok(text.includes('--rspframe'));
      assert.ok(Buffer.from(value).includes(Buffer.from([0xff, 0xd8])));
      await reader.cancel();
    } finally { abort(); }
  });
});

test('/stats requires auth and exposes diagnostics', async () => {
  await withAgent(async ({ url }) => {
    assert.equal((await fetch(`${url}/stats`)).status, 401);
    const res = await fetch(`${url}/stats?token=${TOKEN}`);
    assert.equal(res.status, 200);
    const s = await res.json();
    assert.ok(s.input && s.capture);
    assert.equal(s.controlEnabled, true);
    assert.ok(typeof s.uptimeMs === 'number');
  });
});

test('engine not ready → /screen and POST /control return 503', async () => {
  const input = stubInput(); input.ready = false;
  const capture = stubCapture();
  const agent = createAgent({ token: TOKEN, host: '127.0.0.1', port: 0, input, capture });
  const { url } = await agent.start();
  try {
    assert.equal((await fetch(`${url}/screen?token=${TOKEN}`)).status, 503);
    const r = await fetch(`${url}/control?token=${TOKEN}`, { method: 'POST', body: JSON.stringify({ cmd: 'mouse', action: 'move', x: 0, y: 0 }) });
    assert.equal(r.status, 503);
    const info = await (await fetch(`${url}/info?token=${TOKEN}`)).json();
    assert.equal(info.engine.ready, false);
  } finally { await agent.close(); }
});

// Regression: a client that RSTs its TCP connection (killed viewer/probe, network
// drop) used to crash the whole host — ws.mjs re-emitted the socket ECONNRESET on
// an EventEmitter with no 'error' listener. The agent must survive and keep serving.
test('abrupt client RST does not crash the agent; service stays up', async () => {
  await withAgent(async ({ url }) => {
    const port = Number(new URL(url).port);
    const rst = (path, token = TOKEN) => new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1');
      const t = setTimeout(() => { sock.destroy(); reject(new Error('no 101 for ' + path)); }, 3000);
      sock.once('connect', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET ${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      sock.once('data', (d) => {
        clearTimeout(t);
        assert.match(d.toString('latin1'), /101 Switching Protocols/);
        sock.resetAndDestroy(); // RST, not FIN → server socket reads ECONNRESET
        resolve();
      });
      sock.on('error', () => {}); // client-side reset noise is expected
    });
    // All three channels, authorized and unauthorized, while frames are streaming.
    await rst('/screen.ws');
    await rst('/screen.h264.ws');
    await rst('/control.ws');
    await rst('/screen.ws', 'wrong-token');
    await sleep(250); // let the server-side ECONNRESET land
    // Still alive and serving?
    const res = await fetch(`${url}/info?token=${TOKEN}`);
    assert.equal(res.status, 200);
    const ws = rawWs(url, '/screen.ws');
    await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
    ws.terminate();
  });
});

// ---------- S1：运行时画质（quality 事件） ----------

test('quality via control.ws: ack carries applied snapshot, capture updated, not injected as input', async () => {
  await withAgent(async ({ url, input, capture }) => {
    const client = new RspClient({ baseUrl: url, token: TOKEN });
    await client.connect();
    try {
      assert.equal(client.info.features.quality, true);
      const r = await client.setQuality({ jpegFps: 20, jpegQuality: 12 });
      assert.equal(r.ok, true);
      assert.equal(r.quality.jpegFps, 20);
      assert.equal(r.quality.jpegQuality, 12);
      assert.equal(capture.quality().jpegFps, 20);
      // quality is handled by the capture engine, never sent to the input injector
      assert.ok(!input.events.some((e) => e.cmd === 'quality'));
      assert.ok(client.status().controlRttMs.samples >= 1);
    } finally { await client.disconnect(); }
  });
});

test('quality via POST /control fallback returns applied snapshot', async () => {
  await withAgent(async ({ url, capture }) => {
    const res = await fetch(`${url}/control?token=${TOKEN}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'quality', jpegQuality: 3 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.quality.jpegQuality, 3);
    assert.equal(capture.quality().jpegQuality, 3);
  });
});

test('quality out-of-range / empty → bad_event (400), connection stays usable', async () => {
  await withAgent(async ({ url }) => {
    const post = (ev) => fetch(`${url}/control?token=${TOKEN}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ev),
    });
    assert.equal((await post({ cmd: 'quality', bitrateKbps: 999999 })).status, 400);
    assert.equal((await post({ cmd: 'quality' })).status, 400);
    assert.equal((await post({ cmd: 'quality', h264Fps: 'x' })).status, 400);
    const ok = await post({ cmd: 'quality', bitrateKbps: 1500 });
    assert.equal(ok.status, 200);
  });
});

test('/info and /stats expose quality + delivery counters', async () => {
  await withAgent(async ({ url }) => {
    const info = await (await fetch(`${url}/info?token=${TOKEN}`)).json();
    assert.equal(info.features.quality, true);
    assert.equal(info.quality.bitrateKbps, 2000);
    const stats = await (await fetch(`${url}/stats?token=${TOKEN}`)).json();
    assert.ok(stats.delivery && typeof stats.delivery.screenDrops === 'number');
    assert.ok(typeof stats.delivery.h264Terminations === 'number');
  });
});

// ---------- 强制唤醒（wake 事件） ----------

function stubWake() {
  const calls = [];
  const fn = async (opts) => { calls.push(opts); return { ok: true, platform: opts.platform, method: 'stub', holdMs: opts.holdMs }; };
  fn.calls = calls;
  return fn;
}

test('wake via control.ws: features.wake, OS wake + keep-awake, not injected as input', async () => {
  const wake = stubWake();
  await withAgent(async ({ url, input, agent }) => {
    const client = new RspClient({ baseUrl: url, token: TOKEN });
    await client.connect();
    try {
      assert.equal(client.info.features.wake, true);
      const r = await client.wake({ holdMs: 5000 });
      assert.equal(r.ok, true);
      assert.equal(r.wake.ok, true);
      assert.equal(r.wake.holdMs, 5000);
      assert.equal(wake.calls.length, 1);
      assert.equal(wake.calls[0].holdMs, 5000);
      // 点亮后保持防熄屏
      assert.equal(input.powerMode, 'awake');
      // wake 由系统级处理，绝不作为输入事件注入
      assert.ok(!input.events.some((e) => e.cmd === 'wake'));
      assert.equal(agent.stats().wakeTotal, 1);
    } finally { await client.disconnect(); }
  }, { wake });
});

test('wake via POST /control fallback returns wake snapshot', async () => {
  const wake = stubWake();
  await withAgent(async ({ url }) => {
    const res = await fetch(`${url}/control?token=${TOKEN}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'wake', holdMs: 1234 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.wake.holdMs, 1234);
    assert.equal(wake.calls[0].holdMs, 1234);
  }, { wake });
});

test('wake out-of-range holdMs / nested in batch → bad_event (400)', async () => {
  const wake = stubWake();
  await withAgent(async ({ url }) => {
    const post = (ev) => fetch(`${url}/control?token=${TOKEN}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ev),
    });
    assert.equal((await post({ cmd: 'wake', holdMs: 99999 })).status, 400);
    assert.equal((await post({ cmd: 'wake', holdMs: -1 })).status, 400);
    assert.equal((await post({ cmd: 'wake', holdMs: 'x' })).status, 400);
    assert.equal((await post({ cmd: 'batch', events: [{ cmd: 'wake' }] })).status, 400);
    assert.equal(wake.calls.length, 0, '非法 wake 不得触发系统唤醒');
    assert.equal((await post({ cmd: 'wake' })).status, 200); // 无 holdMs 用默认
  }, { wake });
});

test('auto-wake: viewer connects while screen is dark → wake fires; autoWake=false disables', async () => {
  const input = stubInput();
  const capture = stubCapture();
  capture.jpeg.last = null; // 黑屏：尚无 JPEG 帧
  const wake = stubWake();
  const agent = createAgent({ token: TOKEN, host: '127.0.0.1', port: 0, input, capture, wake });
  const { url } = await agent.start();
  try {
    const client = new RspClient({ baseUrl: url, token: TOKEN });
    await client.connect(); // 打开 screen.ws → 触发自动唤醒
    const end = Date.now() + 2000;
    while (wake.calls.length === 0 && Date.now() < end) await sleep(15);
    assert.ok(wake.calls.length >= 1, '黑屏观众接入应自动唤醒');
    await client.disconnect();
  } finally { await agent.close(); }

  const wake2 = stubWake();
  const capture2 = stubCapture(); capture2.jpeg.last = null;
  const agent2 = createAgent({ token: TOKEN, host: '127.0.0.1', port: 0, input: stubInput(), capture: capture2, wake: wake2, autoWake: false });
  const { url: url2 } = await agent2.start();
  try {
    const client = new RspClient({ baseUrl: url2, token: TOKEN });
    await client.connect();
    await sleep(200);
    assert.equal(wake2.calls.length, 0, 'autoWake=false 不得自动唤醒');
    await client.disconnect();
  } finally { await agent2.close(); }
});
