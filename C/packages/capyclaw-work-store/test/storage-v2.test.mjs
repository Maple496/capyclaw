/**
 * STANDARD v2 增量能力测试（work-store 1.2.0）：
 * tx 单事务 / purgeWork 硬删+tombstone / work_meta KV / findJournal 台账 /
 * 通用 checkpoint 清单 / schema 迁移执行器（冷备+单事务+拒绝开库）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createWorkStore, openWorkDb, SCHEMA_VERSION } from '../src/index.mjs'

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ws-v2-')) }
function fresh(t) {
  const dir = tmp()
  const store = createWorkStore({ dir })
  t.after(() => { try { store.close() } catch { /* 已关 */ } })
  return { dir, store }
}

test('tx：组合写单事务，中途抛错整体回滚', (t) => {
  const { store } = fresh(t)
  assert.throws(() => store.tx((s) => {
    const w = s.ensureWork({ suite: 'ddr0-local', kind: 'work', id: 'ddr0-local:work:900001' })
    s.writeState(w.id, { title: 'T', code: 'var a=1' })
    s.saveVersion(w.id, { code: 'var a=1' })
    throw new Error('boom')
  }), /boom/)
  assert.equal(store.getWork('ddr0-local:work:900001'), null)
  assert.equal(store.readState('ddr0-local:work:900001'), null)
  // 成功路径：目录+状态+版本一起落
  const r = store.tx((s) => {
    const w = s.ensureWork({ suite: 'ddr0-local', kind: 'work', id: 'ddr0-local:work:900002' })
    s.writeState(w.id, { title: 'T2', code: 'var b=1' })
    return s.saveVersion(w.id, { code: 'var b=1' })
  })
  assert.equal(r.version, 1)
  assert.equal(store.getWork('ddr0-local:work:900002').currentVersion, 1)
})

test('tx：不支持嵌套；事务内 saveVersion/rollback 自动加入外层事务', (t) => {
  const { store } = fresh(t)
  const w = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 'nest' })
  store.saveVersion(w.id, { seq: 1 })
  assert.throws(() => store.tx((s) => s.tx(() => {})), /嵌套/)
  // 事务内调用 saveVersion 不报嵌套，且随外层回滚
  assert.throws(() => store.tx((s) => {
    s.saveVersion(w.id, { seq: 2 })
    throw new Error('rollback-all')
  }), /rollback-all/)
  assert.equal(store.getWork(w.id).currentVersion, 1)
  assert.equal(store.listVersions(w.id).length, 1)
})

test('purgeWork：级联硬删 + journal tombstone 保留', (t) => {
  const { store } = fresh(t)
  const w = store.ensureWork({ suite: 'ddr0-local', kind: 'work', id: 'ddr0-local:work:900003' })
  store.writeState(w.id, { title: 'P', code: 'x' })
  store.saveVersion(w.id, { code: 'x' })
  store.writeCheckpoint(w.id, 'cp1', { a: 1 })
  store.appendJournal(w.id, { type: 'ingest', ingest_key: 'k1' })
  const r = store.purgeWork(w.id)
  assert.equal(r.id, w.id)
  assert.equal(store.getWork(w.id), null)
  assert.equal(store.readState(w.id), null)
  assert.deepEqual(store.listVersions(w.id), [])
  assert.deepEqual(store.listCheckpoints(w.id), [])
  assert.deepEqual(store.listAssets(w.id), [])
  const tail = store.journalTail(w.id, 10)
  assert.ok(tail.some((e) => e.type === 'purge' && e.id === w.id))
  assert.throws(() => store.purgeWork(w.id), /不存在/)
})

test('getMeta/setMeta：套件级 KV 往返（highWater / idmap / 迁移标志）', (t) => {
  const { store } = fresh(t)
  assert.equal(store.getMeta('ddr0.highWater'), null)
  assert.equal(store.getMeta('ddr0.highWater', 900000), 900000)
  store.setMeta('ddr0.highWater', 900042)
  assert.equal(store.getMeta('ddr0.highWater'), 900042)
  store.setMeta('ddr0.wsIdmap', { next: 700001, byWork: { 'ppt:deck:s': 700000 } })
  assert.deepEqual(store.getMeta('ddr0.wsIdmap').byWork, { 'ppt:deck:s': 700000 })
  store.setMeta('ddr0.highWater', 900043)
  assert.equal(store.getMeta('ddr0.highWater'), 900043)
})

