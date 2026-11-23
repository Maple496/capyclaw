/**
 * skills-client P2 回归：错误归因——
 *   只有 404 才是「未知 skill」；500/503 是服务端故障，不能误导成名字写错；
 *   网络不可达要带原因（cause），而不是裸 fetch 错误。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'

import { createSkillsClient } from '../lib/skills-client.mjs'

async function withSkillsService(t) {
  const server = http.createServer((req, res) => {
    if (req.url === '/skills') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ skills: [{ name: 'known' }] }))
      return
    }
    if (req.url === '/skills/known') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ name: 'known', content: '# known' }))
      return
    }
    if (req.url === '/skills/boom') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'internal' }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((r) => server.close(r)))
  return createSkillsClient(`http://127.0.0.1:${server.address().port}`)
}

test('404 才报「未知 skill」', async (t) => {
  const client = await withSkillsService(t)
  await assert.rejects(() => client.get('missing'), /未知 skill missing（HTTP 404）/)
})

test('500 报服务端错误，不误导成未知 skill', async (t) => {
  const client = await withSkillsService(t)
  await assert.rejects(() => client.get('boom'), (err) => {
    assert.match(err.message, /HTTP 500/)
    assert.match(err.message, /服务端错误/)
    assert.doesNotMatch(err.message, /未知 skill/)
    return true
  })
})

test('正常 get/list 不回归', async (t) => {
  const client = await withSkillsService(t)
  assert.equal((await client.get('known')).name, 'known')
  assert.deepEqual(await client.list(), [{ name: 'known' }])
})

test('api 自报 skillsHttp（P1-10：不占用原生 ctx.skills 服务名）', () => {
  const client = createSkillsClient('http://127.0.0.1:1')
  assert.equal(client.api.name, 'skillsHttp')
  assert.equal(client.api.version.split('.')[0], '1', 'major 保持 1，契约兼容')
  assert.equal(client.api.kind, 'thin-client')
  /* 瘦客户端只有 list/get，没有 registerProvider——绝不能冒充原生 SkillRegistry。 */
  assert.equal(typeof client.registerProvider, 'undefined')
})

test('服务不可达：带原因的明确错误（保留 cause）', async () => {
  /* 端口 1 几乎必然无人监听（loopback 保留端口）。 */
  const client = createSkillsClient('http://127.0.0.1:1')
  await assert.rejects(() => client.get('anything'), (err) => {
    assert.match(err.message, /skills 服务不可达/)
    assert.ok(err.cause, '必须保留底层 cause 便于诊断')
    return true
  })
  await assert.rejects(() => client.list(), /skills 服务不可达/)
})