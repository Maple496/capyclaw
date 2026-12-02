/**
 * 重复实现闸的测试。
 *
 * 闸本身（scripts/checks/check-duplicate-helpers.mjs）扫全仓，跑一遍就知道结果；
 * 这里守的是「闸还能咬人」——规则写松、正主被搬走、豁免表被塞满、或者有人把
 * scan() 改成永远返回空错误列表时，这些断言会先红。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { allowedEntries, inspectSource, owners, scan } from '../checks/check-duplicate-helpers.mjs'

test('全仓扫描零错误：每类职责只有一份实现', () => {
  const { errors, scanned } = scan()
  assert.deepEqual(errors, [], `重复实现闸应无错误：\n${errors.join('\n')}`)
  assert.ok(scanned > 100, `应该扫到足够多的源文件，实际 ${scanned}`)
})

test('正主都是基石层的唯一实现', () => {
  const table = owners()
  assert.deepEqual(Object.keys(table).sort(),
    ['embed-client', 'escape-html', 'http-status-map', 'loopback-check', 'mime-table', 'ref-to-path', 'service-resolve', 'timing-safe-equal'])
  for (const [id, owner] of Object.entries(table)) {
    const expected = id === 'http-status-map'
      ? 'layers/l0-foundation/capyclaw-plugin-kit/src/service/http.mjs'
      : id === 'service-resolve'
      ? 'layers/l0-foundation/capyclaw-foundation/lib/ctx-service.mjs'
      : id === 'ref-to-path'
        ? 'layers/l0-foundation/capyclaw-foundation/lib/files.mjs'
        : id === 'embed-client'
          ? 'layers/l0-foundation/capyclaw-foundation/client/embed.js'
          : 'layers/l0-foundation/capyclaw-plugin-kit/src/util/http.mjs'
    assert.equal(owner, expected, `${id} 的正主不对`)
  }
})

test('闸认得出八类重复定义', () => {
  assert.deepEqual(inspectSource("const MIME = { '.html': 'text/html' }"), ['mime-table'])
  assert.deepEqual(inspectSource("const MIME_TYPES = Object.freeze({})"), ['mime-table'])
  assert.deepEqual(inspectSource('function escapeHtml(value) { return value }'), ['escape-html'])
  assert.deepEqual(inspectSource('const escapeHtml = (v) => v'), ['escape-html'])
  assert.deepEqual(inspectSource("import { randomBytes, timingSafeEqual } from 'node:crypto'"), ['timing-safe-equal'])
  assert.deepEqual(inspectSource('function isLoopbackAddress(address) { return true }'), ['loopback-check'])
  assert.deepEqual(inspectSource('function isLoopbackOrigin(origin) { return true }'), ['loopback-check'])
  /* 服务解析：裸摸 reflect 或自写跨隔离查找都算重复 */
  assert.deepEqual(inspectSource("const ws = ctx.reflect?.get?.('workStore')"), ['service-resolve'])
  assert.deepEqual(inspectSource('export const shared = findServiceByStore(ctx, name)'), ['service-resolve'])
  /* 浏览器侧握手客户端：window.CapyclawEmbed 的定义只许在内核 client/embed.js 出现 */
  assert.deepEqual(inspectSource('window.CapyclawEmbed = { sendEvent () {} }'), ['embed-client'])
  assert.deepEqual(inspectSource('globalThis.CapyclawEmbed = window.CapyclawEmbed'), ['embed-client'])
  /* 引用换路径：任何地方调物化 API 都算重复（提供方在 ALLOWED 里登记） */
  assert.deepEqual(inspectSource('const { path } = await fileCenter.materialize(ref)'), ['ref-to-path'])
  assert.deepEqual(inspectSource('const out = await files.materialize(raw, options)'), ['ref-to-path'])
  /* 错误码 → HTTP 状态码：自写映射函数或自写映射表都算重复（领域码表可以留，但映射逻辑只有一份） */
  assert.deepEqual(inspectSource('function statusFor(code) { return 500 }'), ['http-status-map'])
  assert.deepEqual(inspectSource('function statusForError(error) { return 500 }'), ['http-status-map'])
  assert.deepEqual(inspectSource('const HTTP_STATUS_BY_CODE = { NOT_FOUND: 404 }'), ['http-status-map'])
  /* 只是调用共享实现、自带领域码表，不算重复 */
  assert.deepEqual(inspectSource('send(req, res, httpStatusFor(code, HTTP_DOMAIN_CODES, 502), body)'), [])
  assert.deepEqual(inspectSource('const HTTP_DOMAIN_CODES = { not_connected: 503 }'), [])
  /* 只是识别前缀、没有调物化，不算重复：那可能是展示、校验或提供方内部逻辑 */
  assert.deepEqual(inspectSource("if (raw.startsWith('@file/')) return raw"), [])
})

test('闸不误报收口后的别名与调用', () => {
  assert.deepEqual(inspectSource('export const isLoopback = isLoopbackAddress'), [])
  assert.deepEqual(inspectSource('export const isLoopbackHost = isLoopbackAddress'), [])
  assert.deepEqual(inspectSource('const equalToken = timingSafeEqualText'), [])
  assert.deepEqual(inspectSource('if (!isLoopbackRequest(req)) return 403'), [])
  assert.deepEqual(inspectSource("import { mimeFor, escapeHtml } from '@capyclaw/plugin-kit/util/http'"), [])
  assert.deepEqual(inspectSource("export { mimeFor, isHtmlMime } from '@capyclaw/plugin-kit/util/http'"), [])
})

test('每条豁免都带理由，且理由够具体', () => {
  for (const [key, reason] of allowedEntries()) {
    assert.match(key, /^(?:layers|mirror|tooling)\//, `${key} 应该是相对仓库根的路径`)
    assert.ok(typeof reason === 'string' && reason.length >= 12, `${key} 的理由太短，等于没写`)
    assert.doesNotMatch(reason, /^(todo|fixme|暂时|以后)/i, `${key} 的理由不能是待办`)
  }
})
