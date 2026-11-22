import test from 'node:test'
import assert from 'node:assert/strict'
import { etagOf, sendCached } from '../lib/http-cache.mjs'

function fakeRes() {
  const r = { status: null, headers: null, body: null, ended: false }
  r.writeHead = (s, h) => { r.status = s; r.headers = h }
  r.end = (b) => { r.body = b; r.ended = true }
  return r
}
function fakeReq(method = 'GET', inm) {
  return { method, headers: inm ? { 'if-none-match': inm } : {} }
}

test('etagOf 稳定且按 Buffer 身份记忆', () => {
  const buf = Buffer.from('hello world')
  const a = etagOf(buf)
  assert.equal(a, etagOf(buf))
  assert.match(a, /^W\/"[0-9a-f]+-11"$/)
  assert.notEqual(a, etagOf(Buffer.from('hello worlD')))
})

test('sendCached 首发 200 带 ETag；复验 If-None-Match 命中回 304 无正文', () => {
  const buf = Buffer.from('/* code */')
  const res1 = fakeRes()
  sendCached(fakeReq(), res1, { buf, type: 'application/javascript' })
  assert.equal(res1.status, 200)
  assert.equal(res1.body, buf)
  const etag = res1.headers.etag
  assert.ok(etag)
  const res2 = fakeRes()
  sendCached(fakeReq('GET', etag), res2, { buf, type: 'application/javascript' })
  assert.equal(res2.status, 304)
  assert.equal(res2.body, undefined)
  assert.equal(res2.headers.etag, etag)
})

test('sendCached ETag 不匹配回 200；HEAD 不带正文', () => {
  const buf = Buffer.from('x')
  const res = fakeRes()
  sendCached(fakeReq('GET', 'W/"stale"'), res, { buf, type: 'text/plain' })
  assert.equal(res.status, 200)
  const head = fakeRes()
  sendCached(fakeReq('HEAD'), head, { buf, type: 'text/plain' })
  assert.equal(head.status, 200)
  assert.equal(head.body, undefined)
})
