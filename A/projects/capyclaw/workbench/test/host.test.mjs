/* capyclaw-workbench 宿主装配集成测试（顶栏标签唯一真源的宿主落点）。
 * 真 tool-host/service-host + fake cordis ctx（webServer/session 服务），驱动 apply()：
 * 验证只读投影 state + 三个写入动作 admit/close/move 端点、__host__、释放，
 * 以及工作区补登记（workspace-attach）接线。
 * （2026-11-24 移除规则④ session-watch/host-pending；2026-11-25 真源收敛到宿主，
 * 客户端不再持集合，agent-pending 轮询中转一并删除。）
 * 弥补 workbench.test.mjs（只测 createCapyclawWorkbench 核心）未覆盖的 host.mjs 接线。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { apply } from '../lib/host.mjs'

const TABS = '/capyclaw/session-tabs/'
const STATE_PATH = TABS + 'state'
const PREFIX = '/capyclaw/capyclaw'

/* fake webServer：register 捕获 handler，返回注销函数；同 (kind,path) 冲突抛错（与真宿主一致）。 */
function fakeWebServer() {
  const routes = new Map()
  return {
    port: 0,
    routes,
    register({ kind, path, handler }) {
      const key = `${kind}:${path}`
      if (routes.has(key)) throw new Error('路由冲突: ' + key)
      routes.set(key, handler)
      return () => routes.delete(key)
    },
  }
}

/* 调用捕获的 handler，收集 writeHead/end。POST 用 EventEmitter 当 req（真宿主同款流）。 */
async function call(handler, method = 'GET', payload) {
  /* 让出一个宏任务：POST handler 先挂 data/end 监听，再喂流（真宿主里 body 也是后到的）。 */
  await new Promise((r) => setTimeout(r, 0))
  let status = null
  let headers = null
  let body = ''
  const req = new EventEmitter()
  req.method = method
  req.setEncoding = () => {}
  req.destroy = () => {}
  const done = handler(req, {
    writeHead(s, h) { status = s; headers = h },
    end(b) { body = b },
  })
  if (method === 'POST') {
    req.emit('data', JSON.stringify(payload ?? {}))
    req.emit('end')
  }
  if (done && typeof done.then === 'function') await done
  return { status, headers, data: JSON.parse(body) }
}

function fakeCtx({ records = [], withQuery = true, workspaces = null } = {}) {
  const webServer = fakeWebServer()
  const ctx = {
    toolHost: createToolHost({}),
    serviceHost: createServiceHost({}),
    webServer,
    sessionController: { create: async () => ({ sessionId: 's-created' }) },
    sessions: { list: () => [] },
    settings: { describe: async () => ({}), update: async (ns, patch) => patch },
    logger: { info() {}, warn() {} },
  }
  if (withQuery) ctx.sessionQuery = { listSessions: async () => records }
  if (workspaces) ctx.workspaceRegistry = { list: () => workspaces }
  return { ctx, webServer }
}

/* fake 工作区（供补登记接线测试）：path + 成员表 + attachSession。 */
function fakeWs(path, sessionIds = []) {
  const ws = {
    path,
    sessionIds: [...sessionIds],
    async attachSession(id) { ws.sessionIds.push(id) },
  }
  return ws
}

const tick = () => new Promise((r) => setTimeout(r, 20))

test('装配：前缀 + __host__ + 真源端点（state/admit/close/move）；无 host-pending/agent-pending', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  assert.ok(webServer.routes.has(`prefix:${PREFIX}`))
  assert.ok(webServer.routes.has(`exact:${PREFIX}/__host__`))
  assert.ok(webServer.routes.has(`exact:${STATE_PATH}`))
  for (const a of ['admit', 'close', 'move']) assert.ok(webServer.routes.has(`exact:${TABS}${a}`), `${a} 端点在`)
  assert.ok(!webServer.routes.has(`exact:${TABS}host-pending`), '规则④已移除')
  assert.ok(!webServer.routes.has(`exact:${TABS}agent-pending`), '轮询中转已删除：AI 派发直达真源')
  dispose()
})

test('state：GET 200 只读投影，非 GET 405，带 no-store', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  await tick()
  const handler = webServer.routes.get(`exact:${STATE_PATH}`)
  const get = await call(handler)
  assert.equal(get.status, 200)
  assert.deepEqual(get.data.ids, [], '初始无标签：不自动纳入任何会话')
  assert.equal(get.headers['cache-control'], 'no-store')
  assert.equal((await call(handler, 'DELETE')).status, 405)
  dispose()
})

test('admit/close/move：唯一写入面，白名单由真源校验', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  const state = () => call(webServer.routes.get(`exact:${STATE_PATH}`))
  const post = (a, body) => call(webServer.routes.get(`exact:${TABS}${a}`), 'POST', body)
  assert.equal((await post('admit', { id: 'x', source: 'user-open' })).status, 200)
  assert.equal((await post('admit', { id: 'y', source: 'agent' })).status, 200)
  assert.deepEqual((await state()).data.ids, ['x', 'y'])
  const bad = await post('admit', { id: 'z', source: 'host' })
  assert.equal(bad.status, 400, '非法来源返回 400')
  assert.deepEqual((await state()).data.ids, ['x', 'y'], '非法来源不入集合')
  assert.equal((await post('admit', { id: 'w' })).status, 400, '缺来源返回 400')
  assert.deepEqual((await post('move', { id: 'x', toIndex: 1 })).data.ids, ['y', 'x'])
  assert.deepEqual((await post('close', { id: 'y' })).data.ids, ['x'])
  assert.equal((await call(webServer.routes.get(`exact:${TABS}admit`), 'GET')).status, 405, '写入面只收 POST')
  dispose()
})

