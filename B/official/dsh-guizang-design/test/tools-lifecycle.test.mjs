// 工具注册生命周期回归（node --test）。
// 覆盖本次审计修复（C 类）：ctx.tools.register 返回注销 disposer，必须经 ctx.effect 跟踪。
// 旧实现 `for (const tool of TOOLS) ctx.tools.register(tool)` 丢弃 disposer → 卸载不注销 →
// 热重载重挂重复注册工具。这里用「effect 收集 cleanup + register 返回注销器」的 mock ctx
// 模拟 cordis 生命周期：apply 后触发全部 effect cleanup（等价 dispose），断言每个工具都被注销。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'guizang-tools-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const { TOOLS } = await import('../lib/tools.js')

test('C 回归：apply 注册的工具在 dispose 时全部注销（不残留、可安全重挂）', () => {
  const cleanups = []
  const registered = []
  const unregistered = []
  const ctx = {
    // 真实 cordis ctx.effect：立即执行 fn，登记返回的 cleanup，dispose 时统一调用。
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    skills: { registerProvider() { return () => {} } },
    webServer: { register() { return () => {} } },
    tools: {
      register(tool) {
        registered.push(tool.name)
        return () => { unregistered.push(tool.name) }
      },
    },
  }

  apply(ctx)
  assert.equal(registered.length, TOOLS.length, 'apply 应注册全部工具')
  assert.ok(registered.length > 0, 'TOOLS 不应为空')

  // 模拟插件 dispose：触发所有 effect cleanup。
  for (const cleanup of cleanups) cleanup()

  assert.deepEqual(
    [...unregistered].sort(),
    [...registered].sort(),
    '回归：每个注册的工具都必须在 dispose 时被注销（旧实现丢弃 tools.register 的 disposer 导致不注销）',
  )
})

test('C 回归：dispose→再 apply 不产生重复注册（幂等重挂）', () => {
  const live = new Set()
  const cleanups = []
  const makeCtx = () => ({
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    skills: { registerProvider() { return () => {} } },
    webServer: { register() { return () => {} } },
    tools: {
      register(tool) {
        assert.ok(!live.has(tool.name), `重挂时工具 ${tool.name} 不应已存在（旧实现未注销 → 重复注册）`)
        live.add(tool.name)
        return () => { live.delete(tool.name) }
      },
    },
  })

  apply(makeCtx())
  for (const cleanup of cleanups.splice(0)) cleanup()
  assert.equal(live.size, 0, 'dispose 后不应残留任何工具')

  apply(makeCtx())
  assert.equal(live.size, TOOLS.length, '再 apply 应重新注册全部工具且无重复')
  for (const cleanup of cleanups.splice(0)) cleanup()
})

after(() => {
  rmSync(home, { recursive: true, force: true })
})
