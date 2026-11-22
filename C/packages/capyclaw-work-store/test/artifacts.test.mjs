/**
 * 产物信封（artifacts / workStore.artifacts，schema 3 / API 1.2.0）。
 * 规范见 docs/suite-interop-standard.md §B。覆盖：
 *   引用规范化（@asset/@media 别名/非法）· 注册校验 · 谱系版本自增 · 查询面 ·
 *   软删 · URL 展开 · 谱系链 · 引用交接往返（interop）· v2→v3 迁移。
 * 跑法：node --test --test-isolation=none test/*.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  createWorkStore, openWorkDb, SCHEMA_VERSION,
  normalizeAssetRef, assetIdOf, normalizeEnvelopeInput, makeArtifactId, ARTIFACT_TYPES,
  registerBytesArtifact, registerFileArtifact, materializeArtifact,
} from '../src/index.mjs'

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ws-art-')) }
function fresh(t) {
  const dir = tmp()
  const store = createWorkStore({ dir })
  t.after(() => { try { store.close() } catch { /* 已关 */ } })
  return { dir, store }
}
const SHA = (s) => createHash('sha256').update(s).digest('hex')
const REF = (s) => `@asset/${SHA(s)}`

/** 内存 blob 仓，模拟 ctx.assets.put/get（内容寻址）。 */
function fakeAssets() {
  const blobs = new Map()
  return {
    blobs,
    put: async (buf) => { const id = SHA(buf); blobs.set(id, Buffer.from(buf)); return { id } },
    get: async (id) => ({ data: blobs.get(id), contentType: 'application/octet-stream' }),
  }
}

/* ---------------- 引用规范化 ---------------- */

test('normalizeAssetRef：@asset 大写转小写、@media 别名归一、非法抛错', () => {
  const sha = SHA('x')
  assert.equal(normalizeAssetRef(`@asset/${sha.toUpperCase()}`), `@asset/${sha}`)
  assert.equal(normalizeAssetRef(`@media/${sha}`), `@asset/${sha}`)
  assert.equal(assetIdOf(`@media/${sha}`), sha)
  assert.throws(() => normalizeAssetRef('http://evil/x'), /非法 assetRef/)
  assert.throws(() => normalizeAssetRef('@asset/short'), /非法 assetRef/)
})

test('normalizeEnvelopeInput：未知类型/缺引用抛错，缺省 MIME 按词表', () => {
  assert.throws(() => normalizeEnvelopeInput({ type: 'exe', assetRef: REF('a') }), /未知产物类型/)
  assert.throws(() => normalizeEnvelopeInput({ type: 'pptx' }), /非法 assetRef/)
  const n = normalizeEnvelopeInput({ type: 'pptx', assetRef: REF('a') })
  assert.equal(n.mime, ARTIFACT_TYPES.pptx)
  assert.equal(n.version, undefined, 'version 由存储层补')
  assert.match(makeArtifactId(), /^art_[a-f0-9]{20}$/)
})

/* ---------------- 注册 + 谱系版本 ---------------- */

test('registerArtifact：基本注册，version=1，lineage.root 自指', (t) => {
  const { store } = fresh(t)
  const env = store.registerArtifact({ type: 'pptx', assetRef: REF('deck'), title: '季度汇报', producer: 'ppt_export_pptx', producerSuite: 'ppt', sessionId: 's1' })
  assert.match(env.artifactId, /^art_/)
  assert.equal(env.version, 1)
  assert.equal(env.type, 'pptx')
  assert.equal(env.mime, ARTIFACT_TYPES.pptx)
  assert.equal(env.lineage.root, env.artifactId)
  assert.equal(env.producerSuite, 'ppt')
  assert.deepEqual(store.getArtifact(env.artifactId), env)
})

test('registerArtifact：workId 软引用须存在，且索引进 work_assets(role=artifact)', (t) => {
  const { store } = fresh(t)
  assert.throws(() => store.registerArtifact({ type: 'image', assetRef: REF('i'), workId: 'nope:work:1' }), /作品不存在/)
  const work = store.ensureWork({ suite: 'ppt', kind: 'work', sessionId: 's1' })
  const env = store.registerArtifact({ type: 'image', assetRef: REF('i'), workId: work.id })
  const assets = store.listAssets(work.id)
  assert.ok(assets.some((a) => a.assetId === SHA('i') && a.role === 'artifact'))
  assert.equal(env.workId, work.id)
})

test('registerArtifact：lineage.parent 触发版本自增并继承 root', (t) => {
  const { store } = fresh(t)
  const v1 = store.registerArtifact({ type: 'pptx', assetRef: REF('v1') })
  const v2 = store.registerArtifact({ type: 'pptx', assetRef: REF('v2'), lineage: { parent: v1.artifactId, stepId: 'step-2' } })
  const v3 = store.registerArtifact({ type: 'pptx', assetRef: REF('v3'), lineage: { parent: v2.artifactId } })
  assert.equal(v2.version, 2)
  assert.equal(v3.version, 3)
  assert.equal(v2.lineage.root, v1.artifactId)
  assert.equal(v3.lineage.root, v1.artifactId)
  assert.equal(v2.lineage.stepId, 'step-2')
})

/* ---------------- 查询面 ---------------- */

