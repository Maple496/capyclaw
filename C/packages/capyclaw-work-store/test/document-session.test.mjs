/**
 * 集成测试：真 DocumentSession（@capyclaw/document-workbench）直接坐在
 * work-store 的 SqliteStateBackend 上，证明「换后端上层零改」。
 *
 * 刻意用包名 import（devDependency），不引入运行时耦合：底座 src 不 import
 * document-workbench，只有这条测试把两者接起来验证接口兼容。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DocumentSession } from '@capyclaw/document-workbench/session'
import { createWorkStore } from '../src/index.mjs'

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-store-integ-'))
  const store = createWorkStore({ dir })
  return { store, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

const summary = (doc) => ({ title: doc.title || '', slides: (doc.deck?.slides || []).length })

function newSession(store, sessionId = 'integ') {
  const backend = store.backendFor({ suite: 'ppt', kind: 'deck', sessionId, initialDoc: {} })
  const session = new DocumentSession({
    backend,
    documentKey: 'deck',
    initialDoc: { deck: { title: '', slides: [] } },
    summary,
  })
  return { session, backend }
}

test('DocumentSession push/runBatch/ack/state/checkpoint 全链路落 SQLite', async () => {
  const { store, cleanup } = tmpStore()
  const { session, backend } = newSession(store)

  // 服务端权威批次：push → 逐条 apply → applyServer
  await session.runBatch({
    cmds: [{ op: 'add', slide: { id: 's1' } }, { op: 'add', slide: { id: 's2' } }],
    title: '海洋',
    apply: async (cmd) => { session.get().deck.slides.push(cmd.slide) },
  })
  assert.equal(session.get().seq, 1)
  assert.equal(session.get().applied_seq, 1)
  assert.equal(session.getDocument().slides.length, 2)
  assert.equal(session.get().title, '海洋')

  // 人手镜像推送（state）
  session.state({ title: '海洋·改', slides: [{ id: 's1' }, { id: 's2' }, { id: 's3' }] }, 2)
  assert.equal(session.getDocument().slides.length, 3)

  // checkpoint
  const view = session.checkpoint('safe', { note: '里程碑' })
  assert.equal(view.name, 'safe')
  assert.equal(view.slides, 3)

  // journal 落库
  const tail = backend.journalTail(20)
  const types = tail.map((e) => e.type)
  assert.ok(types.includes('push'))
  assert.ok(types.includes('applied'))
  assert.ok(types.includes('checkpoint'))

  // 目录里能看到这件作品；目录 title 取会话级 doc.title（push 的 title），
  // 稿件内部标题在 deck.title 下（state 只改 documentKey，不动会话 title）。
  const work = store.getWork(backend.workId)
  assert.equal(work.suite, 'ppt')
  assert.equal(work.kind, 'deck')
  assert.equal(work.title, '海洋')
  assert.equal(store.getDocument(backend.workId, 'deck').title, '海洋·改')
  cleanup()
})

test('重开一个 DocumentSession：状态从 SQLite 完整恢复（重启不丢）', async () => {
  const { store, cleanup } = tmpStore()
  const first = newSession(store)
  await first.session.runBatch({
    cmds: [{ op: 'add', slide: { id: 'a' } }],
    title: '持久化',
    apply: async (cmd) => { first.session.get().deck.slides.push(cmd.slide) },
  })
  first.session.state({ title: '持久化', slides: [{ id: 'a' }, { id: 'b' }] }, 5)

  // 模拟进程重启：同一作品库，全新 DocumentSession + 全新 backend
  const second = newSession(store)
  assert.equal(second.session.get().seq, 1, '命令批次 seq 不变')
  assert.equal(second.session.get().state_seq, 5, '人手镜像 state_seq 恢复')
  assert.equal(second.session.get().title, '持久化')
  assert.equal(second.session.getDocument().slides.length, 2)
  assert.equal(second.backend.workId, first.backend.workId, '自然键幂等映射同一作品')
  cleanup()
})

test('state 损坏时从最新 checkpoint 恢复，而不是静默清空', async () => {
  const { store, cleanup } = tmpStore()
  const { session, backend } = newSession(store)
  await session.runBatch({
    cmds: [{ op: 'add', slide: { id: 'x' } }, { op: 'add', slide: { id: 'y' } }],
    title: '珍贵稿件',
    apply: async (cmd) => { session.get().deck.slides.push(cmd.slide) },
  })
  session.checkpoint('safe')

  // 人为把当前状态写坏（合法 JSON 但不是对象 ⇒ STATE_CORRUPT）
  store.writeState(backend.workId, 'corrupted-not-an-object')

  const recovered = newSession(store)
  assert.equal(recovered.session.getDocument().slides.length, 2, '从 checkpoint 恢复了两页')
  assert.equal(recovered.session.get().title, '珍贵稿件')
  cleanup()
})

test('版本快照 + 回滚与 DocumentSession 状态协同', async () => {
  const { store, cleanup } = tmpStore()
  const { session, backend } = newSession(store)
  await session.runBatch({
    cmds: [{ op: 'add', slide: { id: 'v1' } }],
    title: 'V1',
    apply: async (cmd) => { session.get().deck.slides.push(cmd.slide) },
  })
  store.saveVersion(backend.workId, session.get(), { note: 'v1' })
  session.state({ title: 'V2', slides: [{ id: 'v1' }, { id: 'v2' }] }, 2)
  store.saveVersion(backend.workId, session.get(), { note: 'v2' })

  store.rollback(backend.workId, 1)
  const reopened = newSession(store)
  assert.equal(reopened.session.getDocument().slides.length, 1, '回滚后重开只有一页')
  assert.equal(reopened.session.get().title, 'V1')
  assert.equal(store.listVersions(backend.workId).length, 2, '回滚不生成新版本')
  cleanup()
})
