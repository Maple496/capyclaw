/**
 * HUD 宿主半的路由契约（不需要真的起 DSH）。
 *
 * 钉住四件事：
 *   1. 只读：`/state` 只接 GET，POST 一律 405；
 *   2. 地址只有一种写法：每条行的地址都是同源相对路径，响应里不出现任何端口；
 *   3. /state 只回 surfaces：会话产物改由浏览器半链接拦截认地址，不再服务端枚举；
 *   4. 工作台成员资格由「当前注册」定：没注册的（哪怕活着、哪怕台账里有）不出现，
 *      一个都没注册就返回空 surfaces（主区露宿主背景板）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { writeProfile, suiteRows } from './_profile.mjs'

const home = mkdtempSync(path.join(tmpdir(), 'portal-hud-test-'))
process.env.DSH_HOME = home
process.env.DSH_PROFILE = 'test'

/* 历史台账：ppt + browser 都用过。只作装饰（补标题），不决定成员资格。 */
writeFileSync(path.join(home, 'portal-ledger.json'), JSON.stringify({
  version: 1,
  updatedAt: '2026-11-12T01:04:12.811Z',
  total: 20,
  ports: [
    { id: 'ppt-workbench', title: 'PPT 工作台', url: 'http://127.0.0.1:13209/', port: 13209, count: 4, lastAt: '2026-11-12T00:30:21.594Z' },
    { id: 'browser-workbench', title: '浏览器工作台', url: 'http://127.0.0.1:21201/', port: 21201, count: 13, lastAt: '2026-11-12T01:04:12.811Z' },
  ],
}), 'utf8')

/* 当前注册：这个 profile 只启用了 ppt-suite。browser 没注册（下面它虽然活着也不该出现）。 */
writeProfile(home, 'test', ['@capyclaw/ppt-suite'], {
  '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
})

const { apply, __hudInternals } = await import('../index.js')
const { resetCache } = __hudInternals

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
  /* 探活：ppt 和 browser 都活着（200）。browser 活着但没注册 → 仍不该出现。 */
  if (pathname === '/capyclaw/ppt/' || pathname === '/capyclaw/browser/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><title>${pathname}</title>`)
    return
  }
  /* 自描述：ppt 有文档桥（url=桥基址），browser 无桥（url=入口）。宿主半据此拼内容探活路径。 */
  if (pathname === '/capyclaw/ppt/__host__') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ workbench: 'ppt', mode: 'embedded', mountPath: '/capyclaw/ppt', url: `${origin}/capyclaw/ppt/api/desktop/works/ppt-bridge`, editorUrl: `${origin}/capyclaw/ppt/` }))
    return
  }
  if (pathname === '/capyclaw/browser/__host__') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ workbench: 'browser', mode: 'embedded', mountPath: '/capyclaw/browser', url: `${origin}/capyclaw/browser/`, editorUrl: `${origin}/capyclaw/browser/` }))
    return
  }
  /* 内容闸：会话级桥 /status 报这个会话有没有 deck（with-deck 有，其余没有）。 */
  const statusMatch = pathname.match(/^\/capyclaw\/ppt\/s\/([^/]+)\/api\/desktop\/works\/ppt-bridge\/status$/)
  if (statusMatch) {
    const has = statusMatch[1] === 'with-deck'
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ bridge: 'ppt-workbench', has_deck: has, slides: has ? 3 : 0 }))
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

/* 只对网络瞬断重试（ECONNREFUSED/ECONNRESET/ETIMEDOUT/UND_ERR 等）：高负载下本地
 * socket 偶尔瞬断会让整批 fetch 用例一起红。重试只兜传输层错误，不掩盖断言失败，
 * 也不改生产探活逻辑——真实探活覆盖原样保留。 */
const TRANSIENT = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR|socket hang up|fetch failed/i
async function call(name, { method = 'GET', headers = {}, body } = {}) {
  let lastError
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const res = await fetch(`${base}/${name}`, { method, headers, body })
      const json = await res.json().catch(() => ({}))
      return { status: res.status, json, text: JSON.stringify(json) }
    } catch (error) {
      lastError = error
      const message = String((error && error.message) || error) + String((error && error.cause && error.cause.message) || '')
      if (!TRANSIENT.test(message)) throw error
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
  throw lastError
}

