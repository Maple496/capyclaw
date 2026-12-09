/**
 * F：会话模式锁的 PPT 端到端集成（真实 works.db + 真实桥路由 + 会话分发）。
 *
 * 钉住两条闸：
 *   1) 编辑器认领闸：/claim 首次认领固化本会话为 ppt；已固化为别的工作台 → 409
 *      响亮拒绝（指明已固化种类 + 请新开会话），所有权不落；
 *   2) 工具写闸：非 read 工具执行前认领；异种类硬拒（SESSION_MODE_LOCKED），
 *      read 不受限；无底座（standalone/文件后端）时守卫跳过，向后兼容。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openSessionState } from '@capyclaw/plugin-kit/store/session-state'
import {
  createSessionModeRegistry, bindToolsToSessionMode,
} from '@capyclaw/document-workbench/session-mode'
import { applyOp } from '../src/core/ops.js'
import { BASE_PATH } from '../src/server/constants.mjs'
import { createJsonPptApp } from '../src/server/ppt-shim.mjs'
import { createBridgeRoutes } from '../src/server/routes/bridge.mjs'
import { createSessionDispatch, bindToolsToCallerSession, currentSession } from '../src/server/session-context.mjs'
import { SessionStores, createSessionStoreFacade } from '../src/server/store/sessions.mjs'

const MOUNT = '/capyclaw/ppt'
const SESSION_PATH = /^\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
const SID_A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const SID_B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'

async function startServer(t, { modeRegistry }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-mode-'))
  const stores = new SessionStores({ hostDir: home })
  const store = createSessionStoreFacade(stores)
  const jsonP = createJsonPptApp(store)
  const handlers = createBridgeRoutes({ store, jsonP, applyOp, editorAvailable: true, modeRegistry })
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
  return { origin, stores }
}

test('编辑器认领闸：首认领固化 ppt；异种类会话认领 → 409 不落所有权', async (t) => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-mode-ws-'))
  const workStore = openSessionState({ dir: wsDir })
  t.after(() => { workStore.close(); fs.rmSync(wsDir, { recursive: true, force: true }) })
  const modeRegistry = createSessionModeRegistry(() => workStore)
  const { origin } = await startServer(t, { modeRegistry })
  const claimUrl = (sid) => origin + MOUNT + '/s/' + sid + BASE_PATH + '/claim'
  const claim = (sid, id) => fetch(claimUrl(sid), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, meta: { sessionId: sid } }),
  })

  /* A 首次认领 → 200，会话固化为 ppt。 */
  const first = await claim(SID_A, 'wb_a')
  assert.equal(first.status, 200)
  assert.equal(workStore.getSessionMode(SID_A).kind, 'ppt')

  /* B 已被别的工作台固化（canvas）→ 认领 ppt 硬拒 409。 */
  workStore.claimSessionMode(SID_B, 'canvas', 'wb_canvas')
  const rejected = await claim(SID_B, 'wb_b')
  assert.equal(rejected.status, 409, '异种类认领必须响亮拒绝')
  const body = await rejected.json()
  assert.match(body.error, /canvas/)
  assert.match(body.error, /请新开一个会话/)
  assert.equal(workStore.getSessionMode(SID_B).kind, 'canvas', '硬拒不改既有固化')

  /* A 再认领（同种类）→ 照常 200（租约刷新不受模式锁影响）。 */
  const again = await claim(SID_A, 'wb_a')
  assert.equal(again.status, 200)
})

test('工具写闸（真实 works.db）：异种类硬拒、read 放行、首写固化', async (t) => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-mode-tool-'))
  const workStore = openSessionState({ dir: wsDir })
  t.after(() => { workStore.close(); fs.rmSync(wsDir, { recursive: true, force: true }) })
  const modeRegistry = createSessionModeRegistry(() => workStore)
  workStore.claimSessionMode(SID_B, 'canvas')

  const calls = []
  const registry = {
    TOOL_META: { 'demo-write': { kind: 'write' }, 'demo-read': { kind: 'read' } },
    TOOL_IMPL: {
      'demo-write': async () => { calls.push('write') },
      'demo-read': async () => { calls.push('read') },
    },
  }
  bindToolsToSessionMode(registry, { kind: 'ppt', modeRegistry, currentSession })
  bindToolsToCallerSession(registry)

  /* B 已固化 canvas：ppt 写工具硬拒，read 放行。 */
  await assert.rejects(
    () => registry.TOOL_IMPL['demo-write']({}, { agent: { session: { id: SID_B } } }),
    (e) => e.code === 'SESSION_MODE_LOCKED' && e.lockedTo === 'canvas',
  )
  await registry.TOOL_IMPL['demo-read']({}, { agent: { session: { id: SID_B } } })
  assert.deepEqual(calls, ['read'])

  /* A 未认领：首写固化 ppt。 */
  await registry.TOOL_IMPL['demo-write']({}, { agent: { session: { id: SID_A } } })
  assert.equal(workStore.getSessionMode(SID_A).kind, 'ppt')
  assert.deepEqual(calls, ['read', 'write'])
})

test('无底座（standalone/文件后端）：认领与写闸都跳过，向后兼容', async (t) => {
  const modeRegistry = createSessionModeRegistry(() => null)
  const { origin } = await startServer(t, { modeRegistry })
  const res = await fetch(origin + MOUNT + '/s/' + SID_A + BASE_PATH + '/claim', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'wb_a' }),
  })
  assert.equal(res.status, 200, '无底座不启用模式锁')
  const registry = {
    TOOL_META: { 'demo-write': { kind: 'write' } },
    TOOL_IMPL: { 'demo-write': async () => 'ok' },
  }
  bindToolsToSessionMode(registry, { kind: 'ppt', modeRegistry, currentSession })
  bindToolsToCallerSession(registry)
  assert.equal(await registry.TOOL_IMPL['demo-write']({}, { agent: { session: { id: SID_A } } }), 'ok')
})