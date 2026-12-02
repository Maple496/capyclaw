/**
 * Phase 2 验收：WorkStoreRepository 契约 parity + JSON→work-store 一次性迁移 + 桥接分流。
 *
 * 覆盖：
 *  - 与 JsonRepository 逐字段 parity（add/get/list/search/code/versions/update/addMessages/remove）；
 *  - 迁移往返 exportAll 逐字节一致（除 exported_at）、版本重建、会话保真；
 *  - 迁移幂等（重跑 already:true 不重复入库）、空库直置标志；
 *  - 摄入幂等台账（work_journal）：inbox 重复投递只入一次；
 *  - 导出格式跨引擎互通（workstore→json→workstore）；
 *  - 桥接注入共享服务：剔除 ddr0-local 不重复计数、idmap 走 work_meta。
 *
 * 跑法：node --test --test-isolation=none test/*.test.mjs（包内 npm test）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createWorkStore } from '@capyclaw/work-store/src'
import { createStore } from '../lib/store.mjs'
import { createJsonRepository, resolveLocalRepository } from '../lib/repository.mjs'
import { createWorkStoreRepository, LOCAL_SUITE } from '../lib/workstore-repository.mjs'
import { migrateJsonToWorkStore } from '../lib/migrate-json.mjs'
import { createWorkStoreSource } from '../lib/workstore.mjs'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddr0-wsrepo-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  return dir
}

/** 新鲜 work-store 服务（独立 DSH_HOME），测试结束自动关库。 */
function newWS(t) {
  const home = tmpDir(t)
  const ws = createWorkStore({ env: { DSH_HOME: home } })
  t.after(() => { try { ws.close() } catch { /* ignore */ } })
  return ws
}

/** parity 比较时抹平时间戳（两引擎 now() 调用时刻不同）。 */
function norm(item) {
  if (!item || typeof item !== 'object') return item
  const { created_at, last_published_at, updated_at, ...rest } = item
  return rest
}
const normList = (arr) => arr.map(norm)

/* ---------------- 契约 parity ---------------- */

test('add/get/code/list/count：与 JSON 库逐字段 parity（时间戳除外）', (t) => {
  const jrepo = createJsonRepository(createStore({ dir: tmpDir(t) }))
  const ws = newWS(t)
  const wrepo = createWorkStoreRepository({ store: ws, dir: tmpDir(t) })
  const input = { name: '测试作品', code: '// hello\nconsole.log(1)\n', description: '一段  描述', tags: '工具' }
  const a = jrepo.add(input)
  const b = wrepo.add(input)
  assert.deepEqual(norm(b), norm(a))
  assert.equal(b.ref, `LOCAL-${b.id}`)
  assert.ok(b.id > 900000)
  assert.equal(wrepo.count, 1)
  assert.deepEqual(norm(wrepo.get(b.id)), norm(a))
  assert.equal(wrepo.code(b.id).toString('utf8'), input.code)
  assert.deepEqual(normList(wrepo.list()), normList(jrepo.list()))
})

test('update 升版 + code(id,ver) 归档：与 JSON 库 parity', (t) => {
  const jrepo = createJsonRepository(createStore({ dir: tmpDir(t) }))
  const wrepo = createWorkStoreRepository({ store: newWS(t), dir: tmpDir(t) })
  const ja = jrepo.add({ name: 'v', code: '// v1' })
  const wa = wrepo.add({ name: 'v', code: '// v1' })
  jrepo.update(ja.id, { code: '// v2', description: '改' })
  wrepo.update(wa.id, { code: '// v2', description: '改' })
  assert.equal(wrepo.get(wa.id).latest_version, 2)
  assert.deepEqual(wrepo.versions(wa.id), jrepo.versions(ja.id))
  assert.equal(wrepo.code(wa.id).toString('utf8'), '// v2')
  assert.equal(wrepo.code(wa.id, 1).toString('utf8'), '// v1')
  assert.equal(wrepo.code(wa.id, 2).toString('utf8'), '// v2')
  assert.deepEqual(norm(wrepo.get(wa.id)), norm(jrepo.get(ja.id)))
})

