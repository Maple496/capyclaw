/**
 * WorkspaceBackend checkpoint 投影通用化（M5 / P2-14 同族）。
 * 内核只产出通用会话信封，不硬编码 slides/deck 等业务名词；
 * 业务字段由套件适配层经 project(payload, base) 叠加（构造期或 per-call）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WorkspaceBackend } from '../src/workspace/manager.mjs'

function fakeClient() {
  const files = new Map()
  return {
    put: () => {},
    get: (_w, k) => files.get(k) ?? null,
    getJson: (_w, k) => files.get(k) ?? null,
    putJson: (_w, k, v) => { files.set(k, v); return { ok: true } },
    append: () => {},
    list: () => [...files.keys()].map((key) => ({ key })),
    _files: files,
  }
}

const PPT_PAYLOAD = {
  name: 'm1', seq: 2, appliedSeq: 1, pending: true, title: '演示',
  slides: 5, deck: { title: '演示', slides: [1, 2, 3, 4, 5] },
  createdAt: '2026-01-01T00:00:00.000Z', meta: { by: 'ppt' },
}

test('listCheckpoints 默认只返回通用信封，不含 slides/deck 业务名词', () => {
  const backend = new WorkspaceBackend({ client: fakeClient() })
  backend.writeCheckpoint('m1', PPT_PAYLOAD)
  const [cp] = backend.listCheckpoints()
  assert.equal(cp.name, 'm1')
  assert.equal(cp.seq, 2)
  assert.equal(cp.appliedSeq, 1)
  assert.equal(cp.pending, true)
  assert.equal(cp.title, '演示')
  assert.equal(cp.createdAt, PPT_PAYLOAD.createdAt)
  assert.deepEqual(cp.meta, { by: 'ppt' })
  assert.equal('slides' in cp, false, '通用信封不得硬编码 slides')
  assert.equal('deck' in cp, false, '通用信封不得硬编码 deck')
})

test('构造期 project 只返回扩展字段，backend 合并 base（name/createdAt/meta 不丢）', () => {
  // 与 dw projectCheckpoint 约定一致：projector 只产出扩展字段，base 由 backend 合并
  const project = (payload) => ({
    slides: Array.isArray(payload.deck?.slides) ? payload.deck.slides.length : 0,
  })
  const backend = new WorkspaceBackend({ client: fakeClient(), project })
  backend.writeCheckpoint('m1', PPT_PAYLOAD)
  const [cp] = backend.listCheckpoints()
  assert.equal(cp.slides, 5)
  assert.equal(cp.name, 'm1', 'base.name 必须由 backend 合并保留')
  assert.equal(cp.createdAt, PPT_PAYLOAD.createdAt, 'base.createdAt 必须保留')
  assert.deepEqual(cp.meta, { by: 'ppt' }, 'base.meta 必须保留')
})

test('per-call opts.project 覆盖构造期 project（扩展字段约定）', () => {
  const backend = new WorkspaceBackend({ client: fakeClient(), project: () => ({ tag: 'ctor' }) })
  backend.writeCheckpoint('m1', PPT_PAYLOAD)
  const [cp] = backend.listCheckpoints({ project: () => ({ tag: 'call' }) })
  assert.equal(cp.tag, 'call')
  assert.equal(cp.name, 'm1')
})

test('readCheckpoint 只校验载荷存在，不再要求 payload.deck', () => {
  const backend = new WorkspaceBackend({ client: fakeClient() })
  // 无 deck 的通用载荷也能读（业务形状校验下沉套件适配层 / DocumentSession.documentKey）
  backend.writeCheckpoint('plain', { name: 'plain', seq: 1, createdAt: '2026-01-01T00:00:00.000Z' })
  assert.equal(backend.readCheckpoint('plain').name, 'plain')
  assert.throws(() => backend.readCheckpoint('missing'), /checkpoint 内容损坏/)
})
