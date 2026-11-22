// 回归测试：ddr0 代理请求体上限 / 上游超时 / 错误路径
//   1. readBody 超限：先 settle 再 destroy、413 语义、绝不永挂（my-works 修过的同款坑）
//   2. 正常 body 透传（含跨 chunk 的多字节 UTF-8）
//   3. backendReq 超时：abort 走现有 502 路径，上游 socket 关闭，健康请求不受影响
// 全部走回环 mock 服务，不联网。单独跑：node --test test/proxy.test.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { after, before, test } from 'node:test'
import { createProxyHandler, readBody, MAX_BODY_BYTES, BACKEND_TIMEOUT_MS } from '../lib/proxy.mjs'

// ---------- mock 上游 ----------
let backend
let backendBase
const hangSockets = new Set()

before(async () => {
  backend = createServer((req, res) => {
    if (req.url.startsWith('/api/hang')) {
      // 永不响应，模拟上游 hang；记录 socket 以便断言超时后被关闭
      hangSockets.add(req.socket)
      req.socket.on('close', () => hangSockets.delete(req.socket))
      return
    }
    if (req.url.startsWith('/api/slow')) {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      }, 80)
      return
    }
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ method: req.method, url: req.url, body, headers: req.headers }))
    })
  })
  await new Promise((r) => backend.listen(0, '127.0.0.1', r))
  backendBase = `http://127.0.0.1:${backend.address().port}`
})

after(async () => {
  for (const s of hangSockets) s.destroy()
  backend.closeAllConnections()
  await new Promise((r) => backend.close(r))
})

// ---------- 被测代理 ----------
async function startProxy(opts = {}) {
  const logs = []
  const log = { error: (m) => logs.push(String(m)) }
  const handler = createProxyHandler({ backendUrl: backendBase, log, ...opts })
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://proxy.local')
    Promise.resolve(handler(req, res, url)).then((handled) => {
      if (handled === false) { res.writeHead(404); res.end('Not found') }
    }).catch(() => { if (!res.headersSent) res.writeHead(500); res.end() })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    logs,
    async close() { server.closeAllConnections(); await new Promise((r) => server.close(r)) },
  }
}

// 带客户端超时守卫的 POST：返回 {status,body} 或 {err}，永不悬挂。
// chunked=true 时不带 Content-Length，逼服务端走流式累积检查路径。
function guardedPost(base, path, body, { headers = {}, chunked = false, timeoutMs = 4000 } = {}) {
  return new Promise((resolve) => {
    const u = new URL(path, base)
    const req = httpRequest({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(chunked ? { 'transfer-encoding': 'chunked' } : {}), ...headers },
    }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, body: data }) })
    })
    const timer = setTimeout(() => { req.destroy(); resolve({ err: new Error('CLIENT_TIMEOUT') }) }, timeoutMs)
    req.on('error', (e) => { clearTimeout(timer); resolve({ err: e }) })
    req.end(body)
  })
}

// mock 请求流：destroy 时像真实 IncomingMessage 一样触发 'close'。
// 若实现先 destroy 后 reject，'close' 兜底会先用 400 settle —— 以此验证「先 settle 再 destroy」。
function mockReq(headers = {}) {
  const req = new EventEmitter()
  req.headers = headers
  req.destroyed = false
  req.destroy = () => { req.destroyed = true; req.emit('close') }
  return req
}

// ---------- readBody 单元测试 ----------
test('readBody：正常 body 通过（含跨 chunk 的多字节 UTF-8）', async () => {
  const req = mockReq()
  const p = readBody(req, 1024)
  const text = '你好, ddr0'
  const buf = Buffer.from(text)
  req.emit('data', buf.subarray(0, 4)) // 故意切在多字节字符中间
  req.emit('data', buf.subarray(4))
  req.emit('end')
  assert.equal(await p, text)
  assert.equal(req.destroyed, false, '正常请求不应切断连接')
})

test('readBody：超限先 settle 再 destroy，status 413，绝不永挂', async () => {
  const req = mockReq()
  const p = readBody(req, 16)
  req.emit('data', Buffer.alloc(17))
  let guard
  const outcome = await Promise.race([
    p.then(() => ({ resolved: true }), (e) => ({ error: e })),
    new Promise((r) => { guard = setTimeout(() => r({ hung: true }), 2000) }),
  ])
  clearTimeout(guard)
  assert.ok(!outcome.hung, '超限 Promise 永挂 = 回归（destroy 不带 error 且未先 reject）')
  assert.ok(!outcome.resolved, '超限必须 reject')
  // 413 而非 close 兜底的 400：证明 reject 发生在 destroy 之前
  assert.equal(outcome.error.status, 413)
  assert.match(outcome.error.message, /exceeds 16 bytes/)
  assert.equal(req.destroyed, true, '超限后应切断连接，不再继续读体')
})

test('readBody：Content-Length 声明超限 → 不读体直接 413', async () => {
  const req = mockReq({ 'content-length': '99999' })
  const p = readBody(req, 1024)
  const error = await p.then(() => null, (e) => e)
  assert.equal(error?.status, 413)
  assert.equal(req.destroyed, true)
})

test('readBody：客户端断开（close）不悬挂', async () => {
  const req = mockReq()
  const p = readBody(req, 1024)
  req.emit('close')
  const error = await p.then(() => null, (e) => e)
  assert.equal(error?.status, 400)
})

