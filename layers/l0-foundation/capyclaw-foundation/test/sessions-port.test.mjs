/**
 * os.sessions 状态端口（可选能力）契约测试。
 *
 * 覆盖：能力探测（至少能列会话才宣告）、dsh 适配器的归一化与降级语义、
 * Host 契约逐方法校验、内核门面的 E_CAP_MISSING 与正常委托。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createKernel, createMemoryHost, assertHostContract, ERROR_CODES } from '../runtime/index.mjs'
import { createDshHost } from '../lib/host/dsh.mjs'
import { detectDshCapabilities } from '../lib/host/caps.mjs'

/** 纯对象 ctx：getService 优先走 ctx.get，未提供返回 undefined。 */
const ctxWith = (services) => ({ get: (name) => services[name] })

test('能力探测：没有任何会话服务时不宣告 os.sessions', () => {
  assert.equal(Object.hasOwn(detectDshCapabilities(ctxWith({})), 'os.sessions'), false)
  assert.equal(Object.hasOwn(detectDshCapabilities(ctxWith({ sessionQuery: {} })), 'os.sessions'), false)
  assert.equal(Object.hasOwn(detectDshCapabilities(ctxWith({ sessions: {} })), 'os.sessions'), false)
})

test('能力探测：sessionQuery.listSessions 或 sessions.list 任一可用即宣告', () => {
  assert.equal(detectDshCapabilities(ctxWith({ sessionQuery: { listSessions() {} } }))['os.sessions'], '1.0.0')
  assert.equal(detectDshCapabilities(ctxWith({ sessions: { list() {} } }))['os.sessions'], '1.0.0')
})

test('listSessions：sessionQuery 优先，records 归一化（live 默认 true、无 id 跳过）', async () => {
  const host = createDshHost(ctxWith({
    sessionQuery: {
      async listSessions() {
        return [
          { header: { id: 's1', origin: 'user', cwd: 'C:/w', parentSession: null }, live: true },
          { header: { sessionId: 's2' } },
          { header: {} },
          { live: true },
        ]
      },
    },
    sessions: { list: () => { throw new Error('有 sessionQuery 时不应走 sessions.list') } },
  }))
  assert.deepEqual(await host.sessions().listSessions(), [
    { id: 's1', live: true, origin: 'user', cwd: 'C:/w', parentSession: null },
    { id: 's2', live: true, origin: undefined, cwd: undefined, parentSession: undefined },
  ])
})

test('listSessions：没有 sessionQuery 时回退 sessions.list，两者都缺才报错', async () => {
  const host = createDshHost(ctxWith({ sessions: { list: async () => [{ id: 's1', live: false }] } }))
  assert.deepEqual(await host.sessions().listSessions(), [
    { id: 's1', live: false, origin: undefined, cwd: undefined, parentSession: undefined },
  ])

  const empty = createDshHost(ctxWith({}))
  await assert.rejects(empty.sessions().listSessions(), (error) => {
    assert.equal(error.code, 'SESSION_SERVICE_UNAVAILABLE')
    return true
  })
})

test('sessionTitles：活会话读 sessionTitle，冷会话读 title 投影缓存，只查点名的 id', async () => {
  const cacheCalls = []
  const live = { id: 's-live' }
  const host = createDshHost(ctxWith({
    sessions: {
      get: (id) => (id === 's-live' ? live : undefined),
      list: () => { throw new Error('有 sessionQuery 时不应走 sessions.list') },
    },
    sessionTitle: { get: (session) => (session === live ? { title: 'Live Title' } : undefined) },
    sessionQuery: {
      async listSessions() {
        return [
          { header: { id: 's-live' }, live: true },
          { header: { id: 's-cold' }, live: false },
          { header: { id: 's-empty' }, live: false },
          { header: { id: 's-other' }, live: false },
        ]
      },
    },
    sessionProjections: {
      getProjectionsFromCache(header, keys, options) {
        cacheCalls.push({ id: header.id, keys: [...keys], options })
        if (header.id === 's-cold') return { values: { title: 'Cold Title' } }
        if (header.id === 's-empty') return { values: { title: null } }
        return { values: { title: 'Other Title' } }
      },
    },
  }))
  assert.deepEqual(await host.sessions().sessionTitles(['s-live', 's-cold', 's-empty', 's-missing']), {
    's-live': 'Live Title',
    's-cold': 'Cold Title',
  })
  assert.deepEqual(cacheCalls.map((call) => call.id), ['s-cold', 's-empty'], '只对活会话没命中的点名 id 查缓存')
  assert.deepEqual(cacheCalls[0].keys, ['title'])
  assert.equal(cacheCalls[0].options.acceptLowerFormatVersion, true)

  const noProjection = createDshHost(ctxWith({ sessionQuery: { listSessions: async () => [] } }))
  assert.deepEqual(await noProjection.sessions().sessionTitles(['x']), {}, '投影服务缺席 ⇒ 空对象，不抛错')
  assert.deepEqual(await noProjection.sessions().sessionTitles([]), {}, '空 id 列表不查任何服务')
})

