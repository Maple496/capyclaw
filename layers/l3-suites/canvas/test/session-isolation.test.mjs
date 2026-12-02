/**
 * Canvas 会话间内容隔离端到端回归（F1b：canvas 会话化）。
 *
 * Canvas 是编辑器权威：跨会话串写的向量是编辑器 /state 全量镜像与工具进程内直连。
 * 这里用真实会话存储 + 桥路由 + 会话分发，起仿 service-host 的本地 HTTP 服务，断言：
 *   1) /state 镜像只落目标会话，别的会话一字不动；
 *   2) 客户端声明异会话镜像 → 响亮 409，不落库（E validateState）；
 *   3) 工具进程内直连（localSession 门面）按调用者 ALS 会话解析，active 切换不串。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BASE_PATH } from '../src/server/constants.mjs'
import { createBridgeRoutes } from '../src/server/routes/bridge.mjs'
import { createSessionDispatch, runWithSession } from '../src/server/session-context.mjs'
import { SessionStores, createSessionStoreFacade } from '../src/server/store/sessions.mjs'
import { setLocalSession, getDocOnly } from '../src/mcp/bridge-client.mjs'

const MOUNT = '/capyclaw/canvas'
const SESSION_PATH = /^\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
const SID_A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const SID_B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'

async function startServer(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-iso-'))
  const stores = new SessionStores({ hostDir: home })
  const store = createSessionStoreFacade(stores)
  const handlers = createBridgeRoutes({ store })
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
  return { origin, stores, store }
}

const docOf = (text) => ({ header: [], main: [{ type: 'paragraph', text }], footer: [] })
const stateUrl = (origin, sid) => origin + MOUNT + '/s/' + sid + BASE_PATH + '/state'
const postState = (origin, sid, body) => fetch(stateUrl(origin, sid), {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})

test('/state 镜像只落目标会话；异会话声明 → 409 不落库', async (t) => {
  const { origin, stores } = await startServer(t)

  /* A 镜像进 A → 落 A。 */
  const okA = await postState(origin, SID_A, { doc: docOf('A 的内容'), seq: 1, clientId: 'wb_a', sessionId: SID_A })
  assert.equal(okA.status, 200)
  assert.equal(stores.forSession(SID_A).get().doc.main[0].text, 'A 的内容')
  const b0 = stores.forSession(SID_B).get()
  assert.equal(b0.seq | 0, 0, 'B 从未被写过')

  /* 客户端声明 A 却镜像进 B → 异会话镜像 409，B 不落。 */
  const bad = await postState(origin, SID_B, { doc: docOf('串写'), seq: 2, clientId: 'wb_a', sessionId: SID_A })
  assert.equal(bad.status, 409)
  assert.match((await bad.json()).error, /会话不一致/)
  const b1 = stores.forSession(SID_B).get()
  assert.equal(b1.seq | 0, 0, '被拒镜像不落 B')

  /* B 镜像进 B（声明一致）→ 照常落 B，A 不受影响。 */
  const okB = await postState(origin, SID_B, { doc: docOf('B 的内容'), seq: 1, clientId: 'wb_b', sessionId: SID_B })
  assert.equal(okB.status, 200)
  assert.equal(stores.forSession(SID_B).get().doc.main[0].text, 'B 的内容')
  assert.equal(stores.forSession(SID_A).get().doc.main[0].text, 'A 的内容', 'A 不被 B 的镜像影响')
})

test('工具进程内直连按调用者 ALS 会话解析：active 切换不串', async (t) => {
  const { origin, stores, store } = await startServer(t)
  setLocalSession(store)
  t.after(() => setLocalSession(null))

  /* 给 A、B 各镜像一份不同内容。 */
  await postState(origin, SID_A, { doc: docOf('A 稿'), seq: 1, clientId: 'wb_a', sessionId: SID_A })
  await postState(origin, SID_B, { doc: docOf('B 稿'), seq: 1, clientId: 'wb_b', sessionId: SID_B })

  /* 用户聚焦 B（active=B），但 A 的工具调用必须读 A。 */
  stores.setActive(SID_B)
  const aDoc = await runWithSession(SID_A, () => getDocOnly())
  assert.equal(aDoc.doc.main[0].text, 'A 稿', '带 A 身份的调用读 A，尽管 active=B')

  /* 无会话上下文（诊断/旧路径）→ 解析 active=B。 */
  const activeDoc = await getDocOnly()
  assert.equal(activeDoc.doc.main[0].text, 'B 稿', '无 ALS 时回落 active 会话')

  /* B 的调用读 B。 */
  const bDoc = await runWithSession(SID_B, () => getDocOnly())
  assert.equal(bDoc.doc.main[0].text, 'B 稿')
})