/**
 * Phase 1 抽层单元测试：wire / render / inbox / mirror-index / repository 契约，
 * 以及 work-store 桥的分页取全量（过去硬截断 500）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { localWire, workstoreWire, decoratorNum, categoryOfItem, launchRuntime, WS_ID_BASE } from '../lib/wire.mjs'
import { wrapHtml, wrapSession, defaultContinueUrl } from '../lib/render.mjs'
import { inboxCandidates, parseInboxFile, archiveInbox } from '../lib/inbox.mjs'
import { createMirrorIndex } from '../lib/mirror-index.mjs'
import { createJsonRepository } from '../lib/repository.mjs'
import { createStore } from '../lib/store.mjs'
import { createWorkStoreSource } from '../lib/workstore.mjs'
import { createWorkStore } from '@capyclaw/work-store/src'

function tmp(prefix = 'layers-test-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }

/* ---------------- wire：两份映射合并后的字段契约 ---------------- */

test('wire.localWire：本地作品字段契约（原 buildItem 语义）', () => {
  const it = localWire({ name: '测试', description: 'a  b\nc', html: '<p>x</p>' }, 900001, 1700000000000)
  assert.equal(it.id, 900001)
  assert.equal(it.ref, 'LOCAL-900001')
  assert.equal(it.local_kind, 'work')
  assert.equal(it.is_favorited, true)
  assert.equal(it.delivery_adopted, false)
  assert.equal(it.author_avatar, 'emoji:📦')
  assert.equal(it.brief, 'a b c')
  assert.equal(it.code_url, '/api/local/works/900001/code')
  assert.equal(it.launch.runtime.contract, 'work-v1')
  assert.equal(it.launch.runtime.work_ref, 'LOCAL-900001')
  assert.equal(it.status, 3)
  assert.equal(it.item_type, 'works')
  assert.equal(it.ingest_key, '')
  const sess = localWire({ name: '会话', session: { sessionId: 's1', messages: [] } }, 900002, 1700000000000)
  assert.equal(sess.local_kind, 'session')
  assert.equal(sess.emoji, '💬')
})

test('wire.workstoreWire：work-store 作品字段契约（原 toItem 语义）', () => {
  const work = {
    id: 'ppt:deck:s1', suite: 'ppt', kind: 'deck', sessionId: 's1',
    title: '', brief: '简介', tags: ['PPT'], status: 1,
    createdAt: 1700000000000, updatedAt: 1700000000000, currentVersion: 2, meta: {},
  }
  const it = workstoreWire({ work, id: WS_ID_BASE, title: '海洋' })
  assert.equal(it.id, WS_ID_BASE)
  assert.equal(it.name, '海洋')
  assert.equal(it.local_kind, 'workstore')
  assert.equal(it.is_favorited, false)
  assert.equal(it.delivery_adopted, true)
  assert.equal(it.author_avatar, 'emoji:🗂️')
  assert.equal(it.category, 'ppt')
  assert.equal(it.work_id, 'ppt:deck:s1')
  assert.deepEqual(it.view, { kind: 'code', decorator: 'WORKS-3686@15', source: '%%%WORKS-WORKFLOW-SOURCE%%%' })
  assert.match(it.code_url, /^\/api\/works\/works\/700000\/version\/1\/js$/)
  const pre = workstoreWire({
    work: { ...work, suite: 'ddr0', meta: { ddr0: { id: 3904, category: 'game', decorator: 'WORKS-3904@1' } } },
    id: WS_ID_BASE + 1, title: '预装',
  })
  assert.equal(pre.local_kind, 'preinstalled')
  assert.equal(pre.ddr0_id, 3904)
  assert.equal(pre.category, 'game')
})