// ---------- 集成测试 ----------
test('正常 POST/GET 透传：body、query、凭据头完整到达上游', async () => {
  const proxy = await startProxy()
  try {
    const payload = JSON.stringify({ title: '你好', n: 1 })
    const res = await fetch(`${proxy.base}/api/echo?x=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-token': 'tok-abc', cookie: 'sessionid=s1' },
      body: payload,
      signal: AbortSignal.timeout(4000),
    })
    assert.equal(res.status, 200)
    const echo = await res.json()
    assert.equal(echo.method, 'POST')
    assert.equal(echo.url, '/api/echo?x=1')
    assert.equal(echo.body, payload)
    assert.equal(echo.headers['x-session-token'], 'tok-abc')
    assert.equal(echo.headers.cookie, 'sessionid=s1')
    assert.equal(Number(echo.headers['content-length']), Buffer.byteLength(payload))

    const g = await fetch(`${proxy.base}/api/ping?a=b`, { signal: AbortSignal.timeout(4000) })
    assert.equal(g.status, 200)
    assert.equal((await g.json()).url, '/api/ping?a=b')
  } finally { await proxy.close() }
})

test('超限（小上限 + chunked 流式）：毫秒级收尾，服务器随后仍健康', async () => {
  const proxy = await startProxy({ maxBodyBytes: 1024 })
  try {
    const t0 = Date.now()
    const outcome = await guardedPost(proxy.base, '/api/echo', 'x'.repeat(4096), { chunked: true })
    const dt = Date.now() - t0
    assert.ok(dt < 3500, `超限请求应毫秒级收尾而非永挂（实际 ${dt}ms）`)
    if (outcome.err) {
      // 服务端主动切断连接是超限的标准行为；绝不能是客户端超时。
      assert.notEqual(outcome.err.message, 'CLIENT_TIMEOUT', '挂到客户端超时 = readBody 永挂回归')
    } else {
      assert.equal(outcome.status, 413)
    }
    assert.ok(proxy.logs.some((m) => m.includes('exceeds 1024 bytes')), '应记录超限错误日志')
    const h = await fetch(`${proxy.base}/api/ping`, { signal: AbortSignal.timeout(3000) })
    assert.equal(h.status, 200, '超限请求后服务器应仍健康（socket 未泄漏）')
  } finally { await proxy.close() }
})

test('默认 16 MiB 上限端到端生效', async () => {
  assert.equal(MAX_BODY_BYTES, 16 * 1024 * 1024)
  assert.equal(BACKEND_TIMEOUT_MS, 120_000)
  const proxy = await startProxy()
  try {
    const big = Buffer.alloc(MAX_BODY_BYTES + 1, 0x61)
    const t0 = Date.now()
    const outcome = await guardedPost(proxy.base, '/api/echo', big, { timeoutMs: 8000 })
    const dt = Date.now() - t0
    assert.ok(dt < 7000, `默认上限超限请求应快速收尾（实际 ${dt}ms）`)
    if (outcome.err) assert.notEqual(outcome.err.message, 'CLIENT_TIMEOUT')
    else assert.equal(outcome.status, 413)
    const h = await fetch(`${proxy.base}/api/ping`, { signal: AbortSignal.timeout(3000) })
    assert.equal(h.status, 200)
  } finally { await proxy.close() }
})

test('上游 hang：超时 abort 走现有 502 路径，上游 socket 被关闭', async () => {
  const proxy = await startProxy({ backendTimeoutMs: 150 })
  try {
    const t0 = Date.now()
    const res = await fetch(`${proxy.base}/api/hang`, { signal: AbortSignal.timeout(4000) })
    const dt = Date.now() - t0
    assert.equal(res.status, 502)
    assert.deepEqual(await res.json(), { error: 'Backend request failed' })
    assert.ok(dt < 3000, `超时应快速收尾（实际 ${dt}ms）`)
    assert.ok(
      proxy.logs.some((m) => m.includes('ddr0 代理请求失败') && m.includes('timeout')),
      '超时应走现有错误日志路径',
    )
    const deadline = Date.now() + 2000
    while (hangSockets.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
    assert.equal(hangSockets.size, 0, '上游 hang socket 应在超时后关闭，不留半挂连接')
  } finally { await proxy.close() }
})

test('时限内的慢响应正常透传，定时器被清理不误伤', async () => {
  const proxy = await startProxy({ backendTimeoutMs: 500 })
  try {
    const res = await fetch(`${proxy.base}/api/slow`, { signal: AbortSignal.timeout(4000) })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    await new Promise((r) => setTimeout(r, 600)) // 等过原定超时点，验证定时器已清理
    assert.deepEqual(proxy.logs, [], '健康请求不应触发超时/错误日志')
    const h = await fetch(`${proxy.base}/api/ping`, { signal: AbortSignal.timeout(3000) })
    assert.equal(h.status, 200)
  } finally { await proxy.close() }
})

test('上游不可达：现有 502 错误路径不变', async () => {
  const logs = []
  const handler = createProxyHandler({ backendUrl: 'http://127.0.0.1:1', log: { error: (m) => logs.push(String(m)) } })
  const server = createServer((req, res) => handler(req, res, new URL(req.url, 'http://proxy.local')))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/x`, { signal: AbortSignal.timeout(4000) })
    assert.equal(res.status, 502)
    assert.deepEqual(await res.json(), { error: 'Backend request failed' })
    assert.ok(logs.some((m) => m.includes('ddr0 代理请求失败')))
  } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)) }
})
