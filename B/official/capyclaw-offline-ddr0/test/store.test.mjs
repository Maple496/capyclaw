/**
 * store.mjs 持久化核心回归（Phase 0 稳定性加固验收）。
 *
 * 覆盖：CRUD 往返 / 版本 / 会话 / 墓碑删除与 id 不回用 / 跨进程锁 fail-closed
 * 与死锁抢占 / 多进程并发入库不丢写 / 写失败向上抛 / 启动自愈 / inbox 摄入协议
 * （.part 完成标记、sha256 与显式键幂等、坏件 .bad）/ 导出导入幂等 / 索引损坏
 * 三级回退 / atomic 写工具。
 *
 * 跑法：node --test --test-isolation=none test/*.test.mjs（包内 npm test）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createStore } from '../lib/store.mjs'
import { writeFileAtomic, writeJsonAtomic } from '../lib/atomic.mjs'

const STORE_PATH = fileURLToPath(new URL('../lib/store.mjs', import.meta.url))

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddr0-store-'))
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  return dir
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function plantLock(dir, holder) {
  const lockDir = path.join(dir, '.lock')
  fs.mkdirSync(lockDir, { recursive: true })
  if (holder) fs.writeFileSync(path.join(lockDir, 'holder.json'), JSON.stringify(holder), 'utf8')
  return lockDir
}

// ---- 基础 CRUD ----

test('add/get/code 往返：id 单调、ref 唯一、代码逐字节一致', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const code = '// hello\nconsole.log(1)\n'
  const item = store.add({ name: '测试作品', code, description: 'desc', tags: '工具' })
  assert.ok(item.id > 900000)
  assert.equal(item.ref, `LOCAL-${item.id}`)
  assert.equal(item.name, '测试作品')
  assert.equal(item.ingest_key, '')
  assert.equal(store.count, 1)
  assert.deepEqual(store.get(item.id), item)
  assert.equal(store.code(item.id).toString('utf8'), code)
  const second = store.add({ name: '第二个', code: '// 2' })
  assert.ok(second.id > item.id)
  assert.equal(store.count, 2)
})

test('add 无 code/html/session 抛 E_NO_CODE；html 自动包装', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  assert.throws(() => store.add({ name: '空' }), (e) => e.code === 'E_NO_CODE')
  const item = store.add({ name: '页面', html: '<h1>hi</h1>' })
  const code = store.code(item.id).toString('utf8')
  assert.ok(code.includes('Work.register') || code.includes('work-v1') || code.includes('srcdoc'))
})

test('session 型作品：会话落盘、消息追加、continueUrl 生成', (t) => {
  const prevWebUrl = process.env.DSH_WEB_URL
  process.env.DSH_WEB_URL = 'http://dsh.local'
  t.after(() => {
    if (prevWebUrl === undefined) delete process.env.DSH_WEB_URL
    else process.env.DSH_WEB_URL = prevWebUrl
  })
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const item = store.add({
    name: '会话',
    session: { messages: [{ role: 'user', content: '你好' }], model: 'test', sessionId: 'sess-1' },
  })
  assert.equal(item.local_kind, 'session')
  const session = store.readSession(item.id)
  assert.equal(session.messages.length, 1)
  assert.ok(typeof session.continueUrl === 'string' && session.continueUrl.length > 0)
  const updated = store.addMessages(item.id, [{ role: 'assistant', content: '你好！' }])
  assert.ok(updated)
  assert.equal(store.readSession(item.id).messages.length, 2)
  assert.equal(store.addMessages(999999, []), null)
})

test('update：旧版本留存、版本号递增、按版本取码', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const item = store.add({ name: 'v', code: '// v1' })
  const updated = store.update(item.id, { code: '// v2', name: 'v2名' })
  assert.equal(updated.latest_version, 2)
  assert.equal(updated.name, 'v2名')
  assert.equal(store.code(item.id).toString('utf8'), '// v2')
  assert.equal(store.code(item.id, 1).toString('utf8'), '// v1')
  const versions = store.versions(item.id)
  assert.deepEqual(versions.map((v) => v.version), [2, 1])
  assert.equal(versions[0].current, true)
  assert.equal(store.update(999999, { code: '// x' }), null)
})

// ---- 删除：墓碑序 + id 不回用 + 启动自愈 ----

test('remove：文件清干净、墓碑落盘、id 永不回用、重启不复活', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const a = store.add({ name: 'A', code: '// a' })
  store.update(a.id, { code: '// a2' }) // 产生历史版本文件
  assert.equal(store.remove(a.id), true)
  assert.equal(store.remove(a.id), false)
  assert.equal(store.get(a.id), null)
  assert.equal(fs.existsSync(path.join(dir, 'code', `${a.id}.js`)), false)
  assert.equal(fs.existsSync(path.join(dir, 'code', `${a.id}.v1.js`)), false)
  const meta = readJson(path.join(dir, 'meta.json'))
  assert.ok(meta.deleted.includes(a.id))
  const b = store.add({ name: 'B', code: '// b' })
  assert.ok(b.id > a.id, '删除后 id 不回用')
  // 重启：索引/文件都不复活
  const reopened = createStore({ dir })
  assert.equal(reopened.get(a.id), null)
  assert.equal(reopened.count, 1)
})

test('崩溃窗口自愈：墓碑已落但索引未落 → 启动清扫过滤条目并清孤儿文件', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const a = store.add({ name: 'A', code: '// a' })
  // 模拟 remove 中途崩溃：只写了墓碑，索引与码文件还在
  const metaFile = path.join(dir, 'meta.json')
  const meta = readJson(metaFile)
  meta.deleted = [a.id]
  fs.writeFileSync(metaFile, JSON.stringify(meta), 'utf8')
  assert.ok(store.get(a.id), '崩溃前索引仍有条目')
  const reopened = createStore({ dir })
  assert.equal(reopened.get(a.id), null)
  assert.equal(fs.existsSync(path.join(dir, 'code', `${a.id}.js`)), false)
  assert.deepEqual(readJson(metaFile).deleted, [], '清干净后墓碑回收')
})

test('reconcile 不复活墓碑 id：孤儿码文件被清扫而非补回索引', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const a = store.add({ name: 'A', code: '// a' })
  store.remove(a.id)
  // 模拟「索引已落但文件未清」的崩溃残留：手动放回孤儿码文件，墓碑仍在
  const metaFile = path.join(dir, 'meta.json')
  const meta = readJson(metaFile)
  meta.deleted = [a.id]
  fs.writeFileSync(metaFile, JSON.stringify(meta), 'utf8')
  fs.writeFileSync(path.join(dir, 'code', `${a.id}.js`), '// orphan', 'utf8')
  const reopened = createStore({ dir })
  assert.equal(reopened.get(a.id), null)
  assert.equal(fs.existsSync(path.join(dir, 'code', `${a.id}.js`)), false)
})

// ---- 跨进程锁 ----

test('锁竞争 fail-closed：活持有者的锁等满超时抛 E_LOCK_BUSY，绝不无锁写', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  plantLock(dir, { pid: process.pid, ts: Date.now(), token: 'other' })
  const start = Date.now()
  assert.throws(() => store.add({ name: 'x', code: '// x' }), (e) => e.code === 'E_LOCK_BUSY')
  const elapsed = Date.now() - start
  assert.ok(elapsed >= 2900, `应等满 ~3s 超时，实际 ${elapsed}ms`)
  assert.equal(store.count, 0, '超时后不得无锁写入')
  fs.rmSync(path.join(dir, '.lock'), { recursive: true, force: true })
  assert.ok(store.add({ name: 'x', code: '// x' }).id > 900000)
})

test('无 holder 的新锁同样 fail-closed（不抢占未知持有者）', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  plantLock(dir, null) // 只有目录，mtime 是现在
  assert.throws(() => store.add({ name: 'x', code: '// x' }), (e) => e.code === 'E_LOCK_BUSY')
  assert.equal(store.count, 0)
})

test('死进程持有者：锁被抢占，写入成功', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  assert.ok(Number.isInteger(dead.pid) && dead.pid > 0)
  plantLock(dir, { pid: dead.pid, ts: Date.now(), token: 'dead' })
  const start = Date.now()
  const item = store.add({ name: 'x', code: '// x' })
  assert.ok(item.id > 900000)
  assert.ok(Date.now() - start < 2900, '死锁应立即抢占而非等超时')
  assert.equal(fs.existsSync(path.join(dir, '.lock')), false, '写完锁要释放')
})

test('无 holder 的陈旧锁（>30s）按 mtime 抢占', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const lockDir = plantLock(dir, null)
  const past = new Date(Date.now() - 60000)
  fs.utimesSync(lockDir, past, past)
  const item = store.add({ name: 'x', code: '// x' })
  assert.ok(item.id > 900000)
})

test('4 进程 × 10 并发入库：40 条全在、id 唯一、无丢失', async (t) => {
  const dir = tmpDir(t)
  const workerFile = path.join(dir, 'worker.mjs')
  fs.writeFileSync(workerFile, [
    `import { createStore } from ${JSON.stringify(pathToFileURL(STORE_PATH).href)}`,
    'const [dir, tag] = process.argv.slice(2)',
    'const store = createStore({ dir })',
    'for (let i = 0; i < 10; i++) store.add({ name: `${tag}-${i}`, code: `// ${tag} ${i}` })',
    "console.log('done')",
  ].join('\n'), 'utf8')
  // stdio 全 ignore：受限沙箱里管道捕获会 EPERM，退出码足以判定成败。
  const children = [0, 1, 2, 3].map((w) => spawn(process.execPath, [workerFile, dir, `w${w}`], {
    stdio: 'ignore',
  }))
  const results = await Promise.all(children.map((child) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('worker 超时')) }, 30000)
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('exit', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve() : reject(new Error(`worker 退出码 ${code}`))
    })
  })))
  assert.equal(results.length, 4)
  const store = createStore({ dir })
  const items = store.list()
  assert.equal(items.length, 40)
  assert.equal(new Set(items.map((x) => x.id)).size, 40)
  assert.equal(new Set(items.map((x) => x.name)).size, 40)
  for (const item of items) {
    assert.equal(store.code(item.id).toString('utf8'), `// ${item.name.replace('-', ' ')}`)
  }
})

// ---- 写失败向上抛 ----

test('meta 写盘失败：add 向上抛、索引不沾半成品、无 tmp 残留', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  store.add({ name: '先有一条', code: '// ok' })
  const metaFile = path.join(dir, 'meta.json')
  fs.rmSync(metaFile)
  fs.mkdirSync(metaFile) // 占成目录 → rename 必失败
  assert.throws(() => store.add({ name: '坏', code: '// bad' }))
  assert.equal(store.count, 1, '失败不得留下半成品条目')
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')).length, 0)
  fs.rmSync(metaFile, { recursive: true, force: true })
  assert.ok(store.add({ name: '恢复', code: '// ok2' }).id > 900000)
})

// ---- inbox 摄入协议 ----

test('inbox：.part 与隐藏文件不读；rename 完成后才入库', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const inbox = store.inboxDir
  const payload = JSON.stringify({ name: '投递', code: '// drop' })
  fs.writeFileSync(path.join(inbox, 'x.json.part'), payload, 'utf8')
  fs.writeFileSync(path.join(inbox, '.hidden.json'), payload, 'utf8')
  assert.equal(store.importInbox(), 0)
  assert.equal(store.count, 0)
  assert.ok(fs.existsSync(path.join(inbox, 'x.json.part')))
  fs.renameSync(path.join(inbox, 'x.json.part'), path.join(inbox, 'x.json'))
  assert.equal(store.importInbox(), 1)
  assert.equal(store.count, 1)
  assert.equal(fs.existsSync(path.join(inbox, 'x.json')), false)
  assert.equal(fs.readdirSync(path.join(inbox, 'done')).length, 1)
})

test('inbox：同内容重复投递只归档不入库（sha256 幂等）', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const payload = JSON.stringify({ name: '重复', code: '// dup' })
  fs.writeFileSync(path.join(store.inboxDir, 'a.json'), payload, 'utf8')
  assert.equal(store.importInbox(), 1)
  const key = store.list()[0].ingest_key
  assert.match(key, /^[0-9a-f]{64}$/)
  fs.writeFileSync(path.join(store.inboxDir, 'b.json'), payload, 'utf8')
  assert.equal(store.importInbox(), 0, '重复投递不入库')
  assert.equal(store.count, 1)
  assert.equal(fs.existsSync(path.join(store.inboxDir, 'b.json')), false, '但会归档')
})

test('inbox：显式 idempotency_key 跨内容去重', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  fs.writeFileSync(path.join(store.inboxDir, 'k1.json'),
    JSON.stringify({ name: 'K1', code: '// k1', idempotency_key: 'fixed' }), 'utf8')
  fs.writeFileSync(path.join(store.inboxDir, 'k2.json'),
    JSON.stringify({ name: 'K2', code: '// k2', idempotency_key: 'fixed' }), 'utf8')
  assert.equal(store.importInbox(), 1)
  assert.equal(store.count, 1)
})

test('inbox：坏 JSON 进 .bad；html/js 扩展名按类型包装', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  fs.writeFileSync(path.join(store.inboxDir, 'bad.json'), '{oops', 'utf8')
  fs.writeFileSync(path.join(store.inboxDir, 'page.html'), '<p>hi</p>', 'utf8')
  fs.writeFileSync(path.join(store.inboxDir, 'script.js'), '// raw js', 'utf8')
  assert.equal(store.importInbox(), 2)
  const done = fs.readdirSync(path.join(store.inboxDir, 'done'))
  assert.ok(done.some((n) => n.endsWith('.bad')))
  assert.equal(store.search('page').length, 1)
  assert.equal(store.code(store.search('script')[0].id).toString('utf8'), '// raw js')
})

// ---- 导出 / 导入 ----

test('exportAll/importAll 往返一致；同一份导出重复导入不翻倍', (t) => {
  const dir1 = tmpDir(t)
  const dir2 = tmpDir(t)
  const s1 = createStore({ dir: dir1 })
  s1.add({ name: '甲', code: '// 甲' })
  s1.add({ name: '会话乙', session: { messages: [{ role: 'user', content: 'hi' }], sessionId: 's2' } })
  const data = s1.exportAll()
  assert.equal(data.works.length, 2)
  assert.ok(data.works.every((w) => typeof w.code === 'string' && w.code.length > 0))
  const s2 = createStore({ dir: dir2 })
  assert.equal(s2.importAll(data), 2)
  assert.equal(s2.count, 2)
  assert.equal(s2.importAll(data), 0, '重复导入幂等')
  assert.equal(s2.count, 2)
})

// ---- 索引损坏三级回退 ----

test('主索引损坏回退 .bak；双坏从 code/ 重建', (t) => {
  const dir = tmpDir(t)
  const store = createStore({ dir })
  const a = store.add({ name: 'A', code: '// a' })
  const b = store.add({ name: 'B', code: '// b' })
  const worksFile = path.join(dir, 'works.json')
  fs.writeFileSync(worksFile, '{corrupt', 'utf8')
  const recovered = createStore({ dir })
  assert.equal(recovered.count, 2, 'bak + reconcile 补齐')
  assert.ok(recovered.get(a.id) && recovered.get(b.id))
  fs.writeFileSync(worksFile, '{corrupt', 'utf8')
  fs.writeFileSync(`${worksFile}.bak`, '{corrupt', 'utf8')
  const rebuilt = createStore({ dir })
  assert.equal(rebuilt.count, 2)
  assert.equal(rebuilt.get(a.id).name, `本地作品 ${a.id}`)
  assert.equal(rebuilt.code(a.id).toString('utf8'), '// a')
})

// ---- atomic 写工具 ----

test('writeFileAtomic：成功无 tmp 残留；失败向上抛且清 tmp', (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'target.txt')
  writeFileAtomic(file, 'hello')
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello')
  writeFileAtomic(file, Buffer.from('binary'))
  assert.equal(fs.readFileSync(file, 'utf8'), 'binary')
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')).length, 0)
  const dirTarget = path.join(dir, 'iamdir')
  fs.mkdirSync(dirTarget)
  assert.throws(() => writeFileAtomic(dirTarget, 'x'))
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')).length, 0)
  const jsonFile = path.join(dir, 'obj.json')
  writeJsonAtomic(jsonFile, { a: 1, b: [2, 3] })
  assert.deepEqual(readJson(jsonFile), { a: 1, b: [2, 3] })
})
