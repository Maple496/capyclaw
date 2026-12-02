/**
 * 会话间内容隔离的端到端回归（2026-11-17 跨会话串写事故）。
 *
 * 事故：在会话 A 让工具改背景，任务执行期间切到会话 B（active=B），结果 A 的
 * 工具把 B 的稿子改了。根因是工具侧 HTTP 客户端的「宿主不认会话段」降级开关被
 * 一次普通资源 404 永久触发，之后所有写入回落「最近聚焦的窗口」。
 *
 * 这里用真实的会话存储 + 桥路由 + 会话分发，起一个仿 service-host 的本地 HTTP
 * 服务，走工具真正的写路径（bridge-client.push → /s/<sid>/… → runBatch），断言：
 *   1) active=B 时，带 A 身份的工具调用只改 A，B 一字不动；
 *   2) A 任务中途来一次资源 404（恢复不存在的 checkpoint），后续写入仍只落 A。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { applyOp } from '../src/core/ops.js'
import { BASE_PATH } from '../src/server/constants.mjs'
import { createJsonPptApp } from '../src/server/ppt-shim.mjs'
import { createBridgeRoutes } from '../src/server/routes/bridge.mjs'
import {
  createSessionDispatch, bindToolsToCallerSession, runWithSession,
} from '../src/server/session-context.mjs'
import { SessionStores, createSessionStoreFacade } from '../src/server/store/sessions.mjs'
import { push, get } from '../src/mcp/bridge-client.mjs'

const MOUNT = '/capyclaw/ppt'
const SESSION_PATH = /^\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
const SID_A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const SID_B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'

test('工具写入只落调用者会话：active=B 时 A 的调用不改 B，资源 404 也不串', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-iso-'))
  const stores = new SessionStores({ hostDir: home })
  const store = createSessionStoreFacade(stores)
  const jsonP = createJsonPptApp(store)
  const handlers = createBridgeRoutes({ store, jsonP, applyOp, editorAvailable: true })
  const dispatch = createSessionDispatch(handlers, stores)

  /* 仿 service-host：剥挂载前缀 + 会话段，把会话 id 挂到 req/u 上再交给分发。 */
  const seen = []
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname.startsWith(MOUNT + '/')) u.pathname = u.pathname.slice(MOUNT.length) || '/'
    const m = SESSION_PATH.exec(u.pathname)
    if (m) { req.sessionId = m[1]; u.sessionId = m[1]; u.pathname = u.pathname.slice(m[0].length) || '/' }
    seen.push({ sid: req.sessionId || '', pathname: u.pathname, method: req.method })
    let handled = false
    try { handled = await dispatch(req, res, u) }
    catch (error) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(error) })); return }
    if (!handled) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'not found' })) }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  process.env.PPT_BRIDGE_URL = origin + MOUNT + BASE_PATH
  t.after(() => {
    delete process.env.PPT_BRIDGE_URL
    return new Promise((resolve) => server.close(() => { fs.rmSync(home, { recursive: true, force: true }); resolve() }))
  })

  /* 给 A  seeded 一页（set-background 需要已有 slides）。 */
  await runWithSession(SID_A, () => push([{ op: 'add-slide', slide: { id: 's1', elements: [] } }], 'seed'))

  /* 用户切到 B：active=B。这正是事故发生的条件。 */
  stores.setActive(SID_B)
  assert.equal(stores.activeSession(), SID_B)

  /* 工具注册 + 绑定调用者会话（与 relay.tools 同一条装配）。 */
  const registry = {
    TOOL_IMPL: {
      'demo-recolor': async () => push([{ op: 'set-background', color: '#000000' }], 'recolor'),
      'demo-recolor-again': async () => push([{ op: 'set-background', color: '#123456' }], 'recolor-again'),
    },
  }
  bindToolsToCallerSession(registry)
  const execA = { agent: { session: { id: SID_A } } }

  /* A 的工具调用：尽管 active=B，写入必须只落 A。 */
  await registry.TOOL_IMPL['demo-recolor']({}, execA)
  let a = stores.forSession(SID_A).get()
  let b = stores.forSession(SID_B).get()
  assert.equal(a.deck.slides[0].background.color, '#000000', 'A 的背景被改成黑色')
  assert.ok(!b.deck || !Array.isArray(b.deck.slides) || b.deck.slides.length === 0, 'B 不该有任何页')
  assert.equal(b.seq | 0, 0, 'B 的序列号必须为 0（从未被写过）')

  /* 事故链复现：A 任务中途恢复一个不存在的 checkpoint（资源 404），随后继续写。
   * 旧代码会在这里永久降级，把后续写入送到 active=B；修复后必须仍只落 A。 */
  await runWithSession(SID_A, async () => {
    await assert.rejects(get('/task/checkpoint?name=nope'), /404/)
  })
  await registry.TOOL_IMPL['demo-recolor-again']({}, execA)
  a = stores.forSession(SID_A).get()
  b = stores.forSession(SID_B).get()
  assert.equal(a.deck.slides[0].background.color, '#123456', '资源 404 之后 A 的写入仍落 A')
  assert.ok(!b.deck || !Array.isArray(b.deck.slides) || b.deck.slides.length === 0, 'B 依旧一字不动')
  assert.equal(b.seq | 0, 0)

  /* 所有桥主端点写入（POST）都必须带 A 的会话段——没有一次回落到无会话地址。 */
  const writes = seen.filter((r) => r.method === 'POST' && r.pathname === BASE_PATH)
  assert.ok(writes.length >= 3, '至少 seed + 两次改色三次写入')
  assert.ok(writes.every((r) => r.sid === SID_A), '每次写入都带调用者 A 的会话段')
})