test('session 型：addMessages 不升版、会话保真、continueUrl 生成（parity）', (t) => {
  const jrepo = createJsonRepository(createStore({ dir: tmpDir(t) }))
  const wrepo = createWorkStoreRepository({ store: newWS(t), dir: tmpDir(t) })
  const session = { title: '对话', messages: [{ role: 'user', content: 'hi' }] }
  const ja = jrepo.add({ name: '会话', session: { ...session } })
  const wa = wrepo.add({ name: '会话', session: { ...session } })
  assert.equal(wa.local_kind, 'session')
  assert.equal(wa.emoji, '💬')
  jrepo.addMessages(ja.id, [{ role: 'assistant', content: 'hello' }])
  wrepo.addMessages(wa.id, [{ role: 'assistant', content: 'hello' }])
  assert.equal(wrepo.get(wa.id).latest_version, 1) // 不升版
  assert.deepEqual(wrepo.versions(wa.id), jrepo.versions(ja.id))
  assert.deepEqual(wrepo.readSession(wa.id), jrepo.readSession(ja.id))
  assert.equal(wrepo.readSession(wa.id).messages.length, 2)
  assert.equal(wrepo.code(wa.id).toString('utf8'), jrepo.code(ja.id).toString('utf8'))
})

test('remove 硬删 + id 不回用；search 谓词 parity', (t) => {
  const jrepo = createJsonRepository(createStore({ dir: tmpDir(t) }))
  const wrepo = createWorkStoreRepository({ store: newWS(t), dir: tmpDir(t) })
  const ja = jrepo.add({ name: '苹果工具', code: '// a', tags: '工具' })
  const wa = wrepo.add({ name: '苹果工具', code: '// a', tags: '工具' })
  const jb = jrepo.add({ name: '香蕉', code: '// b' })
  const wb = wrepo.add({ name: '香蕉', code: '// b' })
  assert.deepEqual(normList(wrepo.search('苹果')), normList(jrepo.search('苹果')))
  assert.deepEqual(normList(wrepo.search('')), normList(jrepo.search('')))
  assert.equal(wrepo.remove(wa.id), true)
  assert.equal(wrepo.remove(wa.id), false)
  assert.equal(wrepo.get(wa.id), null)
  assert.equal(wrepo.count, 1)
  const wc = wrepo.add({ name: '新', code: '// c' })
  assert.ok(wc.id > wb.id, '删除后新 id 仍单调递增，不回用被删 id')
  assert.equal(wrepo.get(wa.id), null)
})

test('add 无 code/html/session 抛 E_NO_CODE；html 自动包装（parity）', (t) => {
  const wrepo = createWorkStoreRepository({ store: newWS(t), dir: tmpDir(t) })
  assert.throws(() => wrepo.add({ name: '空' }), (e) => e.code === 'E_NO_CODE')
  const it = wrepo.add({ name: '页面', html: '<h1>hi</h1>' })
  const code = wrepo.code(it.id).toString('utf8')
  assert.ok(code.includes('Work.register') || code.includes('srcdoc'))
})

/* ---------------- 导出格式跨引擎互通 ---------------- */

test('exportAll 格式跨引擎互通：workstore→json→workstore 往返不丢件', (t) => {
  const w1 = createWorkStoreRepository({ store: newWS(t), dir: tmpDir(t) })
  w1.add({ name: '甲', code: '// 甲', description: 'd1' })
  w1.add({ name: '乙', session: { title: 't', messages: [{ role: 'user', content: 'x' }] } })
  const dump = w1.exportAll()
  assert.equal(dump.schema, 2)
  assert.equal(dump.works.length, 2)

  const jrepo = createJsonRepository(createStore({ dir: tmpDir(t) }))
  assert.equal(jrepo.importAll(dump), 2)
  assert.equal(jrepo.importAll(dump), 0, '同批再导幂等去重')
  const back = jrepo.exportAll()

  const w2 = createWorkStoreRepository({ store: newWS(t), dir: tmpDir(t) })
  assert.equal(w2.importAll(back), 2)
  assert.equal(w2.count, 2)
  // 名称/代码/会话保真（id 与时间戳因重新入库会变，只校验内容）。
  const names = w2.list().map((x) => x.name).sort()
  assert.deepEqual(names, ['甲', '乙'].sort())
})

/* ---------------- 一次性迁移 ---------------- */

/** 种一份多形态 JSON 库：代码件 / 多版本件 / html 件 / 会话件。 */
function seedJson(dir) {
  const s = createStore({ dir })
  s.add({ name: '代码件', code: '// code-1', description: 'desc', tags: '工具' })
  const multi = s.add({ name: '多版本', code: '// v1' })
  s.update(multi.id, { code: '// v2' })
  s.update(multi.id, { code: '// v3' })
  s.add({ name: '页面件', html: '<p>hi</p>' })
  s.add({ name: '会话件', session: { title: '聊天', messages: [{ role: 'user', content: '你好' }] } })
  return s
}