test('wire.decoratorNum / categoryOfItem / launchRuntime', () => {
  assert.equal(decoratorNum('WORKS-3686@15'), 3686)
  assert.equal(decoratorNum(''), 0)
  assert.equal(categoryOfItem({ category: 'excel' }), 'excel')
  assert.equal(categoryOfItem({ view: { decorator: 'WORKS-3684@1' } }), 'word')
  assert.equal(categoryOfItem({ tags: ['游戏', '其它'] }), 'game')
  const rt = launchRuntime({ workRef: 'LOCAL-1', codeUrl: '/x.js', decorator: 'WORKS-3686@15' })
  assert.equal(rt.type, 'runtime')
  assert.equal(rt.runtime.contract, 'work-v1')
  assert.equal(rt.runtime.decorator, 'WORKS-3686@15')
})

/* ---------------- render：表现层模板 ---------------- */

test('render.wrapHtml 转义 < 防注入；wrapSession 含继续对话按钮', () => {
  const code = wrapHtml('<script>alert(1)</script>')
  assert.ok(!code.includes('<script>alert'))
  assert.ok(code.includes('\\u003c'))
  assert.ok(code.includes('Work.register'))
  const sess = wrapSession({ sessionId: 's9', messages: [{ role: 'user', content: '你好' }], continueUrl: 'http://x/?session=s9' })
  assert.ok(sess.includes('你好'))
  assert.ok(sess.includes('http://x/?session=s9'))
  assert.equal(defaultContinueUrl({ sessionId: 's9', continueUrl: 'http://custom/' }), 'http://custom/')
  const prev = process.env.DSH_WEB_URL
  process.env.DSH_WEB_URL = 'http://dsh.local'
  try {
    assert.equal(defaultContinueUrl({ sessionId: 's9' }), 'http://dsh.local/?session=s9')
  } finally {
    if (prev === undefined) delete process.env.DSH_WEB_URL
    else process.env.DSH_WEB_URL = prev
  }
})

/* ---------------- inbox：摄入协议 ---------------- */

test('inbox：候选过滤 .part/隐藏/非白名单；解析与幂等键；归档', () => {
  const dir = tmp()
  const done = path.join(dir, 'done')
  fs.mkdirSync(done)
  fs.writeFileSync(path.join(dir, 'a.json'), '{"name":"A"}')
  fs.writeFileSync(path.join(dir, 'b.html'), '<p>b</p>')
  fs.writeFileSync(path.join(dir, 'c.js'), 'var x=1')
  fs.writeFileSync(path.join(dir, 'd.txt'), 'skip')
  fs.writeFileSync(path.join(dir, 'e.json.part'), '{"half":')
  fs.writeFileSync(path.join(dir, '.hidden.json'), '{}')
  const names = inboxCandidates(dir).map((c) => c.name).sort()
  assert.deepEqual(names, ['a.json', 'b.html', 'c.js'])

  const a = parseInboxFile(path.join(dir, 'a.json'), 'a.json')
  assert.equal(a.input.name, 'A')
  assert.match(a.key, /^[0-9a-f]{64}$/)
  const again = parseInboxFile(path.join(dir, 'a.json'), 'a.json')
  assert.equal(again.key, a.key) // 同内容同键
  fs.writeFileSync(path.join(dir, 'k.json'), '{"name":"K","idempotency_key":"explicit-1"}')
  assert.equal(parseInboxFile(path.join(dir, 'k.json'), 'k.json').key, 'explicit-1')
  const b = parseInboxFile(path.join(dir, 'b.html'), 'b.html')
  assert.equal(b.input.html, '<p>b</p>')
  assert.equal(b.input.name, 'b')
  const c = parseInboxFile(path.join(dir, 'c.js'), 'c.js')
  assert.equal(c.input.code, 'var x=1')

  archiveInbox(done, path.join(dir, 'a.json'), 'a.json')
  assert.ok(!fs.existsSync(path.join(dir, 'a.json')))
  assert.equal(fs.readdirSync(done).length, 1)
  archiveInbox(done, path.join(dir, 'b.html'), 'b.html', { bad: true })
  assert.ok(fs.readdirSync(done).some((n) => n.endsWith('.bad')))
})

