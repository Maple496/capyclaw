import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  SessionStores,
  createSessionStoreFacade,
  normalizeSessionId,
  scopedWorkspaceClient,
  sessionsHomeFor,
  DEFAULT_SESSION,
} from '../src/server/store/sessions.mjs'
import {
  runWithSession,
  currentSession,
  createSessionDispatch,
  sessionFromExec,
  bindToolsToCallerSession,
} from '../src/server/session-context.mjs'

/* workspace 客户端的最小内存实现：签名与真机一致（workId, key, …）。 */
function memoryWorkspaceClient() {
  const files = new Map()
  const key = (workId, name) => `${workId}/${name}`
  return {
    files,
    put(workId, name, data) {
      files.set(key(workId, name), Buffer.isBuffer(data) ? data : Buffer.from(data))
      return { key: name, size: files.get(key(workId, name)).length }
    },
    putJson(workId, name, value) { return this.put(workId, name, Buffer.from(JSON.stringify(value))) },
    get(workId, name, fallback = undefined) {
      return files.has(key(workId, name)) ? files.get(key(workId, name)) : fallback
    },
    getJson(workId, name, fallback = undefined) {
      const raw = files.get(key(workId, name))
      if (raw === undefined) return fallback
      try { return JSON.parse(raw.toString('utf8')) } catch { return fallback }
    },
    append(workId, name, text) {
      const prev = files.get(key(workId, name))
      files.set(key(workId, name), Buffer.concat([prev || Buffer.alloc(0), Buffer.from(text)]))
    },
    list(workId) {
      const prefix = `${workId}/`
      return [...files.keys()]
        .filter((item) => item.startsWith(prefix))
        .map((item) => ({ key: item.slice(prefix.length) }))
    },
  }
}

/* workspace 后端的最小替身：只实现 DocumentSession 用到的那几个方法，
 * 签名与真的 WorkspaceBackend 一致（state/journal/checkpoints 都在 work 的键上）。 */
class MemoryWorkspaceBackend {
  constructor({ client, workId = 'main', journalPath = null } = {}) {
    this.client = client
    this.workId = workId
    this.journalPath = journalPath
  }

  readState() { return this.client.getJson(this.workId, 'state.json', null) }

  writeState(doc) {
    this.client.putJson(this.workId, 'state.json', doc)
    return { stateKey: 'state.json' }
  }

  appendJournal() {}

  journalTail() { return [] }

  writeCheckpoint(name, payload) {
    this.client.putJson(this.workId, `checkpoints/${name}.json`, payload)
    return { name }
  }

  listCheckpoints() { return [] }

  readCheckpoint(name) {
    const payload = this.client.getJson(this.workId, `checkpoints/${name}.json`, null)
    if (!payload || !payload.deck) throw new Error('checkpoint 内容损坏: ' + name)
    return payload
  }
}

const SID_A = 'session-6624299d-89cb-4d9e-9a7c-bd5622eafef6'
const SID_B = 'session-11112222-aaaa-bbbb-cccc-333344445555'

