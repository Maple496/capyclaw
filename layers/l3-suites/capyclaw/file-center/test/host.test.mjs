/**
 * 宿主接线测试：不依赖真实 DSH 宿主，用假 ctx 验证
 * 「一次 apply 里同时 provide files 服务 + 挂 HTTP 前缀 + 注册 file_* 工具」这三件事真的接上了。
 *
 * 这段测试的价值在于：它能在重启宿主之前证明插件不会在装配阶段就炸掉。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { apply, resolveRoot, name as pluginName, inject, SERVICE } from '../lib/host.mjs'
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

function fakeHost() {
  const state = {
    routes: [],
    tools: [],
    provided: new Map(),
    warned: [],
  }
  const logger = {
    info() {}, debug() {},
    warn(message) { state.warned.push(String(message)) },
  }
  const webServer = {
    register(options) {
      state.routes.push(options)
      let active = true
      return () => { active = false; state.routes = state.routes.filter((r) => r !== options) }
    },
    getOrigin: () => 'http://127.0.0.1:6903',
  }
  const toolsService = {
    register(tool) {
      state.tools.push(tool)
      return () => { state.tools = state.tools.filter((t) => t !== tool) }
    },
  }
  const provided = state.provided
  const ctx = {
    get(serviceName) {
      if (serviceName === 'webServer') return webServer
      if (serviceName === 'tools') return toolsService
      if (serviceName === 'logger') return logger
      return provided.get(serviceName)
    },
    provide(serviceName, value) {
      provided.set(serviceName, value)
      return () => provided.delete(serviceName)
    },
  }
  return { ctx, state, logger }
}

test('host: 一次 apply 装好服务/路由/工具，dispose 后回滚', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-center-host-'))
  const { ctx, state } = fakeHost()
  let dispose
  try {
    assert.equal(pluginName, 'capyclaw-file-center')
    assert.deepEqual(inject, ['webServer'])

    dispose = apply(ctx, { dir: root })

    /* 1) 服务：其它插件能 ctx.get('fileCenter') 拿到，且根目录就是我们指定的。 */
    const files = state.provided.get(SERVICE)
    assert.ok(files, '应 provide files 服务')
    assert.equal(files.root, root)

    /* 2) 路由：一条 prefix 挂在 /capyclaw/files。 */
    assert.equal(state.routes.length, 1)
    assert.equal(state.routes[0].kind, 'prefix')
    assert.equal(state.routes[0].path, '/capyclaw/files')

    /* 3) 工具：7 个 file_*。 */
    assert.deepEqual(state.tools.map((t) => t.name).sort(), [
      'file_delete', 'file_gc', 'file_list', 'file_path', 'file_put', 'file_stat', 'file_update',
    ])

    /* 4) 真的走一遍：PUT 字节 → GET 下载 → 工具里能看到同一条。 */
    const handler = state.routes[0].handler
    const putRes = fakeResponse()
    await handler(fakeRequest({ url: '/capyclaw/files?name=host.txt', method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'host-wired' }), putRes)
    await putRes.done
    assert.equal(putRes.statusCode, 201)
    const entry = putRes.json().entry

    const getRes = fakeResponse()
    await handler(fakeRequest({ url: `/capyclaw/files/${entry.fileId}` }), getRes)
    await getRes.done
    assert.equal(getRes.statusCode, 200)
    assert.equal(getRes.body().toString(), 'host-wired')

    const putTool = state.tools.find((t) => t.name === 'file_put')
    const listTool = state.tools.find((t) => t.name === 'file_list')
    const listed = JSON.parse((await listTool.execute({})).content[0].text)
    assert.equal(listed.count, 1)
    assert.equal(listed.entries[0].fileId, entry.fileId)

    const viaTool = JSON.parse((await putTool.execute({ base64: Buffer.from('tool-bytes').toString('base64'), name: 't.bin' })).content[0].text)
    assert.equal(viaTool.ok, true)
    assert.equal(files.get(viaTool.ref).name, 't.bin')
  } finally {
    if (typeof dispose === 'function') dispose()
    assert.equal(state.provided.has(SERVICE), false, 'dispose 后应撤回服务')
    assert.equal(state.routes.length, 0)
    assert.equal(state.tools.length, 0)
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('host: 没有 webServer 时不崩，工具面仍注册', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-center-host2-'))
  const provided = new Map()
  const tools = []
  const warnings = []
  const ctx = {
    get(serviceName) {
      if (serviceName === 'tools') return { register: (tool) => { tools.push(tool); return () => {} } }
      if (serviceName === 'logger') return { info() {}, debug() {}, warn: (m) => warnings.push(String(m)) }
      return provided.get(serviceName)
    },
    provide(serviceName, value) { provided.set(serviceName, value); return () => provided.delete(serviceName) },
  }
  let dispose
  try {
    dispose = apply(ctx, { dir: root })
    assert.equal(tools.length, 7, '缺 webServer 也应注册工具')
    assert.ok(warnings.some((w) => w.includes('缺少 webServer')), '应明确告警而不是静默')
    assert.ok(provided.has(SERVICE))
  } finally {
    if (typeof dispose === 'function') dispose()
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

test('host: 有 serviceHost 时走统一 app（不再自挂前缀），挂载点收到已剥离的 URL', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-center-host3-'))
  const provided = new Map()
  const tools = []
  const seen = { listen: [], use: null, closed: 0 }
  const webServer = { register() { throw new Error('有 serviceHost 时不应再直接注册前缀') } }
  const serviceHost = {
    createApp(options) {
      seen.app = options
      return {
        use(handler) { seen.use = handler; return () => {} },
        listen(options) {
          seen.listen.push(options)
          return Promise.resolve({ url: 'http://127.0.0.1:6903/capyclaw/files' })
        },
        close() { seen.closed += 1 },
      }
    },
  }
  const ctx = {
    get(serviceName) {
      if (serviceName === 'webServer') return webServer
      if (serviceName === 'serviceHost') return serviceHost
      if (serviceName === 'tools') return { register: (tool) => { tools.push(tool); return () => {} } }
      if (serviceName === 'logger') return { info() {}, debug() {}, warn() {} }
      return provided.get(serviceName)
    },
    provide(serviceName, value) { provided.set(serviceName, value); return () => provided.delete(serviceName) },
  }
  let dispose
  try {
    dispose = apply(ctx, { dir: root })
    assert.equal(seen.app.id, 'file-center', '应交给 service-host 建 app')
    assert.equal(seen.app.publicBasePath, '/capyclaw/files')
    assert.equal(typeof seen.app.health, 'function')

    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(seen.listen.length, 1)
    assert.equal(seen.listen[0].webServer, webServer, '必须把宿主 webServer 交给 service-host')
    assert.ok(typeof seen.use === 'function', '应把路由挂成 app 中间件')

    const files = provided.get(SERVICE)
    const entry = await files.put(Buffer.from('via-service-host'), { name: 'a.txt', mime: 'text/plain' })

    /* service-host 会先剥掉 /capyclaw/files，再把解析好的 u 交给中间件。 */
    const res = fakeResponse()
    const handled = await seen.use(fakeRequest({ url: `/capyclaw/files/${entry.fileId}` }), res, new URL(`http://127.0.0.1:6903/${entry.fileId}`))
    assert.equal(handled, true, '必须 resolve true——否则 service-host 会继续往下走并在响应已发出后回 404')
    await res.done
    assert.equal(res.statusCode, 200)
    assert.equal(res.body().toString(), 'via-service-host')
  } finally {
    if (typeof dispose === 'function') dispose()
    assert.equal(seen.closed, 1, 'dispose 应关闭 app')
    fs.rmSync(root, { recursive: true, force: true })
  }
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