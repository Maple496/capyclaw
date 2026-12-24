/* capyclaw-workbench 宿主装配测试（B2 迁移后 / 标准接口版，2026-12-03）。
 *
 * 装配形态：plugin.mjs = createPlugin([own-server@1 前缀 /capyclaw/session-tabs])；
 * 路由分派与标签真源在 lib/host.mjs 的 createWorkbenchHost。
 * 状态来源是 os.sessions 状态端口（listSessions / agentStatus / listWorkspaces / attachSession），
 * 测试用假的 os.sessions 注入，不碰真实 <DSH_HOME>/capyclaw/session-state.json。
 *
 * 覆盖：spec 声明（无 raw）、state 只读投影、admit/close/move 写入面与白名单、
 * 真源持久化、释放、无会话服务降级、工作区补登记、规则三（running 纳入 / 自检 / 扩展上卷）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spec } from '../plugin.mjs'
import { createWorkbenchHost, BASE } from '../lib/host.mjs'

const TABS = BASE + '/'
const STATE_PATH = TABS + 'state'

/* 内存状态：真源仍是宿主会话状态文件，这里只是测试缝。 */
const memState = () => {
  const meta = new Map()
  return {
    meta,
    getMeta: (k, d) => (meta.has(k) ? meta.get(k) : d),
    setMeta: (k, v) => { meta.set(k, v) },
  }
}

/* 假 os.sessions 状态端口：与 foundation dsh 适配器的归一化形状一致——
 * listSessions() ⇒ [{id, live, origin, cwd, parentSession}]（纯数据）；
 * agentStatus(id) ⇒ 'idle'|'running'|undefined；listWorkspaces()/attachSession()。 */
function fakeSessions({ records = [], withQuery = true, runningMap = null, workspaces = null } = {}) {
  const sessions = {}
  if (withQuery) sessions.listSessions = async () => records
  if (runningMap) sessions.agentStatus = (id) => (id in runningMap ? (runningMap[id] ? 'running' : 'idle') : undefined)
  if (workspaces) {
    sessions.listWorkspaces = () => workspaces.map((ws) => ({ path: ws.path, sessionIds: [...ws.sessionIds] }))
    sessions.attachSession = async (workspacePath, id) => {
      const ws = workspaces.find((item) => item.path === workspacePath)
      if (!ws) return false
      if (!ws.sessionIds.includes(id)) ws.sessionIds.push(id)
      return true
    }
  }
  return sessions
}

const hostWith = (sessions, config = {}) => createWorkbenchHost({
  config: { state: memState(), ...config },
  log: { info() {}, warn() {}, error() {} },
  sessions,
})

/* 调用 host.handle：模拟 webServer 前缀路由（req.url 带完整路径），收集 writeHead/end。 */
async function call(host, path, method = 'GET', payload) {
  await new Promise((r) => setTimeout(r, 0))
  let status = null
  let headers = null
  let body = ''
  const req = new EventEmitter()
  req.url = path
  req.method = method
  req.setEncoding = () => {}
  req.destroy = () => {}
  const done = host.handle(req, {
    writeHead(s, h) { status = s; headers = h },
    end(b) { body = b },
  })
  if (method === 'POST') {
    req.emit('data', JSON.stringify(payload ?? {}))
    req.emit('end')
  }
  if (done && typeof done.then === 'function') await done
  return { status, headers, data: JSON.parse(body || '{}') }
}

/* fake 工作区（供补登记测试）：path + 成员表 + attachSession。 */
function fakeWs(path, sessionIds = []) {
  const ws = {
    path,
    sessionIds: [...sessionIds],
    async attachSession(id) { if (!ws.sessionIds.includes(id)) ws.sessionIds.push(id) },
  }
  return ws
}

const tick = () => new Promise((r) => setTimeout(r, 20))

test('spec：标准接口声明（own-server@1 + os.sessions/os.web），不再有 raw@1', () => {
  assert.deepEqual(spec.implements.map((impl) => impl.kind), ['own-server@1'])
  assert.deepEqual(spec.requires.map((cap) => cap.raw).sort(), ['os.sessions@^1.0.0', 'os.web@^1.0.0'])
  assert.ok(!spec.implements.some((impl) => impl.kind === 'raw@1'), 'raw 逃生舱已迁出')
  assert.equal(spec.name, 'capyclaw-workbench')
})

test('state：GET 200 只读投影，非 GET 405，带 no-store', async () => {
  const host = hostWith(fakeSessions())
  const get = await call(host, STATE_PATH)
  assert.equal(get.status, 200)
  assert.deepEqual(get.data.ids, [], '初始无标签：不自动纳入任何会话')
  assert.deepEqual(get.data.titles, {}, '无标题服务时 titles 为空对象，形状稳定')
  assert.equal(get.headers['cache-control'], 'no-store')
  assert.equal((await call(host, STATE_PATH, 'DELETE')).status, 405)
  assert.equal((await call(host, TABS + 'nope')).status, 404, '未知路径 404')
  host.dispose()
})

