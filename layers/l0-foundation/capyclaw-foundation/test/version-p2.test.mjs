/**
 * foundation P2 版本语义回归：
 *   prerelease 参与排序（原 parseVersion 丢弃 prerelease → 1.0.0-alpha 与 1.0.0 等价）
 *   caret/tilde 的 prerelease 限制 + 0.0.x caret 收紧到 patch
 *   isValidRange：把「范围写错」与「能力真缺」分开
 *   provides 白名单（完整 x.y.z，拒 1.x / 裸 1）
 *   loader 非法范围报 E_SCHEMA 而非误归因 E_CAP_MISSING
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { satisfies, isValidRange } from '../abi/version.mjs'
import { createLoader, definePlugin, httpRouter } from '../abi/index.mjs'

test('satisfies：prerelease 参与排序，不再与正式版等价', () => {
  assert.equal(satisfies('1.0.0-alpha', '^1.0.0-alpha'), true)
  assert.equal(satisfies('1.0.0-beta', '^1.0.0-alpha'), true, 'beta > alpha')
  assert.equal(satisfies('1.0.0-alpha', '^1.0.0-beta'), false, 'alpha < beta')
  assert.equal(satisfies('1.0.0', '^1.0.0-alpha'), true, '正式版 > 任何 prerelease')
  assert.equal(satisfies('1.0.0-alpha.2', '^1.0.0-alpha.1'), true)
  assert.equal(satisfies('1.0.0-alpha.10', '^1.0.0-alpha.2'), true, '数字标识符按数值比')
  assert.equal(satisfies('1.0.0-1', '^1.0.0-alpha'), false, '数字标识符 < 字母数字')
})

test('satisfies：正式版范围不接受 prerelease（npm 语义）', () => {
  assert.equal(satisfies('1.2.3-alpha', '^1.0.0'), false)
  assert.equal(satisfies('1.2.3-alpha', '~1.2.0'), false)
  assert.equal(satisfies('1.2.3-alpha', '>=1.0.0'), true, '比较运算符不受 prerelease 限制')
  assert.equal(satisfies('1.2.3', '^1.0.0'), true)
})

test('satisfies：0.0.x caret 收紧到 patch', () => {
  assert.equal(satisfies('0.0.3', '^0.0.3'), true)
  assert.equal(satisfies('0.0.9', '^0.0.3'), false, '^0.0.3 不容 0.0.9')
  assert.equal(satisfies('0.1.0', '^0.0.3'), false)
  assert.equal(satisfies('0.0.4', '~0.0.3'), true, 'tilde 仍容 patch')
})

test('isValidRange：区分合法范围与写错的范围', () => {
  for (const ok of ['', '*', 'x', '^1.2.3', '~1', '>=1.2', '<=2', '>1', '<2', '=1.2.3', '1.x', '1.2.*', '1.2.3', '1.2.3-beta']) {
    assert.equal(isValidRange(ok), true, `应合法: ${ok}`)
  }
  for (const bad of ['1.2.3.4', 'abc', '^abc', '~', '1.2.3.4.5']) {
    assert.equal(isValidRange(bad), false, `应非法: ${bad}`)
  }
})

test('definePlugin：provides 白名单拒 1.x / 裸 1，收完整 x.y.z', () => {
  const impl = httpRouter({ mount: '/x', routes() {} })
  for (const bad of ['demo.tools@1.x', 'demo.tools@1', 'demo.tools@1.0', 'demo.tools@^1']) {
    assert.throws(() => definePlugin({ name: 'demo', provides: [bad], implements: [impl] }),
      (e) => { assert.equal(e.code, 'E_PLUGIN_SHAPE'); assert.match(e.message, /必须写精确版本/); return true }, bad)
  }
  assert.doesNotThrow(() => definePlugin({ name: 'demo', provides: ['demo.tools@1.0.0'], implements: [impl] }))
  assert.doesNotThrow(() => definePlugin({ name: 'demo', provides: ['demo.tools@1.0.0-beta'], implements: [impl] }))
})

test('loader：非法范围报 E_SCHEMA，合法但不满足才报 E_CAP_MISSING', () => {
  const impl = httpRouter({ mount: '/x', routes() {} })
  const adapters = { 'http-router@1': { compile() { throw new Error('不应走到 compile') } } }
  const baseUrl = 'file:///tmp/version-p2.mjs'

  const bad = createLoader({ adapters, capabilities: { 'os.net': '1.0.0' } })
  assert.throws(() => bad.mount(definePlugin({ name: 'bad-range', requires: ['os.net@1.2.3.4'], implements: [impl] }), {}, { baseUrl }),
    (e) => { assert.equal(e.code, 'E_SCHEMA'); assert.match(e.message, /能力范围非法/); return true })

  const missing = createLoader({ adapters, capabilities: { 'os.net': '1.0.0' } })
  assert.throws(() => missing.mount(definePlugin({ name: 'too-high', requires: ['os.net@^9'], implements: [impl] }), {}, { baseUrl }),
    (e) => { assert.equal(e.code, 'E_CAP_MISSING'); assert.match(e.message, /能力不可用/); return true })
})