test('listSessions/sessionTitles 共享短缓存：并发与同拍调用只扫一次宿主列表', async () => {
  let scans = 0
  const host = createDshHost(ctxWith({
    sessionQuery: {
      async listSessions() {
        scans += 1
        return [{ header: { id: 'a' }, live: false }, { header: { id: 'b' }, live: false }]
      },
    },
    sessionProjections: {
      getProjectionsFromCache(header) {
        return { values: { title: header.id === 'a' ? 'Alpha' : 'Beta' } }
      },
    },
  }))
  const service = host.sessions()
  const [one, two] = await Promise.all([service.listSessions(), service.listSessions()])
  assert.deepEqual(one.map((row) => row.id), ['a', 'b'])
  assert.deepEqual(two, one)
  assert.equal(scans, 1, '并发 listSessions 共用同一在途列表')
  const titles = await service.sessionTitles(['a', 'b'])
  assert.deepEqual(titles, { a: 'Alpha', b: 'Beta' }, '标题查询直接复用同拍列表，不再扫一遍')
  assert.equal(scans, 1)
})

test('agentStatus：agents.get(id).status 同步返回；缺服务或抛错时 undefined', () => {
  const host = createDshHost(ctxWith({ agents: { get: (id) => ({ id, status: id === 'run' ? 'running' : 'idle' }) } }))
  assert.equal(host.sessions().agentStatus('run'), 'running')
  assert.equal(host.sessions().agentStatus('idle'), 'idle')
  assert.equal(host.sessions().agentStatus(''), undefined)

  const noAgents = createDshHost(ctxWith({}))
  assert.equal(noAgents.sessions().agentStatus('run'), undefined)

  const broken = createDshHost(ctxWith({ agents: { get: () => { throw new Error('翻车') } } }))
  assert.equal(broken.sessions().agentStatus('run'), undefined)
})

test('listWorkspaces：workspaceRegistry.list 归一化；缺服务返回空数组', () => {
  const host = createDshHost(ctxWith({
    workspaceRegistry: {
      list: () => [
        { path: 'C:/w1', sessionIds: ['s1'] },
        { path: 'C:/w2' },
        { path: 42 },
      ],
    },
  }))
  assert.deepEqual(host.sessions().listWorkspaces(), [
    { path: 'C:/w1', sessionIds: ['s1'] },
    { path: 'C:/w2', sessionIds: [] },
    { path: '', sessionIds: [] },
  ])
  assert.deepEqual(createDshHost(ctxWith({})).sessions().listWorkspaces(), [])
})

test('attachSession：只按精确 path 补登记到已存在工作区，找不到/失败都返回 false', async () => {
  const attached = []
  const host = createDshHost(ctxWith({
    workspaceRegistry: {
      list: () => [{
        path: 'C:/w1',
        sessionIds: [],
        attachSession: async (id) => { attached.push(id) },
      }],
    },
  }))
  const sessions = host.sessions()
  assert.equal(await sessions.attachSession('C:/w1', 's9'), true)
  assert.deepEqual(attached, ['s9'])
  assert.equal(await sessions.attachSession('C:/nope', 's9'), false)
  assert.equal(await sessions.attachSession('', 's9'), false)
  assert.equal(await sessions.attachSession('C:/w1', ''), false)
  assert.equal(await createDshHost(ctxWith({})).sessions().attachSession('C:/w1', 's9'), false)
})

test('Host 契约：宣告 os.sessions 但适配器缺方法时逐方法报 E_KERNEL_MISSING', () => {
  const host = createDshHost(ctxWith({ sessionQuery: { listSessions() {} } }))
  assertHostContract(host)

  const sessions = host.sessions()
  const tampered = {
    ...host,
    sessions: () => ({ ...sessions, listWorkspaces: undefined }),
  }
  assert.throws(() => assertHostContract(tampered), (error) => {
    assert.equal(error.code, ERROR_CODES.E_KERNEL_MISSING)
    assert.match(error.message, /host\.sessions\(\)\.listWorkspaces/)
    return true
  })
})

test('内核门面：宿主未接入时会话端口报 E_CAP_MISSING', async () => {
  const kernel = createKernel(null, {}, { host: createMemoryHost() })
  try {
    assert.throws(() => kernel.os.sessions.listSessions(), (error) => {
      assert.equal(error.code, ERROR_CODES.E_CAP_MISSING)
      return true
    })
  } finally {
    await kernel.dispose()
    await kernel.os.net.dispose()
  }
})

test('内核门面：宿主接入后委托到 sessions 访问器（纯数据透传）', async () => {
  const host = createMemoryHost()
  const baseCapabilities = host.capabilities
  const sessions = {
    listSessions: async () => [{ id: 's1', live: true }],
    sessionTitles: async (ids) => Object.fromEntries(ids.map((id) => [id, 'Title ' + id])),
    agentStatus: (id) => (id === 's1' ? 'running' : undefined),
    listWorkspaces: () => [{ path: 'C:/w1', sessionIds: ['s1'] }],
    attachSession: async (path, id) => path === 'C:/w1' && id === 's1',
  }
  host.capabilities = () => ({ ...baseCapabilities(), 'os.sessions': '1.0.0' })
  host.sessions = () => sessions
  const kernel = createKernel(null, {}, { host })
  try {
    assert.equal(kernel.os.caps.has('os.sessions'), true)
    assert.deepEqual(await kernel.os.sessions.listSessions(), [{ id: 's1', live: true }])
    assert.deepEqual(await kernel.os.sessions.sessionTitles(['s1']), { s1: 'Title s1' })
    assert.equal(kernel.os.sessions.agentStatus('s1'), 'running')
    assert.deepEqual(kernel.os.sessions.listWorkspaces(), [{ path: 'C:/w1', sessionIds: ['s1'] }])
    assert.equal(await kernel.os.sessions.attachSession('C:/w1', 's1'), true)
  } finally {
    await kernel.dispose()
    await kernel.os.net.dispose()
  }
})