test('迁移往返：exportAll 逐字节一致（除 exported_at），版本/会话保真', (t) => {
  const dir = tmpDir(t)
  const jsonStore = seedJson(dir)
  const before = jsonStore.exportAll()

  const ws = newWS(t)
  const report = migrateJsonToWorkStore({ store: ws, dir })
  assert.equal(report.migrated, true)
  assert.equal(report.count, 4)
  assert.deepEqual(report.skipped, [])

  const wrepo = createWorkStoreRepository({ store: ws, dir })
  const after = wrepo.exportAll()
  assert.equal(after.schema, before.schema)
  assert.deepEqual(after.works, before.works, '迁移前后导出逐字节一致')

  // 多版本件的版本链与归档代码保真。
  const multiBefore = before.works.find((w) => w.name === '多版本')
  const multiAfter = after.works.find((w) => w.name === '多版本')
  assert.equal(multiAfter.latest_version, 3)
  assert.deepEqual(wrepo.versions(multiAfter.id), jsonStore.versions(multiBefore.id))
  assert.equal(wrepo.code(multiAfter.id, 1).toString('utf8'), '// v1')
  assert.equal(wrepo.code(multiAfter.id, 2).toString('utf8'), '// v2')
  assert.equal(wrepo.code(multiAfter.id).toString('utf8'), '// v3')
  // 冷备目录存在。
  assert.ok(report.backupDir && fs.existsSync(report.backupDir))
})

test('迁移幂等：重跑 already:true，不重复入库', (t) => {
  const dir = tmpDir(t)
  seedJson(dir)
  const ws = newWS(t)
  const first = migrateJsonToWorkStore({ store: ws, dir })
  assert.equal(first.count, 4)
  const second = migrateJsonToWorkStore({ store: ws, dir })
  assert.equal(second.migrated, false)
  assert.equal(second.already, true)
  const wrepo = createWorkStoreRepository({ store: ws, dir })
  assert.equal(wrepo.count, 4, '重跑不增件')
})

test('迁移空库：无 works.json 直置标志，后续 add 走 work-store', (t) => {
  const dir = tmpDir(t)
  const ws = newWS(t)
  const report = migrateJsonToWorkStore({ store: ws, dir })
  assert.equal(report.migrated, true)
  assert.equal(report.count, 0)
  const wrepo = createWorkStoreRepository({ store: ws, dir })
  const it = wrepo.add({ name: '迁移后新增', code: '// new' })
  assert.ok(it.id > 900000)
  assert.equal(wrepo.count, 1)
})

test('迁移后新增 id 接续 highWater，不与已迁 id 撞号', (t) => {
  const dir = tmpDir(t)
  const jsonStore = seedJson(dir)
  const maxBefore = Math.max(...jsonStore.list().map((x) => x.id))
  const ws = newWS(t)
  migrateJsonToWorkStore({ store: ws, dir })
  const wrepo = createWorkStoreRepository({ store: ws, dir })
  const it = wrepo.add({ name: '续', code: '// x' })
  assert.ok(it.id > maxBefore)
})

/* ---------------- 摄入幂等台账（work_journal） ---------------- */

test('inbox 重复投递只入一次（journal 台账去重），坏件 .bad', (t) => {
  const dir = tmpDir(t)
  const ws = newWS(t)
  const wrepo = createWorkStoreRepository({ store: ws, dir })
  const inbox = wrepo.inboxDir
  const payload = JSON.stringify({ name: '投递件', code: '// inbox' })
  fs.writeFileSync(path.join(inbox, 'a.json'), payload)
  assert.equal(wrepo.importInbox(), 1)
  // 同名同内容再投（done 归档后重新出现）：journal 台账命中，跳过。
  fs.writeFileSync(path.join(inbox, 'a.json'), payload)
  assert.equal(wrepo.importInbox(), 0)
  assert.equal(wrepo.count, 1)
  // 半截 .part 不摄入。
  fs.writeFileSync(path.join(inbox, 'b.json.part'), payload)
  assert.equal(wrepo.importInbox(), 0)
  // 坏件归档 .bad。
  fs.writeFileSync(path.join(inbox, 'bad.json'), '{not json')
  wrepo.importInbox()
  const done = fs.readdirSync(path.join(inbox, 'done'))
  assert.ok(done.some((f) => f.includes('bad')), '坏件进 done/.bad')
})

/* ---------------- 桥接分流 + idmap 走 work_meta ---------------- */

