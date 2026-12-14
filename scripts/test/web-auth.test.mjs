/**
 * 宿主路由鉴权闸的测试。
 *
 * 闸本体（scripts/checks/check-web-auth.mjs）扫全仓；这里钉两件事：
 * ① 全仓此刻是干净的、扫到的源文件数量合理；
 * ② 闸真的会咬人——缺 `auth`、探测性空 handler、文档注释三种形态各断言一次，
 *    避免哪天把规则改松（例如把所有注册点都当成探测）而没人发现。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { inspectSource, scan } from '../checks/check-web-auth.mjs'

test('全仓扫描零错误：派发路由都声明了 auth', () => {
  const { errors, scanned } = scan()
  assert.deepEqual(errors, [], `宿主路由缺 auth：\n${errors.join('\n')}`)
  assert.ok(scanned > 100, `应该扫到足够多的源文件，实际 ${scanned}`)
})

test('缺 auth 的派发路由会被咬住', () => {
  const findings = inspectSource("webServer.register({ kind: 'prefix', path: '/capyclaw/x', handler: (req, res) => app.dispatch(req, res) })")
  assert.equal(findings.length, 1)
  assert.match(findings[0].reason, /未声明 auth/)
})

test('webServer.register / web.register 两种写法都查', () => {
  assert.equal(inspectSource("web.register({ kind: 'prefix', path, handler: (req, res) => app.dispatch(req, res) })").length, 1)
})

test('显式策略放行（anonymous / required / deny / 函数）', () => {
  assert.deepEqual(inspectSource("webServer.register({ kind: 'exact', path, auth: 'anonymous', handler: () => app.handle() })"), [])
  assert.deepEqual(inspectSource("webServer.register({ kind: 'exact', path, auth: 'required', handler: () => app.handle() })"), [])
  assert.deepEqual(inspectSource("webServer.register({ kind: 'exact', path, auth: (req) => 'anonymous', handler: () => app.handle() })"), [])
})

test('探测性空 handler 不要求 auth（注册后立即释放，不派发）', () => {
  assert.deepEqual(inspectSource("const release = webServer.register({ kind: 'prefix', path: MOUNT, handler: () => {} })"), [])
})

test('文档注释里的示例注册点不算违规', () => {
  const source = [
    '/** `webServer.register({ kind: \'prefix\', path, handler })` 接收完整 req.url； */',
    "web.on('x', () => {})",
  ].join('\n')
  assert.deepEqual(inspectSource(source), [])
})
