// 回归：tools.register 返回的注销 disposer 必须经 ctx.effect 跟踪。
// 旧实现丢弃 disposer ⇒ 热重载重挂重复注册工具（与 dsh-guizang-design 同款事故）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

test('apply 注册的工具在 effect cleanup 时全部注销', () => {
  const registered = []
  const unregistered = []
  const cleanups = []
  const ctx = {
    effect(fn) { cleanups.push(fn()) },
    tools: {
      register(tool) {
        registered.push(tool)
        return () => { unregistered.push(tool) }
      },
    },
    webServer: { register() { return () => {} } },
  }
  apply(ctx)
  assert.ok(registered.length > 0, '注册了工具')
  assert.equal(unregistered.length, 0, '挂载期间不注销')
  for (const cleanup of cleanups.reverse()) cleanup?.()
  assert.equal(unregistered.length, registered.length, 'cleanup 后每个工具都注销（重挂不重复注册）')
})