test('E：编辑器镜像声明异会话 → PPT 校验器响亮 409，不落库；一致则照常', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-iso-state-'))
  const stores = new SessionStores({ hostDir: home })
  const store = createSessionStoreFacade(stores)
  const jsonP = createJsonPptApp(store)
  const handlers = createBridgeRoutes({ store, jsonP, applyOp, editorAvailable: true })
  const dispatch = createSessionDispatch(handlers, stores)
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname.startsWith(MOUNT + '/')) u.pathname = u.pathname.slice(MOUNT.length) || '/'
    const m = SESSION_PATH.exec(u.pathname)
    if (m) { req.sessionId = m[1]; u.sessionId = m[1]; u.pathname = u.pathname.slice(m[0].length) || '/' }
    let handled = false
    try { handled = await dispatch(req, res, u) }
    catch (error) { res.writeHead(500); res.end(JSON.stringify({ error: String(error) })); return }
    if (!handled) { res.writeHead(404); res.end('{"ok":false}') }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  t.after(() => new Promise((resolve) => server.close(() => { fs.rmSync(home, { recursive: true, force: true }); resolve() })))

  const stateUrl = (sid) => origin + MOUNT + '/s/' + sid + BASE_PATH + '/state'
  const foreignDeck = { slides: [{ id: 'foreign', background: { type: 'solid', color: '#3B1E63' } }] }

  /* 客户端声明自己属于 A，却把镜像 POST 进 B 的端点 → 异会话镜像，409。 */
  const bad = await fetch(stateUrl(SID_B), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deck: foreignDeck, clientId: 'wb_a', sessionId: SID_A }),
  })
  assert.equal(bad.status, 409, '异会话镜像必须被响亮拒绝')
  assert.match((await bad.json()).error, /会话不一致/)
  const bAfterBad = stores.forSession(SID_B).get()
  assert.ok(!bAfterBad.deck || !Array.isArray(bAfterBad.deck.slides) || bAfterBad.deck.slides.length === 0, '被拒镜像不落 B')

  /* 声明与目标一致（B 镜像进 B）→ 照常 200 落库。 */
  const good = await fetch(stateUrl(SID_B), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deck: { slides: [{ id: 'mine' }] }, clientId: 'wb_b', sessionId: SID_B }),
  })
  assert.equal(good.status, 200)
  assert.deepEqual(stores.forSession(SID_B).get().deck.slides, [{ id: 'mine' }])
})