test('state titles：只读标题投影随首屏返回；重启（同状态文件）第一次请求就带回真实标题', async () => {
  const state = memState()
  const calls = []
  const sessions = fakeSessions({ records: [{ id: 's1', live: false }, { id: 's2', live: false }] })
  sessions.sessionTitles = async (ids) => {
    calls.push(ids.slice())
    const all = { s1: 'Alpha', s2: 'Beta' }
    return Object.fromEntries(ids.filter((id) => all[id]).map((id) => [id, all[id]]))
  }
  const first = hostWith(sessions, { state })
  await call(first, TABS + 'admit', 'POST', { id: 's1', source: 'user-open' })
  await call(first, TABS + 'admit', 'POST', { id: 's2', source: 'user-open' })
  const st = await call(first, STATE_PATH)
  assert.deepEqual(st.data.ids, ['s1', 's2'])
  assert.deepEqual(st.data.titles, { s1: 'Alpha', s2: 'Beta' }, 'titles 是当前标签 id→title 的只读投影')
  assert.deepEqual(calls, [['s1', 's2']], '只查询当前标签 id')
  assert.deepEqual((await call(first, STATE_PATH)).data.titles, { s1: 'Alpha', s2: 'Beta' })
  first.dispose()

  /* 宿主重启：标签从真源恢复，标题由轻量标题读口在首次 /state 时重新取回，不需要 DSH 客户端先拉全量列表。 */
  const restartedSessions = fakeSessions({ records: [] })
  restartedSessions.sessionTitles = async () => ({ s1: 'Alpha', s2: 'Beta Renamed' })
  const second = hostWith(restartedSessions, { state })
  const re = await call(second, STATE_PATH)
  assert.deepEqual(re.data.ids, ['s1', 's2'], '标签仍来自唯一真源')
  assert.deepEqual(re.data.titles, { s1: 'Alpha', s2: 'Beta Renamed' }, '重启后首次 /state 即带真实标题')
  second.dispose()
})

test('state titles：标题解析抛错不影响标签投影（200 且 titles 为空）', async () => {
  const sessions = fakeSessions({ records: [] })
  sessions.sessionTitles = async () => { throw new Error('title cache down') }
  const host = hostWith(sessions)
  await call(host, TABS + 'admit', 'POST', { id: 's1', source: 'user-open' })
  const st = await call(host, STATE_PATH)
  assert.equal(st.status, 200)
  assert.deepEqual(st.data.ids, ['s1'])
  assert.deepEqual(st.data.titles, {})
  host.dispose()
})

test('admit/close/move：唯一写入面，白名单由真源校验', async () => {
  const host = hostWith(fakeSessions())
  const state = () => call(host, STATE_PATH)
  const post = (action, body) => call(host, TABS + action, 'POST', body)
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
  assert.equal((await call(host, TABS + 'admit')).status, 405, '写入面只收 POST')
  host.dispose()
})

test('真源持久化：重启后从同一状态文件还原标签', async () => {
  const state = memState()
  const first = hostWith(fakeSessions(), { state })
  await call(first, TABS + 'admit', 'POST', { id: 'keep', source: 'user-create' })
  first.dispose()
  const second = hostWith(fakeSessions(), { state })
  assert.deepEqual((await call(second, STATE_PATH)).data.ids, ['keep'], '重启后标签仍在（真源持久化在宿主）')
  second.dispose()
})

test('释放：dispose 幂等，停止 reconciler', async () => {
  const host = hostWith(fakeSessions())
  const state = () => call(host, STATE_PATH)
  host.dispose()
  host.dispose() // 重复释放安全
  /* dispose 后再发请求仍是正确响应（handler 不依赖宿主生命周期），但不会崩。 */
  assert.equal((await state()).status, 200)
})

test('无 sessionQuery：仍正常挂载（优雅降级）', async () => {
  const host = hostWith(fakeSessions({ withQuery: false }))
  await tick()
  const st = await call(host, STATE_PATH)
  assert.equal(st.status, 200, '判不了会话也不影响标签投影')
  assert.equal(st.data.running.ready, false, '列表不可用 ⇒ ready=false（可见的降级）')
  host.dispose()
})

