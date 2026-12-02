/**
 * @capyclaw/service-host 持久基准 harness（纯 node，直接 import src，临时目录后端）。
 *
 * 用法：node bench/bench.mjs bench/metrics_before.json
 *       node bench/bench.mjs bench/metrics_after.json
 *
 * 测量项（每项 ≥30 次，取中位数/p95）：
 *   dispatch_*   热路径微基准（fake req/res，不起端口）：URL 解析 / 前缀剥离 / 会话段剥离 /
 *                路由匹配 / 301 补尾斜杠 / 404 / POST Origin 判定 / shared-host 双层 dispatch
 *   http_*       真实 loopback server 全量往返：ping / healthz / metrics / 静态小文件 /
 *                静态大文件 / 404 / 会话段 / shared-host 会话段
 *
 * 不改任何公共 API；before/after 用同一份 harness 同一组参数。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { createServiceApp, createSharedHost } from '../src/index.mjs'

const outFile = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), 'metrics.json')

/* ---------- 统计 ---------- */
function stats(samplesMs) {
  const s = [...samplesMs].sort((a, b) => a - b)
  const at = (q) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]
  return {
    n: s.length,
    medianMs: +at(0.5).toFixed(4),
    p95Ms: +at(0.95).toFixed(4),
    minMs: +s[0].toFixed(4),
    maxMs: +s[s.length - 1].toFixed(4),
  }
}
const now = () => Number(process.hrtime.bigint()) / 1e6

async function measure(name, n, warmup, fn) {
  for (let i = 0; i < warmup; i++) await fn(i, true)
  const samples = []
  for (let i = 0; i < n; i++) {
    const t0 = now()
    await fn(i, false)
    samples.push(now() - t0)
  }
  const st = stats(samples)
  st.medianUs = +(st.medianMs * 1000).toFixed(2)
  st.p95Us = +(st.p95Ms * 1000).toFixed(2)
  return [name, st]
}

/* ---------- fake req/res（与 test/session-path.test.mjs 同形，只碰 writeHead/end） ---------- */
function fakeRes() {
  const out = { status: 0, headers: {}, body: '' }
  const res = {
    out,
    destroyed: false,
    writableEnded: false,
    writeHead(code, headers) { out.status = code; out.headers = headers || {}; return res },
    setHeader(name, value) { out.headers[name] = value },
    end(chunk) { out.body = chunk ? String(chunk) : ''; res.writableEnded = true; return res },
    destroy() { res.destroyed = true },
  }
  return res
}
const fakeReq = (url, method = 'GET', headers = {}) => ({ url, method, headers, socket: {} })

