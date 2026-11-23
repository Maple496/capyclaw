import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { createWorkStore } from '../src/index.mjs'
import { extractDataUris, resolveRefs, collectRefs } from '../src/refs.mjs'

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-store-'))
  const store = createWorkStore({ dir })
  return { store, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
}

test('ensureWork 幂等：自然键 suite:kind:session 映射同一作品', () => {
  const { store, cleanup } = tmpStore()
  const a = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 's1', title: '第一份' })
  const b = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 's1' })
  assert.equal(a.id, b.id)
  assert.equal(a.id, 'ppt:deck:s1')
  assert.equal(a.title, '第一份')
  const c = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 's2' })
  assert.notEqual(a.id, c.id)
  cleanup()
})

test('writeState/readState 往返 + 目录 title/updated_at 刷新', () => {
  const { store, cleanup } = tmpStore()
  const w = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 's1' })
  store.writeState(w.id, { seq: 3, title: '你好世界', deck: { slides: [1, 2] } })
  const state = store.readState(w.id)
  assert.equal(state.seq, 3)
  assert.deepEqual(state.deck.slides, [1, 2])
  assert.equal(store.getWork(w.id).title, '你好世界')
  assert.equal(store.getDocument(w.id, 'deck').slides.length, 2)
  cleanup()
})

test('backendFor 返回 FileStateBackend 同接口，DocumentSession 可直接用', () => {
  const { store, cleanup } = tmpStore()
  const backend = store.backendFor({ suite: 'ppt', kind: 'deck', sessionId: 's1', initialDoc: { seq: 0 } })
  assert.equal(typeof backend.readState, 'function')
  assert.equal(typeof backend.writeState, 'function')
  assert.equal(typeof backend.appendJournal, 'function')
  assert.equal(typeof backend.journalTail, 'function')
  assert.equal(typeof backend.writeCheckpoint, 'function')
  assert.equal(typeof backend.listCheckpoints, 'function')
  assert.equal(typeof backend.readCheckpoint, 'function')
  assert.equal(backend.readState(), null)
  backend.writeState({ seq: 1, title: 'T', deck: { slides: [] } })
  assert.equal(backend.readState().seq, 1)
  backend.appendJournal({ type: 'push', seq: 1, cmdCount: 2 })
  backend.appendJournal({ type: 'ack', seq: 1 })
  const tail = backend.journalTail(8)
  assert.equal(tail.length, 2)
  assert.equal(tail[0].type, 'push')
  assert.equal(tail[1].type, 'ack')
  assert.ok(tail[0].ts > 0)
  backend.writeCheckpoint('cp1', { seq: 1, title: 'T', deck: { slides: [1] } })
  const cps = backend.listCheckpoints()
  assert.equal(cps.length, 1)
  assert.equal(cps[0].name, 'cp1')
  /* V2-5：内核默认通用信封，不解析 payload 业务形状（即使带 deck.slides）。 */
  assert.equal(cps[0].slides, undefined)
  assert.equal(cps[0].seq, undefined)
  assert.ok(typeof cps[0].ts === 'number' && cps[0].size > 0)
  assert.deepEqual(cps[0].meta, {})
  /* 套件投影显式传入：PPT 形状由适配层声明恢复（旧 checkpoint 兼容读）。 */
  const pptBackend = store.backendFor({
    suite: 'ppt', kind: 'deck', sessionId: 's1',
    project: (p) => ({
      seq: p.seq | 0,
      title: p.title || (p.deck && p.deck.title) || '',
      slides: p.deck && Array.isArray(p.deck.slides) ? p.deck.slides.length : 0,
    }),
  })
  const projected = pptBackend.listCheckpoints()
  assert.equal(projected[0].slides, 1)
  assert.equal(projected[0].seq, 1)
  assert.equal(projected[0].title, 'T')
  assert.equal(backend.readCheckpoint('cp1').seq, 1)
  assert.throws(() => backend.writeCheckpoint('bad name!', {}))
  cleanup()
})

