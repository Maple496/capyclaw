/**
 * 跨工作台「模式切换」大规模验收：browser ⇄ ppt ⇄ canvas。
 *
 * 设计语义先说清：模式锁是**会话级一次性固化**——同一会话内不允许切换（硬拒），
 * 「切换」的正确形态是**新开会话**。所以本文件钉的是：
 *   1. 3×3 切换矩阵：6 个异种方向经各自桥的**真实入口**（browser 工具写闸 /
 *      ppt/canvas 编辑器认领 HTTP 路由）全部硬拒，文案/lockedTo 正确，既有固化不改；
 *   2. 同种再入放行；读不受限（工具 read + HTTP GET /status）；
 *   3. 三模式在同一底座上共存，互不串扰；新会话可认领任意模式（切换=新开会话）；
 *   4. 并发首写竞争：三桥同抢一个新会话，恰好一个赢（tx 原子）；
 *   5. 压力：60 会话并发认领 + 120 次跨种拒绝 + 200 次高频同种认领；
 *   6. 持久化：关库重开（进程内换库实例，桥路由不动）锁仍在、语义不变；
 *   7. 被拒时浏览器实现零触碰；每会话引擎 25 路并发隔离 + closeAll。
 *
 * 三个桥共用**同一个真实 works.db**；ppt/canvas 用真实 createBridgeRoutes +
 * SessionStores + createSessionDispatch（与各自项目内集成测试同构）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openSessionState } from '@capyclaw/plugin-kit/store/session-state'
import { createSessionModeRegistry, bindToolsToSessionMode } from '@capyclaw/document-workbench/session-mode'
import { bindToolsToCallerSession, currentSession } from '@capyclaw/document-workbench/session-context'
import { TOOL_META, TOOL_IMPL } from '../src/mcp/tools/index.mjs'
import { createSessionEngines } from '../src/server/session-engines.mjs'

import { BASE_PATH as CANVAS_BASE } from '../../canvas/src/server/constants.mjs'
import { createBridgeRoutes as canvasBridgeRoutes } from '../../canvas/src/server/routes/bridge.mjs'
import { SessionStores as CanvasStores, createSessionStoreFacade as canvasFacade } from '../../canvas/src/server/store/sessions.mjs'
import { BASE_PATH as PPT_BASE } from '../../ppt/src/server/constants.mjs'
import { createBridgeRoutes as pptBridgeRoutes } from '../../ppt/src/server/routes/bridge.mjs'
import { SessionStores as PptStores, createSessionStoreFacade as pptFacade } from '../../ppt/src/server/store/sessions.mjs'
import { applyOp } from '../../ppt/src/core/ops.js'
import { createJsonPptApp } from '../../ppt/src/server/ppt-shim.mjs'

const SESSION_PATH = /^\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
const KINDS = ['browser', 'ppt', 'canvas']
const writeTools = Object.keys(TOOL_META).filter((n) => TOOL_META[n].kind !== 'read')
const readTools = Object.keys(TOOL_META).filter((n) => TOOL_META[n].kind === 'read')
const exec = (sid) => ({ agent: { session: { id: sid } } })

/** 一套共底座装置：同一个 works.db + 三个桥的真实入口。 */
async function rig(t) {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-switch-ws-'))
  const holder = { ws: openSessionState({ dir: wsDir }) }
  const modeRegistry = createSessionModeRegistry(() => holder.ws)
  t.after(() => { try { holder.ws?.close() } catch { /* 已关 */ } fs.rmSync(wsDir, { recursive: true, force: true }) })

  /* browser：真实 TOOL_META + 记录型实现体（写闸包哪些工具由真实 meta 决定）。 */
  const calls = []
  const browserReg = { TOOL_META, TOOL_IMPL: {} }
  for (const name of Object.keys(TOOL_IMPL)) browserReg.TOOL_IMPL[name] = async () => { calls.push(name) }
  bindToolsToSessionMode(browserReg, { kind: 'browser', modeRegistry, currentSession })
  bindToolsToCallerSession(browserReg)

  /* ppt/canvas：真实桥路由 + 每会话 store + 会话分发，各挂一个真 HTTP 端口。 */
  async function startBridge(kind) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `mode-switch-${kind}-`))
    const mount = `/capyclaw/${kind}`
    const Stores = kind === 'ppt' ? PptStores : CanvasStores
    const facade = kind === 'ppt' ? pptFacade : canvasFacade
    const stores = new Stores({ hostDir: home })
    const store = facade(stores)
    const handlers = kind === 'ppt'
      ? pptBridgeRoutes({ store, jsonP: createJsonPptApp(store), applyOp, editorAvailable: true, modeRegistry })
      : canvasBridgeRoutes({ store, modeRegistry })
    const dispatch = (await import('@capyclaw/document-workbench/session-context')).createSessionDispatch(handlers, stores)
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1')
      if (u.pathname.startsWith(mount + '/')) u.pathname = u.pathname.slice(mount.length) || '/'
      const m = SESSION_PATH.exec(u.pathname)
      if (m) { req.sessionId = m[1]; u.sessionId = m[1]; u.pathname = u.pathname.slice(m[0].length) || '/' }
      let handled = false
      try { handled = await dispatch(req, res, u) } catch (error) { res.writeHead(500); res.end(JSON.stringify({ error: String(error) })); return }
      if (!handled) { res.writeHead(404); res.end('{"ok":false}') }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise((resolve) => server.close(() => { fs.rmSync(home, { recursive: true, force: true }); resolve() })))
    return { origin: 'http://127.0.0.1:' + server.address().port, mount, base: kind === 'ppt' ? PPT_BASE : CANVAS_BASE, stores }
  }
  const ppt = await startBridge('ppt')
  const canvas = await startBridge('canvas')

  /** 经真实入口尝试认领/写入：返回 {ok, code?, lockedTo?, status?, error?}。 */
  async function attempt(kind, sid) {
    if (kind === 'browser') {
      try {
        await browserReg.TOOL_IMPL[writeTools[0]]({}, exec(sid))
        return { ok: true }
      } catch (e) {
        return { ok: false, code: e.code, lockedTo: e.lockedTo, error: e.message }
      }
    }
    const b = kind === 'ppt' ? ppt : canvas
    const res = await fetch(`${b.origin}${b.mount}/s/${sid}${b.base}/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: `wb_${kind}`, meta: { sessionId: sid } }),
    })
    const body = await res.json().catch(() => ({}))
    return { ok: res.status === 200, status: res.status, error: body.error || '' }
  }
  async function read(kind, sid) {
    if (kind === 'browser') {
      await browserReg.TOOL_IMPL[readTools[0]]({}, exec(sid))
      return { ok: true }
    }
    const b = kind === 'ppt' ? ppt : canvas
    const res = await fetch(`${b.origin}${b.mount}/s/${sid}${b.base}/status`)
    return { ok: res.status === 200, status: res.status }
  }
  const lock = async (kind, sid) => {
    const r = await attempt(kind, sid)
    assert.equal(r.ok, true, `锁定 ${kind}/${sid} 应当成功：${JSON.stringify(r)}`)
    return r
  }
  const kindOf = (sid) => holder.ws.getSessionMode(sid)?.kind || null
  return { holder, wsDir, modeRegistry, browserReg, calls, ppt, canvas, attempt, read, lock, kindOf }
}

function assertRejected(r, fromKind) {
  assert.equal(r.ok, false, `应当硬拒：${JSON.stringify(r)}`)
  if (r.code) {
    assert.equal(r.code, 'SESSION_MODE_LOCKED')
    assert.equal(r.lockedTo, fromKind)
    assert.match(r.error, /请新开一个会话/)
  } else {
    assert.equal(r.status, 409)
    assert.match(r.error, new RegExp(fromKind))
    assert.match(r.error, /请新开一个会话/)
  }
}

test('切换矩阵：6 个异种方向经真实入口全部硬拒，既有固化不被改动', async (t) => {
  const g = await rig(t)
  for (const from of KINDS) {
    for (const to of KINDS) {
      if (from === to) continue
      const sid = `matrix-${from}-${to}`
      await g.lock(from, sid)
      const r = await g.attempt(to, sid)
      assertRejected(r, from)
      assert.equal(g.kindOf(sid), from, '硬拒不改既有固化')
    }
  }
})

test('同种再入：三个种类自反放行，且只有第一次是 fresh', async (t) => {
  const g = await rig(t)
  for (const kind of KINDS) {
    const sid = `reentry-${kind}`
    await g.lock(kind, sid)
    const again = await g.attempt(kind, sid)
    assert.equal(again.ok, true, `${kind} 同种再入应当放行`)
    const rec = g.holder.ws.getSessionMode(sid)
    assert.equal(rec.kind, kind)
    /* 直接走存储层确认 fresh 语义：首认领 fresh:true，再认领 fresh:false。 */
    assert.equal(g.holder.ws.claimSessionMode(sid, kind).fresh, false)
  }
})

test('读不受限：被锁会话经各自桥的读端点仍然放行', async (t) => {
  const g = await rig(t)
  for (const locked of KINDS) {
    for (const reader of KINDS) {
      const sid = `read-${locked}-${reader}`
      await g.lock(locked, sid)
      const r = await g.read(reader, sid)
      assert.equal(r.ok, true, `${locked} 会话里 ${reader} 的读应当放行：${JSON.stringify(r)}`)
    }
  }
})

test('三模式共存：同一底座三个会话各固一种，互不串扰', async (t) => {
  const g = await rig(t)
  const sids = { browser: 'coexist-b', ppt: 'coexist-p', canvas: 'coexist-c' }
  await Promise.all(KINDS.map((k) => g.lock(k, sids[k])))
  for (const k of KINDS) assert.equal(g.kindOf(sids[k]), k)
  /* 各自的入口在自己的会话里照常工作。 */
  for (const k of KINDS) assert.equal((await g.attempt(k, sids[k])).ok, true)
  /* 6 个跨会话×跨种类组合全部硬拒。 */
  for (const owner of KINDS) {
    for (const intruder of KINDS) {
      if (owner === intruder) continue
      assertRejected(await g.attempt(intruder, sids[owner]), owner)
    }
  }
  /* 底座里恰好三条记录，种类一一对应。 */
  for (const k of KINDS) assert.equal(g.kindOf(sids[k]), k)
})

test('切换=新开会话：6 个方向各用新会话成功认领目标模式，旧会话不变', async (t) => {
  const g = await rig(t)
  for (const from of KINDS) {
    for (const to of KINDS) {
      if (from === to) continue
      const oldSid = `switch-old-${from}-${to}`
      const newSid = `switch-new-${from}-${to}`
      await g.lock(from, oldSid)
      assertRejected(await g.attempt(to, oldSid), from)
      await g.lock(to, newSid)
      assert.equal(g.kindOf(oldSid), from, '旧会话固化不变')
      assert.equal(g.kindOf(newSid), to, '新会话自由认领目标模式')
    }
  }
})

test('并发首写竞争：三桥同抢一个新会话，恰好一个赢（30 轮）', async (t) => {
  const g = await rig(t)
  for (let round = 0; round < 30; round += 1) {
    const sid = `race-${round}`
    const results = await Promise.all(KINDS.map((k) => g.attempt(k, sid)))
    const winners = results.filter((r) => r.ok)
    assert.equal(winners.length, 1, `第 ${round} 轮应当恰好一个赢家：${JSON.stringify(results)}`)
    const winnerKind = g.kindOf(sid)
    assert.ok(KINDS.includes(winnerKind))
    for (let i = 0; i < KINDS.length; i += 1) {
      if (results[i].ok) continue
      assertRejected(results[i], winnerKind)
    }
  }
})

test('压力：60 会话并发认领 + 120 次跨种拒绝 + 60 次同种再入', async (t) => {
  const g = await rig(t)
  const plan = Array.from({ length: 60 }, (_, i) => ({ sid: `stress-${i}`, kind: KINDS[i % 3] }))
  await Promise.all(plan.map(({ sid, kind }) => g.lock(kind, sid)))
  for (const { sid, kind } of plan) assert.equal(g.kindOf(sid), kind)
  /* 120 次跨种尝试全部硬拒。 */
  const crosses = []
  for (const { sid, kind } of plan) {
    for (const other of KINDS) {
      if (other !== kind) crosses.push(g.attempt(other, sid).then((r) => ({ r, kind })))
    }
  }
  for (const { r, kind } of await Promise.all(crosses)) assertRejected(r, kind)
  /* 60 次同种再入全部放行，固化不变。 */
  await Promise.all(plan.map(async ({ sid, kind }) => {
    assert.equal((await g.attempt(kind, sid)).ok, true)
    assert.equal(g.kindOf(sid), kind)
  }))
})

test('持久化：关库重开后锁仍在，拒绝/放行语义不变（桥路由全程不动）', async (t) => {
  const g = await rig(t)
  const sids = { browser: 'persist-b', ppt: 'persist-p', canvas: 'persist-c' }
  await Promise.all(KINDS.map((k) => g.lock(k, sids[k])))
  /* 进程内换库实例：模拟重启。桥的 modeRegistry 是懒解析器，自动拿到新库。 */
  g.holder.ws.close()
  g.holder.ws = openSessionState({ dir: g.wsDir })
  for (const k of KINDS) {
    assert.equal(g.kindOf(sids[k]), k, '重启后固化仍在')
    assert.equal((await g.attempt(k, sids[k])).ok, true, '同种再入仍放行')
    for (const other of KINDS) {
      if (other !== k) assertRejected(await g.attempt(other, sids[k]), k)
    }
  }
  /* 重启后的新会话仍可自由认领。 */
  await g.lock('ppt', 'persist-fresh')
  assert.equal(g.kindOf('persist-fresh'), 'ppt')
})

test('高频：200 次同种连续认领只 fresh 一次，固化始终如一', async (t) => {
  const g = await rig(t)
  const sid = 'rapid-fire'
  let freshCount = 0
  for (let i = 0; i < 200; i += 1) {
    const r = g.holder.ws.claimSessionMode(sid, 'browser', 'rapid')
    assert.equal(r.ok, true)
    if (r.fresh) freshCount += 1
  }
  assert.equal(freshCount, 1)
  assert.equal(g.kindOf(sid), 'browser')
  assertRejected(await g.attempt('ppt', sid), 'browser')
})

test('无会话身份：工具无 exec / HTTP 无 /s/ 段 → 跳过，不产生记录', async (t) => {
  const g = await rig(t)
  await g.browserReg.TOOL_IMPL[writeTools[0]]({}, {})
  assert.equal(g.holder.ws.getSessionMode(''), null)
  for (const b of [g.ppt, g.canvas]) {
    const res = await fetch(`${b.origin}${b.mount}${b.base}/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'wb_anon' }),
    })
    assert.equal(res.status, 200, '无会话分发不启用模式锁')
  }
  assert.equal(g.holder.ws.getSessionMode('default'), null, '不产生 default 的固化记录')
})

