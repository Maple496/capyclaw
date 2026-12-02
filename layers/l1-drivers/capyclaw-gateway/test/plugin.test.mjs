/**
 * gateway 标准插件契约（2026-12-02 从 raw@1 迁出）：
 *   - HTTP 面：own-server@1 的 mounts（`/s` 只读 + `/__gateway__` 控制面，两条顶层前缀）；
 *   - 工具面：tool-provider@1（`gateway_*` 四个工具，prefixNamespace:false 保持名字不变）。
 *
 * 这里用 foundation 的内存宿主跑「声明 → 内核装载 → 注册 → 卸载」全链路，钉死
 * 迁移后的形状。真正的 HTTP 行为由 test/routes.test.mjs 覆盖（那是库层，不依赖插件入口）。
 *
 * 内核不是公共 API：foundation 的 package exports 没有导出 kernel/memory 宿主，测试按
 * 仓内相对路径直接引用（与 e2e L7 同口径），避免为了测试扩大公共面。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createKernel } from '../../../l0-foundation/capyclaw-foundation/lib/kernel.mjs'
import { createMemoryHost } from '../../../l0-foundation/capyclaw-foundation/lib/host/memory.mjs'
import { name, inject, apply, spec } from '../plugin.mjs'

test('gateway 是标准插件：own-server@1 多前缀 + tool-provider@1 工具面', () => {
  assert.equal(name, 'gateway')
  assert.deepEqual(inject, ['os'], '标准插件只注入内核端口 os（createPlugin 统一加）')
  assert.equal(typeof apply, 'function')
  assert.ok(spec && typeof spec === 'object', 'createPlugin 返回的 spec 可用于契约断言')

  const kinds = spec.implements.map((impl) => impl.kind)
  assert.deepEqual(kinds, ['own-server@1', 'tool-provider@1'])

  const server = spec.implements[0]
  assert.equal(server.id, 'gateway')
  assert.deepEqual(server.mounts.map((mount) => mount.path), ['/s', '/__gateway__'],
    '只读面与控制面是两条互不嵌套的宿主播前缀')
  assert.ok(server.mounts.every((mount) => typeof mount.handler === 'function'))

  const provider = spec.implements[1]
  assert.equal(provider.prefixNamespace, false, '工具名已自带 gateway_，不得再套命名空间')
  assert.equal(typeof provider.provide, 'function')

  const requires = spec.requires.map((entry) => entry.raw)
  assert.ok(requires.includes('os.web@^1'), 'HTTP 面依赖内核 os.web 能力')
  assert.ok(requires.includes('os.tools@^1'), '工具面依赖内核 os.tools 能力')
})

test('在内存宿主上装载：两条前缀 + 四个 gateway_* 工具，dispose 后全部注销', async () => {
  const host = createMemoryHost()
  const kernel = createKernel({}, {}, { host })
  const handle = kernel.os.mount(spec, {}, { baseUrl: import.meta.url })
  try {
    await handle.waitUntilReady()

    const routes = host.state.web.map((entry) => ({ kind: entry.kind, path: entry.path }))
    assert.deepEqual(routes.map((entry) => entry.path).sort(),
      ['/__gateway__', '/s'].sort(), '两条宿主播前缀都应由内核适配器注册')
    assert.ok(routes.every((entry) => entry.kind === 'prefix'), 'own-server 多前缀一律 kind:prefix')

    const entry = host.state.tools[0]
    assert.ok(entry, 'tool-provider 应经宿主的 tools().register 注册工具面')
    assert.equal(entry.namespace, '', 'prefixNamespace:false → 无命名空间前缀')
    assert.deepEqual(entry.registry.TOOLS.map((tool) => tool.name).sort(), [
      'gateway_list', 'gateway_publish', 'gateway_session', 'gateway_unpublish',
    ])
    for (const tool of entry.registry.TOOLS) {
      assert.equal(tool.inputSchema?.type, 'object', `${tool.name} 用 inputSchema 声明参数`)
      assert.equal(typeof entry.registry.TOOL_IMPL[tool.name], 'function')
    }
  } finally {
    await handle.dispose()
    await kernel.dispose()
  }

  assert.equal(host.state.web.length, 0, 'dispose 后两条前缀都应注销')
  assert.equal(host.state.tools.length, 0, 'dispose 后工具面应注销')
})
