/**
 * 端口闸的测试。
 *
 * 闸本身（scripts/checks/check-no-new-ports.mjs）扫全仓，跑一遍就知道结果；
 * 这里守的是「闸还能咬人」——规则被写松、豁免表被滥用、或者有人把整段逻辑
 * 改成永远返回空错误列表时，这些断言会先红。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { allowedEntries, inspectSource, scan } from '../checks/check-no-new-ports.mjs'

test('全仓扫描零错误：插件不再自己开端口', () => {
  const { errors, scanned, exempted } = scan()
  assert.deepEqual(errors, [], `端口闸应无错误：\n${errors.join('\n')}`)
  assert.ok(scanned > 100, `应该扫到足够多的源文件，实际 ${scanned}`)
  assert.ok(exempted > 0, '宿主/基建自身总要有几处豁免')
})

test('闸认得出三种自己开端口的写法', () => {
  assert.deepEqual(inspectSource('const server = createServer(handler)'), ['createServer'])
  assert.deepEqual(inspectSource('httpServer.listen(port, host)'), ['listen'])
  assert.deepEqual(inspectSource('const s = createServer(h)\ns.listen(0)'), ['createServer', 'listen'])
  assert.deepEqual(inspectSource('await app.listen({ webServer, basePath })'), ['listen'])
})

test('闸不误报挂前缀的写法', () => {
  assert.deepEqual(inspectSource('webServer.register({ kind: "prefix", path: MOUNT, handler })'), [])
  assert.deepEqual(inspectSource('ownServer({ id: "x", mount: MOUNT, handler })'), [])
  assert.deepEqual(inspectSource('toolProvider({ namespace: "x", provide })'), [])
})

test('每条豁免都带理由，且理由够具体', () => {
  for (const [key, reason] of allowedEntries()) {
    assert.match(key, /^(?:layers|mirror|tooling)\//, `${key} 应该是相对仓库根的路径`)
    assert.ok(typeof reason === 'string' && reason.length >= 12, `${key} 的理由太短，等于没写`)
    assert.doesNotMatch(reason, /^(todo|fixme|暂时|以后)/i, `${key} 的理由不能是待办`)
  }
})
