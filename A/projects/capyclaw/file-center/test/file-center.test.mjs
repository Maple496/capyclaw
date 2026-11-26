import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { createFileStore, SCOPE } from '../src/store.mjs'
import { createIngest, resolveAttachmentPath } from '../src/ingest.mjs'
import { parseRef, guessMime, nameFromUrl } from '../src/refs.mjs'
import { createRoutes, isDownloadRequest } from '../src/routes.mjs'
import { createTools } from '../src/tools.mjs'

function tempStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-files-'))
  const store = createFileStore({ root })
  const ingest = createIngest(store, { maxBytes: 1024 * 1024 })
  return { root, store, ingest }
}

function fakeResponse() {
  const chunks = []
  const res = new Writable({
    write(chunk, _enc, callback) { chunks.push(Buffer.from(chunk)); callback() },
  })
  res.statusCode = 0
  res.headers = {}
  res.writeHead = (code, headers) => { res.statusCode = code; res.headers = headers || {} }
  res.body = () => Buffer.concat(chunks)
  res.json = () => JSON.parse(Buffer.concat(chunks).toString('utf8'))
  /* 下载走 stream.pipe，写入是异步的：必须等 finish 才能读 body。 */
  res.done = new Promise((resolve) => { res.on('finish', resolve); res.on('close', resolve) })
  return res
}

function fakeRequest({ url, method = 'GET', body, headers = {} }) {
  const req = body === undefined
    ? Readable.from([])
    : Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(String(body))])
  req.url = url
  req.method = method
  req.headers = headers
  return req
}

async function call(routes, options) {
  const req = fakeRequest(options)
  const res = fakeResponse()
  if (isDownloadRequest(req)) await routes.download(req, res)
  else await routes.handler(req, res)
  await res.done
  return res
}

