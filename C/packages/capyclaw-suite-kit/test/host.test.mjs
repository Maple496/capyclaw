/**
 * suite-kit/host 脚手架单测（P1-9）。覆盖验收点：
 *   服务降级（缺 toolHost/serviceHost、api major 不符）、路由 probe 兜底、
 *   listen rejection 兜底、disposer 逆序 + 重复释放安全、描述符 publish/unpublish、
 *   prepare bail、钩子次序、safeGet/resolveWorkStore、DIAG env 门控。
 * 全部用内存 fake（无真实网络/落盘），与 capability.test.mjs 同风格。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mountSuiteWorkbench, safeGet, resolveWorkStore } from '../src/host.mjs'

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

const DESC = [{ name: 'demo.a' }, { name: 'demo.b' }]

// 组装一个可追踪的 spec + 依赖。released 记录 disposer 触发标签（用于逆序断言）。
function rig({
  toolHost = makeToolHost(), serviceHost = makeServiceHost(), webServer = null,
  app = makeApp(), descriptors = DESC, withTools = true, portal = null,
  prepare, afterListen, afterTools, routes, hostInfo, descriptorsRequired,
  released = [], factoryArgs = [], publishCalls = [],
} = {}) {
  const logger = makeLogger()
  const ctx = { toolHost, serviceHost, logger }
  if (webServer) ctx.webServer = webServer
  if (withTools) ctx.tools = { register: () => {} }
  if (portal) ctx.portal = portal
  const wb = {
    app, registry: { id: 'reg' },
    publishDescriptors(baseUrl, { validate } = {}) {
      publishCalls.push({ baseUrl, validate })
      for (const d of descriptors) toolHost.registerCapabilityDescriptor?.({ ...d, baseUrl })
      return descriptors
    },
  }
  const spec = {
    ns: 'demo-workbench', suite: 'demo', mountPath: '/demo', title: 'Demo 工作台',
    descriptors, descriptorsRequired, hostInfo,
    createWorkbench(args) { factoryArgs.push(args); return wb },
    prepare, afterListen, afterTools, routes,
  }
  return { ctx, spec, wb, logger, toolHost, serviceHost, webServer, app, released, factoryArgs, publishCalls }
}

/* ---------- safeGet / resolveWorkStore ---------- */

test('safeGet: reflect.get 优先，回退 ctx[name]，异常→null', () => {
  const svc = { tag: 'reflect' }
  assert.equal(safeGet({ reflect: { get: () => svc }, foo: { tag: 'direct' } }, 'foo'), svc)
  assert.equal(safeGet({ foo: { tag: 'direct' } }, 'foo').tag, 'direct')
  assert.equal(safeGet({ get foo() { throw new Error('x') } }, 'foo'), null)
  // 缺席且无异常：与原实现一致返回 undefined（?? 链末端 ctx[name]），消费者按 falsy 降级
  assert.equal(safeGet({}, 'missing'), undefined)
})

test('resolveWorkStore: 优先 os.works，回退 workStore，皆缺席→null', () => {
  const works = { tag: 'works' }, bare = { tag: 'bare' }
  assert.equal(resolveWorkStore({ os: { works }, workStore: bare }), works)
  assert.equal(resolveWorkStore({ os: { works: null }, workStore: bare }), bare)
  assert.equal(resolveWorkStore({ workStore: bare }), bare)
  assert.equal(resolveWorkStore({}), null)
  // os.works getter 抛错 → 落回裸摸兜底
  assert.equal(resolveWorkStore({ get os() { throw new Error('x') }, workStore: bare }), bare)
})

/* ---------- 服务降级 ---------- */

test('缺 toolHost/serviceHost：warn + noop，不建 workbench', () => {
  const r = rig({ toolHost: null })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.equal(typeof dispose, 'function')
  assert.equal(r.factoryArgs.length, 0, '不应创建 workbench')
  assert.ok(r.logger.warns.some((a) => String(a[0]).includes('缺少 toolHost/serviceHost') && String(a[0]).includes('demo-suite')))
  dispose() // noop 不抛
})

test('api major 不符：断言抛错→warn 激活失败 + 安全 disposer', () => {
  const bad = makeToolHost(); bad.api = makeApi('toolHost', '2.0.0')
  const r = rig({ toolHost: bad })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.equal(r.factoryArgs.length, 0)
  assert.ok(r.logger.warns.some((a) => String(a[0]).includes('激活失败')))
  dispose()
})

