import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { createKernel } from '../../packages/capyclaw-foundation/lib/kernel.mjs'

function fakeServiceHost() {
  const mounts = []
  return {
    mounts,
    serviceHost: {
      createApp({ id } = {}) {
        const routes = []
        return {
          id,
          routes,
          use(handler) { routes.push(handler); return () => {} },
          static() { routes.push('static') },
          get() { return () => {} },
          post() { return () => {} },
          dispatch: async () => {},
        }
      },
      createSharedHost() {
        return {
          mount(prefix, child) {
            mounts.push([prefix, child.id])
            return () => {}
          },
          listen: () => Promise.resolve({ port: 0 }),
          close: async () => {},
          children: () => mounts.map(([prefix]) => prefix),
        }
      },
    },
  }
}

function makeCtx({ capabilities = {}, tools, serviceHost, events = [] } = {}) {
  const services = {
    toolHost: tools?.toolHost,
    serviceHost: serviceHost?.serviceHost,
  }
  const ctx = {
    services,
    get(name) { return services[name] },
    on(event, handler) {
      events.push([event, handler])
      return () => {
        const index = events.findIndex(([seen, fn]) => seen === event && fn === handler)
        if (index >= 0) events.splice(index, 1)
      }
    },
  }
  const host = {
    kind: 'test',
    version: '1.0.0',
    capabilities: () => ({ 'os.events': '1.0.0', 'os.log': '1.0.0', 'os.caps': '1.0.0', ...capabilities }),
    log: () => null,
    skills: () => services.skills,
    tools: () => (tools?.toolHost
      ? { register: (registry, options) => tools.toolHost.registerWithDsh(null, registry, options) }
      : null),
    http: () => serviceHost?.serviceHost,
    proc: () => null,
    ui: () => null,
  }
  const kernel = createKernel(ctx, {}, { host })
  ctx.os = kernel.os
  return { ctx, kernel, events }
}

test('publisher：标准 tool-provider 注册 publisher_* 工具', async () => {
  const registered = []
  const tools = {
    toolHost: {
      registerWithDsh(_ctx, registry, options) {
        registered.push({ registry, options })
        return () => {}
      },
    },
  }
  const { ctx, kernel } = makeCtx({ capabilities: { 'os.tools': '1.0.0' }, tools })
  const mod = await import('../../extensions/official/capyclaw-publisher/plugin.mjs')
  const dispose = mod.apply(ctx, {})
  assert.equal(registered.length, 1)
  assert.equal(registered[0].options.namespace, '')
  assert.ok(registered[0].registry.TOOLS.some((tool) => tool.name === 'publisher_execute'))
  await dispose()
  await kernel.dispose()
})

test('ddr0-client：http-router 挂到 /ddr0，host-event 注入 API 前缀', async () => {
  const events = []
  const serviceHost = fakeServiceHost()
  const { ctx, kernel } = makeCtx({ capabilities: { 'os.net': '1.0.0' }, serviceHost, events })
  const mod = await import('../../extensions/official/capyclaw-ddr0-client/plugin.mjs')
  const dispose = mod.apply(ctx, {})
  const event = events.find(([name]) => name === 'webserver/index-inject')
  assert.ok(event, '应订阅 webserver/index-inject')
  const table = []
  event[1](table)
  assert.deepEqual(table, [{ kind: 'global', name: '__DDR0_API_OVERRIDE', value: '/ddr0' }])
  assert.deepEqual(serviceHost.mounts.map(([prefix]) => prefix), ['/ddr0'])
  await dispose()
  await kernel.dispose()
})

test('port-sidebar：lifecycleHook 解析目标后，host-event 注入 boot global', async () => {
  const events = []
  const { ctx, kernel } = makeCtx({ events })
  const mod = await import('../../extensions/official/capyclaw-port-sidebar/plugin.mjs')
  const dispose = mod.apply(ctx, { url: 'http://127.0.0.1:39600' })
  await new Promise((resolve) => setImmediate(resolve))
  const event = events.find(([name]) => name === 'webserver/index-inject')
  assert.ok(event, '应订阅 webserver/index-inject')
  const table = []
  event[1](table)
  assert.deepEqual(table, [{
    kind: 'global',
    name: '__DSH_PORT_SIDEBAR__',
    value: { url: 'http://127.0.0.1:39600', restoreOnBoot: true, keepAlive: true },
  }])
  await dispose()
  await kernel.dispose()
})

test('raw 逃生舱为空：所有应用插件已走标准接口', () => {
  const allowlist = JSON.parse(fs.readFileSync(new URL('../../foundation.allowlist.json', import.meta.url), 'utf8'))
  assert.deepEqual(Object.keys(allowlist.raw), [])
  assert.deepEqual(Object.keys(allowlist.grandfathered), [])
})

test('迁移后的应用插件都声明 ABI v1 与 foundation 依赖', async () => {
  const files = [
    '../../extensions/official/capyclaw-publisher/plugin.mjs',
    '../../extensions/official/capyclaw-ddr0-client/plugin.mjs',
    '../../extensions/official/capyclaw-port-sidebar/plugin.mjs',
    '../../extensions/official/capyclaw-launchpad/plugin.mjs',
    '../../extensions/official/capyclaw-launch-engine/plugin.mjs',
    '../../extensions/official/capyclaw-plugin-sync/plugin.mjs',
    '../../extensions/official/capyclaw-scrapling/plugin.mjs',
    '../../extensions/official/capyclaw-llm-tempkey/plugin.mjs',
    '../../projects/browser/artifacts/plugin/capyclaw-browser-workbench/plugin.mjs',
    '../../projects/canvas/artifacts/plugin/capyclaw-canvas-workbench/plugin.mjs',
    '../../projects/ppt/artifacts/plugin/capyclaw-ppt-workbench/plugin.mjs',
  ]
  for (const file of files) {
    const mod = await import(file)
    assert.equal(typeof mod.apply, 'function', file)
    assert.ok(mod.inject.includes('os'), file)
    assert.ok(typeof mod.name === 'string' && mod.name.length > 0, file)
  }
})
