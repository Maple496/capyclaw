/**
 * 上传来源解析测试（2026-11-25）：
 *   buildUploadList 只把三种来源翻成 Playwright setFiles 的两种形状（路径数组 / {name,mimeType,buffer}）。
 *   覆盖：路径校验、base64 解码、聊天附件对象仓解析、混用、显式清空、全缺省报错。
 * 不拉真浏览器；只测纯函数与本地临时目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildUploadList, resolveAttachmentPath } from '../src/mcp/engine.mjs'

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('files 只走路径：绝对路径原样返回，相对路径报 ARG_INVALID', () => {
  const dir = tmpDir('browser-upload-')
  const file = path.join(dir, 'a.txt')
  fs.writeFileSync(file, 'hello')
  assert.deepEqual(buildUploadList({ files: [file] }), [file])
  assert.throws(() => buildUploadList({ files: ['relative.txt'] }), (e) => e.code === 'ARG_INVALID')
  assert.throws(() => buildUploadList({ files: [path.join(dir, 'missing.txt')] }), (e) => e.code === 'ARG_INVALID')
})

test('显式空数组 = 清空已选；全缺省 = 参数错误', () => {
  assert.deepEqual(buildUploadList({ files: [] }), [])
  assert.deepEqual(buildUploadList({ documents: [] }), [])
  assert.throws(() => buildUploadList({}), (e) => e.code === 'ARG_INVALID')
})

test('documents：base64 / data URL 解码，MIME 按后缀推断', () => {
  const list = buildUploadList({
    documents: [
      { name: 'note.html', data: Buffer.from('<b>x</b>').toString('base64') },
      { name: 'raw.bin', data: 'data:application/octet-stream;base64,AAEC' },
    ],
  })
  assert.equal(list.length, 2)
  assert.equal(list[0].name, 'note.html')
  assert.equal(list[0].mimeType, 'text/html')
  assert.equal(list[0].buffer.toString(), '<b>x</b>')
  assert.equal(list[1].mimeType, 'application/octet-stream')
  assert.deepEqual([...list[1].buffer], [0, 1, 2])
})

test('attachments：按 DSH_HOME 对象仓解析并带上原文件名', () => {
  const home = tmpDir('browser-dsh-')
  const hex = 'a'.repeat(64)
  const dir = path.join(home, 'attachments', 'v1', 'objects', hex.slice(0, 2))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, hex), Buffer.from('PNGDATA'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    assert.equal(resolveAttachmentPath(`sha256:${hex}`), path.join(dir, hex))
    const list = buildUploadList({ attachments: [{ id: hex, name: 'photo.png' }] })
    assert.equal(list.length, 1)
    assert.equal(list[0].name, 'photo.png')
    assert.equal(list[0].mimeType, 'image/png')
    assert.equal(list[0].buffer.toString(), 'PNGDATA')
    assert.throws(() => resolveAttachmentPath('sha256:nothex'), (e) => e.code === 'ARG_INVALID')
    assert.throws(() => resolveAttachmentPath('sha256:' + 'b'.repeat(64)), (e) => e.code === 'ARG_INVALID')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

test('混用：含字节来源时路径文件也读成 buffer（Playwright 同批必须同形状）', () => {
  const dir = tmpDir('browser-upload-mix-')
  const file = path.join(dir, 'deck.pptx')
  fs.writeFileSync(file, 'PK')
  const list = buildUploadList({
    files: [file],
    documents: [{ name: 'a.txt', data: Buffer.from('a').toString('base64') }],
  })
  assert.equal(list.length, 2)
  assert.ok(list.every((item) => item && typeof item === 'object' && Buffer.isBuffer(item.buffer)))
  assert.equal(list[1].name, 'deck.pptx')
  assert.equal(list[1].mimeType, 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
})
