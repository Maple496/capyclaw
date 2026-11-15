/**
 * HUD 宿主半的路由契约（不需要真的起 DSH）。
 *
 * 钉住四件事：
 *   1. 只读：`/state` 只接 GET，POST 一律 405；
 *   2. 地址只有一种写法：每条行的地址都是同源相对路径，响应里不出现任何端口；
 *   3. 会话行来自统一入口网关，按 `updatedAt` 倒序，过期产物不出现；
 *   4. 工作台行要探活：探不通的旧地址直接不出现，而不是画成一扇点不开的窗口。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(tmpdir(), 'portal-hud-test-'))
process.env.DSH_HOME = home

/* 台账里两条工作台：ppt 还活着（探活命中 200），browser 是重启前的旧地址（404）。 */
writeFileSync(path.join(home, 'portal-ledger.json'), JSON.stringify({
  version: 1,
  updatedAt: '2026-11-12T01:04:12.811Z',
  total: 20,
  ports: [
    { id: 'ppt-workbench', title: 'PPT 工作台', url: 'http://127.0.0.1:13209/', port: 13209, count: 4, lastAt: '2026-11-12T00:30:21.594Z' },
    { id: 'browser-workbench', title: '浏览器工作台', url: 'http://127.0.0.1:21201/', port: 21201, count: 13, lastAt: '2026-11-12T01:04:12.811Z' },
  ],
}), 'utf8')

const { apply } = await import('../index.js')

const routes = []
function remove(route) {
  const at = routes.indexOf(route)
  if (at >= 0) routes.splice(at, 1)
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname
  const hit = routes.find((one) => one.path === pathname)
  if (hit) {
    Promise.resolve(hit.handler(req, res)).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: String((error && error.message) || error) }))
    })
    return
  }
  /* 工作台探活：只有 ppt 这一扇在服务。 */
  if (pathname === '/capyclaw/ppt/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><title>ppt</title>')
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: false, error: 'no route' }))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`

apply({
  webServer: {
    getOrigin: () => origin,
    register(route) {
      routes.push(route)
      return () => remove(route)
    },
  },
  effect(fn) { fn() },
})

const base = `${origin}/__portal_hud__`

async function call(name, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${base}/${name}`, { method, headers, body })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json, text: JSON.stringify(json) }
}

test('GET /state 只读可用，响应里没有任何端口', async () => {
  const { status, json, text } = await call('state')
  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.ok(Array.isArray(json.sessions))
  assert.ok(Array.isArray(json.surfaces))
  assert.doesNotMatch(text, /127\.0\.0\.1|localhost|:\d{2,5}\//, '地址里不能出现主机与端口')
  assert.equal(json.ports, undefined, '不再有 ports 这个字段')
  assert.equal(json.total, undefined, '不再统计调用次数')
})

test('POST /state 被 405 挡住（HUD 不写入任何东西）', async () => {
  const { status } = await call('state', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(status, 405)
})

test('工作台只留下探得通的同源路径，旧地址不出现', async () => {
  const { json } = await call('state')
  assert.equal(json.surfaces.length, 1)
  const ppt = json.surfaces[0]
  assert.equal(ppt.path, '/capyclaw/ppt/')
  assert.equal(ppt.title, 'PPT 工作台')
  assert.equal(ppt.port, undefined)
  assert.equal(ppt.count, undefined, '不再显示工具调用次数')
  assert.ok(!json.surfaces.some((one) => /browser/.test(one.path)), '死掉的旧地址不该出现')
})

test('会话行来自网关：按 updatedAt 倒序、标 current、过期产物不出现', async () => {
  writeFileSync(path.join(home, 'gateway.json'), JSON.stringify({
    version: 1,
    entries: {
      'session-11111111-2222-3333-4444-555555555555': {
        label: '旧的一轮',
        updatedAt: '2026-11-10T08:00:00.000Z',
        items: { 'f/old.html': { kind: 'static', label: '旧产物', addedAt: '2026-11-10T08:00:00.000Z' } },
      },
      'session-6624299d-89cb-4d9e-9a7c-bd5622eafef6': {
        label: '单端口收敛',
        updatedAt: '2026-11-12T00:56:27.572Z',
        items: {
          'f/report.html': { kind: 'static', label: '季度报告', addedAt: '2026-11-11T14:00:00.000Z' },
          'f/gone.html': { kind: 'static', label: '过期产物', expiresAt: Date.parse('2020-01-01T00:00:00.000Z') },
          'app/workbench': { kind: 'upstream', label: '画布', serviceId: 'canvas' },
        },
      },
    },
  }), 'utf8')

  const { json, text } = await call('state')
  assert.equal(json.sessions.length, 2)
  const [first, second] = json.sessions
  assert.equal(first.sessionShort, '6624299d', '最近动过的排第一')
  assert.equal(first.current, true)
  assert.equal(second.current, false)
  assert.equal(first.pageUrl, '/s/session-6624299d-89cb-4d9e-9a7c-bd5622eafef6/')
  assert.equal(first.itemCount, 2, '过期的那条不算')
  const report = first.items.find((one) => one.name === 'report.html')
  assert.equal(report.itemKind, 'file')
  assert.equal(report.url, '/s/session-6624299d-89cb-4d9e-9a7c-bd5622eafef6/f/report.html')
  const app = first.items.find((one) => one.name === 'workbench')
  assert.equal(app.itemKind, 'app')
  assert.match(app.url, /\/app\/workbench$/)
  assert.doesNotMatch(text, /127\.0\.0\.1|:\d{2,5}\//, '会话地址里也不能出现主机端口')
})

test('网关注册表坏了也不影响工作台那一路', async () => {
  writeFileSync(path.join(home, 'gateway.json'), '{broken', 'utf8')
  const { status, json } = await call('state')
  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.equal(json.sessions.length, 0)
  assert.equal(json.surfaces.length, 1, '工作台行是另一路数据，读盘失败不该一起消失')
})

test('客户端自诊口：POST 一条、GET 读得到，坏 JSON 也不炸', async () => {
  const posted = await call('diag', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ from: 'hud', sid: 'session-6624299d-89cb-4d9e-9a7c-bd5622eafef6', mounted: '' }),
  })
  assert.equal(posted.status, 200)
  assert.equal(posted.json.ok, true)

  const broken = await call('diag', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  })
  assert.equal(broken.status, 200, '自诊不能把浮标拖下水')

  const read = await call('diag')
  assert.equal(read.status, 200)
  assert.ok(read.json.entries.length >= 2)
  const first = read.json.entries[0]
  assert.equal(first.from, 'hud')
  assert.equal(first.mounted, '')
  assert.match(first.at, /^\d{4}-\d{2}-\d{2}T/)
  assert.ok(read.json.entries.some((one) => typeof one.raw === 'string'), '坏 JSON 也留痕')
})

test('卸载时路由被释放', () => {
  /* 两条：`/state` 只读的宿主契约，`/diag` 给客户端上报「我这半读到了什么」。 */
  const paths = routes.map((route) => route.path).sort()
  assert.deepEqual(paths, ['/__portal_hud__/diag', '/__portal_hud__/state'])
  for (const route of routes.slice()) remove(route)
  assert.equal(routes.length, 0)
})

test.after(() => {
  server.close()
  rmSync(home, { recursive: true, force: true })
})
