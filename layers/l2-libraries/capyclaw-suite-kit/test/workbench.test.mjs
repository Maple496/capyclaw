/**
 * suite-kit 桥骨架（src/workbench.mjs createWorkbench）基座直测。
 *
 * 不经任何业务套件：用最小 fake spec 直接调 createWorkbench(spec)(options)。
 * HTTP / MCP 走真 createServiceApp（临时 hostDir、port 0）——基座行为只有真起一次才作数；
 * 唯独「复用既有实例」依赖真实锁发现，用注入 fake serviceHost.createApp 替身，
 * 不为测试改生产语义。
 *
 * 覆盖：standalone 启停 / MCP 往返（真打到 TOOL_IMPL，带 context.req）/ 契约拒绝与豁免 /
 * embedded 前缀探测与 prefix-taken bail（含台账）/ prepare 失败回收 / reused 句柄 /
 * registerTool 活引用 / toolHost 注入时的 registry 形态与体积上限透传 / beforeStop。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createMcpHandler as createKitMcpHandler } from '@capyclaw/plugin-kit/service/mcp-http'

import { createWorkbench } from '../src/workbench.mjs'

/* 台账落点：ledgerFileFor 在 node:test 下只允许 os.tmpdir() 内的路径，
 * 与 test/host.test.mjs 同法把 profile 目录沙箱到临时目录；退出时连同各用例的
 * hostDir 一并清掉（relay 停掉后锁文件已释放，目录可整删）。 */
const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-kit-workbench-profile-'))
const TMP_DIRS = []
const PREV_PROFILE_DIR = process.env.DSH_PROFILE_DIR
process.env.DSH_PROFILE_DIR = PROFILE_DIR
process.on('exit', () => {
  if (PREV_PROFILE_DIR === undefined) delete process.env.DSH_PROFILE_DIR
  else process.env.DSH_PROFILE_DIR = PREV_PROFILE_DIR
  for (const dir of [PROFILE_DIR, ...TMP_DIRS]) fs.rmSync(dir, { recursive: true, force: true })
})

const HERE = path.dirname(fileURLToPath(import.meta.url))
const tmpDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  TMP_DIRS.push(dir)
  return dir
}
const DEFAULTS = { bodyLimitBytes: 12 * 1024 * 1024, mcpBatchLimit: 100 }

async function post(base, body) {
  const response = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: response.status, json: await response.json() }
}
const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params })
const names = (response) => response.json.result.tools.map((tool) => tool.name).sort()
const text = (response) => response.json.result.content[0].text