/* 工作区登记：周期补登记运行中、未认领、cwd 匹配的会话；只登记成员，不加顶栏标签。 */
test('工作区补登记：运行中未认领会话进 cwd 匹配的工作区', async () => {
  const ws = fakeWs('C:/work/dev')
  const sessions = fakeSessions({
    records: [
      { id: 's-remote', cwd: 'C:/work/dev', live: true },
      { id: 's-cold', cwd: 'C:/work/dev', live: false },
      { id: 's-sub', cwd: 'C:/work/dev', live: true, origin: 'subagent' },
    ],
    workspaces: [ws],
  })
  const host = hostWith(sessions)
  await tick()
  assert.deepEqual(ws.sessionIds, ['s-remote'], '只补登记运行中非子代理的未认领会话')
  const st = await call(host, STATE_PATH)
  assert.deepEqual(st.data.ids, [], '补登记绝不加顶栏标签（规则一）')
  host.dispose()
})

test('工作区补登记：已被认领的会话不搬动；无匹配工作区不新建', async () => {
  const ws = fakeWs('C:/work/dev', ['s-placed'])
  const sessions = fakeSessions({
    records: [
      { id: 's-placed', cwd: 'C:/work/dev', live: true },
      { id: 's-nomatch', cwd: 'C:/nowhere', live: true },
    ],
    workspaces: [ws],
  })
  const host = hostWith(sessions)
  await tick()
  assert.deepEqual(ws.sessionIds, ['s-placed'], '已认领不动；无匹配不新建')
  host.dispose()
})

test('无 workspaceRegistry：不启动补登记，仍正常挂载（优雅降级）', async () => {
  const host = hostWith(fakeSessions())
  await tick()
  const st = await call(host, STATE_PATH)
  assert.deepEqual(st.data.ids, [], '无工作区服务也不影响标签真源')
  host.dispose()
})

/* 规则三：真实 running + live + 非子代理 ⇒ 宿主 reconciler 纳入顶栏。 */
test('规则三：running+live+非子代理 ⇒ 自动纳入；冷/子代理/空闲排除', async () => {
  const host = hostWith(fakeSessions({
    records: [
      { id: 's-run', live: true },
      { id: 's-run2', live: true },
      { id: 's-idle', live: true },
      { id: 's-cold', live: false },
      { id: 's-sub', origin: 'subagent', live: true },
    ],
    runningMap: { 's-run': true, 's-run2': true, 's-idle': false, 's-cold': true, 's-sub': true },
  }))
  await tick()
  const st = await call(host, STATE_PATH)
  assert.deepEqual(st.data.ids, ['s-run', 's-run2'], '只纳真实 running 的 live 非子代理会话')
  assert.equal(st.data.running.ready, true)
  assert.equal(st.data.running.agentsReady, true, 'agentStatus 已就位')
  assert.equal(st.data.running.scanned, 5)
  assert.equal(st.data.running.active, 2)
  assert.deepEqual(Object.keys(st.data.activity).sort(), ['s-run', 's-run2'])
  host.dispose()
})

test('规则三自检：agentStatus 缺席 ⇒ state.running.agentsReady=false（失效看得见）', async () => {
  const host = hostWith(fakeSessions({ records: [{ id: 's-run', live: true }] }))
  await tick()
  const st = await call(host, STATE_PATH)
  assert.deepEqual(st.data.ids, [], '判活不可能成立 ⇒ 不纳入')
  assert.equal(st.data.running.ready, true, '列表可用')
  assert.equal(st.data.running.agentsReady, false, 'agents 缺席必须显式暴露')
  host.dispose()
})

test('规则三：客户端 running 被拒但宿主 reconciler 照常纳入（两条通道互不混淆）', async () => {
  const host = hostWith(fakeSessions({
    records: [{ id: 's-host-run', live: true }],
    runningMap: { 's-host-run': true },
  }))
  await tick()
  const state = () => call(host, STATE_PATH)
  assert.deepEqual((await state()).data.ids, ['s-host-run'], '宿主纳入成功')
  const bad = await call(host, TABS + 'admit', 'POST', { id: 's-fake', source: 'running' })
  assert.equal(bad.status, 400)
  assert.deepEqual((await state()).data.ids, ['s-host-run'], '客户端伪造 running 不入集合')
  host.dispose()
})

test('规则三扩展：父空闲+运行中子代理 ⇒ 纳入父；state 投影附 activity', async () => {
  const host = hostWith(fakeSessions({
    records: [
      { id: 'p-idle', live: true },
      { id: 'c-run', origin: 'subagent', parentSession: 'p-idle', live: true },
    ],
    runningMap: { 'p-idle': false, 'c-run': true },
  }))
  await tick()
  const st = await call(host, STATE_PATH)
  assert.deepEqual(st.data.ids, ['p-idle'], '父本身空闲但子代理在跑 ⇒ 纳入父')
  assert.deepEqual(st.data.activity, { 'p-idle': { running: false, subagents: ['c-run'] } }, 'activity 随投影下发')
  host.dispose()
})
