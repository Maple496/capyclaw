import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  FILE_REF_PREFIX,
  isFileRef,
  ingestAttachments,
  resolveAttachmentPaths,
  resolveFileCenter,
} from '../lib/assets.mjs'

/* 假文件中心：只实现 mail 侧用到的 put / materialize 两面，行为对齐
   layers/l3-suites/capyclaw/file-center 的 store.put（幂等由 file-center 保证，这里只需回条目）。 */
function fakeFileCenter() {
  const puts = []
  const items = new Map()
  return {
    puts,
    async put(buffer, input = {}) {
      const sha256 = `sha-${puts.length + 1}`
      const fileId = `fid-${puts.length + 1}`
      puts.push({ buffer, input })
      const entry = { ref: `${FILE_REF_PREFIX}${fileId}`, fileId, sha256, name: input.name, mime: input.mime }
      items.set(entry.ref, entry)
      return entry
    },
    async materialize(ref) {
      if (!items.has(ref)) throw new Error(`no such ref: ${ref}`)
      return { path: path.join(os.tmpdir(), `materialized-${items.get(ref).fileId}.pdf`) }
    },
  }
}

function withTempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mail-assets-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeAttachment(dir, name, bytes = '%PDF-1.4') {
  const file = path.join(dir, name)
  writeFileSync(file, bytes)
  return file
}

test('isFileRef 只认 @file/ 前缀', () => {
  assert.equal(FILE_REF_PREFIX, '@file/')
  assert.equal(isFileRef('@file/abc'), true)
  assert.equal(isFileRef('C:\\tmp\\a.pdf'), false)
  assert.equal(isFileRef('/tmp/a.pdf'), false)
  assert.equal(isFileRef(null), false)
  assert.equal(isFileRef(undefined), false)
})

test('resolveFileCenter：getter 抛错或不含 put 时降级为 null', () => {
  assert.equal(resolveFileCenter(null), null)
  assert.equal(resolveFileCenter(() => { throw new Error('service not ready') }), null)
  assert.equal(resolveFileCenter(() => ({})), null)
  const fc = fakeFileCenter()
  assert.equal(resolveFileCenter(() => fc), fc)
})

test('ingestAttachments：fileCenter 缺席时原文返回，不丢 path', async (t) => {
  const dir = withTempDir(t)
  const file = writeAttachment(dir, 'contract.pdf')
  const input = [{ id: 'a1', filename: 'contract.pdf', mime: 'application/pdf', size: 8, path: file }]

  const out = await ingestAttachments(null, input)

  assert.equal(out.available, false)
  assert.equal(out.stored, 0)
  assert.equal(out.failed, 0)
  assert.equal(out.attachments.length, 1)
  assert.equal(out.attachments[0].path, file)
  assert.equal(out.attachments[0].ref, undefined)
})

test('ingestAttachments：登记成功时补 ref/fileId/sha256，并带上 producer/tags/meta', async (t) => {
  const dir = withTempDir(t)
  const file = writeAttachment(dir, 'quote.pdf', '%PDF-quote')
  const fc = fakeFileCenter()

  const out = await ingestAttachments(
    fc,
    [{ id: 'm1', filename: 'quote.pdf', mime: 'application/pdf', size: 9, path: file }],
    { messageId: 42 },
  )

  assert.equal(out.available, true)
  assert.equal(out.stored, 1)
  assert.equal(out.failed, 0)

  const [item] = out.attachments
  assert.equal(item.ref, '@file/fid-1')
  assert.equal(item.fileId, 'fid-1')
  assert.equal(item.sha256, 'sha-1')
  assert.equal(item.path, file, '原 path 必须保留，降级消费者还在用它')

  const [put] = fc.puts
  assert.equal(put.buffer.toString(), '%PDF-quote', '登记的是落盘字节本体')
  assert.equal(put.input.name, 'quote.pdf')
  assert.equal(put.input.mime, 'application/pdf')
  assert.equal(put.input.producer, 'mail-workbench')
  assert.deepEqual(put.input.tags, ['mail', 'attachment'])
  assert.deepEqual(put.input.meta, { messageId: '42' })
})

test('ingestAttachments：单条失败只记 refError，不影响其它条目', async (t) => {
  const dir = withTempDir(t)
  const good = writeAttachment(dir, 'good.pdf')
  const fc = fakeFileCenter()

  const out = await ingestAttachments(fc, [
    { id: 'a1', filename: 'good.pdf', path: good },
    { id: 'a2', filename: 'missing.pdf', path: path.join(dir, 'nope.pdf') },
  ])

  assert.equal(out.stored, 1)
  assert.equal(out.failed, 1)
  assert.equal(out.attachments[0].ref, '@file/fid-1')
  assert.equal(out.attachments[1].ref, undefined)
  assert.match(out.attachments[1].refError, /未落盘/)
})

test('resolveAttachmentPaths：本机路径透传，@file 引用物化', async () => {
  const fc = fakeFileCenter()
  const entry = await fc.put(Buffer.from('x'), { name: 'x.pdf' })

  const paths = await resolveAttachmentPaths(fc, ['C:\\tmp\\local.pdf', entry.ref])

  assert.deepEqual(paths, ['C:\\tmp\\local.pdf', path.join(os.tmpdir(), `materialized-${entry.fileId}.pdf`)])
})

test('resolveAttachmentPaths：有 @file 引用但 fileCenter 缺失时报 bad_input，不静默丢附件', async () => {
  await assert.rejects(
    () => resolveAttachmentPaths(null, ['@file/abc']),
    (error) => {
      assert.equal(error.code, 'bad_input')
      assert.match(error.message, /@file\/abc/)
      return true
    },
  )
})

test('resolveAttachmentPaths：空列表与非法入参都回空数组', async () => {
  assert.deepEqual(await resolveAttachmentPaths(null, []), [])
  assert.deepEqual(await resolveAttachmentPaths(null, undefined), [])
})