/** tool-host 形态的最小 registry（TOOLS 数组 + TOOL_IMPL 对象 + registerTool）。 */
function makeRegistry(calls) {
  return {
    TOOLS: [
      { name: 'demo_ping', description: 'ping', inputSchema: { type: 'object' } },
      { name: 'demo_echo', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
    ],
    TOOL_IMPL: {
      demo_ping: (args, context) => {
        calls.push(['demo_ping', args, context?.req?.method])
        return { content: [{ type: 'text', text: 'pong' }] }
      },
      demo_echo: (args, context) => {
        calls.push(['demo_echo', args, context?.req?.method])
        return `echo:${args.text || ''}`
      },
    },
    CAPABILITIES: [{ id: 'demo', title: '演示', tools: ['demo_ping', 'demo_echo'] }],
    exemptTool: (name) => name === 'demo_ping',
    registerTool(tool, handler) {
      this.TOOLS.push(tool)
      this.TOOL_IMPL[tool.name] = handler
    },
  }
}

/** 最小业务 spec：store/assetStore 带关闭探针，/mcp 路由懒取 ctx.getMcpHandler()（与桥套件同形）。 */
function makeSpec(overrides = {}) {
  const calls = []
  const log = { closed: [], beforeStop: [], prepared: 0 }
  const registry = makeRegistry(calls)
  const spec = {
    id: 'demo',
    packageDir: HERE,
    packageVersion: '0.0.1-test',
    createStore: async () => ({ kind: 'store', close: async () => { log.closed.push('store') } }),
    createAssetStore: () => ({ kind: 'assetStore', close: async () => { log.closed.push('assetStore') } }), // 契约是同步返回（workbench.mjs 不 await）
    routes: (ctx) => [
      async (req, res, u) => {
        if (u.pathname !== '/mcp') return false
        const handler = ctx.getMcpHandler?.()
        if (!handler) { res.writeHead(503); res.end('{"ok":false}'); return true }
        await handler(req, res)
        return true
      },
    ],
    health: () => ({ ok: true }),
    metrics: () => [],
    tools: async () => registry,
    instructions: () => '# demo',
    beforeStop: async (ctx) => { log.beforeStop.push(ctx.id) },
    ...overrides,
  }
  return { spec, log, calls, registry }
}

function standalone(spec, extra = {}) {
  const hostDir = tmpDir('suite-kit-workbench-host-')
  return createWorkbench(spec)({ port: 0, hostDir, allowReuse: false, strictPort: true, ...extra })
}

/** DSH webServer 替身：Map 记路由，同前缀重复注册抛错（认 duplicate prefix route 措辞）。 */
function makeWebServer({ port = 5686, taken = [] } = {}) {
  const routes = new Map(taken.map((prefix) => [`prefix:${prefix}`, { held: true }]))
  const registrations = []
  return {
    port,
    registrations,
    routes,
    register(route) {
      const key = `${route.kind}:${route.path}`
      if (routes.has(key)) throw new Error(`duplicate prefix route: ${route.path}`)
      registrations.push(route)
      routes.set(key, route)
      return () => { routes.delete(key) }
    },
  }
}

function ledgerEntries() {
  const file = path.join(PROFILE_DIR, 'plugin-data', 'capyclaw', 'plugin-log.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

/* ---- 1. standalone ---- */

test('standalone：port 0 启动成功，句柄字段齐全；stop() 后端口释放', async (t) => {
  const { spec } = makeSpec()
  const result = await standalone(spec)
  t.after(() => result.stop().catch(() => {}))

  assert.equal(result.mode, 'standalone')
  assert.equal(result.reused, false)
  assert.ok(Number.isInteger(result.port) && result.port > 0, `实际端口应为正整数，得到 ${result.port}`)
  assert.equal(result.url, `http://127.0.0.1:${result.port}`)
  assert.equal(result.editorUrl, `${result.url}/`)
  assert.equal(typeof result.stop, 'function')
  assert.equal(typeof result.tools?.TOOL_IMPL?.demo_ping, 'function', 'tools 是 registry')
  const health = await fetch(`${result.url}/healthz`)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).ok, true)

  await result.stop()
  await assert.rejects(fetch(`${result.url}/healthz`), /fetch failed/, 'stop 后端口应已释放')
})

/* ---- 2. MCP 往返 ---- */

test('MCP：ctx.getMcpHandler() 完成 initialize → tools/list → tools/call，调用真打到 TOOL_IMPL（带 context.req）', async (t) => {
  let ctx = null
  const { spec, calls, registry } = makeSpec({ tools: async (c) => { ctx = c; return registry } })
  const result = await standalone(spec)
  t.after(() => result.stop().catch(() => {}))

  const handler = ctx.getMcpHandler()
  assert.equal(typeof handler, 'function')
  assert.equal(ctx.getMcpHandler(), handler, '每次取到同一个 handler')

  /* 直接挂到独立 http server：不经 relay 路由，证明 handler 自身可用 */
  const server = http.createServer((req, res) => { handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const direct = `http://127.0.0.1:${server.address().port}`

  const init = await post(direct, rpc(1, 'initialize', { protocolVersion: '2024-11-05' }))
  assert.equal(init.status, 200)
  assert.equal(init.json.result.protocolVersion, '2024-11-05')
  assert.deepEqual(init.json.result.serverInfo, { name: 'demo', version: '0.0.1-test' })
  assert.equal(init.json.result.instructions, '# demo')

  const list = await post(direct, rpc(2, 'tools/list', {}))
  assert.deepEqual(names(list), ['demo_echo', 'demo_ping'])

  const call = await post(direct, rpc(3, 'tools/call', { name: 'demo_echo', arguments: { text: 'hi' } }))
  assert.equal(call.json.result.isError, undefined)
  assert.equal(text(call), 'echo:hi')
  assert.deepEqual(calls, [['demo_echo', { text: 'hi' }, 'POST']], '工具实现收到 (args, context) 且 context.req 是真请求')

  const unknown = await post(direct, rpc(4, 'tools/call', { name: 'nope', arguments: {} }))
  assert.equal(unknown.json.result.isError, true)
  assert.equal(text(unknown), '未知工具: nope')

  /* 同一 handler 经 relay 自己的 /mcp 路由也通 */
  const viaRoute = await post(`${result.url}/mcp`, rpc(5, 'tools/call', { name: 'demo_ping', arguments: {} }))
  assert.equal(text(viaRoute), 'pong')
})

/* ---- 3. 契约不一致 ---- */

test('契约不一致：tools/call 被拒（isError，文案含「契约快照」），exemptTool 列出的工具仍可调；后注册的工具同样被守', async (t) => {
  const { spec, calls, registry } = makeSpec({
    contract: {
      version: '1.0.0',
      inspect: () => ({ ok: false, checked: 2, mismatches: [{ major: 2 }] }),
      describe: () => 'demo 期望 1.x，实际 2.y',
    },
  })
  const result = await standalone(spec)
  t.after(() => result.stop().catch(() => {}))
  const mcp = `${result.url}/mcp`

  assert.deepEqual(names(await post(mcp, rpc(1, 'tools/list', {}))), ['demo_echo', 'demo_ping'], 'tools/list 不受契约拒绝影响')

  const denied = await post(mcp, rpc(2, 'tools/call', { name: 'demo_echo', arguments: { text: 'hi' } }))
  assert.equal(denied.json.result.isError, true)
  assert.equal(
    text(denied),
    '工具失败：契约快照与运行时 major 不一致，已拒绝 demo_echo：demo 期望 1.x，实际 2.y。请重装/升级对应 suite 后重试。',
  )
  assert.deepEqual(calls, [], '被拒的调用不得打到底层实现')

  const exempt = await post(mcp, rpc(3, 'tools/call', { name: 'demo_ping', arguments: {} }))
  assert.equal(text(exempt), 'pong', 'exemptTool 列出的工具不受契约拒绝影响')
  assert.deepEqual(calls, [['demo_ping', {}, 'POST']])

  registry.registerTool({ name: 'demo_new', description: 'late', inputSchema: { type: 'object' } }, () => 'late')
  const late = await post(mcp, rpc(4, 'tools/call', { name: 'demo_new', arguments: {} }))
  assert.equal(late.json.result.isError, true, '启动后注册的工具同样经过契约守卫')
  assert.match(text(late), /已拒绝 demo_new/)
})

/* ---- 4. embedded：前缀探测与 prefix-taken ---- */

test('embedded：listen 之前先探测 { kind: prefix, path: mountPrefix } 并立即释放，listen 挂到同一前缀', async (t) => {
  const webServer = makeWebServer()
  const { spec } = makeSpec()
  const result = await createWorkbench(spec)({
    webServer, mountPrefix: '/capyclaw/demo', hostDir: tmpDir('suite-kit-workbench-embedded-'),
  })
  t.after(() => result.stop().catch(() => {}))

  assert.deepEqual(
    webServer.registrations.map((route) => [route.kind, route.path]),
    [['prefix', '/capyclaw/demo'], ['prefix', '/capyclaw/demo']],
    '第一次是探测、第二次是 listen 真挂载',
  )
  assert.equal(webServer.registrations[0].handler.length, 0, '探测用空 handler')
  assert.equal(webServer.routes.size, 1, '探测已释放，只剩 listen 的那一条')
  assert.equal(result.mode, 'embedded')
  assert.equal(result.reused, false)
  assert.equal(result.url, 'http://127.0.0.1:5686/capyclaw/demo')
  assert.equal(result.editorUrl, `${result.url}/`)

  await result.stop()
  assert.equal(webServer.routes.size, 0, 'stop 释放挂载')
})

test('embedded：前缀被占 → startRelay 抛 code prefix-taken，资源回收，台账记 bail-prefix-taken', async () => {
  const webServer = makeWebServer({ taken: ['/capyclaw/demo'] })
  const { spec, log } = makeSpec()
  await assert.rejects(
    createWorkbench(spec)({ webServer, mountPrefix: '/capyclaw/demo', hostDir: tmpDir('suite-kit-workbench-taken-') }),
    (error) => error.code === 'prefix-taken'
      && error.message === 'demo: 路由前缀 /capyclaw/demo 已被占用，本条目不挂载（不影响其它插件）',
  )
  assert.deepEqual(webServer.registrations, [], '被占时不再尝试挂载')
  assert.deepEqual(log.closed, ['assetStore', 'store'], 'store / assetStore 已回收')
  assert.deepEqual(log.beforeStop, ['demo'], 'beforeStop 也已跑到')

  const entry = ledgerEntries().find((item) => item.action === 'bail-prefix-taken')
  assert.ok(entry, '台账应有 bail-prefix-taken 条目')
  assert.deepEqual(
    {
      source: entry.source, name: entry.name, phase: entry.phase, action: entry.action, ok: entry.ok,
      mountPath: entry.mountPath, code: entry.code, message: entry.message,
    },
    {
      source: 'suite-kit', name: 'demo', phase: 'activate', action: 'bail-prefix-taken', ok: false,
      mountPath: '/capyclaw/demo', code: 'prefix-taken', message: '路由前缀 /capyclaw/demo 已被占用',
    },
  )
})

test('embedded：webServer.register 不是函数时跳过探测，按独立端口形态启动', async (t) => {
  const { spec } = makeSpec()
  const result = await createWorkbench(spec)({ webServer: { port: 1 }, port: 0, hostDir: tmpDir('suite-kit-workbench-noreg-'), allowReuse: false, strictPort: true })
  t.after(() => result.stop().catch(() => {}))
  assert.equal(result.mode, 'standalone')
  assert.ok(result.port > 0)
})

/* ---- 5. prepare 失败 ---- */

test('spec.prepare 抛错 → 已创建资源被回收，错误原样抛出', async () => {
  const boom = new Error('prepare boom')
  const { spec, log } = makeSpec({ prepare: async () => { throw boom } })
  await assert.rejects(standalone(spec), (error) => error === boom)
  assert.deepEqual(log.closed, ['assetStore', 'store'])
  assert.deepEqual(log.beforeStop, ['demo'])
})

/* ---- 6. reused ---- */

test('info.reused === true → 返回 reused 句柄，已创建资源被回收，stop 是空函数', async () => {
  const listenOptions = []
  const serviceHost = {
    createApp: () => ({
      use() {},
      async listen(options) {
        listenOptions.push(options)
        return { url: 'http://127.0.0.1:4321', port: 4321, reused: true, mode: 'standalone', stop: async () => { throw new Error('reused 句柄不该调 info.stop') } }
      },
      async close() { listenOptions.push('closed') },
    }),
  }
  const { spec, log } = makeSpec()
  const result = await createWorkbench(spec)({ port: 4321, hostDir: tmpDir('suite-kit-workbench-reused-'), serviceHost })

  assert.equal(result.reused, true)
  assert.equal(result.mode, 'standalone')
  assert.equal(result.port, 4321)
  assert.equal(result.url, 'http://127.0.0.1:4321')
  assert.deepEqual(log.closed, ['assetStore', 'store'])
  assert.ok(listenOptions.includes('closed'), '临时 app 已关闭')
  await result.stop()
  assert.deepEqual(log.beforeStop, ['demo'], 'reused 句柄的 stop 是空函数，不重复跑 beforeStop')
})

/* ---- 7. 活引用 ---- */

test('启动后 registry.registerTool → tools/list 立刻可见且可调', async (t) => {
  const { spec, registry } = makeSpec()
  const result = await standalone(spec)
  t.after(() => result.stop().catch(() => {}))
  const mcp = `${result.url}/mcp`

  assert.deepEqual(names(await post(mcp, rpc(1, 'tools/list', {}))), ['demo_echo', 'demo_ping'])
  registry.registerTool({ name: 'demo_new', description: 'late', inputSchema: { type: 'object' } }, () => 'new')
  assert.deepEqual(names(await post(mcp, rpc(2, 'tools/list', {}))), ['demo_echo', 'demo_new', 'demo_ping'])
  assert.equal(text(await post(mcp, rpc(3, 'tools/call', { name: 'demo_new', arguments: {} }))), 'new')
})

/* ---- toolHost 注入：registry 形态 + 体积上限透传 ---- */

test('注入 toolHost 时走 toolHost.createMcpHandler：registry 是守卫视图（TOOLS 同引用），serverInfo / instructions / 体积上限原样透传', async (t) => {
  const seen = []
  const toolHost = {
    createMcpHandler(options) {
      seen.push(options)
      /* 与真 tool-host 同构：底层仍交给 plugin-kit，便于做一次真实往返 */
      return createKitMcpHandler({
        tools: () => options.registry.TOOLS,
        callTool: (name, args, context) => {
          const fn = options.registry.TOOL_IMPL[name]
          if (!fn) throw new Error(`未知工具: ${name}`)
          return fn(args, context)
        },
        serverInfo: options.serverInfo,
        instructions: options.instructions,
        maxBodyBytes: options.maxBodyBytes,
        maxBatch: options.maxBatch,
      })
    },
  }
  const { spec, registry, calls } = makeSpec()
  const result = await standalone(spec, { toolHost })
  t.after(() => result.stop().catch(() => {}))

  assert.equal(seen.length, 1)
  const options = seen[0]
  assert.notEqual(options.registry, registry, '交给装配的是守卫视图')
  assert.equal(options.registry.TOOLS, registry.TOOLS, 'TOOLS 仍是同一引用')
  assert.deepEqual(options.serverInfo, { name: 'demo', version: '0.0.1-test' })
  assert.equal(options.instructions, '# demo')
  assert.equal(options.maxBodyBytes, DEFAULTS.bodyLimitBytes, 'bodyLimitBytes 缺省 12MB')
  assert.equal(options.maxBatch, DEFAULTS.mcpBatchLimit, 'mcpBatchLimit 缺省 100')
  assert.equal(text(await post(`${result.url}/mcp`, rpc(1, 'tools/call', { name: 'demo_echo', arguments: { text: 'a' } }))), 'echo:a')
  assert.deepEqual(calls, [['demo_echo', { text: 'a' }, 'POST']])
})

test('getTuning 的 bodyLimitBytes / mcpBatchLimit 原样进 MCP 装配', async (t) => {
  const seen = []
  const toolHost = { createMcpHandler(options) { seen.push(options); return async () => {} } }
  const { spec } = makeSpec({ getTuning: () => ({ bodyLimitBytes: 1024, mcpBatchLimit: 3 }) })
  const result = await standalone(spec, { toolHost })
  t.after(() => result.stop().catch(() => {}))
  assert.equal(seen[0].maxBodyBytes, 1024)
  assert.equal(seen[0].maxBatch, 3)
})

/* ---- 8. beforeStop ---- */

test('stop() 调用 spec.beforeStop(ctx)', async () => {
  const { spec, log } = makeSpec()
  const result = await standalone(spec)
  assert.deepEqual(log.beforeStop, [], '启动过程不该跑 beforeStop')
  await result.stop()
  assert.deepEqual(log.beforeStop, ['demo'])
})
