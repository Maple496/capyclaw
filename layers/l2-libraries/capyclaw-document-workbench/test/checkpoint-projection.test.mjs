/**
 * checkpoint 投影通用化测试（M5 / P2-14）：
 *   - 内核默认只回通用信封 {name, ts, createdAt, size, meta}，不解析 payload 业务形状；
 *   - 套件投影 project(payload, base) 显式声明后叠加扩展字段（含旧形状兼容读）；
 *   - DocumentSession 的 shape 标签只增不破（旧格式无标签照常）；
 *   - state 损坏时从旧格式 checkpoint 恢复不依赖列表业务字段。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { FileStateBackend } from '../src/store/file-backend.mjs'
import { sessionCheckpointFields, projectCheckpoint } from '../src/store/projection.mjs'
import { createMemoryBackend } from '../src/testing/index.mjs'
import { DocumentSession } from '../src/session/index.mjs'

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dw-cp-'))

/* PPT 形状的示例投影（真实声明在套件适配层 ppt/server/store/shape.mjs）。 */
const pptProject = (p) => {
  const out = sessionCheckpointFields(p)
  const deck = p.deck && typeof p.deck === 'object' ? p.deck : null
  const title = p.title || (deck && deck.title) || ''
  if (title) out.title = title
  if (typeof p.slides === 'number') out.slides = p.slides | 0
  else if (Array.isArray(p.slides)) out.slides = p.slides.length
  else if (deck && Array.isArray(deck.slides)) out.slides = deck.slides.length
  else out.slides = 0
  return out
}

test('sessionCheckpointFields：协议字段存在才附带，兼容 applied_seq 与数组 pending', () => {
  assert.deepEqual(sessionCheckpointFields({}), {})
  assert.deepEqual(sessionCheckpointFields(null), {})
  const fields = sessionCheckpointFields({ seq: 3, applied_seq: 2, pending: [1, 2], title: 'T' })
  assert.deepEqual(fields, { seq: 3, appliedSeq: 2, pending: 2, title: 'T' })
  assert.deepEqual(sessionCheckpointFields({ seq: 1, appliedSeq: 1, pending: false }), { seq: 1, appliedSeq: 1, pending: false })
  /* 空标题不附带（不造零值） */
  assert.deepEqual(sessionCheckpointFields({ title: '' }), {})
})

test('projectCheckpoint：缺省投影原样返回 base；返回非对象不污染信封', () => {
  const base = { name: 'x', ts: 1, createdAt: 1, size: 2, meta: {} }
  assert.equal(projectCheckpoint({}, base, null), base)
  assert.equal(projectCheckpoint({}, base, () => null), base)
  assert.deepEqual(projectCheckpoint({ slides: 2 }, base, (p) => ({ slides: p.slides })), { ...base, slides: 2 })
})

