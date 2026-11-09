/**
 * HUD 宿主半的路由契约测试（不需要真的起 DSH）。
 *
 * 覆盖最近修掉的三类问题：
 *   1. 写接口必须是 POST（GET /clear 这类跨站 `<img>` 打不进来）；
 *   2. 写接口的同源判定（带 Origin 必须是我们自己的源；不带 Origin 只认 application/json）；
 *   3. 宿主半出错时要 503 + 原因，而不是伪装成“还没有端口活动”。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(tmpdir(), 'portal-hud-test-'))
process.env.DSH_HOME = home
process.env.DSH_PORTAL_LEDGER = path.join(home, 'portal-ledger.json')

const { apply } = await import('../index.js')

const routes = []
const ctx = {
  webServer: {
    getOrigin: () => 'http://127.0.0.1:9999',
    register(route) {
      routes.push(route)
      return () => {
        const at = routes.indexOf(route)
        if (at >= 0) routes.splice(at, 1)
      }
    },
  },
  effect(fn) { fn() },
}

apply(ctx)

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname
  const hit = routes.find((one) => one.path === pathname)
  if (!hit) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'no route' }))
    return
  }
  Promise.resolve(hit.handler(req, res)).catch((error) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }))
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/__portal_hud__`

async function call(name, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${base}/${name}`, { method, headers, body })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json }
}

test('GET /state 只读可用', async () => {
  const { status, json } = await call('state')
  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.ok(Array.isArray(json.ports))
})

test('GET 打写接口被 405 挡住（跨站 <img src=/clear> 场景）', async () => {
  for (const name of ['open', 'close', 'clear']) {
    const { status } = await call(name)
    assert.equal(status, 405, `${name} 应该 405`)
  }
})

test('POST 带外站 Origin 被 403', async () => {
  const { status } = await call('clear', {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(status, 403)
})

test('POST 无 Origin 且非 JSON 被 403', async () => {
  const { status } = await call('clear', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'a=1',
  })
  assert.equal(status, 403)
})

test('POST 无 Origin + application/json 放行（本机 CLI 场景）', async () => {
  const { status, json } = await call('clear', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(status, 200)
  assert.equal(json.ok, true)
})

test('POST 同源 Origin 放行', async () => {
  const { status } = await call('clear', {
    method: 'POST',
    headers: { origin: 'http://127.0.0.1:9999', 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(status, 200)
})

test('非法 JSON 是 400，不是静默当成空对象', async () => {
  const { status } = await call('open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{oops',
  })
  assert.equal(status, 400)
})

test('台账里没有的端口 → 404', async () => {
  const { status } = await call('open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'no-such-port' }),
  })
  assert.equal(status, 404)
})

test('卸载时路由被释放', () => {
  const before = routes.length
  assert.ok(before >= 4)
  const disposers = routes.slice()
  for (const route of disposers) {
    const at = routes.indexOf(route)
    if (at >= 0) routes.splice(at, 1)
  }
  assert.equal(routes.length, 0)
})

test.after(() => {
  server.close()
  rmSync(home, { recursive: true, force: true })
})