test('GET /state 只读可用，只回 surfaces，响应里没有任何端口', async () => {
  const { status, json, text } = await call('state')
  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.ok(Array.isArray(json.surfaces))
  assert.equal(json.sessions, undefined, '会话产物不再由 /state 列（链接拦截）')
  assert.equal(json.updatedAt, undefined, '不再有 updatedAt 字段')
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

test('成员资格由注册表定：browser 活着、台账里也有，但没注册就不出现', async () => {
  const { json } = await call('state')
  assert.equal(json.surfaces.length, 1)
  const ppt = json.surfaces[0]
  assert.equal(ppt.path, '/capyclaw/ppt/')
  assert.equal(ppt.title, 'PPT 工作台')
  assert.equal(ppt.port, undefined)
  assert.equal(ppt.count, undefined, '不再显示工具调用次数')
  assert.ok(!json.surfaces.some((one) => /browser/.test(one.path)), '没注册的工作台不该出现，哪怕它活着')
})

test('网关文件坏了也不影响工作台那一路（/state 已不读网关）', async () => {
  writeFileSync(path.join(home, 'gateway.json'), '{broken', 'utf8')
  const { status, json } = await call('state')
  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.equal(json.sessions, undefined, '会话行整套删了')
  assert.equal(json.surfaces.length, 1, '工作台行是另一路数据，网关坏不该一起消失')
})

test('内容闸：/state?sid 把会话级 has_deck 译成 hasContent，并回 echo sid', async () => {
  const withDeck = await call('state?sid=with-deck')
  assert.equal(withDeck.status, 200)
  assert.equal(withDeck.json.sid, 'with-deck')
  assert.equal(withDeck.json.surfaces[0].hasContent, true, '有 deck 才自动摆 ppt')

  const noDeck = await call('state?sid=no-deck')
  assert.equal(noDeck.json.sid, 'no-deck')
  assert.equal(noDeck.json.surfaces[0].hasContent, false, '没 deck 露背景板')

  const noSid = await call('state')
  assert.equal(noSid.json.surfaces[0].hasContent, true, '没带 sid 默认放行，不挡手动开')
})

test('注册了 browser 后它也出现（类型无关，注册驱动）', async () => {
  writeProfile(home, 'test', ['@capyclaw/ppt-suite', '@capyclaw/browser-suite'], {
    '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
    '@capyclaw/browser-suite': suiteRows('browser-workbench', '/capyclaw/browser'),
  })
  resetCache()
  const { json } = await call('state')
  assert.equal(json.surfaces.length, 2)
  assert.deepEqual(json.surfaces.map((one) => one.path).sort(), ['/capyclaw/browser/', '/capyclaw/ppt/'])
  /* 每行带 slug（id 去 -workbench 后缀）：客户端按会话模式 slug 匹配，类型无关。 */
  const byPath = Object.fromEntries(json.surfaces.map((one) => [one.path, one.slug]))
  assert.equal(byPath['/capyclaw/ppt/'], 'ppt')
  assert.equal(byPath['/capyclaw/browser/'], 'browser')
})

test('会话模式锁透出：/state?sid 回 mode（work-store 绑定），无底座/无绑定 → mode:""', async () => {
  const { setWorkStore, sessionMode } = __hudInternals
  /* 注入一个真形态的底座：ppt 会话绑定 ppt，browser 会话绑定 browser，其余无绑定。 */
  const bindings = { 'ppt-sess': { kind: 'ppt' }, 'browser-sess': { kind: 'browser' } }
  setWorkStore({ getSessionMode: (sid) => bindings[sid] || null })
  try {
    const ppt = await call('state?sid=ppt-sess')
    assert.equal(ppt.json.mode, 'ppt', '绑定 ppt 的会话回 mode=ppt')
    const browser = await call('state?sid=browser-sess')
    assert.equal(browser.json.mode, 'browser', '绑定 browser 的会话回 mode=browser')
    const none = await call('state?sid=chat-sess')
    assert.equal(none.json.mode, '', '没绑定的会话 mode="" → 客户端露聊天窗')
    const noSid = await call('state')
    assert.equal(noSid.json.mode, '', '没带 sid → mode=""')
    assert.equal(sessionMode('ppt-sess'), 'ppt')
    assert.equal(sessionMode(''), '')
  } finally {
    setWorkStore(null)
  }
  /* 底座撤走（无 work-store）：降级 mode=""，绝不报错。 */
  const degraded = await call('state?sid=ppt-sess')
  assert.equal(degraded.status, 200)
  assert.equal(degraded.json.mode, '', '无底座降级为无绑定')
})

test('mode 与 surfaces 成员/排序解耦：装了 browser 也不改 ppt 会话的 mode', async () => {
  const { setWorkStore } = __hudInternals
  /* 两件套都注册（browser lastAt 更新会排 surfaces[0]），但会话绑定 ppt。 */
  writeProfile(home, 'test', ['@capyclaw/ppt-suite', '@capyclaw/browser-suite'], {
    '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
    '@capyclaw/browser-suite': suiteRows('browser-workbench', '/capyclaw/browser'),
  })
  resetCache()
  setWorkStore({ getSessionMode: (sid) => (sid === 'ppt-sess' ? { kind: 'ppt' } : null) })
  try {
    const { json } = await call('state?sid=ppt-sess')
    assert.equal(json.mode, 'ppt', 'mode 由会话绑定定，不被「装了 browser」改写')
    assert.equal(json.surfaces.length, 2, 'surfaces 仍按注册列全（成员资格不变）')
    /* 客户端会按 mode=ppt 从 surfaces 里挑 ppt，而非 surfaces[0]（可能是 browser）。 */
    const picked = json.surfaces.find((one) => one.slug === json.mode)
    assert.equal(picked.path, '/capyclaw/ppt/')
  } finally {
    setWorkStore(null)
  }
})

test('一个都没注册、台账也空：surfaces 为空（主区露宿主背景板）', async () => {
  writeFileSync(path.join(home, 'portal-ledger.json'), JSON.stringify({ version: 1, ports: [] }), 'utf8')
  writeProfile(home, 'test', [], {})
  resetCache()
  const { json } = await call('state')
  assert.equal(json.surfaces.length, 0, '没注册任何工作台就不摆窗，露背景')
})

test('卸载时路由被释放', () => {
  /* 只剩一条：`/state` 只读的宿主契约（自诊口 /diag 已随临时诊断一起删掉）。 */
  const paths = routes.map((route) => route.path).sort()
  assert.deepEqual(paths, ['/__portal_hud__/state'])
  for (const route of routes.slice()) remove(route)
  assert.equal(routes.length, 0)
})

test.after(() => {
  server.close()
  rmSync(home, { recursive: true, force: true })
})
