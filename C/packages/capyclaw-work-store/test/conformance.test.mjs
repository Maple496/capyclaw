/**
 * STANDARD v2 conformance（底座引擎级，@capyclaw/work-store）。
 *
 * 把 STANDARD.md §9 的强制条款变成可跑的验收，任何声称符合 v2 的引擎都必须过这套：
 *   V2-1 单一真源：消费方不得私开 createWorkStore 句柄（源码扫描，白名单显式标注）
 *   V2-2 事务原子性：组合写中途抛错全回滚；saveVersion 后重启版本/指针一致
 *   V2-3 durability+迁移：v1→v2 自动升级+冷备；缺迁移步拒绝开库且原文件不破坏；PRAGMA 显式
 *   V2-4 生命周期：close() 后句柄释放（再操作抛错）
 *   V2-5 通用化：任意 JSON checkpoint；purge 级联无残留+tombstone；listWorks 截断 total>items
 *   V2-6 摄入幂等原语：tx 内 appendJournal + findJournal 去重
 *
 * 跑法：node --test --test-isolation=none test/*.test.mjs（包内 npm test）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createWorkStore, openWorkDb, SCHEMA_VERSION } from '../src/index.mjs'

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ws-conf-')) }
function fresh(t) {
  const dir = tmp()
  const store = createWorkStore({ dir })
  t.after(() => { try { store.close() } catch { /* 已关 */ } })
  return { dir, store }
}

/* ---------------- V2-1 单一真源（消费方源码扫描） ---------------- */