test('桥接注入共享服务：剔除 ddr0-local 不重复计数，idmap 持久化到 work_meta', (t) => {
  const ws = newWS(t)
  const dir = tmpDir(t)
  const wrepo = createWorkStoreRepository({ store: ws, dir })
  wrepo.add({ name: '本地库件', code: '// local' }) // suite=ddr0-local，应被桥剔除
  // 种一个 ppt deck（suite=ppt），桥应映射它。
  const backend = ws.backendFor({ suite: 'ppt', kind: 'deck', sessionId: 's1' })
  backend.writeState({ seq: 1, title: '', deck: { title: '海洋', slides: [{ id: 'slide-0' }] } })

  const src = createWorkStoreSource({ dir, store: ws })
  const items = src.listItems()
  assert.equal(items.length, 1, 'ddr0-local 被剔除，只剩 ppt')
  assert.equal(items[0].work_id, 'ppt:deck:s1')
  assert.equal(items[0].name, '海洋')
  assert.ok(items.every((x) => x.local_kind === 'workstore' || x.local_kind === 'preinstalled'),
    'ddr0-local 本地库件（local_kind=work/session）被桥剔除')
  // idmap 落 work_meta（第三套引擎消失）。
  const idmap = ws.getMeta('ddr0.wsIdmap', null)
  assert.ok(idmap && typeof idmap === 'object')
  assert.ok(idmap.byWork && idmap.byWork['ppt:deck:s1'] >= 700000)
  src.close() // 注入式 close 不关共享服务
  assert.ok(ws.getWork('ppt:deck:s1'), '共享服务仍可用（close 未误关）')
})

test('桥接 LOCAL_SUITE 常量与 repository 一致（分流依据单一真源）', () => {
  assert.equal(LOCAL_SUITE, 'ddr0-local')
})

/* ---------------- 装配决策（resolveLocalRepository） ---------------- */

test('装配：workstore+服务在场 → 自动迁移 JSON 旧库并切 work-store 实现', (t) => {
  const dir = tmpDir(t)
  // 先种一份旧 JSON 库（模拟升级前数据）。
  const legacy = createStore({ dir })
  legacy.add({ name: '升级前作品', code: '// legacy' })
  const ws = newWS(t)
  const { repo, engine, migration, degraded } = resolveLocalRepository({ storage: 'workstore', workStoreService: ws, dir })
  assert.equal(engine, 'workstore')
  assert.equal(degraded, false)
  assert.ok(migration && migration.migrated === true && migration.count === 1)
  assert.equal(repo.count, 1)
  assert.equal(repo.list()[0].name, '升级前作品')
  // 迁移幂等：同目录再装配一次不重复入库。
  const again = resolveLocalRepository({ storage: 'workstore', workStoreService: ws, dir })
  assert.equal(again.migration.already, true)
  assert.equal(again.repo.count, 1)
})

test('装配：workstore+服务缺席 → 降级 JSON 且明确告警，数据仍可读写', (t) => {
  const dir = tmpDir(t)
  const errors = []
  const log = { error: (m) => errors.push(m), warn: () => {} }
  const { repo, engine, degraded, migration } = resolveLocalRepository({ storage: 'workstore', workStoreService: null, dir, log })
  assert.equal(engine, 'json')
  assert.equal(degraded, true)
  assert.equal(migration, null)
  assert.ok(errors.length >= 1 && /workStore/.test(errors[0]))
  const item = repo.add({ name: '降级期作品', code: '// degraded' })
  assert.equal(repo.get(item.id).name, '降级期作品')
  assert.equal(repo.count, 1)
})

test('装配：storage=json 回滚模式 → 不迁移、不碰 work-store，走 JSON 库', (t) => {
  const dir = tmpDir(t)
  const ws = newWS(t)
  const warns = []
  const log = { warn: (m) => warns.push(m), error: () => {} }
  const { repo, engine, degraded } = resolveLocalRepository({ storage: 'workstore', workStoreService: ws, dir, log })
  assert.equal(engine, 'workstore') // 先正常装配（空库迁移）
  const rollback = resolveLocalRepository({ storage: 'json', workStoreService: ws, dir, log })
  assert.equal(rollback.engine, 'json')
  assert.equal(rollback.degraded, false)
  assert.ok(warns.some((m) => /json/.test(m)))
  const item = rollback.repo.add({ name: '回滚期作品', code: '// rollback' })
  // 回滚期写入只落 JSON，不进 work-store。
  assert.equal(rollback.repo.get(item.id).name, '回滚期作品')
  assert.equal(repo.count, 0)
})

test('装配：服务契约不符（major 不匹配）→ assertServiceApi 明确抛错', (t) => {
  const dir = tmpDir(t)
  const fake = { api: { name: 'workStore', version: '2.0.0', capabilities: {} }, tx: () => {} }
  assert.throws(
    () => resolveLocalRepository({ storage: 'workstore', workStoreService: fake, dir }),
    /major/,
  )
})