test('版本快照不可变 + 回滚挪指针并恢复状态', () => {
  const { store, cleanup } = tmpStore()
  const w = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 's1' })
  store.writeState(w.id, { seq: 1, deck: { v: 1 } })
  const v1 = store.saveVersion(w.id, { seq: 1, deck: { v: 1 } }, { note: '初版' })
  store.writeState(w.id, { seq: 2, deck: { v: 2 } })
  const v2 = store.saveVersion(w.id, { seq: 2, deck: { v: 2 } }, { note: '二版' })
  assert.equal(v1.version, 1)
  assert.equal(v2.version, 2)
  assert.equal(store.getWork(w.id).currentVersion, 2)
  assert.equal(store.listVersions(w.id).length, 2)
  assert.ok(v1.sha256)
  store.rollback(w.id, 1)
  assert.equal(store.getWork(w.id).currentVersion, 1)
  assert.equal(store.readState(w.id).deck.v, 1)
  assert.equal(store.listVersions(w.id).length, 2, '回滚不生成新版本')
  cleanup()
})

test('listWorks 分类筛选 + 全文 + 排序 + 分页 + total', () => {
  const { store, cleanup } = tmpStore()
  store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 's1', title: '蓝色海洋', tags: ['ppt', 'demo'] })
  store.ensureWork({ suite: 'ppt', kind: 'manuscript', sessionId: 's1', title: '稿件' })
  store.ensureWork({ suite: 'svg', kind: 'drawing', sessionId: 's2', title: '海洋图标', tags: ['svg'] })
  assert.equal(store.listWorks({}).total, 3)
  assert.equal(store.listWorks({ suite: 'ppt' }).total, 2)
  assert.equal(store.listWorks({ suite: 'ppt', kind: 'deck' }).total, 1)
  assert.equal(store.listWorks({ sessionId: 's1' }).total, 2)
  assert.equal(store.listWorks({ tag: 'demo' }).total, 1)
  assert.equal(store.listWorks({ query: '海洋' }).total, 2)
  const page = store.listWorks({ sort: 'title', limit: 2, offset: 0 })
  assert.equal(page.items.length, 2)
  assert.equal(page.total, 3)
  const st = store.stats()
  assert.equal(st.total, 3)
  assert.ok(st.bySuite.find((x) => x.suite === 'ppt').n === 2)
  cleanup()
})

test('updateWork / 软删除', () => {
  const { store, cleanup } = tmpStore()
  const w = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 's1' })
  store.updateWork(w.id, { title: '改名', brief: '简介', tags: ['x'], status: 3, coverAsset: 'a'.repeat(64) })
  const got = store.getWork(w.id)
  assert.equal(got.title, '改名')
  assert.equal(got.status, 3)
  assert.deepEqual(got.tags, ['x'])
  assert.equal(got.coverAsset, 'a'.repeat(64))
  store.deleteWork(w.id)
  assert.equal(store.listWorks({}).total, 0)
  assert.equal(store.listWorks({ includeDeleted: true }).total, 1)
  cleanup()
})

test('refs：collectRefs / resolveRefs / extractDataUris', async () => {
  const sha = 'b'.repeat(64)
  const doc = { img: `@asset/${sha}`, old: '@media/abcd1234', nested: [`@asset/${sha}`] }
  assert.deepEqual(collectRefs(doc).sort(), [sha, 'abcd1234'].sort())
  const resolved = resolveRefs(doc, '/capyclaw/ppt/')
  assert.equal(resolved.img, `/capyclaw/ppt/assets/${sha}`)
  assert.equal(resolved.old, '/capyclaw/ppt/assets/abcd1234')
  assert.equal(doc.img, `@asset/${sha}`, 'resolveRefs 不改原值')

  const big = 'data:image/png;base64,' + Buffer.alloc(4096, 7).toString('base64')
  const put = async (buf, mime) => ({ id: sha, mime, size: buf.length })
  const { value, extracted } = await extractDataUris({ picture: big, small: 'data:image/png;base64,AAAA' }, put)
  assert.equal(value.picture, `@asset/${sha}`)
  assert.equal(value.small, 'data:image/png;base64,AAAA', '小图不抽')
  assert.equal(extracted.length, 1)
  assert.equal(extracted[0].size, 4096)
})