test('V2-1：消费方不得私开 createWorkStore 句柄（offline-ddr0 源码扫描）', () => {
  // 第二适配者 offline-ddr0 的装配层与 lib：除显式白名单外不得 import work-store/src。
  const root = fileURLToPath(new URL('../../../../B/official/capyclaw-offline-ddr0', import.meta.url))
  // 白名单：桥的独立式只读降级路径（仅供旧测试，生产注入共享服务）。理由显式标注于此。
  const whitelist = new Set(['lib/workstore.mjs'])
  const files = ['plugin.mjs', ...fs.readdirSync(path.join(root, 'lib'))
    .filter((f) => f.endsWith('.mjs')).map((f) => `lib/${f}`)]
  const offenders = []
  for (const rel of files) {
    if (whitelist.has(rel)) continue
    const src = fs.readFileSync(path.join(root, rel), 'utf8')
    // 直接 import createWorkStore / openWorkDb 等私开句柄入口即违规。
    if (/from\s+['"]@capyclaw\/work-store\/src['"]/.test(src)
      || /require\(\s*['"]@capyclaw\/work-store\/src['"]/.test(src)) {
      offenders.push(rel)
    }
  }
  assert.deepEqual(offenders, [], `私开句柄违规文件：${offenders.join(', ')}`)
})

/* ---------------- V2-2 事务与原子性 ---------------- */

test('V2-2：目录+状态+版本组合写中途抛错 → 三者全回滚', (t) => {
  const { store } = fresh(t)
  const id = 'ddr0-local:work:910001'
  assert.throws(() => store.tx((s) => {
    s.ensureWork({ suite: 'ddr0-local', kind: 'work', id })
    s.writeState(id, { title: 'T', code: 'var a=1' })
    s.saveVersion(id, { code: 'var a=1' })
    throw new Error('mid-transaction-boom')
  }), /mid-transaction-boom/)
  assert.equal(store.getWork(id), null, '目录回滚')
  assert.equal(store.readState(id), null, '状态回滚')
  assert.deepEqual(store.listVersions(id), [], '版本回滚')
})

test('V2-2：saveVersion 后重启 → 版本与 current_version 指针一致', (t) => {
  const dir = tmp()
  let store = createWorkStore({ dir })
  const w = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 'restart' })
  store.writeState(w.id, { title: 'D', deck: { title: 'D', slides: [] } })
  store.saveVersion(w.id, { deck: { title: 'v1' } })
  const v2 = store.saveVersion(w.id, { deck: { title: 'v2' } })
  store.close()
  // 重启（新句柄，同一库文件）。
  store = createWorkStore({ dir })
  t.after(() => { try { store.close() } catch { /* 已关 */ } })
  const work = store.getWork(w.id)
  assert.equal(work.currentVersion, v2.version)
  assert.equal(store.getVersion(w.id, v2.version).payload.deck.title, 'v2')
  assert.equal(store.listVersions(w.id).length, 2)
})

/* ---------------- V2-3 durability 与 schema 迁移 ---------------- */

test('V2-3：PRAGMA 显式 WAL + synchronous=NORMAL + busy_timeout + foreign_keys', (t) => {
  const dir = tmp()
  const handle = openWorkDb({ dir })
  t.after(() => handle.close())
  const pragma = (name) => handle.db.prepare(`PRAGMA ${name}`).get()
  assert.equal(String(pragma('journal_mode').journal_mode).toLowerCase(), 'wal')
  assert.equal(pragma('synchronous').synchronous, 1, 'NORMAL=1')
  assert.equal(pragma('busy_timeout').timeout, 5000)
  assert.equal(pragma('foreign_keys').foreign_keys, 1)
})

test('V2-3：v1 库开库自动升到当前 schema + 冷备 + 数据无损', (t) => {
  const dir = tmp()
  let store = createWorkStore({ dir })
  const w = store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 'migrate' })
  store.writeState(w.id, { title: 'keep', deck: { title: 'keep' } })
  store.close()
  // 模拟旧库：schema_version 退回 1，并删掉 v2 才有的 journal type 索引。
  const file = path.join(dir, 'works.db')
  let raw = new DatabaseSync(file)
  raw.exec("UPDATE work_meta SET value='1' WHERE key='schema_version'")
  raw.exec('DROP INDEX IF EXISTS ix_journal_type')
  raw.close()
  // 重开 → 迁移执行器补齐到 SCHEMA_VERSION。
  store = createWorkStore({ dir })
  t.after(() => { try { store.close() } catch { /* 已关 */ } })
  raw = new DatabaseSync(file)
  const ver = raw.prepare("SELECT value FROM work_meta WHERE key='schema_version'").get()
  assert.equal(Number(ver.value), SCHEMA_VERSION)
  const idx = raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='ix_journal_type'").get()
  assert.ok(idx, 'v2 索引已补建')
  raw.close()
  assert.equal(store.getWork(w.id).title, 'keep', '数据无损')
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith('works.db.bak-1-'))
  assert.ok(backups.length >= 1, '迁移前冷备存在')
})

test('V2-3：缺迁移步（schema 1.5）→ 拒绝开库、原文件不破坏、冷备存在', (t) => {
  const dir = tmp()
  const store = createWorkStore({ dir })
  store.close()
  const file = path.join(dir, 'works.db')
  let raw = new DatabaseSync(file)
  raw.exec("UPDATE work_meta SET value='1.5' WHERE key='schema_version'")
  raw.close()
  // 1.5 无匹配迁移步 → 抛错拒绝开库。
  assert.throws(() => createWorkStore({ dir }), /缺少 schema 1\.5 的迁移步骤/)
  // 原文件 schema_version 未被改写（仍是 1.5），且冷备已生成。
  raw = new DatabaseSync(file)
  const ver = raw.prepare("SELECT value FROM work_meta WHERE key='schema_version'").get()
  raw.close()
  assert.equal(ver.value, '1.5', '原文件不被破坏')
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith('works.db.bak-1.5-'))
  assert.ok(backups.length >= 1, '失败前冷备存在')
})

/* ---------------- V2-4 生命周期与资源 ---------------- */

test('V2-4：close() 后句柄释放，再操作抛错', (t) => {
  const dir = tmp()
  const store = createWorkStore({ dir })
  store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: 'life' })
  store.close()
  assert.throws(() => store.listWorks({}), /closed|not open|database/i)
})

/* ---------------- V2-5 通用化修订 ---------------- */