test('被拒时浏览器实现零触碰：硬拒发生在实现体之前', async (t) => {
  const g = await rig(t)
  const sid = 'no-touch'
  await g.lock('canvas', sid)
  g.calls.length = 0
  assertRejected(await g.attempt('browser', sid), 'canvas')
  assert.deepEqual(g.calls, [], '被拒时没有执行任何浏览器工具实现')
  /* 放行后才触碰。 */
  await g.lock('browser', 'no-touch-ok')
  assert.ok(g.calls.length > 0)
})

test('每会话引擎压力：25 路并发各得独立引擎，closeAll 全关', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-switch-engines-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const created = []
  const engines = createSessionEngines({
    hostDir: home,
    config: {},
    createEngine: async ({ hostDir }) => {
      const engine = { hostDir, closed: false, close: async () => { engine.closed = true } }
      created.push(engine)
      return engine
    },
  })
  const sids = Array.from({ length: 25 }, (_, i) => `engine-sess-${i}`)
  const resolved = await Promise.all(sids.map((sid) => engines.forSession(sid)))
  assert.equal(new Set(resolved).size, 25, '25 个会话 25 个不同引擎')
  assert.equal(created.length, 25, '没有重复创建')
  for (let i = 0; i < 25; i += 1) {
    assert.equal(resolved[i].hostDir, path.join(home, 'sessions', sids[i]), '各自独立目录')
  }
  /* 并发再请求同一批会话：命中缓存，不再创建。 */
  await Promise.all(sids.map((sid) => engines.forSession(sid)))
  assert.equal(created.length, 25)
  await engines.closeAll()
  assert.ok(created.every((e) => e.closed), 'closeAll 关掉全部 25 个')
  assert.deepEqual(engines.sessions(), [])
})
