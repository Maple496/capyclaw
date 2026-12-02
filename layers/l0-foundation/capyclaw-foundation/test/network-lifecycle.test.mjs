import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { createLoader, definePlugin, httpRouter, skillProvider, uiPanel } from '../abi/index.mjs'
import { createNet } from '../lib/subsystems/net.mjs'
import { createHttpRouterAdapter } from '../lib/adapters/http-router.mjs'
import { createUiPanelAdapter } from '../lib/adapters/ui-panel.mjs'
import { createKernel } from '../lib/kernel.mjs'
import { createServiceHost } from '../../../l1-drivers/capyclaw-service-host/src/index.mjs'
import { createEditorHostService } from '../../../l1-drivers/capyclaw-editor-host/src/index.mjs'

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fakeHost({ listen = async () => ({ port: 0 }), close = async () => {} } = {}) {
  const calls = { created: 0, listened: 0, closed: 0, editor: [] }
  const mounts = new Map()
  const shared = {
    listen(options) { calls.listened++; return listen(options) },
    close() { calls.closed++; return close() },
    mount(prefix, app) { mounts.set(prefix, app); return () => mounts.delete(prefix) },
    children: () => [...mounts.keys()],
  }
  const service = {
    createSharedHost() { calls.created++; return shared },
    createApp: ({ id }) => ({ id, use() {} }),
  }
  const host = {
    http: () => service,
    ui: () => ({ createEditorHost(options) { calls.editor.push(options); return { routes: () => [] } } }),
  }
  return { host, calls }
}

const baseUrl = pathToFileURL(path.join(os.tmpdir(), 'network-test', 'plugin.mjs')).href

function compile(kind, host, net) {
  const adapter = kind === 'http-router@1'
    ? createHttpRouterAdapter({ host, net })
    : createUiPanelAdapter({ host, net })
  const impl = kind === 'http-router@1'
    ? httpRouter({ mount: '/api', routes() {} })
    : uiPanel({ mount: '/panel', root: './ui' })
  return adapter.compile(impl, { spec: { name: 'network-test' }, config: {}, context: { baseUrl } })
}

for (const kind of ['http-router@1', 'ui-panel@1']) {
  test(`${kind}: start waits for listener readiness`, async () => {
    const listen = deferred()
    const { host, calls } = fakeHost({ listen: () => listen.promise })
    const net = createNet(host)
    const instance = compile(kind, host, net)
    let ready = false
    const started = instance.start().then(() => { ready = true })
    await nextTurn()
    assert.equal(ready, false)
    assert.equal(calls.listened, 1)
    if (kind === 'ui-panel@1') assert.equal(calls.editor[0].basePath, '')
    listen.resolve({ port: 12345 })
    await started
    assert.equal(ready, true)
    instance.dispose()
    await net.dispose()
  })

  test(`${kind}: compile-time listener rejection is observed and start still rejects`, async () => {
    const failure = new Error('listener rejected during compile')
    const { host, calls } = fakeHost({ listen: () => Promise.reject(failure) })
    const net = createNet(host)
    const instance = compile(kind, host, net)
    // No start/ready consumer yet: node:test also fails on unhandled rejections.
    await nextTurn()
    await assert.rejects(instance.start(), (error) => error === failure)
    instance.dispose()
    await net.dispose()
    assert.equal(calls.closed, 1)
  })

  test(`${kind}: loader waits for listen and reports its failure`, async () => {
    const listen = deferred()
    const { host } = fakeHost({ listen: () => listen.promise })
    const net = createNet(host)
    const adapter = kind === 'http-router@1'
      ? createHttpRouterAdapter({ host, net })
      : createUiPanelAdapter({ host, net })
    const impl = kind === 'http-router@1'
      ? httpRouter({ mount: '/api', routes() {} })
      : uiPanel({ mount: '/panel', root: './ui' })
    const loader = createLoader({ adapters: { [kind]: adapter } })
    const handle = loader.mount(definePlugin({ name: 'network-failure', implements: [impl] }), {}, { baseUrl })
    let settled = false
    const ready = handle.ready.then(() => { settled = true }, () => { settled = true })
    await nextTurn()
    assert.equal(settled, false)
    listen.reject(new Error('listen failed for loader'))
    await ready
    const failures = loader.report().failures
    assert.equal(failures.length, 1)
    assert.match(failures[0].message, /listen failed for loader/)
    assert.equal(failures[0].detail.phase, 'start')
    await handle.dispose()
    await net.dispose()
  })
}

