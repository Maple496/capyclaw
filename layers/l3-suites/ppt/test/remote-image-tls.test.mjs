import test from 'node:test'
import assert from 'node:assert/strict'
import { isTlsFailure } from '../src/mcp/tools/domains/remote-image.mjs'

test('认出 Node 的 TLS 拒绝（这类站点 curl 其实能取）', () => {
  const cases = [
    { message: 'fetch failed', cause: { code: 'ERR_SSL_BAD_ECPOINT' } },
    { message: 'fetch failed', cause: { message: 'write EPROTO 12345:error:0A00018E:SSL routines::ca md too weak' } },
    { message: 'unable to verify the first certificate' },
    { message: 'fetch failed', cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } },
  ]
  for (const error of cases) assert.equal(isTlsFailure(error), true, JSON.stringify(error))
})

test('普通网络错误不误判成 TLS（否则会白白多跑一次 curl）', () => {
  const cases = [
    { message: 'fetch failed', cause: { code: 'ENOTFOUND' } },
    { message: 'fetch failed', cause: { code: 'ECONNREFUSED' } },
    { message: 'The operation was aborted due to timeout', name: 'TimeoutError' },
    { message: 'fetch failed', cause: { code: 'ETIMEDOUT' } },
  ]
  for (const error of cases) assert.equal(isTlsFailure(error), false, JSON.stringify(error))
})