function withStores(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ppt-sessions-'))
  try {
    /* 测试必须显式给 sessionsHome：默认值会落到真的 ~/.dsh/ppt-sessions。 */
    const stores = new SessionStores({ hostDir: dir, sessionsHome: path.join(dir, 'sessions') })
    return fn(stores, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('每个会话一份 store：不同会话拿到不同实例、不同文件', () => {
  withStores((stores, dir) => {
    const a = stores.forSession(SID_A)
    const b = stores.forSession(SID_B)
    assert.notEqual(a, b)
    assert.notEqual(a.backend.file, b.backend.file)
    /* 形态和 DSH 会话一致：一个会话一个目录，目录名就是会话 id。 */
    assert.equal(a.backend.file, path.join(dir, 'sessions', SID_A, 'deck.json'))
    assert.equal(b.backend.file, path.join(dir, 'sessions', SID_B, 'deck.json'))
    /* 同一个会话必须复用同一实例，否则两个窗口各写各的。 */
    assert.equal(stores.forSession(SID_A), a)
    assert.deepEqual(stores.sessions().sort(), [SID_A, SID_B].sort())
  })
})

test('没有会话时落到 default 那份，且同样是一会话一目录', () => {
  withStores((stores, dir) => {
    const fallback = stores.forSession('')
    assert.equal(fallback.backend.file, path.join(dir, 'sessions', DEFAULT_SESSION, 'deck.json'))
    assert.equal(stores.current(), fallback)
  })
})

test('DSH 里会话目录落在 $DSH_HOME/ppt-sessions/<会话id>/', () => {
  /* 形态对齐 DSH 的 ~/.dsh/sessions/<workspace>/<会话id>/，但不写进 DSH 自己的目录。 */
  assert.equal(
    sessionsHomeFor({ hostDir: 'C:/tmp/ppt', embedded: true, env: { DSH_HOME: 'C:/Users/me/.dsh' } }),
    path.join('C:/Users/me/.dsh', 'ppt-sessions'),
  )
  assert.equal(sessionsHomeFor({ hostDir: 'C:/tmp/ppt', embedded: false, env: {} }), path.join('C:/tmp/ppt', 'sessions'))
  assert.equal(
    sessionsHomeFor({ hostDir: 'C:/tmp/ppt', embedded: true, env: { PPT_SESSIONS_HOME: 'C:/deck' } }),
    path.resolve('C:/deck'),
  )
})

test('非法会话 id 不能拼进路径', () => {
  assert.equal(normalizeSessionId('../etc/passwd'), '')
  assert.equal(normalizeSessionId('a/b'), '')
  assert.equal(normalizeSessionId(''), '')
  assert.equal(normalizeSessionId(SID_A), SID_A)
  withStores((stores) => {
    const evil = stores.forSession('../../escape')
    assert.equal(evil, stores.forSession(DEFAULT_SESSION))
  })
})

test('升级迁移：老 state.json 只复制给第一个出现的会话', () => {
  withStores((stores, dir) => {
    writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ seq: 7, title: '老的稿子' }), 'utf8')
    const a = stores.forSession(SID_A)
    assert.equal(a.get().title, '老的稿子')
    assert.equal(readFileSync(path.join(dir, 'sessions', '.seeded'), 'utf8'), SID_A)
    /* 第二个会话不继承：新会话应该是空的，不然会莫名其妙看到别人的稿子。 */
    const b = stores.forSession(SID_B)
    assert.equal(b.get().title, '')
  })
})

test('上一版按会话存的 state.json 会被搬进新版 deck.json', () => {
  withStores((stores, dir) => {
    const previous = path.join(dir, 'sessions', SID_A)
    mkdirSync(previous, { recursive: true })
    writeFileSync(path.join(previous, 'state.json'), JSON.stringify({ seq: 3, title: '上一版的稿子' }), 'utf8')
    const a = stores.forSession(SID_A)
    assert.equal(a.get().title, '上一版的稿子')
    assert.equal(a.backend.file, path.join(previous, 'deck.json'))
  })
})

test('workspace 后端（真机形态）：旧键迁移到本地会话目录，新写入不再进 work', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ppt-sessions-ws-'))
  try {
    const client = memoryWorkspaceClient()
    /* 上一版真机的布局：每个会话一个键前缀。 */
    client.putJson('main', `sessions/${SID_A}/state.json`, { seq: 9, title: 'A 在 work 里的旧稿' })
    client.putJson('main', `sessions/${SID_B}/state.json`, { seq: 4, title: 'B 在 work 里的旧稿' })
    const stores = new SessionStores({
      hostDir: dir,
      sessionsHome: path.join(dir, 'sessions'),
      backend: new MemoryWorkspaceBackend({ client, workId: 'main' }),
    })

    const a = stores.forSession(SID_A)
    const b = stores.forSession(SID_B)
    assert.equal(a.get().title, 'A 在 work 里的旧稿')
    assert.equal(b.get().title, 'B 在 work 里的旧稿')
    /* 迁移后数据在本地会话目录里，形态与 DSH 会话一致。 */
    assert.equal(a.backend.file, path.join(dir, 'sessions', SID_A, 'deck.json'))

    a.get().title = 'A 改过'
    a._save()
    b.get().title = 'B 改过'
    b._save()
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'sessions', SID_A, 'deck.json'), 'utf8')).title, 'A 改过')
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'sessions', SID_B, 'deck.json'), 'utf8')).title, 'B 改过')
    /* 旧键保持原样（回滚用），不再被写。 */
    assert.equal(client.getJson('main', `sessions/${SID_A}/state.json`).title, 'A 在 work 里的旧稿')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('scopedWorkspaceClient 只前缀键，list 只回自己的检查点', () => {
  const client = memoryWorkspaceClient()
  const scoped = scopedWorkspaceClient(client, 'sessions/A/')
  scoped.putJson('main', 'state.json', { title: 'A' })
  assert.ok(client.files.has('main/sessions/A/state.json'))
  client.putJson('main', 'sessions/B/checkpoints/p1.json', { name: 'p1' })
  client.putJson('main', 'sessions/A/checkpoints/p1.json', { name: 'p1' })
  const listed = scoped.list('main').map((item) => item.key).sort()
  assert.deepEqual(listed, ['checkpoints/p1.json', 'state.json'])
})

