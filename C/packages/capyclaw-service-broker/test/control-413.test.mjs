/**
 * control 面 P2 回归：超限请求体先回 413 再断连（原先直接 destroy，
 * 客户端只看到连接被掐断，无法区分「体太大」与网络故障）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createControlServer } from '../lib/control.mjs'

async function withServer(t, engine) {
  const server = createControlServer(engine, { token: 'test-token' })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  t.after(() => new Promise((r) => server.close(r)))
  return (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-broker-token': 'test-token' },
    body,
  })
}

test('超过 8MB 的请求体：收到 413 + 可读错误，而不是连接被掐断', async (t) => {
  const post = await withServer(t, { list: async () => [], apply: async () => ({ ok: true }) })
  const huge = JSON.stringify({ commands: [], pad: 'x'.repeat(9 * 1024 * 1024) })
  const res = await post('/control/apply', huge)
  assert.equal(res.status, 413)
  const body = await res.json()
  assert.equal(body.ok, false)
  assert.match(body.error, /上限/)
})

test('正常小请求体不受影响（200/207 路径不回归）', async (t) => {
  const post = await withServer(t, { list: async () => [], apply: async () => ({ ok: true, services: [] }) })
  const res = await post('/control/apply', JSON.stringify({ commands: [] }))
  assert.equal(res.status, 200)
  assert.equal((await res.json()).ok, true)
})

test('坏 JSON 仍是 400（不与 413 混淆）', async (t) => {
  const post = await withServer(t, { list: async () => [], apply: async () => ({ ok: true }) })
  const res = await post('/control/apply', '{bad json')
  assert.equal(res.status, 400)
  assert.match((await res.json()).error, /bad json/)
})