/* ---------- 路由 probe 兜底 ---------- */

test('路由前缀被占用：probe 抛错→bail warn，不 listen、不注册工具', () => {
  const ws = makeWebServer()
  ws.register({ kind: 'prefix', path: '/demo', handler: () => {} }) // 预先占位
  const r = rig({ webServer: ws })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.ok(r.logger.warns.some((a) => String(a[0]).includes('路由前缀 /demo 已被占用')))
  assert.equal(r.app.listenOpts, null, '不应 listen')
  assert.equal(r.toolHost.registered.length, 0, '不应注册工具')
  assert.equal(r.publishCalls.length, 0, '不应发布描述符')
  dispose()
})

test('probe 占位后即释放：正常路径不残留 prefix，__host__ 注册成功', () => {
  const ws = makeWebServer()
  const r = rig({ webServer: ws })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.equal(ws.routes.has('prefix:/demo'), false, 'probe 占位应已释放')
  assert.equal(ws.routes.has('exact:/demo/__host__'), true)
  assert.equal(r.app.listenOpts.basePath, '/demo')
  dispose()
  assert.equal(ws.routes.has('exact:/demo/__host__'), false, 'dispose 应摘除 __host__')
})

test('listen rejection：.catch 兜底 warn + app.close，不产生未处理拒绝', async () => {
  const app = makeApp({ reject: true })
  const r = rig({ app })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  await new Promise((res) => setTimeout(res, 20))
  assert.ok(r.logger.warns.some((a) => String(a[0]).includes('挂载 /demo 失败')))
  assert.ok(app.closed >= 1, 'rejection 应触发 app.close')
  dispose()
})

/* ---------- disposer 逆序 + 重复释放安全 ---------- */

test('disposer 逆序释放，且重复调用安全', () => {
  const released = []
  const r = rig({
    released, webServer: null, // 无 webServer：排除 probe/__host__/routes，聚焦钩子栈
    descriptors: [{ name: 'solo' }], // 单描述符：unregister disposer 只打一次标签
    prepare: ({ push }) => { push(() => released.push('prepare')); return {} },
    afterListen: ({ push }) => { push(() => released.push('afterListen')) },
    afterTools: ({ push }) => { push(() => released.push('afterTools')) },
  })
  // app.close / tools / unregister 也入栈：给 app.close 与描述符打标签
  r.app.close = () => released.push('app.close')
  r.toolHost.registerWithDsh = () => () => released.push('tools')
  r.toolHost.unregisterCapabilityDescriptor = () => released.push('unregister')
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  // 入栈顺序: prepare, app.close, afterListen, tools, afterTools, unregister
  dispose()
  assert.deepEqual(released, ['unregister', 'afterTools', 'tools', 'afterListen', 'app.close', 'prepare'])
  const n = released.length
  dispose() // 重复释放：reverse 已空，不应再触发
  assert.equal(released.length, n)
})

test('单个 disposer 抛错不阻断其余释放', () => {
  const released = []
  const r = rig({
    webServer: null,
    prepare: ({ push }) => { push(() => released.push('first')); return {} },
    afterListen: ({ push }) => { push(() => { throw new Error('boom') }) },
    afterTools: ({ push }) => { push(() => released.push('last')) },
  })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.doesNotThrow(dispose)
  assert.ok(released.includes('first') && released.includes('last'))
})

/* ---------- 描述符 publish/unpublish ---------- */

test('描述符：publish 带 validate，dispose 逐个 unregister', () => {
  const r = rig()
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.equal(r.publishCalls.length, 1)
  assert.equal(typeof r.publishCalls[0].validate, 'function')
  assert.equal(r.publishCalls[0].baseUrl, r.app.url)
  assert.deepEqual(r.toolHost.published.map((d) => d.name), ['demo.a', 'demo.b'])
  dispose()
  assert.deepEqual(r.toolHost.unregistered, ['demo.a', 'demo.b'])
})

test('无描述符面且非 required：跳过 publish + warn（降级）', () => {
  const r = rig({ toolHost: makeToolHost({ withDesc: false }) })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.equal(r.publishCalls.length, 0)
  assert.ok(r.logger.warns.some((a) => String(a[0]).includes('无描述符面') && String(a[0]).includes('demo')))
  dispose()
})