test('work_assets 索引正文引用的 blob', () => {
  const { store, cleanup } = tmpStore()
  const sha = 'c'.repeat(64)
  const w = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 's1' })
  store.writeState(w.id, { deck: { img: `@asset/${sha}` } })
  const assets = store.listAssets(w.id)
  assert.equal(assets.length, 1)
  assert.equal(assets[0].assetId, sha)
  cleanup()
})

/* ---- HTTP 查询面 ---- */

function mockRes() {
  const res = { destroyed: false, writableEnded: false, code: 0, headers: null, body: '' }
  res.writeHead = (code, headers) => { res.code = code; res.headers = headers }
  res.end = (body) => { res.body = body == null ? '' : String(body); res.writableEnded = true }
  return res
}
function mockReq(method, body) {
  const req = new EventEmitter()
  req.method = method
  if (body !== undefined) {
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    })
  }
  return req
}
const url = (p) => new URL(`http://x${p}`)

test('HTTP 查询面：列表/统计/单作品/文档/版本/回滚', async () => {
  const { store, cleanup } = tmpStore()
  const routes = store.routes({ basePath: '/works' })
  const w = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 's1', title: '海洋' })
  store.writeState(w.id, { seq: 1, deck: { slides: [1] } })
  store.saveVersion(w.id, { seq: 1, deck: { slides: [1] } })

  let res = mockRes()
  assert.equal(await routes(mockReq('GET'), res, url('/works/works?suite=ppt')), true)
  assert.equal(res.code, 200)
  assert.equal(JSON.parse(res.body).total, 1)

  res = mockRes()
  await routes(mockReq('GET'), res, url('/works/works/stats'))
  assert.equal(JSON.parse(res.body).total, 1)

  res = mockRes()
  await routes(mockReq('GET'), res, url(`/works/works/${encodeURIComponent(w.id)}/document?key=deck`))
  assert.deepEqual(JSON.parse(res.body).document.slides, [1])

  res = mockRes()
  await routes(mockReq('GET'), res, url(`/works/works/${encodeURIComponent(w.id)}/versions`))
  assert.equal(JSON.parse(res.body).versions.length, 1)

  store.saveVersion(w.id, { seq: 2, deck: { slides: [1, 2] } })
  res = mockRes()
  await routes(mockReq('POST', { version: 1 }), res, url(`/works/works/${encodeURIComponent(w.id)}/rollback`))
  assert.equal(res.code, 200)
  assert.equal(store.getWork(w.id).currentVersion, 1)

  res = mockRes()
  assert.equal(await routes(mockReq('GET'), res, url('/other/path')), false)
  cleanup()
})

test('backendFor transform 钩子：落盘前净化 doc，失败退回原 doc 不丢数据', () => {
  const { store, cleanup } = tmpStore()
  const backend = store.backendFor({
    suite: 'ppt', kind: 'deck', sessionId: 'tf',
    transform: (doc) => ({ ...doc, deck: { ...doc.deck, sanitized: true } }),
  })
  backend.writeState({ seq: 1, deck: { slides: [1] } })
  const got = store.readState(backend.workId)
  assert.equal(got.deck.sanitized, true, 'transform 生效')
  assert.equal(got.deck.slides.length, 1)

  const throwing = store.backendFor({
    suite: 'ppt', kind: 'deck', sessionId: 'tf2',
    transform: () => { throw new Error('boom') },
  })
  throwing.writeState({ seq: 2, deck: { slides: [1, 2] } })
  assert.equal(store.readState(throwing.workId).seq, 2, '钩子抛错仍持久化原 doc')
  cleanup()
})