/* ---------- HTTP 客户端（keep-alive） ---------- */
const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxSockets: 1 })
function httpRequest(base, method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${p}`, { method, agent }, (res) => {
      let bytes = 0
      res.on('data', (c) => { bytes += c.length })
      res.on('end', () => resolve({ status: res.statusCode, bytes }))
    })
    req.on('error', reject)
    req.end()
  })
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'service-host-bench-'))
const metrics = {}

try {
  /* ---- 微基准 app：一条同步 GET 路由 + 一条 POST 路由 ---- */
  const micro = createServiceApp({ id: 'bench-micro', title: 'Bench', version: '0.0.0' })
  micro.get('/api/ping', (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pong') })
  micro.post('/api/echo', (req, res) => { res.writeHead(200); res.end('ok') })

  const D = (url, strip = '', method = 'GET', headers = {}) => async () => {
    const res = fakeRes()
    await micro.dispatch(fakeReq(url, method, headers), res, strip)
    if (!res.out.status) throw new Error(`dispatch 无响应: ${url}`)
  }

  /* shared-host：父 app + 子 app 双层 dispatch */
  const child = createServiceApp({ id: 'bench-child', title: 'Child', version: '0.0.0' })
  child.get('/api/ping', (req, res) => { res.writeHead(200); res.end('pong') })
  const shared = createSharedHost({ id: 'bench-shared' })
  shared.mount('/plugins/ppt', child)
  const DS = (url) => async () => {
    const res = fakeRes()
    await shared.app.dispatch(fakeReq(url), res, '')
    if (!res.out.status) throw new Error(`shared dispatch 无响应: ${url}`)
  }

  const scenarios = [
    await measure('dispatch_plain', 2000, 200, D('/api/ping')),
    await measure('dispatch_prefix', 2000, 200, D('/capyclaw/demo/api/ping', '/capyclaw/demo')),
    await measure('dispatch_session', 2000, 200, D('/capyclaw/demo/s/sess-abc123/api/ping', '/capyclaw/demo')),
    await measure('dispatch_session_root', 2000, 200, D('/capyclaw/demo/s/sess-abc123/', '/capyclaw/demo')),
    await measure('dispatch_301', 2000, 200, D('/capyclaw/demo/s/sess-abc123?tab=1', '/capyclaw/demo')),
    await measure('dispatch_404', 2000, 200, D('/capyclaw/demo/nope', '/capyclaw/demo')),
    await measure('dispatch_post_origin', 2000, 200, D('/api/echo', '', 'POST', { origin: 'http://127.0.0.1:5173' })),
    await measure('dispatch_shared_plain', 2000, 200, DS('/plugins/ppt/api/ping')),
    await measure('dispatch_shared_session', 2000, 200, DS('/plugins/ppt/s/sess-abc123/api/ping')),
  ]

  /* ---- 真实 HTTP：静态目录 + 路由 + healthz/metrics ---- */
  const staticDir = path.join(tmpRoot, 'static')
  fs.mkdirSync(staticDir, { recursive: true })
  fs.writeFileSync(path.join(staticDir, 'index.html'), `<!doctype html><title>bench</title>${'<p>hello</p>'.repeat(150)}`) // ~2KB
  fs.writeFileSync(path.join(staticDir, 'app.js'), `/* bench */\n${'console.log("line");\n'.repeat(24000)}`) // ~512KB
  const hostDir = path.join(tmpRoot, 'host')
  const app = createServiceApp({ id: 'bench-http', title: 'Bench HTTP', version: '0.0.0', metrics: () => [['bench_items', 3]] })
  app.get('/api/ping', (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pong') })
  app.static('/', staticDir)
  const started = await app.listen({ port: 0, hostDir, lockFile: path.join(hostDir, 'b.lock'), strictPort: true })
  const base = `http://127.0.0.1:${started.port}`

  const sharedHostDir = path.join(tmpRoot, 'shared-host')
  const sharedChild = createServiceApp({ id: 'bench-http-child', title: 'Child', version: '0.0.0' })
  sharedChild.get('/api/ping', (req, res) => { res.writeHead(200); res.end('pong') })
  const sharedHttp = createSharedHost({ id: 'bench-http-shared' })
  sharedHttp.mount('/plugins/ppt', sharedChild)
  const sharedStarted = await sharedHttp.listen({ port: 0, hostDir: sharedHostDir, lockFile: path.join(sharedHostDir, 'b.lock'), strictPort: true })
  const sharedBase = `http://127.0.0.1:${sharedStarted.port}`

  const H = (b, method, p, expectStatus, expectBytes = -1) => async () => {
    const r = await httpRequest(b, method, p)
    if (r.status !== expectStatus) throw new Error(`${p} 状态 ${r.status} ≠ ${expectStatus}`)
    if (expectBytes >= 0 && r.bytes !== expectBytes) throw new Error(`${p} 字节 ${r.bytes} ≠ ${expectBytes}`)
  }
  const smallBytes = fs.statSync(path.join(staticDir, 'index.html')).size
  const largeBytes = fs.statSync(path.join(staticDir, 'app.js')).size

  scenarios.push(
    await measure('http_ping', 300, 30, H(base, 'GET', '/api/ping', 200, 4)),
    await measure('http_healthz', 300, 30, H(base, 'GET', '/healthz', 200)),
    await measure('http_metrics', 300, 30, H(base, 'GET', '/metrics', 200)),
    await measure('http_static_small', 300, 30, H(base, 'GET', '/index.html', 200, smallBytes)),
    await measure('http_static_large', 300, 30, H(base, 'GET', '/app.js', 200, largeBytes)),
    await measure('http_404', 300, 30, H(base, 'GET', '/nope', 404)),
    await measure('http_session', 300, 30, H(base, 'GET', '/s/sess-abc123/api/ping', 200, 4)),
    await measure('http_shared_session', 300, 30, H(sharedBase, 'GET', '/plugins/ppt/s/sess-abc123/api/ping', 200, 4)),
  )

  for (const [name, st] of scenarios) metrics[name] = st

  await app.close()
  await sharedHttp.close()
  agent.destroy()

  const report = {
    package: '@capyclaw/service-host',
    label: path.basename(outFile).replace(/^metrics_?/, '').replace(/\.json$/, '') || 'run',
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    date: new Date().toISOString(),
    harness: 'bench/bench.mjs',
    metrics,
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n')
  console.log(`[service-host-bench] ${Object.keys(metrics).length} 项指标 → ${outFile}`)
  for (const [name, st] of Object.entries(metrics)) {
    console.log(`  ${name.padEnd(24)} median ${String(st.medianUs).padStart(9)} µs  p95 ${String(st.p95Us).padStart(9)} µs`)
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