test('descriptorsRequired=true：无探测也无条件 publish', () => {
  const r = rig({ toolHost: makeToolHost({ withDesc: false }), descriptorsRequired: true })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.equal(r.publishCalls.length, 1)
  dispose()
})

/* ---------- prepare bail / 钩子 / hostInfo / portal ---------- */

test('prepare 返回 false：放弃挂载，不建 workbench', () => {
  const r = rig({ prepare: () => false })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.equal(r.factoryArgs.length, 0)
  dispose()
})

test('createWorkbench 抛错：catch→warn 激活失败 + 释放已入栈资源', () => {
  const released = []
  const r = rig({ prepare: ({ push }) => { push(() => released.push('prepare')); return {} } })
  r.spec.createWorkbench = () => { throw new Error('factory boom') }
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.ok(r.logger.warns.some((a) => String(a[0]).includes('激活失败')))
  dispose()
  assert.deepEqual(released, ['prepare'])
})

test('__host__ 响应含 hostInfo 差异字段；portal.recordActivity 被调用', () => {
  const ws = makeWebServer()
  const activities = []
  const r = rig({ webServer: ws, hostInfo: () => ({ extra: 42 }), portal: { recordActivity: (a) => activities.push(a) } })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  const handler = ws.routes.get('exact:/demo/__host__')
  let body = null, status = null
  handler({}, { writeHead: (s) => { status = s }, end: (b) => { body = JSON.parse(b) } })
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.name, 'demo-workbench')
  assert.equal(body.mountPath, '/demo')
  assert.equal(body.extra, 42)
  assert.equal(activities.length, 1)
  assert.equal(activities[0].id, 'demo-workbench')
  assert.equal(activities[0].kind, 'service')
  dispose()
})

test('routes 钩子在 __host__ 之后注册额外端点，off 入栈逆序释放', () => {
  const ws = makeWebServer()
  const r = rig({
    webServer: ws,
    routes: ({ webServer, push }) => {
      const off = webServer.register({ kind: 'exact', path: '/demo/extra', handler: () => {} })
      push(off)
    },
  })
  const dispose = mountSuiteWorkbench(r.ctx, {}, r.spec)
  assert.equal(ws.routes.has('exact:/demo/extra'), true)
  dispose()
  assert.equal(ws.routes.has('exact:/demo/extra'), false)
  assert.equal(ws.routes.has('exact:/demo/__host__'), false)
})

test('config.mountPath 覆盖默认；无 webServer 走 port 模式', () => {
  const r = rig({ webServer: null })
  const dispose = mountSuiteWorkbench(r.ctx, { mountPath: '/custom', port: 1234 }, r.spec)
  assert.equal(r.app.listenOpts.port, 1234)
  assert.equal(r.factoryArgs[0].mountPath, '/custom')
  dispose()
})

/* ---------- DIAG env 门控 ---------- */

test('DIAG 默认不写盘；CAPYCLAW_WB_DIAG=1 才写 tmpdir/<ns>-diag.log', () => {
  const ns = 'zz-hosttest-diag'
  const file = path.join(os.tmpdir(), `${ns}-diag.log`)
  try { fs.unlinkSync(file) } catch { /* 不存在 */ }
  const prev = process.env.CAPYCLAW_WB_DIAG
  try {
    delete process.env.CAPYCLAW_WB_DIAG
    const r1 = rig(); r1.spec.ns = ns
    mountSuiteWorkbench(r1.ctx, {}, r1.spec)()
    assert.equal(fs.existsSync(file), false, '默认不应写盘')

    process.env.CAPYCLAW_WB_DIAG = '1'
    const r2 = rig(); r2.spec.ns = ns
    mountSuiteWorkbench(r2.ctx, {}, r2.spec)()
    assert.equal(fs.existsSync(file), true, 'env 开启应写盘')
    assert.match(fs.readFileSync(file, 'utf8'), /MOUNTED \/demo/)
  } finally {
    if (prev === undefined) delete process.env.CAPYCLAW_WB_DIAG
    else process.env.CAPYCLAW_WB_DIAG = prev
    try { fs.unlinkSync(file) } catch { /* 忽略 */ }
  }
})
