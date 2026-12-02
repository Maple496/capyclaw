/* capyclaw-workbench 宿主装配集成测试（顶栏标签唯一真源的宿主落点）。
 * fake cordis ctx（webServer/session 服务），驱动 apply()：
 * 验证只读投影 state + 三个写入动作 admit/close/move 端点、释放，
 * 以及工作区补登记（workspace-attach）与规则三 running reconciler（running-tabs）接线。
 * （2026-11-24 移除规则④ session-watch/host-pending；2026-11-25 真源收敛到宿主，
 * 客户端不再持集合，agent-pending 轮询中转一并删除；同日用户新增规则三：
 * 正在运行的会话必进顶栏——宿主-only running 来源，HTTP 拒客户端提交。）
 * （2026-11-25 用户授权剥壳：子会话控制面（工具/套娃 UI/描述符/前缀挂载）已删除，
 * 本包只剩顶栏标签宿主——不再挂 /capyclaw/capyclaw 前缀、不再有 __host__ 端点。） */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { apply as applyHost } from '../lib/host.mjs'

/* 每个用例一份全新的内存状态：不碰真实 <DSH_HOME>/capyclaw/session-state.json，
 * 也避免用例之间互相看到对方攒下的标签（真源仍是宿主的会话状态文件，这里只是测试缝）。 */
const memState = () => {
  const meta = new Map()
  return {
    meta,
    getMeta: (k, d) => (meta.has(k) ? meta.get(k) : d),
    setMeta: (k, v) => { meta.set(k, v) },
  }
}
const apply = (ctx, config = {}) => applyHost(ctx, { state: memState(), ...config })

const TABS = '/capyclaw/session-tabs/'
const STATE_PATH = TABS + 'state'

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

function fakeCtx({ records = [], withQuery = true, workspaces = null, runningMap = null } = {}) {
  const webServer = fakeWebServer()
  const sessions = { list: () => [] }
  /* runningMap 在场时提供 agents.get(id).status（AgentStatus 'idle'|'running'，规则三
     reconciler 的判活依据＝宿主 AgentRegistry 形状；宿主 Session 没有 getSnapshot）。 */
  const ctx = {
    toolHost: createToolHost({}),
    serviceHost: createServiceHost({}),
    webServer,
    sessionController: { create: async () => ({ sessionId: 's-created' }) },
    sessions,
    settings: { describe: async () => ({}), update: async (ns, patch) => patch },
    logger: { info() {}, warn() {} },
  }
  if (runningMap) ctx.agents = { get: (id) => (id in runningMap ? { status: runningMap[id] ? 'running' : 'idle' } : undefined) }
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

test('装配：真源端点（state/admit/close/move）；无子会话前缀/无 host-pending/agent-pending', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  assert.ok(webServer.routes.has(`exact:${STATE_PATH}`))
  for (const a of ['admit', 'close', 'move']) assert.ok(webServer.routes.has(`exact:${TABS}${a}`), `${a} 端点在`)
  assert.ok(!webServer.routes.has('prefix:/capyclaw/capyclaw'), '剥壳后不再挂子会话工作台前缀（选择墙卡片随之消失）')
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
  const run = await post('admit', { id: 'r', source: 'running' })
  assert.equal(run.status, 400, 'running 宿主内部专用：客户端提交一律 400（规则三）')
  assert.deepEqual((await state()).data.ids, ['x', 'y'], '客户端 running 不入集合')
  assert.equal((await post('admit', { id: 'w' })).status, 400, '缺来源返回 400')
  assert.deepEqual((await post('move', { id: 'x', toIndex: 1 })).data.ids, ['y', 'x'])
  assert.deepEqual((await post('close', { id: 'y' })).data.ids, ['x'])
  assert.equal((await call(webServer.routes.get(`exact:${TABS}admit`), 'GET')).status, 405, '写入面只收 POST')
  dispose()
})

test('真源持久化：会话状态存储在场时重启不丢标签（读写走共享会话状态文件）', async () => {
  const meta = new Map()
  const { ctx, webServer } = fakeCtx()
  const state = {
    getMeta: (k, d) => (meta.has(k) ? meta.get(k) : d),
    setMeta: (k, v) => { meta.set(k, v) },
  }
  const dispose = apply(ctx, { state })
  await call(webServer.routes.get(`exact:${TABS}admit`), 'POST', { id: 'keep', source: 'user-create' })
  dispose()
  /* 模拟宿主重启：新 apply 从同一状态文件还原 */
  const second = fakeCtx()
  const dispose2 = apply(second.ctx, { state })
  const st = await call(second.webServer.routes.get(`exact:${STATE_PATH}`))
  assert.deepEqual(st.data.ids, ['keep'], '重启后标签仍在（真源持久化在宿主）')
  dispose2()
})

test('释放：disposer 注销全部路由（含真源端点）', async () => {
  const { ctx, webServer } = fakeCtx()
  const dispose = apply(ctx, {})
  assert.ok(webServer.routes.has(`exact:${STATE_PATH}`))
  dispose()
  assert.ok(!webServer.routes.has(`exact:${STATE_PATH}`))
  for (const a of ['admit', 'close', 'move']) assert.ok(!webServer.routes.has(`exact:${TABS}${a}`))
  dispose() // 重复释放安全
})

