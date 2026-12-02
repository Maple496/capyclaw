/**
 * STANDARD v2 conformance（第二适配者：@capyclaw/offline-ddr0 本地作品库）。
 *
 * 与底座 C/packages/capyclaw-work-store/test/conformance.test.mjs 对应同一套条款，
 * 验证「画廊类消费方」经 WorkStoreRepository 接入后确实满足 v2：
 *   V2-1 单一真源：plugin.mjs/lib 不得私开 createWorkStore 句柄（白名单显式标注）
 *   V2-2 事务不变量：add/update/addMessages 后 currentVersion==meta.ddr0.latest_version==版本数
 *   V2-5 删除分层：remove=purgeWork 硬删无残留 + journal tombstone + count 减
 *   V2-6 摄入协议：完成标记(.part 不读) + 幂等键去重 + 重启不重复（恰好一次入库）
 *
 * 跑法：node --test --test-isolation=none test/*.test.mjs（包内 npm test）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorkStore } from '@capyclaw/work-store/src'
import { createWorkStoreRepository, LOCAL_SUITE } from '../lib/workstore-repository.mjs'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddr0-conf-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  return dir
}
function newWS(t) {
  const ws = createWorkStore({ env: { DSH_HOME: tmpDir(t) } })
  t.after(() => { try { ws.close() } catch { /* ignore */ } })
  return ws
}

/* ---------------- V2-1 单一真源 ---------------- */

