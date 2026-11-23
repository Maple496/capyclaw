import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { createKernel } from '../../C/packages/capyclaw-foundation/lib/kernel.mjs'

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

test('publisher：raw@1 入口里仍用标准 toolHost.registerWithDsh 注册 publisher_* 工具', async () => {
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
  /* publisher 是唯一登记在案的 raw@1 例外（见 meta/foundation.allowlist.json）：
   * 它必须挂到宿主自带的同源 webServer 上，而 http-router@1 只能另起 origin。
   * 这里补一个最小 webServer 让 apply 能跑完，验证的仍是"工具面走标准适配器"。 */
  const routes = []
  ctx.webServer = {
    register(route) { routes.push(route.path); return () => {} },
    tapIndex() { return () => {} },
    getOrigin() { return 'http://127.0.0.1:0' },
  }
  /* publisher 走 raw@1，不经 foundation 适配器，所以 `tools` 服务要自己给：
   * 它优先用 toolHost.registerWithDsh({ tools }, ...)，缺了 tools 会静默只 warn。 */
  ctx.services.tools = { register() { return () => {} } }
  const mod = await import('../../B/official/capyclaw-publisher/plugin.mjs')
  const dispose = mod.apply(ctx, {})
  assert.equal(registered.length, 1)
  assert.equal(registered[0].options.namespace, '')
  assert.ok(registered[0].registry.TOOLS.some((tool) => tool.name === 'publisher_execute'))
  assert.ok(routes.every((one) => one.startsWith('/publisher-drop/')), `意外路由：${routes.join(',')}`)
  await dispose()
  await kernel.dispose()
})

test('ddr0-client：http-router 挂到 /ddr0，host-event 注入 API 前缀', async () => {
  const events = []
  const serviceHost = fakeServiceHost()
  const { ctx, kernel } = makeCtx({ capabilities: { 'os.net': '1.0.0' }, serviceHost, events })
  const mod = await import('../../B/official/capyclaw-ddr0-client/plugin.mjs')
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
  const mod = await import('../../B/official/capyclaw-port-sidebar/plugin.mjs')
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

test('raw / grandfathered 只剩登记在案的例外，且每条都带 until + reason', () => {
  const allowlist = JSON.parse(fs.readFileSync(new URL('../../meta/foundation.allowlist.json', import.meta.url), 'utf8'))
  /* 原意是"零例外"。事实：publisher 拖拽发布必须同源挂宿主 webServer，而 http-router@1
   * 只能另起 origin，raw@1 又不能与 tool-provider@1 混用——这是设计上的真例外，不是漏迁移。
   * 准入闸扩面后，各套件宿主（ppt/canvas/browser/wall/capyclaw/conductor/rsp-workbench）
   * 也登记为 raw@1：单 apply 多面共生命周期（webServer 路由 + toolHost 工具 + 描述符/表面/
   * portal，共享 workId/relay），own-server/http-router 单 mount 表达不了。grandfathered
   * 则是几个纯 UI / 第三方 / 静态资产定位 / 零依赖被控端件，没有工具面与服务面。
   * 于是把断言改成"例外必须登记且带期限与理由"，并把名单钉死：新增例外必须先改这张表。 */
  const knownRaw = [
    '@capyclaw/browser-workbench',
    '@capyclaw/canvas-workbench',
    '@capyclaw/capyclaw-workbench',
    '@capyclaw/conductor-workbench',
    '@capyclaw/gateway',
    '@capyclaw/ppt-workbench',
    '@capyclaw/publisher',
    '@capyclaw/rsp-workbench',
    '@capyclaw/wall-workbench',
  ]
  const knownGrandfathered = [
    '@capyclaw/chat-dock',
    '@capyclaw/ddr0-account',
    '@capyclaw/my-works',
    '@capyclaw/plugin-drop',
    '@capyclaw/portal-hud',
    '@capyclaw/ppt-editor',
    '@capyclaw/session-keeper',
    '@capyclaw/session-tabs',
    '@capyclaw/window-kit',
    '@local/rsp-agent-win',
    'dsh-guizang-design',
  ]
  assert.deepEqual(Object.keys(allowlist.raw).sort(), knownRaw)
  assert.deepEqual(Object.keys(allowlist.grandfathered).sort(), knownGrandfathered)
  for (const [name, entry] of Object.entries({ ...allowlist.raw, ...allowlist.grandfathered })) {
    assert.ok(entry && typeof entry.until === 'string' && entry.until.trim(), `${name} 缺 until`)
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length >= 20, `${name} 的 reason 太短，写清为什么还留在豁免表`)
  }
})

test('迁移后的应用插件都声明 ABI v1 与 foundation 依赖', async () => {
  const files = [
    '../../B/official/capyclaw-publisher/plugin.mjs',
    '../../B/official/capyclaw-ddr0-client/plugin.mjs',
    '../../B/official/capyclaw-port-sidebar/plugin.mjs',
    '../../B/official/capyclaw-launchpad/plugin.mjs',
    '../../B/official/capyclaw-launch-engine/plugin.mjs',
    '../../B/official/capyclaw-plugin-sync/plugin.mjs',
    '../../B/official/capyclaw-scrapling/plugin.mjs',
    '../../B/official/capyclaw-llm-tempkey/plugin.mjs',
  ]
  for (const file of files) {
    const mod = await import(file)
    assert.equal(typeof mod.apply, 'function', file)
    assert.ok(mod.inject.includes('os'), file)
    assert.ok(typeof mod.name === 'string' && mod.name.length > 0, file)
  }
})

test('三个工作台是 foundation ABI raw@1 宿主插件：inject os + webServer', async () => {
  /* 准入闸扩面后工作台走 foundation ABI（raw@1 逃生舱，allowlist.raw 已登记）：
   * createPlugin 恒注入 os，raw@1 额外声明 webServer——依赖倒置，等宿主给路由，
   * 自己不开端口、不拉子进程。故 inject 由 ['webServer'] 变为 ['os','webServer']。 */
  const files = [
    '../../A/projects/browser/artifacts/plugin/capyclaw-browser-workbench/plugin.mjs',
    '../../A/projects/canvas/artifacts/plugin/capyclaw-canvas-workbench/plugin.mjs',
    '../../A/projects/ppt/artifacts/plugin/capyclaw-ppt-workbench/plugin.mjs',
  ]
  for (const file of files) {
    const mod = await import(file)
    assert.equal(typeof mod.apply, 'function', file)
    assert.deepEqual(mod.inject, ['os', 'webServer'], file)
    assert.ok(typeof mod.name === 'string' && mod.name.length > 0, file)
  }
})
