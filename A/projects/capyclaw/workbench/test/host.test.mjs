/* capyclaw-workbench 宿主装配集成测试（规则③/④的宿主侧落点）。
 * 真 tool-host/service-host + fake cordis ctx（webServer/session 服务），驱动 apply()：
 * 验证 session-watch 装配、agent-pending/host-pending 两个 drain 端点、__host__、释放，
 * 以及工作区补登记（workspace-attach）接线。
 * 弥补 workbench.test.mjs（只测 createCapyclawWorkbench 核心）未覆盖的 host.mjs 接线。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { apply } from '../lib/host.mjs'

const AGENT_PATH = '/capyclaw/session-tabs/agent-pending'
const HOST_PATH = '/capyclaw/session-tabs/host-pending'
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

/* 调用捕获的 handler，收集 writeHead/end。 */
function call(handler, method = 'GET') {
  let status = null
  let headers = null
  let body = ''
  handler({ method }, {
    writeHead(s, h) { status = s; headers = h },
    end(b) { body = b },
  })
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

test('装配：前缀 + __host__ + agent-pending + host-pending 路由都注册', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  assert.ok(webServer.routes.has(`prefix:${PREFIX}`))
  assert.ok(webServer.routes.has(`exact:${PREFIX}/__host__`))
  assert.ok(webServer.routes.has(`exact:${AGENT_PATH}`))
  assert.ok(webServer.routes.has(`exact:${HOST_PATH}`))
  dispose()
})

test('host-pending：首拍纳入 live 非子代理（含启动前已存在），冷/子代理排除，drain 清空', async () => {
  const records = [
    { header: { id: 's-live' }, live: true, persisted: true },
    { header: { id: 's-cold' }, live: false, persisted: true },
    { header: { id: 's-sub', origin: 'subagent' }, live: true, persisted: true },
    { header: { id: 's-live2' }, live: true, persisted: true },
  ]
  const { ctx, webServer } = fakeCtx({ records })
  const dispose = apply(ctx, {})
  await tick() // 等 watch 首拍（async listSessions → enqueue）
  const handler = webServer.routes.get(`exact:${HOST_PATH}`)
  const first = call(handler)
  assert.equal(first.status, 200)
  assert.deepEqual(first.data.ids, ['s-live', 's-live2'])
  const second = call(handler)
  assert.deepEqual(second.data.ids, []) // 取走即清空
  dispose()
})

test('host-pending：非 GET 405；GET 带 no-store', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  const handler = webServer.routes.get(`exact:${HOST_PATH}`)
  assert.equal(call(handler, 'POST').status, 405)
  const get = call(handler)
  assert.equal(get.headers['cache-control'], 'no-store')
  dispose()
})

test('agent-pending：独立通道，GET 200 空队列，非 GET 405', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  await tick()
  const handler = webServer.routes.get(`exact:${AGENT_PATH}`)
  const get = call(handler)
  assert.equal(get.status, 200)
  assert.deepEqual(get.data.ids, []) // 未经 createSession，AI 队列为空（与 host 队列互不串）
  assert.equal(call(handler, 'DELETE').status, 405)
  dispose()
})

test('__host__：available 反映宿主服务在场', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  const handler = webServer.routes.get(`exact:${PREFIX}/__host__`)
  const r = call(handler)
  assert.equal(r.data.ok, true)
  assert.equal(r.data.name, 'capyclaw-workbench')
  assert.equal(r.data.available.sessionQuery, true)
  assert.equal(r.data.available.sessionController, true)
  dispose()
})

test('释放：disposer 注销全部路由（含两个 drain 端点）', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  assert.ok(webServer.routes.has(`exact:${HOST_PATH}`))
  dispose()
  assert.ok(!webServer.routes.has(`exact:${HOST_PATH}`))
  assert.ok(!webServer.routes.has(`exact:${AGENT_PATH}`))
  assert.ok(!webServer.routes.has(`exact:${PREFIX}/__host__`))
  assert.ok(!webServer.routes.has(`prefix:${PREFIX}`))
  dispose() // 重复释放安全
})

test('无 sessionQuery：不启动 watch，host-pending 恒空，仍正常挂载', async () => {
  const { ctx, webServer } = fakeCtx({ withQuery: false })
  const dispose = apply(ctx, {})
  await tick()
  assert.ok(webServer.routes.has(`exact:${HOST_PATH}`))
  const r = call(webServer.routes.get(`exact:${HOST_PATH}`))
  assert.deepEqual(r.data.ids, [])
  const host = call(webServer.routes.get(`exact:${PREFIX}/__host__`))
  assert.equal(host.data.available.sessionQuery, false)
  dispose()
})

/* 工作区登记接线：启动时一次性补登记，把运行中、未认领、cwd 匹配的远程会话
   登记进已存在工作区（修「远程会话在工作区清单找不到」）。 */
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
  const host = call(webServer.routes.get(`exact:${PREFIX}/__host__`))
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
  const host = call(webServer.routes.get(`exact:${PREFIX}/__host__`))
  assert.equal(host.data.available.workspaceRegistry, false)
  assert.ok(webServer.routes.has(`exact:${HOST_PATH}`))
  dispose()
})