test('V2-5：任意 JSON checkpoint 可写可读，listCheckpoints 通用形状不解析 payload', (t) => {
  const { store } = fresh(t)
  const w = store.ensureWork({ suite: 'svg', kind: 'drawing', sessionId: 'cp' })
  const payload = { anything: [1, 2, { x: 'y' }], n: null, nested: { deep: true } }
  store.writeCheckpoint(w.id, 'milestone', payload)
  assert.deepEqual(store.readCheckpoint(w.id, 'milestone'), payload)
  const list = store.listCheckpoints(w.id)
  assert.equal(list.length, 1)
  const cp = list[0]
  assert.equal(cp.name, 'milestone')
  assert.ok(typeof cp.ts === 'number' && typeof cp.createdAt === 'number')
  assert.ok(typeof cp.size === 'number' && cp.size > 0)
  assert.ok(cp.meta && typeof cp.meta === 'object')
  // 通用形状：不附带 deck 专属的 slides/seq 零值。
  assert.ok(!('slides' in cp) && !('seq' in cp), '不解析 payload 内部结构')
})

test('V2-5：purgeWork 级联清六表无残留 + journal tombstone', (t) => {
  const { dir, store } = fresh(t)
  const id = 'ddr0-local:work:910005'
  store.ensureWork({ suite: 'ddr0-local', kind: 'work', id })
  store.writeState(id, { title: 'P', code: 'x' })
  store.saveVersion(id, { code: 'x' })
  store.writeCheckpoint(id, 'cp', { a: 1 })
  store.appendJournal(id, { type: 'ingest', ingest_key: 'k' })
  store.purgeWork(id)
  // 原始 SQL 逐表确认无残留。
  const raw = new DatabaseSync(path.join(dir, 'works.db'))
  t.after(() => raw.close())
  for (const table of ['works', 'work_state', 'work_versions', 'work_checkpoints', 'work_assets']) {
    const col = table === 'works' ? 'id' : 'work_id'
    const n = raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`).get(id).n
    assert.equal(n, 0, `${table} 无残留`)
  }
  const tomb = raw.prepare("SELECT COUNT(*) AS n FROM work_journal WHERE work_id=? AND type='purge'").get(id).n
  assert.ok(tomb >= 1, 'journal tombstone 保留')
  assert.equal(store.getWork(id), null)
  assert.throws(() => store.purgeWork(id), /不存在/)
})

test('V2-5：listWorks 截断显式——total 为全量计数，items 受 limit 钳制', (t) => {
  const { store } = fresh(t)
  for (let i = 0; i < 3; i++) {
    store.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: `trunc-${i}` })
  }
  const page = store.listWorks({ suite: 'ppt', limit: 2 })
  assert.equal(page.items.length, 2)
  assert.equal(page.total, 3, 'total 是全量计数，不是本页条数')
  assert.ok(page.total > page.items.length)
})

/* ---------------- V2-6 摄入幂等原语 ---------------- */

test('V2-6：tx 内 appendJournal 台账 + findJournal 字面去重（恰好一次入库）', (t) => {
  const { store } = fresh(t)
  const key = 'sha256:abc%def_ghi"jkl'
  const needle = `"ingest_key":${JSON.stringify(key)}`
  // 第一次：去重查询无命中 → 单事务入库 + 记台账。
  assert.equal(store.findJournal('ingest', needle, 1).length, 0)
  store.tx((s) => {
    const w = s.ensureWork({ suite: 'ddr0-local', kind: 'work', id: 'ddr0-local:work:910006' })
    s.writeState(w.id, { title: 'I', code: 'x' })
    s.saveVersion(w.id, { code: 'x' })
    s.appendJournal(w.id, { type: 'ingest', ingest_key: key })
  })
  // 第二次：同一幂等键命中台账 → 跳过（不重复入库）。
  const hit = store.findJournal('ingest', needle, 1)
  assert.equal(hit.length, 1)
  assert.equal(hit[0].ingest_key, key, '特殊字符字面匹配（无 LIKE 歧义）')
  assert.equal(store.listWorks({ suite: 'ddr0-local' }).total, 1)
})