import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { createKernel } from '../../layers/l0-foundation/capyclaw-foundation/lib/kernel.mjs'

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
  /* 以已归档的 publisher 作 raw@1 装配样本（它曾登记在 meta/foundation.allowlist.json，
     2026-11-30 归档后移出 allowlist）：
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
  const mod = await import('../../archive/official/capyclaw-publisher/plugin.mjs')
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
  const mod = await import('../../archive/official/capyclaw-ddr0-client/plugin.mjs')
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
  const mod = await import('../../archive/official/capyclaw-port-sidebar/plugin.mjs')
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
  /* 原意是"零例外"。事实：这类拖拽发布必须同源挂宿主 webServer（publisher 当时即如此），而 http-router@1
   * 只能另起 origin，raw@1 又不能与 tool-provider@1 混用——这是设计上的真例外，不是漏迁移。
   * 准入闸扩面后，各套件宿主（ppt/canvas/browser/wall/capyclaw/rsp/mail/unkernel-workbench）
   * 也登记为 raw@1：单 apply 多面共生命周期（webServer 路由 + toolHost 工具 + 描述符/表面/
   * portal，共享 workId/relay），own-server/http-router 单 mount 表达不了。grandfathered
   * 则是几个纯 UI / 第三方 / 静态资产定位 / 零依赖被控端件，没有工具面与服务面。
   * 于是把断言改成"例外必须登记且带期限与理由"，并把名单钉死：新增例外必须先改这张表。
   *
   * 2026-12-02 收敛：ABI 新增 workbench@1（多面由内核适配器装配），browser/ppt/canvas/wall
   * 四个桥套件、mail/rsp/unkernel 三个直连套件全部迁出；gateway 用 own-server@1 的 mounts
   * （多前缀）+ tool-provider@1 迁出。2026-12-03 再收敛：capyclaw-file-center 迁
   * own-server@1 + service-provider@1 + native-tools@1，capyclaw-workbench 迁 own-server@1
   * + os.sessions 状态端口 → raw 清零；capyclaw 自身是待迁大包（唯一 foundation 外部红）。 */
  const knownRaw = []
  const knownGrandfathered = [
    '@capyclaw/chat-slot',
    '@capyclaw/delegation-channel',
    '@capyclaw/plugin-drop',
    '@capyclaw/portal-hud-host',
    '@capyclaw/ppt-editor',
    '@capyclaw/session-keeper',
    '@capyclaw/session-tabs',
    '@capyclaw/window-kit',
    '@local/rsp-agent-win',
    /* 环境自举工具（layers/l4-shell/capyclaw）仍只 inject ['tools']，是靠豁免表活着的
       bootstrap-safe 件——上面第 155 行的注已经写了「capyclaw 自身是待迁大包」，名单里
       漏登记而已；漏了就是 CI 红，不是它不该在这。 */
    'capyclaw',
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
    '../../archive/official/capyclaw-publisher/plugin.mjs',
    '../../archive/official/capyclaw-ddr0-client/plugin.mjs',
    '../../archive/official/capyclaw-port-sidebar/plugin.mjs',
    '../../archive/official/capyclaw-launchpad/plugin.mjs',
    '../../archive/official/capyclaw-launch-engine/plugin.mjs',
    '../../archive/official/capyclaw-plugin-sync/plugin.mjs',
    '../../archive/official/capyclaw-scrapling/plugin.mjs',
    '../../archive/official/capyclaw-llm-tempkey/plugin.mjs',
  ]
  for (const file of files) {
    const mod = await import(file)
    assert.equal(typeof mod.apply, 'function', file)
    assert.ok(mod.inject.includes('os'), file)
    assert.ok(typeof mod.name === 'string' && mod.name.length > 0, file)
  }
})

test('四个桥套件工作台是 foundation ABI workbench@1 标准插件：inject os + 复合接口声明', async () => {
  /* 2026-12-02 迁移：工作台不再走 raw@1 逃生舱。入口由 bridge-build 的 workbenchAbi 开关生成
   * 标准 createPlugin({ implements:[workbench({...})] })，createPlugin 恒注入 os；多面
   * （工具/描述符/自检/表面/台账）由内核适配器装配，宿主只给 webServer 与本机服务，插件自己
   * 不开端口、不拉子进程。故 inject 稳定为 ['os']，且源码里不得再出现 rawPlugin。 */
  const files = [
    '../../layers/l3-suites/browser/artifacts/plugin/capyclaw-browser-workbench/plugin.mjs',
    '../../layers/l3-suites/canvas/artifacts/plugin/capyclaw-canvas-workbench/plugin.mjs',
    '../../layers/l3-suites/ppt/artifacts/plugin/capyclaw-ppt-workbench/plugin.mjs',
    '../../layers/l3-suites/wall/artifacts/plugin/capyclaw-wall-workbench/plugin.mjs',
  ]
  for (const file of files) {
    const mod = await import(file)
    assert.equal(typeof mod.apply, 'function', file)
    assert.deepEqual(mod.inject, ['os'], file)
    assert.ok(typeof mod.name === 'string' && mod.name.length > 0, file)
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.match(source, /workbench\(\{/, `${file} 应声明 workbench@1 复合接口`)
    assert.doesNotMatch(source, /rawPlugin/, `${file} 不得再走 raw@1 逃生舱`)
  }
})
