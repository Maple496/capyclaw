/**
 * 插件测试：foundation ABI 入口、scrapling 服务能力、工作台 runtime-driver 生命周期。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { createKernel } from '@capyclaw/foundation/runtime'
import * as plugin from '../plugin.mjs'

function fakeHost(broker) {
  return {
    kind: 'test',
    version: '1.0.0',
    capabilities: () => ({
      'os.events': '1.0.0',
      'os.log': '1.0.0',
      'os.caps': '1.0.0',
      'os.proc': '1.0.0',
    }),
    log: () => null,
    skills: () => null,
    tools: () => null,
    http: () => null,
    proc: () => broker,
    ui: () => null,
    plugins: () => null,
    assets: () => null,
  }
}

async function mount(config = {}) {
  const started = []
  const stopped = []
  const broker = {
    async start(spec) {
      started.push(spec)
      return { services: [{ id: spec.id }], errors: [] }
    },
    async stop(id) {
      stopped.push(id)
      return { id, stopped: true }
    },
  }
  const provided = {}
  const events = {}
  const ctx = {
    provided,
    events,
    provide(name, service) {
      provided[name] = service
      return () => { delete provided[name] }
    },
    on(event, handler) {
      events[event] = handler
      return () => { delete events[event] }
    },
    get: () => null,
  }
  const kernel = createKernel(ctx, {}, { host: fakeHost(broker) })
  ctx.os = kernel.os
  const disposer = plugin.apply(ctx, config)
  await new Promise((resolve) => setImmediate(resolve))
  return {
    ctx, started, stopped,
    async dispose() {
      await disposer()
      await kernel.dispose()
    },
  }
}

test('标准入口：注册 scrapling 服务，通过 runtime-driver 投递工作台', async () => {
  const mounted = await mount({ port: 39640, workbench: true })
  try {
    assert.ok(mounted.ctx.provided.scrapling, '应注册 scrapling API')
    const service = mounted.ctx.provided.scrapling
    assert.equal(typeof service.fetch, 'function')
    assert.equal(typeof service.parse, 'function')
    assert.equal(typeof service.fetchWithBrowser, 'function')
    assert.ok(service.crawler)

    assert.equal(mounted.started.length, 1)
    const spec = mounted.started[0]
    assert.equal(spec.id, 'scrapling-workbench')
    assert.equal(spec.cmd[0], process.execPath)
    assert.equal(spec.ports.main, 39640)
    assert.equal(spec.healthPath, '/healthz')
    assert.equal(spec.keepAlive, true)

    await assert.rejects(() => service.fetchWithBrowser('https://example.com'), (error) => error.code === 'NOT_IMPLEMENTED')
    const doc = service.parse('<ul><li class="x">一</li><li>二</li></ul>')
    assert.deepEqual(doc.css('li::text'), ['一', '二'])
    assert.deepEqual(doc.css('li.x::text'), ['一'])

    const table = []
    mounted.ctx.events['webserver/index-inject'](table)
    assert.equal(table[0].name, '__DSH_SCRAPLING__')
    assert.equal(table[0].value.url, 'http://127.0.0.1:39640/')

    const demoServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><title>局部页</title><p class="g">你好 DSH</p></html>')
    })
    await new Promise((resolve) => demoServer.listen(0, '127.0.0.1', resolve))
    try {
      const result = await service.fetch(`http://127.0.0.1:${demoServer.address().port}/`)
      assert.equal(result.status, 200)
      assert.ok(result.html.includes('你好 DSH'))
      const doc2 = service.parse(result.html)
      assert.deepEqual(doc2.css('title::text'), ['局部页'])
      assert.deepEqual(doc2.css('.g::text'), ['你好 DSH'])
    } finally {
      demoServer.close()
    }
  } finally {
    await mounted.dispose()
  }
  assert.deepEqual(mounted.stopped, ['scrapling-workbench'])
})

test('workbench=false：只注册本地 API，不投递 runtime-driver', async () => {
  const mounted = await mount({ workbench: false })
  try {
    assert.ok(mounted.ctx.provided.scrapling)
    assert.equal(mounted.started.length, 0)
    const table = []
    mounted.ctx.events['webserver/index-inject'](table)
    assert.deepEqual(table, [])
  } finally {
    await mounted.dispose()
  }
})

test('enabled=false：不注册服务，不启动工作台', async () => {
  const mounted = await mount({ enabled: false })
  try {
    assert.equal(mounted.ctx.provided.scrapling, undefined)
    assert.equal(mounted.started.length, 0)
  } finally {
    await mounted.dispose()
  }
})

test('fetch()：错误带结构化 code 与 hint', async () => {
  const mounted = await mount({ workbench: false })
  try {
    await assert.rejects(
      () => mounted.ctx.provided.scrapling.fetch('http://127.0.0.1:1/nowhere', { timeoutMs: 1000 }),
      (error) => error.code === 'NETWORK' && typeof error.hint === 'string',
    )
    await assert.rejects(
      () => mounted.ctx.provided.scrapling.fetch('ftp://example.com/x'),
      (error) => error.code === 'URL_INVALID',
    )
  } finally {
    await mounted.dispose()
  }
})
