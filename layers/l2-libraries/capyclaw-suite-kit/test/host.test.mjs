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
