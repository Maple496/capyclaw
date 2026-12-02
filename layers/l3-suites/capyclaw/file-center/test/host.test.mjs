/**
 * 宿主接线测试：不依赖真实 DSH 宿主，用假 `os` 验证标准接口装配的三件事
 * ——共享 store 的 `fileCenter` 服务、file_* 工具面、/capyclaw/files HTTP 面——
 * 真的接到同一个 core 上；并钉住入口是标准接口组合（不再用 raw@1 逃生舱）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { createFileCenterHost, resolveRoot, name as pluginName, SERVICE } from '../lib/host.mjs'
import { spec } from '../plugin.mjs'
import { createFileStore } from '../src/store.mjs'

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
  res.done = new Promise((resolve) => { res.on('finish', resolve); res.on('close', resolve) })
  return res
}

function fakeRequest({ url, method = 'GET', body, headers = {} }) {
  const req = body === undefined ? Readable.from([]) : Readable.from([Buffer.from(String(body))])
  req.url = url
  req.method = method
  req.headers = headers
  return req
}

test('host: 一次装配好共享服务/工具面/HTTP 面，dispose 后关闭 store', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-center-host-'))
  /* 没有资产字节仓（独立部署/测试形态）：中心自持 blobs/。 */
  const center = createFileCenterHost({ config: { dir: root }, log: {} })
  try {
    assert.equal(pluginName, 'capyclaw-file-center')

    /* 1) 服务：其它插件消费的同一份 store/ingest，根目录就是指定的目录。 */
    assert.equal(center.service.root, root)
    assert.equal(center.service.bytesBackend, 'blobs')

    /* 2) 工具面：7 个 file_*。 */
    assert.deepEqual(center.tools.map((t) => t.name).sort(), [
      'file_delete', 'file_gc', 'file_list', 'file_path', 'file_put', 'file_stat', 'file_update',
    ])

    /* 3) 真的走一遍：PUT 字节 → GET 下载 → 工具里能看到同一条。 */
    const putRes = fakeResponse()
    await center.handle(fakeRequest({ url: '/capyclaw/files?name=host.txt', method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'host-wired' }), putRes)
    await putRes.done
    assert.equal(putRes.statusCode, 201)
    const entry = putRes.json().entry

    const getRes = fakeResponse()
    await center.handle(fakeRequest({ url: `/capyclaw/files/${entry.fileId}` }), getRes)
    await getRes.done
    assert.equal(getRes.statusCode, 200)
    assert.equal(getRes.body().toString(), 'host-wired')

    const putTool = center.tools.find((t) => t.name === 'file_put')
    const listTool = center.tools.find((t) => t.name === 'file_list')
    const listed = JSON.parse((await listTool.execute({})).content[0].text)
    assert.equal(listed.count, 1)
    assert.equal(listed.entries[0].fileId, entry.fileId)

    const viaTool = JSON.parse((await putTool.execute({ base64: Buffer.from('tool-bytes').toString('base64'), name: 't.bin' })).content[0].text)
    assert.equal(viaTool.ok, true)
    assert.equal(center.service.get(viaTool.ref).name, 't.bin')
  } finally {
    center.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('host: 有资产字节仓时 blobs 交给资产层，服务仍是同一实例', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-center-host3-'))
  const backend = new Map()
  const store = {
    async put(buffer) {
      const data = Buffer.from(buffer)
      const id = createHash('sha256').update(data).digest('hex')
      backend.set(id, data)
      return { id }
    },
    get(id) { return backend.get(id) ? { data: backend.get(id) } : null },
    has(id) { return backend.has(id) },
  }
  const center = createFileCenterHost({ config: { dir: root }, log: {}, os: { assets: { store } } })
  try {
    assert.equal(center.service.bytesBackend, 'assets')
    const entry = await center.service.put(Buffer.from('via-assets'), { name: 'a.txt', mime: 'text/plain' })
    assert.equal(backend.size, 1, '字节应进资产层')
    assert.deepEqual(fs.readdirSync(path.join(root, 'blobs')), [], '字节不得落中心 blobs/')
    assert.equal(center.service.get(entry.ref).name, 'a.txt')
    assert.equal(center.store.open(entry.ref).buffer.toString(), 'via-assets')
  } finally {
    center.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('host: 根目录缺省落在 $DSH_HOME/files，可被 env 覆盖', () => {
  const previousHome = process.env.DSH_HOME
  const previousDir = process.env.DSH_FILE_CENTER_DIR
  try {
    process.env.DSH_HOME = 'C:\\fake-dsh-home'
    delete process.env.DSH_FILE_CENTER_DIR
    assert.equal(resolveRoot({}), path.join('C:\\fake-dsh-home', 'files'))

    process.env.DSH_FILE_CENTER_DIR = 'C:\\custom-files'
    assert.equal(resolveRoot({}), path.resolve('C:\\custom-files'))

    assert.equal(resolveRoot({ dir: 'C:\\explicit' }), path.resolve('C:\\explicit'))
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousDir === undefined) delete process.env.DSH_FILE_CENTER_DIR
    else process.env.DSH_FILE_CENTER_DIR = previousDir
  }
})

test('host: 入口是标准接口组合（service-provider/native-tools/own-server），不是 raw@1', () => {
  assert.equal(spec.name, 'capyclaw-file-center')
  assert.deepEqual(spec.implements.map((impl) => impl.kind).sort(), [
    'native-tools@1', 'own-server@1', 'service-provider@1',
  ])
  assert.deepEqual(spec.requires.map((item) => item.raw).sort(), ['os.native-tools@^1.0.0', 'os.web@^1.0.0'])
  assert.equal(spec.provides.map((item) => item.raw).includes(SERVICE + '@1.0.0'), true, `应声明 provide ${SERVICE}@1.0.0`)
})

test('store: 给了字节后端就把 blobs 交给它，中心只留索引', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-center-bytes-'))
  const backend = new Map()
  const bytes = {
    async put(buffer) {
      const data = Buffer.from(buffer)
      const id = createHash('sha256').update(data).digest('hex')
      backend.set(id, { data, contentType: 'application/octet-stream' })
      return { id }
    },
    get(id) { return backend.get(id) ? { data: backend.get(id).data, contentType: backend.get(id).contentType } : null },
    has(id) { return backend.has(id) },
  }
  const store = createFileStore({ root, bytes })
  try {
    const entry = await store.put(Buffer.from('backend-bytes'), { name: 'b.txt', mime: 'text/plain' })
    assert.equal(store.stats().bytesBackend, 'assets')
    assert.deepEqual(fs.readdirSync(path.join(root, 'blobs')), [], '字节不得落中心 blobs/')
    assert.equal(backend.size, 1, '字节应进后端')
    assert.equal(store.open(entry.ref).buffer.toString(), 'backend-bytes')
    assert.equal(store.readSha(entry.sha256).buffer.toString(), 'backend-bytes')

    const collected = []
    for await (const chunk of store.stream(entry.ref).stream) collected.push(chunk)
    assert.equal(Buffer.concat(collected).toString(), 'backend-bytes')

    const materialized = store.materialize(entry.ref)
    assert.equal(fs.readFileSync(materialized.path, 'utf8'), 'backend-bytes')

    store.gc({ tmpMaxAgeMs: 0, purgeMaxAgeMs: 0 })
    assert.equal(backend.size, 1, '字节归后端 gc，中心不得删它')
    assert.equal(store.open(entry.ref).buffer.toString(), 'backend-bytes')
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