test('无 sessionQuery：仍正常挂载（优雅降级）', async () => {
  const { ctx, webServer } = fakeCtx({ withQuery: false })
  const dispose = apply(ctx, {})
  await tick()
  assert.ok(webServer.routes.has(`exact:${STATE_PATH}`))
  const st = await call(webServer.routes.get(`exact:${STATE_PATH}`))
  assert.equal(st.status, 200, '判不了会话也不影响标签投影')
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
  assert.ok(webServer.routes.has(`exact:${STATE_PATH}`))
  const st = await call(webServer.routes.get(`exact:${STATE_PATH}`))
  assert.deepEqual(st.data.ids, [], '无工作区服务也不影响标签真源')
  dispose()
})

/* 规则三（2026-11-25 用户新增）：正在运行的会话一定要出现在顶栏。
   宿主-only running reconciler 接线：真实 running + live + 非子代理 ⇒ 首拍即纳入真源。 */
test('规则三：running+live+非子代理 ⇒ 宿主自动纳入顶栏；冷/子代理/空闲排除', async () => {
  const records = [
    { header: { id: 's-run' }, live: true },
    { header: { id: 's-run2' }, live: true },
    { header: { id: 's-idle' }, live: true },
    { header: { id: 's-cold' }, live: false },
    { header: { id: 's-sub', origin: 'subagent' }, live: true },
  ]
  const { ctx, webServer } = fakeCtx({
    records,
    runningMap: { 's-run': true, 's-run2': true, 's-idle': false, 's-cold': true, 's-sub': true },
  })
  const dispose = apply(ctx, {})
  await tick() // 等 running reconciler 首拍
  const st = await call(webServer.routes.get(`exact:${STATE_PATH}`))
  assert.deepEqual(st.data.ids, ['s-run', 's-run2'], '只纳真实 running 的 live 非子代理会话')
  // 自检随 state 下发：agentsReady=true 才算判活链路真的通了（2026-11-26 静默失效的可见性）。
  assert.equal(st.data.running.ready, true)
  assert.equal(st.data.running.agentsReady, true, 'agents 服务已解析')
  assert.equal(st.data.running.scanned, 5)
  assert.equal(st.data.running.active, 2)
  assert.deepEqual(Object.keys(st.data.activity).sort(), ['s-run', 's-run2'])
  dispose()
})

test('规则三自检：agents 服务缺席 ⇒ state.running.agentsReady=false（失效看得见，不静默）', async () => {
  const records = [{ header: { id: 's-run' }, live: true }]
  const { ctx, webServer } = fakeCtx({ records }) // runningMap=null ⇒ 不提供 ctx.agents
  const dispose = apply(ctx, {})
  await tick()
  const st = await call(webServer.routes.get(`exact:${STATE_PATH}`))
  assert.deepEqual(st.data.ids, [], '判活不可能成立 ⇒ 不纳入')
  assert.equal(st.data.running.ready, true, '列表可用')
  assert.equal(st.data.running.agentsReady, false, 'agents 缺席必须显式暴露')
  dispose()
})

test('规则三：客户端 running 被拒但宿主 reconciler 照常纳入（两条通道互不混淆）', async () => {
  const records = [{ header: { id: 's-host-run' }, live: true }]
  const { ctx, webServer } = fakeCtx({ records, runningMap: { 's-host-run': true } })
  const dispose = apply(ctx, {})
  await tick()
  const state = () => call(webServer.routes.get(`exact:${STATE_PATH}`))
  assert.deepEqual((await state()).data.ids, ['s-host-run'], '宿主纳入成功')
  const bad = await call(webServer.routes.get(`exact:${TABS}admit`), 'POST', { id: 's-fake', source: 'running' })
  assert.equal(bad.status, 400)
  assert.deepEqual((await state()).data.ids, ['s-host-run'], '客户端伪造 running 不入集合')
  /* 人为关闭后（会话仍 running 的极端情形）下一拍会再纳入——这是规则三的字面要求；
     正常关闭流程先 cancel 停止再 close，停止后不再 running 即不会被重纳（单测见 running-tabs）。 */
  dispose()
})

test('规则三：sessions.get 缺席（服务未就绪）⇒ 不纳入、不崩（优雅降级）', async () => {
  const records = [{ header: { id: 's-x' }, live: true }]
  const { ctx, webServer } = fakeCtx({ records }) // 无 runningMap ⇒ sessions 只有 list
  const dispose = apply(ctx, {})
  await tick()
  const st = await call(webServer.routes.get(`exact:${STATE_PATH}`))
  assert.deepEqual(st.data.ids, [], '判不了 running 就不纳入（不是凡 live 就纳入）')
  dispose()
})

/* 2026-11-25 用户再授权（规则三扩展）：父有运行中子代理也按 running 纳入；state 附加 activity 投影。 */
test('规则三扩展：父空闲+运行中子代理 ⇒ 纳入父；state 投影附 activity（只读元数据）', async () => {
  const records = [
    { header: { id: 'p-idle' }, live: true },
    { header: { id: 'c-run', origin: 'subagent', parentSession: 'p-idle' }, live: true },
  ]
  const { ctx, webServer } = fakeCtx({ records, runningMap: { 'p-idle': false, 'c-run': true } })
  const dispose = apply(ctx, {})
  await tick()
  const st = await call(webServer.routes.get(`exact:${STATE_PATH}`))
  assert.deepEqual(st.data.ids, ['p-idle'], '父本身空闲但子代理在跑 ⇒ 纳入父')
  assert.deepEqual(st.data.activity, { 'p-idle': { running: false, subagents: ['c-run'] } }, 'activity 随投影下发')
  dispose()
})