test('门面在请求上下文里解析到该会话的 store', () => {
  withStores((stores) => {
    const facade = createSessionStoreFacade(stores)
    runWithSession(SID_A, () => {
      assert.equal(currentSession(), SID_A)
      assert.equal(facade.__stores.current(), stores.forSession(SID_A))
    })
    runWithSession(SID_B, () => {
      assert.equal(facade.__stores.current(), stores.forSession(SID_B))
    })
    /* 工具调用没有会话身份：回落到最近聚焦的窗口。 */
    stores.setActive(SID_B)
    assert.equal(currentSession(), '')
    assert.equal(facade.__stores.current(), stores.forSession(SID_B))
  })
})

test('门面的方法绑定在当前会话的 store 上', () => {
  withStores((stores) => {
    const facade = createSessionStoreFacade(stores)
    runWithSession(SID_A, () => {
      stores.forSession(SID_A).doc.title = 'A 的稿子'
    })
    assert.equal(runWithSession(SID_A, () => facade.get().title), 'A 的稿子')
    assert.notEqual(runWithSession(SID_B, () => facade.get().title), 'A 的稿子')
    /* 别让门面变成 thenable。 */
    assert.equal(typeof facade.then, 'undefined')
  })
})

test('派发一条：按请求会话跑内层，并保持「第一个接手的算数」', async () => {
  const seen = []
  const handlers = [
    async () => { seen.push(currentSession()); return false },
    async () => { seen.push(currentSession()); return true },
    async () => { seen.push('should-not-run'); return true },
  ]
  const stores = { setActive() { throw new Error('打开编辑器页才该记录归属') } }
  const dispatch = createSessionDispatch(handlers, stores)
  const handled = await dispatch({ sessionId: SID_A }, {}, { pathname: '/api/desktop/works/ppt-bridge/claim' })
  assert.equal(handled, true)
  assert.deepEqual(seen, [SID_A, SID_A])
})

test('打开编辑器页面才记「当前会话」，轮询不抢', async () => {
  const active = []
  const stores = { setActive(value) { active.push(value) } }
  const dispatch = createSessionDispatch([async () => true], stores)
  await dispatch({ sessionId: SID_A }, {}, { pathname: '/' })
  await dispatch({ sessionId: SID_B }, {}, { pathname: '/index.html' })
  await dispatch({ sessionId: SID_B }, {}, { pathname: '/api/desktop/works/ppt-bridge/watch' })
  assert.deepEqual(active, [SID_A, SID_B])
})

test('工具调用认「调用者会话」：exec 里带的 id 优先于最近聚焦的窗口', () => {
  assert.equal(sessionFromExec({ agent: { session: { id: '  ' + SID_A + ' ' } } }), SID_A)
  assert.equal(sessionFromExec({ agent: {} }), '')
  assert.equal(sessionFromExec(undefined), '')
  assert.equal(sessionFromExec({ agent: { session: { id: 42 } } }), '')

  const registry = {
    TOOL_IMPL: {
      ppt_probe: () => currentSession(),
    },
  }
  bindToolsToCallerSession(registry)
  /* 会话 A 的 agent 调用 → A 的 store；会话 B 调用 → B 的。 */
  assert.equal(registry.TOOL_IMPL.ppt_probe({}, { agent: { session: { id: SID_A } } }), SID_A)
  assert.equal(registry.TOOL_IMPL.ppt_probe({}, { agent: { session: { id: SID_B } } }), SID_B)
  /* 拿不到执行上下文（MCP 传输形态）→ 空串，交给门面回落到最近聚焦的窗口。 */
  assert.equal(registry.TOOL_IMPL.ppt_probe({}), '')
  /* 重复包装不应该叠加两层（否则内层 exec 被吞）。 */
  bindToolsToCallerSession(registry)
  assert.equal(registry.TOOL_IMPL.ppt_probe({}, { agent: { session: { id: SID_B } } }), SID_B)
})

test('工具改哪份 deck：会话 A 的工具写不到会话 B', () => {
  withStores((stores) => {
    const facade = createSessionStoreFacade(stores)
    const registry = { TOOL_IMPL: { ppt_write: () => { facade.get().title = '写入者会话的稿子'; return currentSession() } } }
    bindToolsToCallerSession(registry)

    registry.TOOL_IMPL.ppt_write({}, { agent: { session: { id: SID_A } } })
    /* 之后焦点切到 B 的窗口，A 的稿子不能被影响。 */
    stores.setActive(SID_B)
    assert.equal(spyTitle(stores, SID_A), '写入者会话的稿子')
    assert.notEqual(spyTitle(stores, SID_B), '写入者会话的稿子')
  })
})

