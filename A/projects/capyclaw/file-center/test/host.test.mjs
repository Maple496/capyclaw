/**
 * 宿主接线测试：不依赖真实 DSH 宿主，用假 ctx 验证
 * 「一次 apply 里同时 provide files 服务 + 挂 HTTP 前缀 + 注册 file_* 工具」这三件事真的接上了。
 *
 * 这段测试的价值在于：它能在重启宿主之前证明插件不会在装配阶段就炸掉。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { apply, resolveRoot, name as pluginName, inject, SERVICE } from '../lib/host.mjs'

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