test('store: 入库/去重/取回/物化/删除/gc', async () => {
  const { root, store, ingest } = tempStore()
  try {
    const first = await ingest.putBytes(Buffer.from('hello world'), { name: 'a.txt', tags: ['demo'] })
    assert.match(first.ref, /^@file\//)
    assert.equal(first.size, 11)
    assert.equal(first.mime, 'text/plain; charset=utf-8')
    assert.equal(first.scope, SCOPE.WORK)

    const again = await ingest.putBytes(Buffer.from('hello world'), { name: 'a.txt' })
    assert.equal(again.deduped, true, '同字节同名字应当幂等去重')
    assert.equal(again.fileId, first.fileId)

    const other = await ingest.putBytes(Buffer.from('hello world'), { name: 'b.txt' })
    assert.equal(other.deduped, undefined)
    assert.equal(other.sha256, first.sha256, '同字节共享 blob')

    assert.equal(fs.readdirSync(path.join(root, 'blobs')).length, 1, 'blob 只应有一份')

    const opened = store.open(first.ref)
    assert.equal(opened.buffer.toString('utf8'), 'hello world')
    assert.ok(fs.existsSync(path.join(root, 'library')), 'library 视图目录应存在')

    const mat = store.materialize(first.ref)
    assert.equal(fs.readFileSync(mat.path, 'utf8'), 'hello world')
    assert.equal(store.materialize(first.ref).reused, true, '重复物化应复用')

    assert.equal(store.list({ q: 'a.txt' }).length, 1)
    assert.equal(store.list({ tag: 'demo' }).length, 1)
    assert.equal(store.list({ workId: 'other' }).length, 0)

    assert.equal(store.update(first.ref, { name: 'renamed.txt', tags: ['x', 'y'] }).name, 'renamed.txt')
    assert.equal(store.get(first.fileId).tags.length, 2)

    const before = store.stats()
    assert.equal(store.remove(other.fileId), true)
    assert.equal(store.get(other.fileId), null, '软删后不应出现在正常读取里')

    const result = store.gc({ tmpMaxAgeMs: 0, purgeMaxAgeMs: 0 })
    assert.ok(result.tmpRemoved >= 1, '过期 tmp 副本应被清理')
    assert.equal(store.stats().blobs, 1, '仍被引用的 blob（renamed.txt）不得删除')
    assert.equal(before.entries, 2, '软删前应能看到两个条目')
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('store: 字节缺失时报 FILE_CORRUPT/FILE_BLOB_MISSING 而不是静默返回空', async () => {
  const { root, store, ingest } = tempStore()
  try {
    const entry = await ingest.putBytes(Buffer.from('payload'), { name: 'p.bin' })
    fs.rmSync(store.blobPath(entry.sha256))
    assert.throws(() => store.open(entry.ref), (error) => error.code === 'FILE_BLOB_MISSING')
    assert.throws(() => store.stream(entry.ref), (error) => error.code === 'FILE_BLOB_MISSING')
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('refs: 引用语法分类', () => {
  assert.deepEqual(parseRef('@file/f_abc123').kind, 'file')
  assert.equal(parseRef('@file/f_abc123').ref, '@file/f_abc123')
  assert.equal(parseRef('file:f_abc123').kind, 'file')
  assert.equal(parseRef('f_abc123').kind, 'file')

  const sha = 'a'.repeat(64)
  assert.equal(parseRef(`@asset/${sha}`).kind, 'asset')
  assert.equal(parseRef(`sha256:${sha}`).kind, 'asset')
  assert.equal(parseRef(sha).kind, 'asset')

  assert.equal(parseRef(`attachment:${'ab'.repeat(16)}`).kind, 'attachment')
  assert.equal(parseRef('https://example.com/a.txt').kind, 'url')
  assert.equal(parseRef(path.join(os.tmpdir(), 'x.txt')).kind, 'path')

  assert.throws(() => parseRef(''), (error) => error.code === 'REF_EMPTY')
  assert.throws(() => parseRef('whatever'), (error) => error.code === 'REF_UNKNOWN')
  assert.throws(() => parseRef('attachment:zzz'), (error) => error.code === 'REF_INVALID')
})

test('refs: MIME 与 URL 文件名推断', () => {
  assert.match(guessMime('deck.pptx'), /presentationml/)
  assert.equal(guessMime('a.png'), 'image/png')
  assert.equal(guessMime('noext'), 'application/octet-stream')
  assert.equal(nameFromUrl('https://example.com/dir/report%20final.pdf'), 'report final.pdf')
  assert.equal(nameFromUrl('not a url'), 'download')
})

test('ingest: base64 / data URL / 附件探测 / 大小上限', async () => {
  const { root, store, ingest } = tempStore()
  try {
    const fromBase64 = await ingest.putBase64(Buffer.from('abc').toString('base64'), { name: 'b.txt' })
    assert.equal(store.open(fromBase64.ref).buffer.toString(), 'abc')

    const fromDataUrl = await ingest.putBase64('data:image/png;base64,' + Buffer.from([1, 2, 3]).toString('base64'), { name: 'c.png' })
    assert.equal(fromDataUrl.mime, 'image/png')

    await assert.rejects(() => ingest.putBytes(Buffer.alloc(1024 * 1024 + 1), { name: 'big' }), (error) => error.code === 'FILE_TOO_LARGE')
    await assert.rejects(() => ingest.putPath(path.join(root, 'nope.txt')), (error) => error.code === 'FILE_NOT_FOUND')
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ingest: 聊天附件从 DSH_HOME 对象仓解析', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'))
  const previous = process.env.DSH_HOME
  try {
    const id = 'ab' + 'cd'.repeat(15)
    const dir = path.join(home, 'attachments', 'v1', 'objects', id.slice(0, 2))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, id), 'attachment-bytes')
    process.env.DSH_HOME = home
    assert.equal(resolveAttachmentPath(id), path.join(dir, id))

    const { root, store, ingest } = tempStore()
    try {
      const entry = await ingest.putAttachment(id, { name: 'chat.png', mime: 'image/png' })
      assert.equal(store.open(entry.ref).buffer.toString(), 'attachment-bytes')
      assert.equal(entry.meta.attachmentId, id)
    } finally {
      store.close()
      fs.rmSync(root, { recursive: true, force: true })
    }

    assert.throws(() => resolveAttachmentPath('ff'.repeat(20)), (error) => error.code === 'ATTACHMENT_NOT_FOUND')
    assert.throws(() => resolveAttachmentPath('../etc/passwd'), (error) => error.code === 'ARG_INVALID')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('routes: PUT 入库 → 下载 → 列表 → PATCH → DELETE → stats/gc', async () => {
  const { root, store, ingest } = tempStore()
  const routes = createRoutes({ store, ingest })
  try {
    const put = await call(routes, {
      url: '/capyclaw/files?name=note.txt',
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: 'route bytes',
    })
    assert.equal(put.statusCode, 201)
    const entry = put.json().entry
    assert.equal(entry.name, 'note.txt')

    const download = await call(routes, { url: `/capyclaw/files/${entry.fileId}` })
    assert.equal(download.statusCode, 200)
    assert.equal(download.body().toString(), 'route bytes')
    assert.equal(download.headers['content-type'], 'text/plain')

    const meta = await call(routes, { url: `/capyclaw/files/${entry.fileId}/meta` })
    assert.equal(meta.json().entry.fileId, entry.fileId)

    const list = await call(routes, { url: '/capyclaw/files?q=note' })
    assert.equal(list.json().entries.length, 1)

    const patched = await call(routes, { url: `/capyclaw/files/${entry.fileId}`, method: 'PATCH', body: JSON.stringify({ name: 'renamed.txt' }) })
    assert.equal(patched.json().entry.name, 'renamed.txt')

    const stats = await call(routes, { url: '/capyclaw/files/stats' })
    assert.equal(stats.json().entries, 1)

    const removed = await call(routes, { url: `/capyclaw/files/${entry.fileId}`, method: 'DELETE' })
    assert.equal(removed.json().ok, true)
    const after = await call(routes, { url: '/capyclaw/files?q=note' })
    assert.equal(after.json().entries.length, 0)

    const missing = await call(routes, { url: '/capyclaw/files/f_nope' })
    assert.equal(missing.statusCode, 404)

    const badBody = await call(routes, { url: '/capyclaw/files', method: 'POST', body: '{}' })
    assert.equal(badBody.statusCode, 400)
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('routes: POST JSON 支持 base64 与 path 两种来源', async () => {
  const { root, store, ingest } = tempStore()
  const routes = createRoutes({ store, ingest })
  try {
    const b64 = Buffer.from('json-source').toString('base64')
    const res = await call(routes, {
      url: '/capyclaw/files', method: 'POST',
      body: JSON.stringify({ name: 'j.txt', data: b64, tags: ['json'] }),
    })
    assert.equal(res.statusCode, 201)
    assert.equal(res.json().entry.tags[0], 'json')

    const localFile = path.join(root, 'local.bin')
    fs.writeFileSync(localFile, 'local-bytes')
    const viaPath = await call(routes, {
      url: '/capyclaw/files', method: 'POST',
      body: JSON.stringify({ path: localFile }),
    })
    assert.equal(viaPath.json().entry.name, 'local.bin')
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('tools: file_* 工具面走同一份 store', async () => {
  const { root, store, ingest } = tempStore()
  try {
    const tools = createTools({ store, ingest })
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    assert.deepEqual([...byName.keys()].sort(), [
      'file_delete', 'file_gc', 'file_list', 'file_path', 'file_put', 'file_stat', 'file_update',
    ])

    const put = await byName.get('file_put').execute({ base64: Buffer.from('tool').toString('base64'), name: 't.txt' }, { agent: { session: { id: 's1' } } })
    const payload = JSON.parse(put.content[0].text)
    assert.equal(payload.ok, true)
    assert.equal(payload.sessionId, 's1', '缺省应记录当前会话')

    const stat = JSON.parse((await byName.get('file_stat').execute({ ref: payload.ref })).content[0].text)
    assert.equal(stat.fileId, payload.fileId)

    const mat = JSON.parse((await byName.get('file_path').execute({ ref: payload.ref })).content[0].text)
    assert.equal(fs.readFileSync(mat.path, 'utf8'), 'tool')

    const list = JSON.parse((await byName.get('file_list').execute({ workId: 'main' })).content[0].text)
    assert.equal(list.count, 1)

    const updated = JSON.parse((await byName.get('file_update').execute({ ref: payload.ref, name: 'u.txt' })).content[0].text)
    assert.equal(updated.name, 'u.txt')

    const deleted = JSON.parse((await byName.get('file_delete').execute({ ref: payload.ref, purge: true })).content[0].text)
    assert.equal(deleted.ok, true)

    const gc = JSON.parse((await byName.get('file_gc').execute({ tmpMaxAgeMs: 0 })).content[0].text)
    assert.equal(gc.ok, true)
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})