function spyTitle(stores, sid) {
  return stores.forSession(sid).get().title
}

test('迁移过来的全局稿子归了哪个会话、当前请求解析到哪个键', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ppt-seed-'))
  try {
    writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ title: '拆库前的稿子' }), 'utf8')
    const home = path.join(dir, 'sessions')
    const stores = new SessionStores({ hostDir: dir, sessionsHome: home })
    assert.equal(stores.legacySeedOwner(), '', '还没迁过时是空串')
    assert.equal(stores.currentKey(), DEFAULT_SESSION)

    stores.setActive(SID_A)
    assert.equal(stores.currentKey(), SID_A)
    /* 第一个会话接走全局稿子，标记里记的就是它。 */
    assert.equal(stores.forSession(SID_A).get().title, '拆库前的稿子')
    assert.equal(stores.legacySeedOwner(), SID_A)
    assert.equal(stores.forSession(SID_B).get().title, '', '第二个会话不抄别人的稿子')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* work-store 底座的最小替身：模拟宿主重载（disable→enable）——旧实例的 statements
 * 被 finalize（再用就抛 'statement has been finalized'），新实例是全新对象，但读同一份
 * 持久数据（works.db 跨 reload 不丢）。backend.owner 用来断言 store 绑到了哪个底座实例。 */
function mockWorkStore(shared) {
  const ws = {
    api: { name: 'workStore', version: '1.0.0' },
    closed: false,
    backendFor({ sessionId }) {
      const key = `ppt:deck:${sessionId}`
      return {
        owner: ws,
        readState() {
          if (ws.closed) throw new Error('statement has been finalized')
          return shared.has(key) ? shared.get(key) : null
        },
        writeState(doc) {
          if (ws.closed) throw new Error('statement has been finalized')
          shared.set(key, doc)
          return { stateKey: key }
        },
        appendJournal() {},
        journalTail() { return [] },
        writeCheckpoint() { return {} },
        listCheckpoints() { return [] },
        readCheckpoint() { throw new Error('no checkpoint') },
      }
    },
  }
  return ws
}

test('work-store 重载后自动重建会话 store（不再撞 finalized statements）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ppt-ws-reload-'))
  try {
    const shared = new Map()           // 模拟跨 reload 持久的 works.db
    let current = mockWorkStore(shared)
    const stores = new SessionStores({
      hostDir: dir,
      sessionsHome: path.join(dir, 'sessions'),
      getWorkStore: () => current,
    })

    const before = stores.forSession(SID_A)
    assert.equal(before.backend.owner, current)
    /* 底座没变时同一会话复用同一实例（不能每次请求都重建）。 */
    assert.equal(stores.forSession(SID_A), before)
    before.get().title = '重载前的稿子'
    before._save()

    /* 宿主 disable→enable：旧实例 close（statements finalized），provide 一个全新实例。 */
    current.closed = true
    const reloaded = mockWorkStore(shared)
    current = reloaded

    const after = stores.forSession(SID_A)
    assert.notEqual(after, before, '重载后必须重建 store，不能复用绑死句柄的旧实例')
    assert.equal(after.backend.owner, reloaded, '新 store 要绑到新底座')
    /* 数据跨 reload 持久：新 store 读得到重载前写的内容，且不抛 finalized。 */
    assert.equal(after.get().title, '重载前的稿子')
    after.get().title = '重载后继续写'
    after._save()
    assert.equal(stores.forSession(SID_A).get().title, '重载后继续写')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('work-store 重载窗口（暂取不到底座）不抖动：保留旧缓存，恢复后再重建', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ppt-ws-window-'))
  try {
    const shared = new Map()
    let current = mockWorkStore(shared)
    const stores = new SessionStores({
      hostDir: dir,
      sessionsHome: path.join(dir, 'sessions'),
      getWorkStore: () => current,
    })
    const before = stores.forSession(SID_A)
    before.get().title = '窗口前'
    before._save()

    /* 重载窗口：底座暂时取不到（null）。不应清空缓存把 store 降级成文件后端。 */
    current = null
    assert.equal(stores.forSession(SID_A), before, '窗口期保留旧 store，避免抖动/数据分裂')

    /* 新底座就绪：重建并读到持久数据。 */
    const reloaded = mockWorkStore(shared)
    current = reloaded
    const after = stores.forSession(SID_A)
    assert.notEqual(after, before)
    assert.equal(after.backend.owner, reloaded)
    assert.equal(after.get().title, '窗口前')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
