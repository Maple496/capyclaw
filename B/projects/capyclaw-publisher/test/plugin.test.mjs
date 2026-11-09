import { test } from 'node:test'
import assert from 'node:assert/strict'

/**
 * 入口接线测试：用真的 plugin.mjs + foundation ABI，把挂载/卸载跑一遍。
 * 目的是确认 raw@1 入口里「工具面 + 4 条路由」都真实注册，并且 dispose 全数回收。
 */
async function mountPlugin() {
  const plugin = await import('../../../official/capyclaw-publisher/plugin.mjs')

  const registered = { routes: [], tools: [], disposals: 0 }
  const toolsService = {
    register(tool) {
      registered.tools.push(tool)
      return () => {
        registered.disposals += 1
      }
    },
  }

  const ctx = {
    get(name) {
      if (name === 'tools') return toolsService
      if (name === 'toolHost') {
        return {
          registerWithDsh(service, registry, options) {
            registered.registerWithDsh = { options, count: registry.TOOLS.length }
            for (const tool of registry.TOOLS) service.tools.register(tool)
            return () => {
              registered.disposals += registry.TOOLS.length
            }
          },
        }
      }
      return undefined
    },
    webServer: {
      getOrigin: () => 'http://127.0.0.1:9741',
      register(route) {
        registered.routes.push(route)
        return () => {
          registered.disposals += 1
        }
      },
    },
    os: {
      mount(spec, config, context) {
        let dispose = () => {}
        for (const impl of spec.implements) {
          if (impl.kind !== 'raw@1') continue
          const outcome = impl.apply({ ctx: context.ctx, spec, config, log: () => {}, os: context.os })
          if (typeof outcome === 'function') dispose = outcome
          else if (outcome && typeof outcome.dispose === 'function') dispose = () => outcome.dispose()
          else if (outcome && typeof outcome.then === 'function') throw new Error('测试桩不支持异步 raw apply')
        }
        return { dispose }
      },
    },
  }

  const dispose = await plugin.apply(ctx, {})
  return { plugin, registered, dispose }
}

test('入口：声明 raw@1 + webServer 注入，名字是 publisher', async () => {
  const { plugin } = await mountPlugin()
  assert.equal(plugin.name, 'publisher')
  assert.ok(plugin.inject.includes('os'))
  assert.ok(plugin.inject.includes('webServer'))
  assert.equal(plugin.spec.apiVersion, 1)
  assert.deepEqual(plugin.spec.requires.map((entry) => entry.name), ['os.tools'])
  assert.deepEqual(plugin.spec.implements.map((impl) => impl.kind), ['raw@1'])
})

test('入口：注册 4 条同源路由', async () => {
  const { registered } = await mountPlugin()
  const paths = registered.routes.map((route) => `${route.kind} ${route.path}`).sort()
  assert.deepEqual(paths, [
    'exact /publisher-drop/discard',
    'exact /publisher-drop/health',
    'exact /publisher-drop/prepare',
    'exact /publisher-drop/publish',
  ])
  for (const route of registered.routes) assert.equal(typeof route.handler, 'function')
})

test('入口：工具面经 toolHost.registerWithDsh 注册，namespace 为空', async () => {
  const { registered } = await mountPlugin()
  assert.ok(registered.registerWithDsh, '没有调用 registerWithDsh')
  assert.equal(registered.registerWithDsh.options.namespace, '')
  assert.equal(registered.registerWithDsh.count, 4)
  assert.deepEqual(registered.tools.map((tool) => tool.name).sort(),
    ['publisher_capabilities', 'publisher_execute', 'publisher_preview', 'publisher_whoami'])
})

test('入口：dispose 把路由与工具全部回收', async () => {
  const { registered, dispose } = await mountPlugin()
  assert.equal(typeof dispose, 'function')
  const before = registered.disposals
  await dispose()
  // 4 条路由 + 4 个工具
  assert.equal(registered.disposals - before, 8)
})

test('入口：没有 toolHost 时退回逐条 ctx.tools.register', async () => {
  const plugin = await import('../../../official/capyclaw-publisher/plugin.mjs')
  const tools = []
  const ctx = {
    get(name) {
      if (name === 'tools') return { register: (tool) => { tools.push(tool); return () => {} } }
      return undefined
    },
    webServer: { getOrigin: () => 'http://127.0.0.1:9741', register: () => () => {} },
    os: {
      mount(spec, config, context) {
        let dispose = () => {}
        for (const impl of spec.implements) {
          if (impl.kind !== 'raw@1') continue
          const outcome = impl.apply({ ctx: context.ctx, spec, config, log: () => {}, os: context.os })
          if (typeof outcome === 'function') dispose = outcome
        }
        return { dispose }
      },
    },
  }
  const dispose = await plugin.apply(ctx, {})
  assert.equal(tools.length, 4)
  assert.equal(typeof dispose, 'function')
})