test('listener rejection stays observed when a later compile fails before start', async () => {
  const { host, calls } = fakeHost({ listen: () => Promise.reject(new Error('listen failed before rollback')) })
  const net = createNet(host)
  const loader = createLoader({ adapters: {
    'http-router@1': createHttpRouterAdapter({ host, net }),
    'ui-panel@1': { compile() { throw new Error('later compile failed') } },
  } })
  assert.throws(() => loader.mount(definePlugin({
    name: 'compile-rollback',
    implements: [
      httpRouter({ mount: '/api', routes() {} }),
      uiPanel({ mount: '/panel', root: './ui' }),
    ],
  }), {}, { baseUrl }), /later compile failed/)
  await nextTurn()
  assert.deepEqual(net.children(), [])
  assert.equal(loader.size, 0)
  await net.dispose()
  assert.equal(calls.closed, 1)
})

test('net.close waits for pending listen, shares disposal, and cannot reopen', async () => {
  const listen = deferred()
  const closing = deferred()
  const { host, calls } = fakeHost({ listen: () => listen.promise, close: () => closing.promise })
  const net = createNet(host)
  net.mount('/api', {})
  const disposal = net.dispose()
  assert.equal(net.close(), disposal)
  let disposed = false
  const done = disposal.then(() => { disposed = true })
  await nextTurn()
  assert.equal(calls.closed, 0)
  assert.equal(disposed, false)
  for (const operation of [() => net.ensure(), () => net.ready(), () => net.mount('/again', {})]) {
    assert.throws(operation, /已关闭/)
  }
  listen.resolve({ port: 12345 })
  await nextTurn()
  assert.equal(calls.closed, 1)
  assert.equal(disposed, false)
  closing.resolve()
  await done
  assert.equal(net.dispose(), disposal)
  assert.deepEqual(net.children(), [])
  assert.throws(() => net.mount('/reopen', {}), /已关闭/)
  assert.equal(calls.created, 1)
  assert.equal(calls.listened, 1)
})

test('net.dispose waits for rejected listen and still closes the host', async () => {
  const listen = deferred()
  const { host, calls } = fakeHost({ listen: () => listen.promise })
  const net = createNet(host)
  net.ensure()
  const ready = net.ready()
  const disposal = net.dispose()
  await nextTurn()
  assert.equal(calls.closed, 0)
  const failure = new Error('pending listen failed')
  listen.reject(failure)
  await assert.rejects(ready, (error) => error === failure)
  await disposal
  assert.equal(calls.closed, 1)
})

test('synchronous listen errors are retained for start and cleanup', async () => {
  const failure = new Error('synchronous listen failure')
  const { host, calls } = fakeHost({ listen() { throw failure } })
  const net = createNet(host)
  const instance = compile('http-router@1', host, net)
  await nextTurn()
  await assert.rejects(instance.start(), (error) => error === failure)
  instance.dispose()
  await net.dispose()
  assert.equal(calls.closed, 1)
})

for (const synchronous of [false, true]) {
  test(`net.dispose preserves ${synchronous ? 'synchronous' : 'asynchronous'} close errors and is idempotent`, async () => {
    const failure = new Error('close failed')
    const { host, calls } = fakeHost({ close() {
      if (synchronous) throw failure
      return Promise.reject(failure)
    } })
    const net = createNet(host)
    await net.ready()
    const disposal = net.dispose()
    await assert.rejects(disposal, (error) => error === failure)
    assert.equal(net.close(), disposal)
    await assert.rejects(net.dispose(), (error) => error === failure)
    assert.equal(calls.closed, 1)
    assert.deepEqual(net.children(), [])
    assert.throws(() => net.ensure(), /已关闭/)
  })
}

test('unused net disposal is lazy and terminal', async () => {
  const { host, calls } = fakeHost()
  const net = createNet(host)
  assert.deepEqual(net.children(), [])
  const disposal = net.dispose()
  assert.equal(net.dispose(), disposal)
  await disposal
  assert.equal(calls.created, 0)
  assert.equal(calls.closed, 0)
  assert.throws(() => net.ready(), /已关闭/)
})

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foundation-network-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, baseUrl: pathToFileURL(path.join(root, 'plugin.mjs')).href }
}

test('skill-only kernel mount does not create or listen on an HTTP host', async (t) => {
  const { root, baseUrl } = fixture(t)
  const skillDir = path.join(root, 'skills', 'demo')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: Lazy network test\n---\n\nDemo\n')
  const { host, calls } = fakeHost()
  let registered = 0
  Object.assign(host, {
    kind: 'network-test',
    version: '1.0.0',
    capabilities: () => ({ 'os.skills': '1.0.0', 'os.net': '1.0.0' }),
    log: () => null,
    skills: () => ({ registerProvider() { registered++; return () => { registered-- } } }),
    tools: () => null,
    proc: () => null,
  })
  const kernel = createKernel(null, {}, { host })
  try {
    const handle = kernel.os.mount(definePlugin({
      name: 'lazy-network',
      implements: [skillProvider({ skill: './skills/demo' })],
    }), {}, { baseUrl })
    await handle.ready
    assert.equal(registered, 1)
    assert.deepEqual(kernel.os.net.children(), [])
    assert.equal(calls.created, 0)
    assert.equal(calls.listened, 0)
    await handle.dispose()
    assert.equal(registered, 0)
  } finally {
    await kernel.dispose()
  }
  assert.equal(calls.created, 0)
  assert.equal(calls.closed, 0)
})