test('listArtifacts：type/session/suite/全文 筛选 + 排序 + 分页 total', (t) => {
  const { store } = fresh(t)
  store.registerArtifact({ type: 'pptx', assetRef: REF('a'), title: 'Alpha 汇报', producerSuite: 'ppt', sessionId: 's1' })
  store.registerArtifact({ type: 'image', assetRef: REF('b'), title: 'Beta 配图', producerSuite: 'browser', sessionId: 's1' })
  store.registerArtifact({ type: 'pptx', assetRef: REF('c'), title: 'Gamma', producerSuite: 'ppt', sessionId: 's2' })
  assert.equal(store.listArtifacts({ type: 'pptx' }).total, 2)
  assert.equal(store.listArtifacts({ sessionId: 's1' }).total, 2)
  assert.equal(store.listArtifacts({ producerSuite: 'browser' }).total, 1)
  assert.equal(store.listArtifacts({ query: '汇报' }).total, 1)
  const page = store.listArtifacts({ sort: 'title', limit: 2, offset: 0 })
  assert.equal(page.total, 3)
  assert.equal(page.items.length, 2)
  assert.equal(page.items[0].title, 'Alpha 汇报')
  assert.equal(store.listArtifacts({ limit: 2, offset: 2 }).items.length, 1)
})

/* ---------------- 软删 + URL 展开 + 谱系链 ---------------- */

test('deleteArtifact：软删后默认列表隐藏，includeDeleted 可见', (t) => {
  const { store } = fresh(t)
  const env = store.registerArtifact({ type: 'pdf', assetRef: REF('p') })
  store.deleteArtifact(env.artifactId)
  assert.equal(store.listArtifacts({}).total, 0)
  assert.equal(store.listArtifacts({ includeDeleted: true }).total, 1)
  assert.ok(store.getArtifact(env.artifactId).deletedAt)
  assert.throws(() => store.deleteArtifact('art_missing'), /产物不存在/)
})

test('resolveArtifact：assetRef 展开成可加载 URL', (t) => {
  const { store } = fresh(t)
  const env = store.registerArtifact({ type: 'image', assetRef: REF('img') })
  const r = store.resolveArtifact(env.artifactId, '/capyclaw/ppt/')
  assert.equal(r.url, `/capyclaw/ppt/assets/${SHA('img')}`)
  assert.equal(store.resolveArtifact('art_missing', '/x/'), null)
})

test('artifactChain：根→…→当前 顺序回溯', (t) => {
  const { store } = fresh(t)
  const v1 = store.registerArtifact({ type: 'pptx', assetRef: REF('1') })
  const v2 = store.registerArtifact({ type: 'pptx', assetRef: REF('2'), lineage: { parent: v1.artifactId } })
  const v3 = store.registerArtifact({ type: 'pptx', assetRef: REF('3'), lineage: { parent: v2.artifactId } })
  const chain = store.artifactChain(v3.artifactId)
  assert.deepEqual(chain.map((e) => e.artifactId), [v1.artifactId, v2.artifactId, v3.artifactId])
})

/* ---------------- 引用交接往返（interop） ---------------- */

test('interop：字节→信封→物化本机文件 往返一致', async (t) => {
  const { store } = fresh(t)
  const assets = fakeAssets()
  const bytes = Buffer.from('PK\x03\x04 fake pptx bytes')
  const env = await registerBytesArtifact(store, assets.put, bytes, { type: 'pptx', title: 'deck', producerSuite: 'ppt', sessionId: 's1' })
  assert.equal(env.assetRef, `@asset/${SHA(bytes)}`)
  const dir = tmp()
  const { path: file, envelope } = await materializeArtifact(store, assets.get, env.artifactId, { dir })
  assert.deepEqual(fs.readFileSync(file), bytes)
  assert.equal(path.extname(file), '.pptx')
  assert.equal(envelope.artifactId, env.artifactId)
})

test('interop：registerFileArtifact 缺省 title 取文件名', async (t) => {
  const { store } = fresh(t)
  const assets = fakeAssets()
  const dir = tmp()
  const src = path.join(dir, 'report.pptx')
  fs.writeFileSync(src, 'file-content')
  const env = await registerFileArtifact(store, assets.put, src, { type: 'pptx' })
  assert.equal(env.title, 'report.pptx')
  assert.equal(env.assetRef, `@asset/${SHA('file-content')}`)
})

test('interop：缺句柄/缺注入/缺字节 抛错', async (t) => {
  const { store } = fresh(t)
  const assets = fakeAssets()
  await assert.rejects(() => registerBytesArtifact(null, assets.put, 'x', { type: 'text' }), /workStore/)
  await assert.rejects(() => registerBytesArtifact(store, null, 'x', { type: 'text' }), /putAsset/)
  await assert.rejects(() => materializeArtifact(store, assets.get, 'art_missing'), /产物不存在/)
})

/* ---------------- v2→v3 迁移 ---------------- */

test('迁移：v2 库（无 artifacts 表）开库自动升到 v3 并可注册', (t) => {
  const dir = tmp()
  const s1 = createWorkStore({ dir })
  s1.ensureWork({ suite: 'ppt', kind: 'work', sessionId: 'm1' })
  s1.close()
  // 人为退回 v2：降 schema_version 并删除 artifacts 表与索引，模拟旧库。
  const dbFile = path.join(dir, 'works.db')
  const raw = new DatabaseSync(dbFile)
  raw.exec('DROP TABLE IF EXISTS artifacts')
  raw.exec("UPDATE work_meta SET value='2' WHERE key='schema_version'")
  raw.close()
  const s2 = createWorkStore({ dir })
  t.after(() => { try { s2.close() } catch { /* 已关 */ } })
  assert.equal(SCHEMA_VERSION, 3)
  const env = s2.registerArtifact({ type: 'pptx', assetRef: REF('migrated') })
  assert.equal(env.version, 1)
  assert.equal(s2.listArtifacts({}).total, 1)
})