test('findJournal：摄入幂等台账按字面子串查（含通配符字符安全）', (t) => {
  const { store } = fresh(t)
  const w = store.ensureWork({ suite: 'ddr0-local', kind: 'work', id: 'ddr0-local:work:900004' })
  store.appendJournal(w.id, { type: 'ingest', ingest_key: 'abc123' })
  store.appendJournal(w.id, { type: 'ingest', ingest_key: 'a%b_c"d' })
  const hit = store.findJournal('ingest', `"ingest_key":${JSON.stringify('abc123')}`)
  assert.equal(hit.length, 1)
  assert.equal(hit[0].workId, w.id)
  const tricky = store.findJournal('ingest', `"ingest_key":${JSON.stringify('a%b_c"d')}`)
  assert.equal(tricky.length, 1)
  assert.deepEqual(store.findJournal('ingest', '"ingest_key":"nope"'), [])
  assert.deepEqual(store.findJournal('other', '"ingest_key":"abc123"'), [])
})

test('listCheckpoints：通用形状不解析 payload；业务字段由套件投影显式传入', (t) => {
  const { store } = fresh(t)
  const w = store.ensureWork({ suite: 'ddr0-local', kind: 'work', id: 'ddr0-local:work:900005' })
  store.writeCheckpoint(w.id, 'plain', { foo: 1, meta: { k: 'v' } })
  store.writeCheckpoint(w.id, 'deckcp', { seq: 2, deck: { title: 'D', slides: [1, 2, 3] } })
  const cps = store.listCheckpoints(w.id)
  const plain = cps.find((c) => c.name === 'plain')
  assert.equal(typeof plain.ts, 'number')
  assert.ok(plain.size > 0)
  assert.deepEqual(plain.meta, { k: 'v' })
  assert.equal(plain.slides, undefined)
  assert.equal(plain.seq, undefined)
  /* V2-5：内核不再解析 deck——payload 带 deck.slides 默认也不附带任何业务字段。 */
  const deckcp = cps.find((c) => c.name === 'deckcp')
  assert.equal(deckcp.slides, undefined)
  assert.equal(deckcp.seq, undefined)
  assert.equal(deckcp.title, undefined)
  /* PPT 形状由套件适配层显式投影恢复（旧 checkpoint 兼容读，无需迁移数据）。 */
  const project = (p) => ({
    seq: p.seq | 0,
    title: p.title || (p.deck && p.deck.title) || '',
    slides: p.deck && Array.isArray(p.deck.slides) ? p.deck.slides.length : 0,
  })
  const projected = store.listCheckpoints(w.id, { project })
  const d2 = projected.find((c) => c.name === 'deckcp')
  assert.equal(d2.slides, 3)
  assert.equal(d2.seq, 2)
  assert.equal(d2.title, 'D')
  /* readCheckpoint 仍返回全量 payload（旧数据可读）。 */
  assert.deepEqual(store.readCheckpoint(w.id, 'deckcp').deck.slides, [1, 2, 3])
})

test('schema 迁移执行器：v1 库升到当前 schema，冷备存在，数据无损', (t) => {
  const dir = tmp()
  const file = path.join(dir, 'works.db')
  // 先用当前代码建库，再人工降回 v1（删 v2 索引 + 改版本号）模拟旧库。
  const s1 = createWorkStore({ dir })
  const w = s1.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 'mig' })
  s1.writeState(w.id, { title: '迁移前', seq: 1 })
  s1.close()
  const raw = new DatabaseSync(file)
  raw.exec('DROP INDEX ix_journal_type')
  raw.prepare('UPDATE work_meta SET value = ? WHERE key = ?').run('1', 'schema_version')
  raw.close()

  const handle = openWorkDb({ dir })
  t.after(() => handle.close())
  const ver = handle.db.prepare('SELECT value FROM work_meta WHERE key = ?').get('schema_version')
  assert.equal(ver.value, String(SCHEMA_VERSION))
  const idx = handle.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='ix_journal_type'").get()
  assert.ok(idx)
  const backups = fs.readdirSync(dir).filter((n) => n.startsWith('works.db.bak-1-'))
  assert.equal(backups.length, 1)
  const s2 = createWorkStore({ db: handle.db, dir })
  assert.equal(s2.readState(w.id).title, '迁移前')
})

test('schema 迁移执行器：高于支持版本拒绝开库', (t) => {
  const dir = tmp()
  const s1 = createWorkStore({ dir })
  s1.close()
  const file = path.join(dir, 'works.db')
  const raw = new DatabaseSync(file)
  raw.prepare('UPDATE work_meta SET value = ? WHERE key = ?').run('99', 'schema_version')
  raw.close()
  assert.throws(() => openWorkDb({ dir }), /拒绝打开/)
})

test('synchronous=NORMAL 显式声明（V2-3）', (t) => {
  const dir = tmp()
  const handle = openWorkDb({ dir })
  t.after(() => handle.close())
  assert.equal(handle.db.prepare('PRAGMA synchronous').get().synchronous, 1) // 1 = NORMAL
  assert.equal(handle.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
})