test('real shared HTTP host serves router and prefixed editor files from a temp fixture', async (t) => {
  const { root, baseUrl } = fixture(t)
  const dir = path.join(root, 'ui')
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true })
  const html = '<!doctype html><title>Network fixture</title><script src="assets/app.js"></script>'
  const script = 'globalThis.networkFixture = true;'
  fs.writeFileSync(path.join(dir, 'home.html'), html)
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), script)
  const service = createServiceHost()
  const createShared = service.createSharedHost
  service.createSharedHost = (options) => {
    const shared = createShared(options)
    const listen = shared.listen
    shared.listen = (options) => listen({ ...options, hostDir: path.join(root, 'host') })
    return shared
  }
  const host = { http: () => service, ui: () => createEditorHostService() }
  const net = createNet(host, { http: { port: 0, hostId: path.basename(root) } })
  const loader = createLoader({ adapters: {
    'http-router@1': createHttpRouterAdapter({ host, net }),
    'ui-panel@1': createUiPanelAdapter({ host, net }),
  } })
  try {
    const handle = loader.mount(definePlugin({
      name: 'real-network',
      implements: [
        httpRouter({ mount: '/api', routes(app) {
          app.use((req, res, url) => {
            if (url.pathname !== '/ping') return false
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true, query: url.searchParams.get('q') }))
            return true
          })
        } }),
        uiPanel({ mount: '/nested/panel', root: './ui', index: 'home.html' }),
      ],
    }), {}, { baseUrl })
    await handle.ready
    assert.deepEqual(loader.report().failures, [])
    const { url, port } = await net.ready()
    assert.ok(port > 0)
    /* 用 node:http 发请求，而不是 fetch：fetch（undici）按 Fetch 规范拒绝「bad port」
     * （6000、6665-6669、10080…）。Windows 的默认动态端口范围是 1024-15000
     * （本机 `netsh int ipv4 show dynamicport tcp` 实测 start=1024 count=13977），
     * listen(0) 拿到的临时端口有一定概率正好落在 bad port 上，于是本用例会在
     * `npm run test:all` 并发时偶发 `TypeError: fetch failed / bad port`，单独跑却通过。
     * 这里要验证的是「宿主真的在服务 HTTP」，不是 undici 的端口黑名单。 */
    const request = (pathname, options = {}) => new Promise((resolve, reject) => {
      const req = http.request(`${url}${pathname}`, {
        method: options.method || 'GET',
        headers: { connection: 'close', ...options.headers },
      }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const body = Buffer.concat(chunks)
          resolve({
            status: res.statusCode,
            headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
            text: async () => body.toString('utf8'),
            json: async () => JSON.parse(body.toString('utf8')),
          })
        })
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end()
    })
    const api = await request('/api/ping?q=prefix')
    assert.equal(api.status, 200)
    assert.deepEqual(await api.json(), { ok: true, query: 'prefix' })
    for (const pathname of ['/nested/panel', '/nested/panel/', '/nested/panel/home.html']) {
      const response = await request(pathname)
      assert.equal(response.status, 200, pathname)
      assert.match(response.headers.get('content-type'), /text\/html/)
      assert.equal(await response.text(), html)
    }
    const asset = await request('/nested/panel/assets/app.js')
    assert.equal(asset.status, 200)
    assert.match(asset.headers.get('content-type'), /javascript/)
    assert.equal(await asset.text(), script)
    const head = await request('/nested/panel/assets/app.js', { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(await head.text(), '')
    const status = await request('/nested/panel/status')
    assert.equal(status.status, 200)
    assert.equal((await status.json()).ok, true)
    for (const pathname of ['/assets/app.js', '/nested/panel/missing.js', '/nested/panel-other/home.html']) {
      const response = await request(pathname)
      assert.equal(response.status, 404, pathname)
      await response.text()
    }
    await handle.dispose()
    assert.deepEqual(net.children(), [])
    const removed = await request('/nested/panel/home.html')
    assert.equal(removed.status, 404)
    await removed.text()
  } finally {
    await loader.disposeAll()
    await net.dispose()
  }
  assert.throws(() => net.ensure(), /已关闭/)
  assert.equal(fs.existsSync(path.join(root, 'host', 'service.lock')), false)
})
