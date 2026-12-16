/**
 * HUD 宿主半的路由契约（不需要真的起 DSH）。
 *
 * 钉住四件事：
 *   1. 只读：`/state` 只接 GET，POST 一律 405；
 *   2. 地址只有一种写法：每条行的地址都是同源相对路径，响应里不出现任何端口；
 *   3. /state 只回 surfaces：会话产物改由浏览器半链接拦截认地址，不再服务端枚举；
 *   4. 工作台成员资格由「探活并集」定：注册表∪manifest∪台账里此刻真挂载的都出现，
 *      没挂载的（哪怕注册了/台账有）不出现；一个都没挂载就返回空 surfaces（露背景板）。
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

/* 当前注册：这个 profile 只启用了 ppt-suite；browser 靠台账+探活并入（混装世代场景）。 */
writeProfile(home, 'test', ['@capyclaw/ppt-suite'], {
  '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
})

const { __hudInternals } = await import('../index.js')
const { resetCache, route, bindOrigin, activate } = __hudInternals

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname
  /* /__portal_hud__/* 走真实的分发器（与 own-server 的单一前缀挂载完全同一条路径）。 */
  if (pathname === '/__portal_hud__' || pathname.startsWith('/__portal_hud__/')) {
    Promise.resolve(route(req, res)).catch((error) => {
      if (res.writableEnded) return
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: String((error && error.message) || error) }))
    })
    return
  }
  /* 探活：ppt/browser/example 都活着（200）。browser 虽没进 manifest 但台账有+活着 → 并集上 /state。 */
  if (pathname === '/capyclaw/ppt/' || pathname === '/capyclaw/browser/' || pathname === '/capyclaw/example/') {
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
  /* example 无文档桥（url=入口）：内容探活打不到 /status → 默认放行（选择器永远可摆）。 */
  if (pathname === '/capyclaw/example/__host__') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ workbench: 'example', mode: 'embedded', mountPath: '/capyclaw/example', url: `${origin}/capyclaw/example/`, editorUrl: `${origin}/capyclaw/example/` }))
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
  /* 鉴权拒绝：路由命中、但请求未认证（DSH 0.3 形状：401 + no-store）。 */
  if (pathname === '/capyclaw/gated/' || pathname === '/capyclaw/gated/__host__') {
    res.writeHead(401, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
    res.end('unauthorized')
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: false, error: 'no route' }))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`

bindOrigin(() => origin)
activate({})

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

test('成员资格=探活并集：browser 活着、台账里有，即使没进注册表也出现', async () => {
  const { json } = await call('state')
  const real = json.surfaces
  /* manifest 只注册 ppt，但台账记了 browser 且它活着 → 并集+探活让它也上 /state（混装世代）。 */
  assert.deepEqual(real.map((one) => one.path).sort(), ['/capyclaw/browser/', '/capyclaw/ppt/'])
  const ppt = real.find((one) => one.path === '/capyclaw/ppt/')
  assert.equal(ppt.title, 'PPT 工作台')
  assert.equal(ppt.port, undefined)
  assert.equal(ppt.count, undefined, '不再显示工具调用次数')
})

test('网关文件坏了也不影响工作台那一路（/state 已不读网关）', async () => {
  writeFileSync(path.join(home, 'gateway.json'), '{broken', 'utf8')
  const { status, json } = await call('state')
  assert.equal(status, 200)
  assert.equal(json.ok, true)
  assert.equal(json.sessions, undefined, '会话行整套删了')
  assert.equal(json.surfaces.length, 2, '工作台行是另一路数据，网关坏不该一起消失')
})

test('内容闸：/state?sid 把会话级 has_deck 译成 hasContent，并回 echo sid', async () => {
  /* 并集后 surfaces[0] 可能是 lastAt 更新的 browser，故按 slug 挑 ppt 再验内容闸。 */
  const pptOf = (json) => json.surfaces.find((one) => one.slug === 'ppt')
  const withDeck = await call('state?sid=with-deck')
  assert.equal(withDeck.status, 200)
  assert.equal(withDeck.json.sid, 'with-deck')
  assert.equal(pptOf(withDeck.json).hasContent, true, '有 deck 才自动摆 ppt')

  const noDeck = await call('state?sid=no-deck')
  assert.equal(noDeck.json.sid, 'no-deck')
  assert.equal(pptOf(noDeck.json).hasContent, false, '没 deck 露背景板')

  const noSid = await call('state')
  assert.equal(pptOf(noSid.json).hasContent, true, '没带 sid 默认放行，不挡手动开')
})

test('注册了 browser 后它也出现（类型无关，注册驱动）', async () => {
  writeProfile(home, 'test', ['@capyclaw/ppt-suite', '@capyclaw/browser-suite'], {
    '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
    '@capyclaw/browser-suite': suiteRows('browser-workbench', '/capyclaw/browser'),
  })
  resetCache()
  const { json } = await call('state')
  const real = json.surfaces
  assert.equal(real.length, 2)
  assert.deepEqual(real.map((one) => one.path).sort(), ['/capyclaw/browser/', '/capyclaw/ppt/'])
  /* 每行带 slug（id 去 -workbench 后缀）：客户端按会话模式 slug 匹配，类型无关。 */
  const byPath = Object.fromEntries(real.map((one) => [one.path, one.slug]))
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
    const real = json.surfaces
    assert.equal(real.length, 2, 'surfaces 仍按注册列全（成员资格不变）')
    /* 客户端会按 mode=ppt 从 surfaces 里挑 ppt，而非 surfaces[0]（可能是 browser）。 */
    const picked = real.find((one) => one.slug === json.mode)
    assert.equal(picked.path, '/capyclaw/ppt/')
  } finally {
    setWorkStore(null)
  }
})

test('idleDefault 套件注册：idleDefault 透传到 /state surfaces；未认领 modeExplicit=false', async () => {
  writeProfile(home, 'test', ['@capyclaw/ppt-suite', '@capyclaw/example-suite'], {
    '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
    '@capyclaw/example-suite': [{ id: 'example-workbench', name: '@capyclaw/example-workbench', config: { mountPath: '/capyclaw/example', idleDefault: true } }],
  })
  resetCache()
  const { json } = await call('state?sid=chat-sess')
  const wall = json.surfaces.find((one) => one.id === 'example-workbench')
  assert.ok(wall, '注册了的空态选择器（idleDefault 套件）出现')
  assert.equal(wall.idleDefault, true)
  assert.equal(wall.slug, 'example')
  assert.equal(wall.hasContent, true, '选择器无文档桥，内容闸默认放行')
  const ppt = json.surfaces.find((one) => one.id === 'ppt-workbench')
  assert.equal(ppt.idleDefault, false)
  assert.equal(json.mode, '', '没认领')
  assert.equal(json.modeExplicit, false)
})

test('显式认领豁免内容闸：被选种类哪怕还没内容也 hasContent=true；懒认领不豁免', async () => {
  const { setWorkStore } = __hudInternals
  writeProfile(home, 'test', ['@capyclaw/ppt-suite', '@capyclaw/example-suite'], {
    '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
    '@capyclaw/example-suite': [{ id: 'example-workbench', name: '@capyclaw/example-workbench', config: { mountPath: '/capyclaw/example', idleDefault: true } }],
  })
  resetCache()
  /* picked-sess 显式认领 ppt（空态选择器上点选）；lazy-sess 懒认领 ppt（工具首写）。
   * 两个会话都不是 with-deck → ppt 桥报 has_deck=false。 */
  setWorkStore({
    getSessionMode: (sid) => {
      if (sid === 'picked-sess') return { kind: 'ppt', explicit: true }
      if (sid === 'lazy-sess') return { kind: 'ppt' }
      return null
    },
  })
  try {
    const picked = await call('state?sid=picked-sess')
    assert.equal(picked.json.mode, 'ppt')
    assert.equal(picked.json.modeExplicit, true, '显式认领透出 modeExplicit')
    const pickedPpt = picked.json.surfaces.find((one) => one.slug === 'ppt')
    assert.equal(pickedPpt.hasContent, true, '显式认领豁免内容闸：没 deck 也摆')

    const lazy = await call('state?sid=lazy-sess')
    assert.equal(lazy.json.mode, 'ppt')
    assert.equal(lazy.json.modeExplicit, false, '懒认领不是显式')
    const lazyPpt = lazy.json.surfaces.find((one) => one.slug === 'ppt')
    assert.equal(lazyPpt.hasContent, false, '懒认领不豁免：没 deck 仍露背景板')
  } finally {
    setWorkStore(null)
  }
})

/* ── 空态选择器：本包不内置，/state 只透传套件的 idleDefault 行；/claim 显式认领 ── */

function registerPptOnly() {
  writeProfile(home, 'test', ['@capyclaw/ppt-suite'], {
    '@capyclaw/ppt-suite': suiteRows('ppt-workbench', '/capyclaw/ppt'),
  })
  resetCache()
}

test('空态选择器不内置：没注册 idleDefault 套件时 /state 不补行（内置墙已退役）', async () => {
  registerPptOnly()
  const { json } = await call('state?sid=chat-sess')
  assert.ok(json.surfaces.some((one) => one.id === 'ppt-workbench'), '真实工作台照常在')
  assert.ok(!json.surfaces.some((one) => one.builtin), '没有内置行')
  assert.ok(!json.surfaces.some((one) => one.idleDefault), '没装 idleDefault 套件就没有空态选择器，空态露裸聊天窗')
  assert.ok(!json.surfaces.some((one) => one.id === 'wall-builtin' || String(one.path || '').startsWith('/__portal_hud__/wall')), '内置墙路径不再出现')
})

test('内置墙页面已退役：/__portal_hud__/wall/ 不再 serve（404）', async () => {
  const page = await fetch(`${base}/wall/`)
  assert.equal(page.status, 404, '防回归：客户端旧兜底若还硬编码这个地址会打到这里')
})

test('claim：显式认领委托 work-store（explicit:true），校验注册种类', async () => {
  registerPptOnly()
  const { setWorkStore } = __hudInternals
  const calls = []
  setWorkStore({
    getSessionMode: () => null,
    claimSessionMode: (sid, kind, by, opts) => {
      calls.push({ sid, kind, by, opts })
      return { ok: true, kind, fresh: true, explicit: true }
    },
  })
  try {
    const ok = await call('claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sid: 's1', kind: 'ppt' }),
    })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.ok, true)
    assert.equal(ok.json.explicit, true)
    assert.deepEqual(calls, [{ sid: 's1', kind: 'ppt', by: 'portal-hud', opts: { explicit: true } }])

    const unregistered = await call('claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sid: 's1', kind: 'canvas' }),
    })
    assert.equal(unregistered.status, 400, '没注册的种类不能认领')
    assert.equal(unregistered.json.ok, false)

    const self = await call('claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sid: 's1', kind: 'wall' }),
    })
    assert.equal(self.status, 400, 'wall 不再是注册种类（内置墙已退役）→ 按未注册拒绝')

    const missing = await call('claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sid: 's1' }),
    })
    assert.equal(missing.status, 400, '缺 kind 拒绝')

    const locked = await call('claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sid: 's1', kind: 'ppt' }),
    })
    assert.equal(locked.json.ok, true, '同种类再认领放行（幂等）')
  } finally {
    setWorkStore(null)
  }
  const get = await call('claim')
  assert.equal(get.status, 405, 'claim 只接 POST')
})

test('claim：已固化别种 → lockedTo；无底座 → skipped 降级', async () => {
  registerPptOnly()
  const { setWorkStore } = __hudInternals
  setWorkStore({
    getSessionMode: () => ({ kind: 'browser' }),
    claimSessionMode: (sid, kind) => ({ ok: false, kind, lockedTo: 'browser' }),
  })
  try {
    const { status, json } = await call('claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sid: 's1', kind: 'ppt' }),
    })
    assert.equal(status, 200)
    assert.equal(json.ok, false)
    assert.equal(json.lockedTo, 'browser', '空态选择器据此提示「请新开会话」')
  } finally {
    setWorkStore(null)
  }
  /* 底座缺席：不报错，skipped 降级（与三桥 standalone 同语义）。 */
  const degraded = await call('claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sid: 's1', kind: 'ppt' }),
  })
  assert.equal(degraded.status, 200)
  assert.equal(degraded.json.ok, true)
  assert.equal(degraded.json.skipped, true)
})

test('一个都没注册、台账也空：surfaces 为空，不内置空态选择器', async () => {
  writeFileSync(path.join(home, 'portal-ledger.json'), JSON.stringify({ version: 1, ports: [] }), 'utf8')
  writeProfile(home, 'test', [], {})
  resetCache()
  const { json } = await call('state')
  assert.equal(json.surfaces.length, 0, '没有工作台就没有行：空态选择器由套件（应用商店）提供，本包不补')
})

test('鉴权拒绝（401/403）不当作卸载：命中路由=挂着，照常上 /state', async () => {
  /* DSH 0.3 的 webServer 先命中命名路由、再拒绝未认证请求（401 + no-store）。
   * 宿主侧自探活没有渲染端凭据，只能看到 401；若当它「没挂载」，主区会空掉。 */
  writeProfile(home, 'test', ['@capyclaw/gated-suite', '@capyclaw/gone-suite'], {
    '@capyclaw/gated-suite': suiteRows('gated-workbench', '/capyclaw/gated'),
    '@capyclaw/gone-suite': suiteRows('gone-workbench', '/capyclaw/gone'),
  })
  resetCache()
  const { json } = await call('state')
  const real = json.surfaces
  assert.deepEqual(real.map((one) => one.path), ['/capyclaw/gated/'], '401 的已挂载工作台上 /state；404 的没挂载工作台不上')
  assert.equal(real[0].hasContent, true, '内容探活同样 401 → 默认放行，不误伤卡片')
})

test('单前缀分发：state / claim 各归其位，未知路径 404', async () => {
  /* 0.3 起只有一条前缀挂载（own-server 负责注册/卸载），两条路径在 route() 内分派。 */
  assert.equal(__hudInternals.PREFIX, '/__portal_hud__')
  assert.equal(typeof route, 'function')
  const unknown = await fetch(`${base}/nope`)
  assert.equal(unknown.status, 404)
  const state = await fetch(`${base}/state`)
  assert.equal(state.status, 200)
})

test.after(() => {
  server.close()
  rmSync(home, { recursive: true, force: true })
})