test('FileStateBackend 默认通用信封：deck payload 也不解析 slides/seq/title', () => {
  const dir = tmpDir()
  const backend = new FileStateBackend(path.join(dir, 'state.json'))
  backend.writeCheckpoint('old', { name: 'old', seq: 5, title: 'T', deck: { title: 'D', slides: [1, 2] }, createdAt: '2026-01-01T00:00:00.000Z', meta: { k: 'v' } })
  const [cp] = backend.listCheckpoints()
  assert.equal(cp.name, 'old')
  assert.ok(typeof cp.ts === 'number' && cp.ts > 0)
  assert.equal(cp.createdAt, '2026-01-01T00:00:00.000Z')
  assert.ok(cp.size > 0)
  assert.deepEqual(cp.meta, { k: 'v' })
  assert.equal(cp.slides, undefined)
  assert.equal(cp.seq, undefined)
  assert.equal(cp.title, undefined)
  /* readCheckpoint 仍返回全量（旧数据可读）。 */
  assert.deepEqual(backend.readCheckpoint('old').deck.slides, [1, 2])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('FileStateBackend 套件投影：旧形状（deck.slides）与新形状（数字 slides+shape 标签）都兼容', () => {
  const dir = tmpDir()
  const backend = new FileStateBackend(path.join(dir, 'state.json'), { project: pptProject })
  /* 旧：无顶层 slides、无 shape 标签 */
  backend.writeCheckpoint('legacy', { name: 'legacy', seq: 2, deck: { title: 'D', slides: [1, 2, 3] }, createdAt: '2026-01-01T00:00:00.000Z' })
  /* 更旧：slides 本身是数组 */
  backend.writeCheckpoint('older', { name: 'older', slides: [1], createdAt: '2026-01-02T00:00:00.000Z' })
  /* 新：summary 写数字 slides + shape 标签 */
  backend.writeCheckpoint('fresh', { name: 'fresh', seq: 9, appliedSeq: 9, pending: false, shape: 'ppt.deck', title: 'N', slides: 7, createdAt: '2026-01-03T00:00:00.000Z' })
  const list = backend.listCheckpoints()
  /* createdAt 降序不变 */
  assert.deepEqual(list.map((c) => c.name), ['fresh', 'older', 'legacy'])
  const legacy = list.find((c) => c.name === 'legacy')
  assert.equal(legacy.slides, 3)
  assert.equal(legacy.seq, 2)
  assert.equal(legacy.title, 'D')
  assert.equal(list.find((c) => c.name === 'older').slides, 1)
  const fresh = list.find((c) => c.name === 'fresh')
  assert.equal(fresh.slides, 7)
  assert.equal(fresh.seq, 9)
  assert.equal(fresh.appliedSeq, 9)
  assert.equal(fresh.pending, false)
  assert.equal(fresh.title, 'N')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('createMemoryBackend 与 FileStateBackend 同契约：默认信封 + 可选投影', () => {
  const plain = createMemoryBackend()
  plain.writeCheckpoint('cp', { name: 'cp', seq: 1, slides: 4, createdAt: '2026-01-01T00:00:00.000Z' })
  const [cp] = plain.listCheckpoints()
  assert.equal(cp.name, 'cp')
  assert.ok(typeof cp.ts === 'number' && cp.size > 0)
  assert.equal(cp.slides, undefined)
  assert.equal(cp.seq, undefined)
  const projected = createMemoryBackend({ project: pptProject })
  projected.writeCheckpoint('cp', { name: 'cp', seq: 1, deck: { slides: [1, 2, 3, 4] }, createdAt: '2026-01-01T00:00:00.000Z' })
  assert.equal(projected.listCheckpoints()[0].slides, 4)
})

test('DocumentSession shape 标签：声明才写入，缺省保持旧格式；view 不含领域文档', () => {
  const tagged = new DocumentSession({
    backend: createMemoryBackend(),
    documentKey: 'deck',
    shape: 'ppt.deck',
    initialDoc: { deck: { title: 'T', slides: [{ id: 's0' }] } },
    summary: (doc) => ({ slides: doc.deck.slides.length }),
  })
  const view = tagged.checkpoint('m1')
  assert.equal(view.shape, 'ppt.deck')
  assert.equal(view.slides, 1)
  assert.equal(view.deck, undefined)
  assert.equal(tagged.readCheckpoint('m1').shape, 'ppt.deck')

  const untagged = new DocumentSession({
    backend: createMemoryBackend(),
    documentKey: 'deck',
    initialDoc: { deck: { title: '', slides: [] } },
  })
  const old = untagged.checkpoint('m1')
  assert.ok(!('shape' in old), '未声明 shape 时不写标签（旧格式不变）')
})

test('state 损坏从旧格式 checkpoint 恢复：只依赖列表 name，不依赖业务字段', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'state.json')
  /* 旧格式 checkpoint：deck 键 + 数字 seq，无 shape 标签、无顶层 slides。 */
  const backend = new FileStateBackend(file)
  backend.writeCheckpoint('milestone', {
    name: 'milestone', seq: 4, title: '旧稿',
    deck: { title: '旧稿', slides: [{ id: 's0' }, { id: 's1' }] },
    createdAt: '2026-01-01T00:00:00.000Z',
  })
  /* 损坏的 state 触发 STATE_CORRUPT 隔离。 */
  fs.writeFileSync(file, '{bad json')
  const session = new DocumentSession({
    backend: new FileStateBackend(file),
    documentKey: 'deck',
    initialDoc: { deck: { title: '', slides: [] } },
  })
  assert.equal(session.getDocument().slides.length, 2)
  assert.equal(session.get().seq, 4)
  assert.equal(session.get().title, '旧稿')
  fs.rmSync(dir, { recursive: true, force: true })
})