test('V2-1：本插件装配层与 lib 不私开 work-store 句柄（源码扫描）', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  // 白名单：桥的 standalone 显式单实例路径（standalone=true 才自开；宿主内一律注入共享服务，
  // 服务缺席降级为空，绝不私开第二实例，V2-1）。生产经 service('workStore')/resolveLocalRepository 注入。
  const whitelist = new Set(['lib/workstore.mjs'])
  const files = ['plugin.mjs', ...fs.readdirSync(path.join(root, 'lib'))
    .filter((f) => f.endsWith('.mjs')).map((f) => `lib/${f}`)]
  const offenders = files.filter((rel) => {
    if (whitelist.has(rel)) return false
    const src = fs.readFileSync(path.join(root, rel), 'utf8')
    return /from\s+['"]@capyclaw\/work-store\/src['"]/.test(src)
      || /require\(\s*['"]@capyclaw\/work-store\/src['"]/.test(src)
  })
  assert.deepEqual(offenders, [], `私开句柄违规文件：${offenders.join(', ')}`)
})

/* ---------------- V2-2 事务不变量（目录/状态/版本对齐） ---------------- */

test('V2-2：add 后目录+状态+版本单事务对齐（currentVersion==meta.ddr0.latest_version==1）', (t) => {
  const ws = newWS(t)
  const repo = createWorkStoreRepository({ store: ws, dir: tmpDir(t) })
  const item = repo.add({ name: '不变量', code: '// v1' })
  const work = ws.getWork(`${LOCAL_SUITE}:work:${item.id}`)
  assert.ok(work, '目录存在')
  assert.equal(ws.readState(work.id).code, '// v1', '状态=当前码')
  assert.equal(work.currentVersion, 1)
  assert.equal(work.meta.ddr0.latest_version, 1)
  assert.equal(ws.listVersions(work.id).length, 1)
  assert.equal(ws.getVersion(work.id, 1).payload.code, '// v1')
})

test('V2-2：update 升版后仍对齐；addMessages 不升版（会话续写语义）', (t) => {
  const ws = newWS(t)
  const repo = createWorkStoreRepository({ store: ws, dir: tmpDir(t) })
  const item = repo.add({ name: '升版', code: '// v1' })
  const updated = repo.update(item.id, { code: '// v2' })
  const work = ws.getWork(`${LOCAL_SUITE}:work:${item.id}`)
  assert.equal(updated.latest_version, 2)
  assert.equal(work.currentVersion, 2)
  assert.equal(work.meta.ddr0.latest_version, 2)
  assert.equal(ws.listVersions(work.id).length, 2)
  assert.equal(ws.readState(work.id).code, '// v2')
  assert.equal(repo.code(item.id, 1).toString('utf8'), '// v1', '旧版归档可取')
  // 会话件：addMessages 只重写 live code，不升版。
  const sess = repo.add({ name: '会话', session: { sessionId: 's-conf', messages: [{ role: 'user', content: 'hi' }] } })
  const before = ws.getWork(`${LOCAL_SUITE}:session:${sess.id}`).currentVersion
  repo.addMessages(sess.id, [{ role: 'assistant', content: 'hello' }])
  const after = ws.getWork(`${LOCAL_SUITE}:session:${sess.id}`)
  assert.equal(after.currentVersion, before, 'addMessages 不升版')
  assert.equal(after.meta.ddr0.latest_version, before)
  assert.equal(ws.readState(after.id).session.messages.length, 2)
})

/* ---------------- V2-5 删除分层 ---------------- */

test('V2-5：remove=purgeWork 硬删无残留 + tombstone + count 减 + id 不回用', (t) => {
  const ws = newWS(t)
  const repo = createWorkStoreRepository({ store: ws, dir: tmpDir(t) })
  const a = repo.add({ name: '待删', code: '// gone' })
  const b = repo.add({ name: '留存', code: '// stay' })
  assert.equal(repo.count, 2)
  assert.equal(repo.remove(a.id), true)
  assert.equal(repo.count, 1)
  assert.equal(repo.get(a.id), null)
  assert.equal(ws.getWork(`${LOCAL_SUITE}:work:${a.id}`), null, '目录硬删')
  const tomb = ws.findJournal('purge', JSON.stringify(`${LOCAL_SUITE}:work:${a.id}`), 5)
  assert.ok(tomb.length >= 1, 'journal tombstone 保留')
  // id 不回用（highWater 不回落）。
  const c = repo.add({ name: '新件', code: '// new' })
  assert.ok(c.id > b.id)
})

/* ---------------- V2-6 摄入协议（drop-folder / inbox） ---------------- */

test('V2-6：.part 不摄入；同内容重复投递恰好一次；重启（新 repo 实例）不重复', (t) => {
  const ws = newWS(t)
  const dir = tmpDir(t)
  const repo = createWorkStoreRepository({ store: ws, dir })
  const inbox = repo.inboxDir
  const payload = JSON.stringify({ name: '投递件', code: '// inbox-conf' })
  // 完成标记：.part 阶段不读。
  fs.writeFileSync(path.join(inbox, 'x.json.part'), payload)
  assert.equal(repo.importInbox(), 0)
  assert.ok(fs.existsSync(path.join(inbox, 'x.json.part')))
  // 原子 rename 完成后才入库。
  fs.renameSync(path.join(inbox, 'x.json.part'), path.join(inbox, 'x.json'))
  assert.equal(repo.importInbox(), 1)
  assert.equal(repo.count, 1)
  assert.ok(!fs.existsSync(path.join(inbox, 'x.json')), '成功归档 done/')
  // 同内容换名重投：幂等键（内容 sha256）去重，只归档不入库。
  fs.writeFileSync(path.join(inbox, 'y.json'), payload)
  assert.equal(repo.importInbox(), 0)
  assert.equal(repo.count, 1)
  // 重启语义：同一 store 上新建 repo 实例，再投同一内容仍不重复（台账在 work_journal，跨实例）。
  const repo2 = createWorkStoreRepository({ store: ws, dir })
  fs.writeFileSync(path.join(inbox, 'z.json'), payload)
  assert.equal(repo2.importInbox(), 0)
  assert.equal(repo2.count, 1)
  // 显式 idempotency_key 跨内容去重。
  fs.writeFileSync(path.join(inbox, 'k1.json'), JSON.stringify({ name: 'K', code: '// one', idempotency_key: 'conf-key' }))
  assert.equal(repo2.importInbox(), 1)
  fs.writeFileSync(path.join(inbox, 'k2.json'), JSON.stringify({ name: 'K2', code: '// different', idempotency_key: 'conf-key' }))
  assert.equal(repo2.importInbox(), 0)
  assert.equal(repo2.count, 2)
})

test('V2-6：坏件进 .bad 不入库；exportAll 形状稳定（跨引擎交换契约）', (t) => {
  const ws = newWS(t)
  const repo = createWorkStoreRepository({ store: ws, dir: tmpDir(t) })
  fs.writeFileSync(path.join(repo.inboxDir, 'bad.json'), '{oops')
  assert.equal(repo.importInbox(), 0)
  assert.equal(repo.count, 0)
  const done = fs.readdirSync(path.join(repo.inboxDir, 'done'))
  assert.ok(done.some((f) => f.endsWith('.bad')), '坏件归档 .bad')
  repo.add({ name: '导出件', code: '// export' })
  const exp = repo.exportAll()
  assert.equal(exp.schema, 2)
  assert.ok(typeof exp.exported_at === 'string')
  assert.equal(exp.works.length, 1)
  assert.equal(exp.works[0].code, '// export')
  assert.ok('session' in exp.works[0], '导出含 session 槽（与 JSON 引擎同形）')
})