/* ---------------- mirror-index：单一清单索引 ---------------- */

function fakeMirrorDir() {
  const dir = tmp('mirror-idx-')
  fs.mkdirSync(path.join(dir, 'files'))
  fs.writeFileSync(path.join(dir, 'files', '00001.js'), '/* DEC */')
  fs.writeFileSync(path.join(dir, 'files', '00002.js'), '/* CODE */')
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify([
    { key: 'k1', method: 'GET', path: '/api/works/works/3686/version/15/js', status: 200, file: '00001.js', size: 8 },
    { key: 'k2', method: 'GET', path: '/api/works/works/3904/version/1/js', status: 200, file: '00002.js', size: 9 },
    { key: 'k3', method: 'GET', path: '/api/works/works/3904/version/1/js', status: 500, file: '00002.js', size: 9 },
  ]))
  return dir
}

test('mirror-index：bundles O(1) 取码；status≠200 不入索引；缺目录降级', () => {
  const idx = createMirrorIndex(fakeMirrorDir())
  assert.equal(idx.enabled, true)
  assert.equal(idx.codeFor(3686, ['js', 'decorator.js']).toString(), '/* DEC */')
  assert.equal(idx.codeFor(3904, ['js']).toString(), '/* CODE */')
  assert.equal(idx.codeFor(9999, ['js']), null)
  assert.equal(idx.codeFor(3686, ['decorator.js']), null)
  const s = idx.load()
  assert.ok(s.exact.size >= 2)
  const entry = s.byPath.get('/api/works/works/3904/version/1/js')
  assert.ok(entry)
  assert.equal(idx.readFile(entry).toString(), '/* CODE */')
  const missing = createMirrorIndex(path.join(tmp(), 'no-such-dir'))
  assert.equal(missing.enabled, false)
  assert.equal(missing.codeFor(1, ['js']), null)
})

/* ---------------- repository：契约薄缝 ---------------- */

test('repository：createJsonRepository 委托全部契约方法', () => {
  const dir = tmp('repo-test-')
  const repo = createJsonRepository(createStore({ dir }))
  assert.equal(repo.dir, dir)
  assert.equal(repo.count, 0)
  const item = repo.add({ name: 'R', code: 'var r=1' })
  assert.equal(repo.count, 1)
  assert.equal(repo.get(item.id).name, 'R')
  assert.equal(repo.code(item.id).toString(), 'var r=1')
  assert.deepEqual(repo.list().map((x) => x.id), [item.id])
  assert.equal(repo.search('R').length, 1)
  const exported = repo.exportAll()
  const dir2 = tmp('repo-test2-')
  const repo2 = createJsonRepository(createStore({ dir: dir2 }))
  assert.equal(repo2.importAll(exported), 1)
  assert.equal(repo2.importAll(exported), 0) // 幂等
  assert.equal(repo.remove(item.id), true)
  assert.equal(repo.count, 0)
})

/* ---------------- work-store 桥：分页取全量（>500 不再静默截断） ---------------- */

test('workstore.listItems 分页取全量：501 件作品一条不丢', () => {
  const home = tmp('ws-page-home-')
  const ws = createWorkStore({ env: { DSH_HOME: home } })
  for (let i = 0; i < 501; i += 1) {
    ws.ensureWork({ suite: 'ppt', kind: 'deck', sessionId: `page-${i}`, title: `作品${i}` })
  }
  ws.close()
  const src = createWorkStoreSource({ dir: tmp('ws-page-dir-'), env: { DSH_HOME: home }, standalone: true })
  const items = src.listItems()
  assert.equal(items.length, 501)
  assert.equal(new Set(items.map((x) => x.id)).size, 501)
  assert.ok(items.every((x) => x.id >= WS_ID_BASE))
  src.close()
})