test('真源持久化：work-store 在场时重启不丢标签（读写走 work_meta）', async () => {
  const meta = new Map()
  const { ctx, webServer } = fakeCtx()
  ctx.workStore = {
    getMeta: (k, d) => (meta.has(k) ? meta.get(k) : d),
    setMeta: (k, v) => { meta.set(k, v) },
  }
  const dispose = apply(ctx, {})
  await call(webServer.routes.get(`exact:${TABS}admit`), 'POST', { id: 'keep', source: 'user-create' })
  dispose()
  /* 模拟宿主重启：新 apply 从同一 work_meta 还原 */
  const second = fakeCtx()
  second.ctx.workStore = ctx.workStore
  const dispose2 = apply(second.ctx, {})
  const st = await call(second.webServer.routes.get(`exact:${STATE_PATH}`))
  assert.deepEqual(st.data.ids, ['keep'], '重启后标签仍在（真源持久化在宿主）')
  dispose2()
})

test('__host__：available 反映宿主服务在场', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  const r = await call(webServer.routes.get(`exact:${PREFIX}/__host__`))
  assert.equal(r.data.ok, true)
  assert.equal(r.data.name, 'capyclaw-workbench')
  assert.equal(r.data.available.sessionQuery, true)
  assert.equal(r.data.available.sessionController, true)
  dispose()
})

test('释放：disposer 注销全部路由（含真源端点）', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  assert.ok(webServer.routes.has(`exact:${STATE_PATH}`))
  dispose()
  assert.ok(!webServer.routes.has(`exact:${STATE_PATH}`))
  for (const a of ['admit', 'close', 'move']) assert.ok(!webServer.routes.has(`exact:${TABS}${a}`))
  assert.ok(!webServer.routes.has(`exact:${PREFIX}/__host__`))
  assert.ok(!webServer.routes.has(`prefix:${PREFIX}`))
  dispose() // 重复释放安全
})

test('无 sessionQuery：仍正常挂载（优雅降级）', async () => {
  const { ctx, webServer } = fakeCtx({ withQuery: false })
  const dispose = apply(ctx, {})
  await tick()
  assert.ok(webServer.routes.has(`exact:${STATE_PATH}`))
  const host = await call(webServer.routes.get(`exact:${PREFIX}/__host__`))
  assert.equal(host.data.available.sessionQuery, false)
  dispose()
})

/* 工作区登记接线：周期补登记，把运行中、未认领、cwd 匹配的远程会话
   登记进已存在工作区（修「远程会话在工作区清单找不到」）。只登记成员，不加顶栏标签。 */
test('工作区补登记：启动后运行中未认领会话进 cwd 匹配的工作区', async () => {
  const records = [
    { header: { id: 's-remote', cwd: 'C:/work/dev' }, live: true, persisted: true },
    { header: { id: 's-cold', cwd: 'C:/work/dev' }, live: false, persisted: true },
    { header: { id: 's-sub', cwd: 'C:/work/dev', origin: 'subagent' }, live: true, persisted: true },
  ]
  const ws = fakeWs('C:/work/dev')
  const { ctx, webServer } = fakeCtx({ records, workspaces: [ws] })
  const dispose = apply(ctx, {})
  await tick() // 等补登记首拍
  assert.deepEqual(ws.sessionIds, ['s-remote'], '只补登记运行中非子代理的未认领会话')
  const st = await call(webServer.routes.get(`exact:${STATE_PATH}`))
  assert.deepEqual(st.data.ids, [], '补登记绝不加顶栏标签（规则一）')
  const host = await call(webServer.routes.get(`exact:${PREFIX}/__host__`))
  assert.equal(host.data.available.workspaceRegistry, true)
  dispose()
})

test('工作区补登记：已被认领的会话不搬动；无匹配工作区不新建', async () => {
  const records = [
    { header: { id: 's-placed', cwd: 'C:/work/dev' }, live: true, persisted: true },
    { header: { id: 's-nomatch', cwd: 'C:/nowhere' }, live: true, persisted: true },
  ]
  const ws = fakeWs('C:/work/dev', ['s-placed'])
  const { ctx } = fakeCtx({ records, workspaces: [ws] })
  const dispose = apply(ctx, {})
  await tick()
  assert.deepEqual(ws.sessionIds, ['s-placed'], '已认领不动；无匹配不新建')
  dispose()
})

test('无 workspaceRegistry：不启动补登记，仍正常挂载（优雅降级）', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  await tick()
  const host = await call(webServer.routes.get(`exact:${PREFIX}/__host__`))
  assert.equal(host.data.available.workspaceRegistry, false)
  assert.ok(webServer.routes.has(`exact:${STATE_PATH}`))
  dispose()
})