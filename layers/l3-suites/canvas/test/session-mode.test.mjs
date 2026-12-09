/**
 * F：会话模式锁的 Canvas 端到端集成（真实 works.db + 真实桥路由 + 会话分发）。
 * 与 PPT 同一套底座（work-store 模式锁 + document-workbench 守卫），kind='canvas'。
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
import { BASE_PATH } from '../src/server/constants.mjs'
import { createBridgeRoutes } from '../src/server/routes/bridge.mjs'
import { createSessionDispatch, bindToolsToCallerSession, currentSession } from '../src/server/session-context.mjs'
import { SessionStores, createSessionStoreFacade } from '../src/server/store/sessions.mjs'

const MOUNT = '/capyclaw/canvas'
const SESSION_PATH = /^\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
const SID_A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const SID_B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'

async function startServer(t, { modeRegistry }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-mode-'))
  const stores = new SessionStores({ hostDir: home })
  const store = createSessionStoreFacade(stores)
  const handlers = createBridgeRoutes({ store, modeRegistry })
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

test('编辑器认领闸：首认领固化 canvas；异种类会话认领 → 409 不落所有权', async (t) => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-mode-ws-'))
  const workStore = openSessionState({ dir: wsDir })
  t.after(() => { workStore.close(); fs.rmSync(wsDir, { recursive: true, force: true }) })
  const modeRegistry = createSessionModeRegistry(() => workStore)
  const { origin } = await startServer(t, { modeRegistry })
  const claim = (sid, id) => fetch(origin + MOUNT + '/s/' + sid + BASE_PATH + '/claim', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, meta: { sessionId: sid } }),
  })

  const first = await claim(SID_A, 'wb_a')
  assert.equal(first.status, 200)
  assert.equal(workStore.getSessionMode(SID_A).kind, 'canvas')

  /* B 已被 PPT 固化 → canvas 认领硬拒。 */
  workStore.claimSessionMode(SID_B, 'ppt', 'wb_ppt')
  const rejected = await claim(SID_B, 'wb_b')
  assert.equal(rejected.status, 409)
  const body = await rejected.json()
  assert.match(body.error, /ppt/)
  assert.match(body.error, /请新开一个会话/)
  assert.equal(workStore.getSessionMode(SID_B).kind, 'ppt', '硬拒不改既有固化')

  const again = await claim(SID_A, 'wb_a')
  assert.equal(again.status, 200)
})

test('工具写闸（真实 works.db）：异种类硬拒、read 放行、首写固化', async (t) => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-mode-tool-'))
  const workStore = openSessionState({ dir: wsDir })
  t.after(() => { workStore.close(); fs.rmSync(wsDir, { recursive: true, force: true }) })
  const modeRegistry = createSessionModeRegistry(() => workStore)
  workStore.claimSessionMode(SID_B, 'ppt')

  const calls = []
  const registry = {
    TOOL_META: { 'demo-write': { kind: 'write' }, 'demo-read': { kind: 'read' } },
    TOOL_IMPL: {
      'demo-write': async () => { calls.push('write') },
      'demo-read': async () => { calls.push('read') },
    },
  }
  bindToolsToSessionMode(registry, { kind: 'canvas', modeRegistry, currentSession })
  bindToolsToCallerSession(registry)

  await assert.rejects(
    () => registry.TOOL_IMPL['demo-write']({}, { agent: { session: { id: SID_B } } }),
    (e) => e.code === 'SESSION_MODE_LOCKED' && e.lockedTo === 'ppt',
  )
  await registry.TOOL_IMPL['demo-read']({}, { agent: { session: { id: SID_B } } })
  assert.deepEqual(calls, ['read'])

  await registry.TOOL_IMPL['demo-write']({}, { agent: { session: { id: SID_A } } })
  assert.equal(workStore.getSessionMode(SID_A).kind, 'canvas')
  assert.deepEqual(calls, ['read', 'write'])
})