/**
 * E 纵深防御回归：/state 镜像的会话一致性校验 + journal 留痕。
 *
 * 钉三件事：
 *   1. 客户端声明会话 ≠ 请求目标会话 → 响亮 409，异会话镜像不落库；
 *   2. 声明一致 / 旧客户端不带声明 → 照常 200（向后兼容，不误伤）；
 *   3. state journal 记 clientId + origin，账本能区分「谁镜像了什么」。
 * validateState 是桥的通用钩子，规则由宿主注入——这里用一个与 PPT 同形的规则。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { DocumentSession } from '../src/session/index.mjs'
import { createMemoryBackend } from '../src/testing/index.mjs'
import { createDocumentBridge } from '../src/bridge/index.mjs'
import { createSessionSanitizers } from '../src/session/sanitize.mjs'

function makeBridge() {
  const session = new DocumentSession({
    backend: createMemoryBackend({}),
    documentKey: 'deck',
    initialDoc: { deck: { slides: [] } },
  })
  const bridge = createDocumentBridge({
    session,
    basePath: '/b',
    documentKey: 'deck',
    authority: 'server',
    apply: () => ({ ok: true }),
    validateState: (value, ctx) => {
      if (ctx.sessionId && ctx.requestSessionId && ctx.sessionId !== ctx.requestSessionId) {
        return { ok: false, error: `会话不一致：${ctx.sessionId} ≠ ${ctx.requestSessionId}` }
      }
      return { ok: true }
    },
  })
  return { session, bridge }
}

async function startServer(t, bridge) {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    /* 仿会话分发层：剥 /s/<sid> 段并设 req.sessionId。 */
    const m = u.pathname.match(/^\/b\/s\/([^/]+)(\/.*)?$/)
    if (m) { req.sessionId = m[1]; u.pathname = '/b' + (m[2] || '') }
    for (const route of bridge.routes) {
      if (await route(req, res, u)) return
    }
    res.writeHead(404); res.end('{}')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`
  t.after(() => new Promise((r) => server.close(r)))
  return origin
}

const post = (origin, path, body) => fetch(origin + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})

test('E：异会话镜像被响亮拒绝（409），文档不落库', async (t) => {
  const { session, bridge } = makeBridge()
  const origin = await startServer(t, bridge)
  const res = await post(origin, '/b/s/session-B/state', {
    deck: { slides: [{ id: 'foreign' }] }, clientId: 'wb_a', sessionId: 'session-A',
  })
  assert.equal(res.status, 409, '声明会话 A 镜像进会话 B 必须被拒')
  const body = await res.json()
  assert.match(body.error, /会话不一致/)
  assert.deepEqual(session.get().deck.slides, [], '被拒的镜像不能落库')
})

test('E：声明一致 / 旧客户端不带声明 → 照常落库（向后兼容）', async (t) => {
  const { session, bridge } = makeBridge()
  const origin = await startServer(t, bridge)
  const ok1 = await post(origin, '/b/s/session-A/state', {
    deck: { slides: [{ id: 'mine' }] }, clientId: 'wb_a', sessionId: 'session-A',
  })
  assert.equal(ok1.status, 200)
  assert.deepEqual(session.get().deck.slides, [{ id: 'mine' }])
  /* 旧客户端不带 clientId/sessionId：不启用校验，照常接收。 */
  const ok2 = await post(origin, '/b/s/session-A/state', { deck: { slides: [{ id: 'legacy' }] } })
  assert.equal(ok2.status, 200)
  assert.deepEqual(session.get().deck.slides, [{ id: 'legacy' }])
})

test('E：state journal 记 clientId + origin（留痕可诊断）', async (t) => {
  const { session, bridge } = makeBridge()
  const origin = await startServer(t, bridge)
  await post(origin, '/b/s/session-A/state', {
    deck: { slides: [{ id: 'x' }] }, clientId: 'wb_a', sessionId: 'session-A',
  })
  const events = session.backend.journalTail(16).filter((e) => e.type === 'state')
  assert.equal(events.length, 1)
  assert.equal(events[0].clientId, 'wb_a')
  assert.equal(events[0].origin, 'editor-mirror')
})

test('E：sanitizeState 透传 clientId/sessionId，畸形即 400', () => {
  const { sanitizeState } = createSessionSanitizers({ documentKey: 'deck' })
  const ok = sanitizeState({ deck: { slides: [] }, clientId: 'wb', sessionId: 's1' })
  assert.equal(ok.clientId, 'wb')
  assert.equal(ok.sessionId, 's1')
  assert.equal(sanitizeState({ deck: { slides: [] }, clientId: 123 }), null, 'clientId 非字符串拒')
  assert.equal(sanitizeState({ deck: { slides: [] }, sessionId: 'x'.repeat(200) }), null, 'sessionId 超长拒')
  /* 不带这两个字段仍合法（旧客户端）。 */
  const legacy = sanitizeState({ deck: { slides: [] } })
  assert.equal(legacy.clientId, '')
  assert.equal(legacy.sessionId, '')
})