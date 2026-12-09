/**
 * suite-kit/host 脚手架单测：
 *   - 纯查询 helper：safeGet / resolveWorkStore / resolveFiles；
 *   - setupSuiteWorkbenchHost（workbench@1 适配器的业务启动器，生产唯一入口）：
 *     窄宿主包 + 内核端口、缺服务 bail、prepare bail、前缀占用、listen、
 *     routes 钩子、createWorkbench 抛错释放、spec 缺字段报错。
 * 全部用内存 fake（无真实网络/落盘），与 capability.test.mjs 同风格。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { safeGet, resolveWorkStore, resolveFiles, setupSuiteWorkbenchHost } from '../src/host.mjs'

/* 台账落盘隔离（2026-11-27 实测教训）：setupSuiteWorkbenchHost 每次挂载都会往
 * `plugin-data/capyclaw/plugin-log.jsonl` 追加一条记录，路径取
 * `profileContext.dir || process.env.DSH_PROFILE_DIR`。宿主的 pwsh 里带着
 * DSH_PROFILE_DIR，于是跑本文件会把 demo-workbench / zz-hosttest-diag 的记录写进
 * 用户真实 profile 的台账——排障时「factory boom / prefix-taken」混在真实故障里，
 * 我因此白查了一轮。这里统一把台账指到临时目录，退出时删掉。
 * 顺序要求：必须在任何 setupSuiteWorkbenchHost 调用之前生效（模块顶层最稳）。 */
const ledgerSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-ledger-'))
const prevProfileDir = process.env.DSH_PROFILE_DIR
process.env.DSH_PROFILE_DIR = ledgerSandbox
process.on('exit', () => {
  if (prevProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
  else process.env.DSH_PROFILE_DIR = prevProfileDir
  try { fs.rmSync(ledgerSandbox, { recursive: true, force: true }) } catch { /* 忽略 */ }
})

/* ---------- fakes ---------- */

function makeApi(name, version = '1.0.0') { return { name, version, capabilities: [] } }

function makeToolHost({ withDesc = true } = {}) {
  const t = {
    api: makeApi('toolHost', '1.1.0'),
    discoverCapabilities: () => [],
    registered: [], dshReleased: 0, published: [], unregistered: [],
    registerWithDsh(ctx, registry) { t.registered.push(registry); return () => { t.dshReleased++ } },
  }
  if (withDesc) {
    t.registerCapabilityDescriptor = (d) => { t.published.push(d) }
    t.unregisterCapabilityDescriptor = (n) => { t.unregistered.push(n) }
  }
  return t
}
function makeServiceHost() { return { api: makeApi('serviceHost', '1.0.0') } }

function makeApp({ reject = false } = {}) {
  const app = {
    url: null, closed: 0, listenOpts: null,
    listen(opts) {
      app.listenOpts = opts
      if (reject) return Promise.reject(new Error('listen boom'))
      app.url = opts.webServer ? `http://embedded${opts.basePath}` : `http://127.0.0.1:${opts.port || 0}`
      return Promise.resolve({ url: app.url })
    },
    close() { app.closed++ },
  }
  return app
}

// 模拟 dsh-host-webserver：同 (kind,path) 重复 register 直接抛；返回 off 函数。
function makeWebServer() {
  const routes = new Map()
  const ws = {
    routes,
    register({ kind, path: p, handler }) {
      const key = `${kind}:${p}`
      if (routes.has(key)) throw new Error(`duplicate route ${key}`)
      routes.set(key, handler)
      return () => { routes.delete(key) }
    },
  }
  return ws
}

function makeLogger() {
  const infos = [], warns = []
  return { infos, warns, info: (...a) => infos.push(a), warn: (...a) => warns.push(a) }
}

/* ---------- safeGet / resolveWorkStore ---------- */

test('safeGet: 委托基石层唯一解析器（reflect.get 优先，回退 ctx[name]，绝不抛）', () => {
  const svc = { tag: 'reflect' }
  assert.equal(safeGet({ reflect: { get: () => svc }, foo: { tag: 'direct' } }, 'foo'), svc)
  assert.equal(safeGet({ foo: { tag: 'direct' } }, 'foo').tag, 'direct')
  // 取值抛错 → 视同缺席（不再向调用方抛），消费者按 falsy 降级
  assert.equal(safeGet({ get foo() { throw new Error('x') } }, 'foo'), undefined)
  assert.equal(safeGet({}, 'missing'), undefined)
})

test('resolveWorkStore: 直接返回 plugin-kit 共享会话状态（与 ctx 无关，永远可用）', () => {
  // 会话状态已从「挂载的服务」降级为共享模块：没有底座缺席这回事，
  // 传什么 ctx 都拿到同一份状态对象（模式锁 + 宿主元数据）。
  const a = resolveWorkStore({})
  assert.equal(typeof a.getSessionMode, 'function')
  assert.equal(typeof a.claimSessionMode, 'function')
  assert.equal(resolveWorkStore({ os: { works: { tag: 'works' } } }), a)
  assert.equal(resolveWorkStore(null), a)
})

test('resolveFiles: 优先 os.files，回退 fileCenter，皆缺席→null', () => {
  const files = { tag: 'files' }, bare = { tag: 'bare' }
  assert.equal(resolveFiles({ os: { files }, fileCenter: bare }), files)
  assert.equal(resolveFiles({ os: { files: null }, fileCenter: bare }), bare)
  assert.equal(resolveFiles({ fileCenter: bare }), bare)
  assert.equal(resolveFiles({}), null)
  // os.files getter 抛错 → 落回裸摸兜底
  assert.equal(resolveFiles({ get os() { throw new Error('x') }, fileCenter: bare }), bare)
  // 跨隔离：服务在 reflect 面里也能取到（走的是 safeGet 的唯一解析）
  assert.equal(resolveFiles({ reflect: { get: (n) => (n === 'fileCenter' ? bare : null) } }), bare)
})

/* ---------- host 包模式（workbench@1 适配器专用） ---------- */

function hostBagRig({
  toolHost = makeToolHost(), serviceHost = makeServiceHost(), webServer = makeWebServer(),
  app = makeApp(), osPort = null, specPatches = {},
} = {}) {
  const logger = makeLogger()
  const host = { toolHost, serviceHost, webServer }
  const seen = []
  const spec = {
    ns: 'demo-workbench', suite: 'demo', mountPath: '/demo', title: 'Demo 工作台',
    createWorkbench({ toolHost: th, serviceHost: sh, config, mountPath, safeGet, push, log }) {
      seen.push({ th, sh, config, mountPath, osSeen: safeGet('os'), log })
      return { app, registry: { id: 'reg' } }
    },
    ...specPatches,
  }
  const handle = setupSuiteWorkbenchHost({ host, os: osPort, log: logger }, {}, spec)
  return { handle, app, toolHost, webServer, logger, seen, host }
}

test('host 包模式：只启动业务运行时，不装工具/描述符/自检/表面任何面', () => {
  const r = hostBagRig()
  assert.equal(r.handle.bail, undefined)
  assert.equal(r.handle.workbench.app, r.app)
  assert.equal(r.handle.mountPath, '/demo')
  /* 面归 workbench@1 适配器：suite-kit 不得注册工具面、不得注册任何路由 */
  assert.equal(r.toolHost.registered.length, 0, 'suite-kit 不应注册工具面')
  assert.equal(r.webServer.routes.size, 0, 'suite-kit 不应注册自检/表面路由')
  assert.equal(r.app.listenOpts.webServer, r.webServer)
  assert.equal(r.app.listenOpts.basePath, '/demo')
  r.handle.release()
  assert.equal(r.app.closed, 1)
  r.handle.release()
  assert.equal(r.app.closed, 1, 'release 必须幂等')
})

test('host 包模式：窄包 + 内核端口经 safeGet 传入，应用拿不到原生 ctx', () => {
  const osPort = { name: 'os-port' }
  const r = hostBagRig({ osPort })
  assert.equal(r.seen.length, 1)
  const call = r.seen[0]
  assert.equal(call.th, r.toolHost)
  assert.equal(call.mountPath, '/demo')
  assert.equal(call.osSeen, osPort, 'safeGet("os") 必须返回内核端口')
  assert.ok(call.log && typeof call.log.info === 'function', 'log 由调用方注入')
})

test('host 包模式：缺 toolHost/serviceHost 时 bail（warn 不崩宿主）', () => {
  const logger = makeLogger()
  const handle = setupSuiteWorkbenchHost({
    host: { webServer: makeWebServer() }, os: null, log: logger,
  }, {}, { ns: 'zz-workbench', suite: 'zz', mountPath: '/zz', title: 'ZZ', createWorkbench: () => { throw new Error('不应调用') } })
  assert.equal(handle.bail, true)
  assert.equal(handle.workbench, null)
  assert.ok(logger.warns.some((args) => String(args[0]).includes('缺少 toolHost/serviceHost')))
})

test('host 包模式：prepare 返回 false → bail，不 listen', () => {
  const app = makeApp()
  const r = hostBagRig({ app, specPatches: { prepare: () => false } })
  assert.equal(r.handle.bail, true)
  assert.equal(app.listenOpts, null)
})

test('host 包模式：routes 钩子注册额外端点并入 handle 释放栈', () => {
  const r = hostBagRig({
    specPatches: {
      routes: ({ webServer, push }) => {
        push(webServer.register({ kind: 'exact', path: '/demo/extra', handler: () => {} }))
      },
    },
  })
  assert.equal(r.webServer.routes.has('exact:/demo/extra'), true)
  r.handle.release()
  assert.equal(r.webServer.routes.has('exact:/demo/extra'), false)
})

test('host 包模式：createWorkbench 抛错时释放已入栈资源并重新抛出', () => {
  const app = makeApp()
  const logger = makeLogger()
  assert.throws(() => setupSuiteWorkbenchHost({
    host: { toolHost: makeToolHost(), serviceHost: makeServiceHost(), webServer: makeWebServer() },
    os: null, log: logger,
  }, {}, {
    ns: 'zz-workbench', suite: 'zz', mountPath: '/zz', title: 'ZZ',
    createWorkbench: () => { throw new Error('factory boom') },
  }), /factory boom/)
  assert.ok(logger.warns.some((args) => String(args[0]).includes('激活失败')))
  assert.equal(app.closed, 0)
})

test('host 包模式：spec 缺字段直接报错（不静默挂空壳）', () => {
  assert.throws(() => setupSuiteWorkbenchHost({ host: {}, os: null, log: makeLogger() }, {}, { ns: 'x' }), /spec 需要 ns\/suite\/mountPath\/title\/createWorkbench/)
})

/* ---------- bindSessionMode：会话写闸（可选钩子；kind=spec.suite，claimedBy=<kind>-workbench） ---------- */

/** 与 plugin-kit claimSessionMode 同语义的内存替身——测试绝不碰真实 session-state 文件。 */
function fakeModeStore() {
  const modes = new Map()
  const claims = []
  return {
    claims,
    claimSessionMode(sid, kind, claimedBy = '') {
      claims.push([sid, kind, claimedBy])
      const cur = modes.get(sid)
      if (cur && cur !== kind) return { ok: false, kind, lockedTo: cur, claimedAt: 1 }
      modes.set(sid, kind)
      return { ok: true, kind, fresh: cur === undefined, explicit: false }
    },
    getSessionMode: (sid) => (modes.has(sid) ? { kind: modes.get(sid) } : null),
  }
}

function gatedRegistry() {
  return {
    TOOL_META: { demo_ping: { kind: 'read' }, demo_write: { kind: 'write' } },
    TOOL_IMPL: {
      demo_ping: async () => 'pong',
      demo_write: async () => 'written',
    },
  }
}

const execFor = (sid) => ({ agent: { session: { id: sid } } })

test('bindSessionMode：createWorkbench 之后、listen 之前绑好写闸；带 exec 的写工具认领本会话为 spec.suite', async () => {
  const store = fakeModeStore()
  const registry = gatedRegistry()
  const app = makeApp()
  const boundAtListen = []
  const rawListen = app.listen.bind(app)
  app.listen = (opts) => { boundAtListen.push(registry.TOOL_IMPL.demo_write.__modeBound === true); return rawListen(opts) }
  const r = hostBagRig({
    app,
    specPatches: {
      bindSessionMode: { getWorkStore: () => store },
      createWorkbench: () => ({ app, registry }),
    },
  })
  assert.equal(r.handle.bail, undefined)
  assert.deepEqual(boundAtListen, [true], 'listen 之前写闸已就位')
  assert.equal(registry.TOOL_IMPL.demo_write.__modeBound, true, '非 read 工具被包')
  assert.equal(registry.TOOL_IMPL.demo_ping.__modeBound, undefined, 'read 工具不包')
  /* 带 exec：认领调用者会话为本 domain（kind=spec.suite，claimedBy=<kind>-workbench） */
  assert.equal(await registry.TOOL_IMPL.demo_write({}, execFor('sess-1')), 'written')
  assert.deepEqual(store.claims, [['sess-1', 'demo', 'demo-workbench']])
  /* 无 exec（MCP/HTTP 形态）：不认领、不报错 */
  assert.equal(await registry.TOOL_IMPL.demo_write({}, {}), 'written')
  assert.equal(await registry.TOOL_IMPL.demo_ping({}, {}), 'pong')
  assert.equal(store.claims.length, 1)
  /* read 工具即便带 exec 也不认领 */
  await registry.TOOL_IMPL.demo_ping({}, execFor('sess-2'))
  assert.equal(store.claims.length, 1)
  r.handle.release()
})

test('bindSessionMode：可覆盖 kind / claimedBy（domain 与套件名不同的宿主）', async () => {
  const store = fakeModeStore()
  const registry = gatedRegistry()
  hostBagRig({
    specPatches: {
      bindSessionMode: { kind: 'linux', claimedBy: 'unkernel-workbench', getWorkStore: () => store },
      createWorkbench: () => ({ app: makeApp(), registry }),
    },
  })
  await registry.TOOL_IMPL.demo_write({}, execFor('sess-7'))
  assert.deepEqual(store.claims, [['sess-7', 'linux', 'unkernel-workbench']])
})

test('bindSessionMode：会话已固化为异种类时写工具拒绝（SESSION_MODE_LOCKED + lockedTo），read 照常', async () => {
  const store = fakeModeStore()
  store.claimSessionMode('sess-9', 'ppt', 'ppt-workbench')
  const registry = gatedRegistry()
  hostBagRig({
    specPatches: {
      bindSessionMode: { getWorkStore: () => store },
      createWorkbench: () => ({ app: makeApp(), registry }),
    },
  })
  await assert.rejects(
    () => registry.TOOL_IMPL.demo_write({}, execFor('sess-9')),
    (err) => err.code === 'SESSION_MODE_LOCKED' && err.lockedTo === 'ppt',
  )
  assert.equal(await registry.TOOL_IMPL.demo_ping({}, execFor('sess-9')), 'pong')
})

test('bindSessionMode：存储异常不阻断（getWorkStore 抛错 → 视为 skipped、照常执行）', async () => {
  const registry = gatedRegistry()
  hostBagRig({
    specPatches: {
      bindSessionMode: { getWorkStore: () => { throw new Error('works.db busy') } },
      createWorkbench: () => ({ app: makeApp(), registry }),
    },
  })
  assert.equal(await registry.TOOL_IMPL.demo_write({}, execFor('sess-3')), 'written')
})

test('bindSessionMode：true 走默认 store（plugin-kit 共享会话状态）；无 exec 的调用在任何存储解析之前就 skipped', async () => {
  const registry = gatedRegistry()
  hostBagRig({
    specPatches: { bindSessionMode: true, createWorkbench: () => ({ app: makeApp(), registry }) },
  })
  assert.equal(registry.TOOL_IMPL.demo_write.__modeBound, true)
  assert.equal(await registry.TOOL_IMPL.demo_write({}, {}), 'written')
})

test('bindSessionMode：registry 形状不适配（没有 TOOL_IMPL）时原样返回、不硬改形状', () => {
  const r = hostBagRig({ specPatches: { bindSessionMode: { getWorkStore: () => fakeModeStore() } } })
  assert.equal(r.handle.workbench.registry.id, 'reg')
  assert.deepEqual(Object.keys(r.handle.workbench.registry), ['id'])
})

test('bindSessionMode：不声明就不绑（registry 原样）', () => {
  const registry = gatedRegistry()
  const r = hostBagRig({ specPatches: { createWorkbench: () => ({ app: makeApp(), registry }) } })
  assert.equal(r.handle.workbench.registry, registry)
  assert.equal(registry.TOOL_IMPL.demo_write.__modeBound, undefined)
})
