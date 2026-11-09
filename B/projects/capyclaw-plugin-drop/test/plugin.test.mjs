/**
 * index.js 的单测：路由注册、方法/来源闸门、上传档案的三种失败形状。
 *
 * 这里不打真实 HTTP —— 处理器的契约就是 (req, res)，用假对象直接调用更精确，
 * 也不必占端口。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../src/index.js'
import { makeTgz, makeZip, pluginEntries } from './fixtures.mjs'

const ORIGIN = 'http://127.0.0.1:9741'

function fakeContext(options = {}) {
  const routes = new Map()
  const labels = []
  const webServer = {
    register(spec) {
      routes.set(spec.path, spec)
      return () => routes.delete(spec.path)
    },
    getOrigin() {
      if (options.getOriginThrows) throw new Error('no web carrier')
      return options.origin ?? ORIGIN
    },
  }
  const ctx = {
    webServer,
    effect(factory, label) {
      labels.push(label)
      return factory()
    },
  }
  return { ctx, routes, labels }
}

function request({ method = 'POST', headers = {}, body }) {
  return {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      if (body && body.length > 0) yield body
    },
  }
}

function response() {
  const res = { status: 0, headers: {}, body: '', ended: false }
  res.writeHead = (status, headers) => {
    res.status = status
    res.headers = headers
  }
  res.end = (chunk) => {
    res.body = chunk ? Buffer.from(chunk).toString('utf8') : ''
    res.ended = true
  }
  return res
}

async function call(routes, name, req) {
  const route = routes.get(`/dsh-plugin-drop/${name}`)
  assert.ok(route, `路由 ${name} 没有注册`)
  const res = response()
  await route.handler(req, res)
  return { status: res.status, headers: res.headers, json: res.body ? JSON.parse(res.body) : null }
}

test('apply：注册 health 与 prepare 两条 exact 路由，且都挂在本区段路径下', () => {
  const { ctx, routes, labels } = fakeContext()
  apply(ctx)

  assert.deepEqual([...routes.keys()].sort(), ['/dsh-plugin-drop/health', '/dsh-plugin-drop/prepare'])
  for (const spec of routes.values()) assert.equal(spec.kind, 'exact')
  assert.deepEqual(labels, ['plugin-drop: health route', 'plugin-drop: prepare route'])
})

test('health：只要载体在就回 {ok:true}，不看方法与来源', async () => {
  const { ctx, routes } = fakeContext()
  apply(ctx)

  const { status, headers, json } = await call(routes, 'health', request({ method: 'GET' }))
  assert.equal(status, 200)
  assert.deepEqual(json, { ok: true })
  assert.equal(headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(headers['cache-control'], 'no-store')
})

test('prepare：非 POST 回 405，且不碰请求体', async () => {
  const { ctx, routes } = fakeContext()
  apply(ctx)

  const { status, json } = await call(routes, 'prepare', request({ method: 'GET' }))
  assert.equal(status, 405)
  assert.equal(json.error, 'method-not-allowed')
})

test('prepare：跨站来源回 403，本机来源与 getOrigin 放行', async () => {
  // 跨站：不是 localhost，也不等于 getOrigin()
  {
    const { ctx, routes } = fakeContext()
    apply(ctx)
    const { status, json } = await call(
      routes,
      'prepare',
      request({ headers: { origin: 'https://evil.example' }, body: makeZip(pluginEntries()) }),
    )
    assert.equal(status, 403)
    assert.equal(json.error, 'forbidden')
    assert.ok(!json.spec, '被拒时不该返回落地路径')
  }

  // 协议不是 http(s)：即便 host 是 localhost 也拒
  {
    const { ctx, routes } = fakeContext()
    apply(ctx)
    const { status } = await call(
      routes,
      'prepare',
      request({ headers: { origin: 'file://localhost/etc/passwd' }, body: makeZip(pluginEntries()) }),
    )
    assert.equal(status, 403)
  }

  // 同源但不是 localhost 拼法（局域网名）：只有 getOrigin() 相等才放行
  {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-drop-origin-'))
    const previous = process.env.LOCALAPPDATA
    process.env.LOCALAPPDATA = base
    try {
      const { ctx, routes } = fakeContext({ origin: 'http://lan-box:9741' })
      apply(ctx)

      const allowed = await call(
        routes,
        'prepare',
        request({ headers: { origin: 'http://lan-box:9741' }, body: makeZip(pluginEntries()) }),
      )
      assert.equal(allowed.status, 200)
      assert.equal(allowed.json.ok, true)

      const denied = await call(
        routes,
        'prepare',
        request({ headers: { origin: 'http://lan-box:9999' }, body: makeZip(pluginEntries()) }),
      )
      assert.equal(denied.status, 403)
    } finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = previous
      fs.rmSync(base, { recursive: true, force: true })
    }
  }
})

test('prepare：getOrigin 自身抛错时按拒绝处理，不 500', async () => {
  const { ctx, routes } = fakeContext({ getOriginThrows: true })
  apply(ctx)

  const { status, json } = await call(
    routes,
    'prepare',
    request({ headers: { origin: 'http://lan-box:9741' }, body: makeZip(pluginEntries()) }),
  )
  assert.equal(status, 403)
  assert.equal(json.error, 'forbidden')
})

test('prepare：正常 zip 落地到 store 并回 spec/name/version/files', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-drop-prepare-'))
  const previous = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = base
  try {
    const { ctx, routes } = fakeContext()
    apply(ctx)

    const entries = pluginEntries({ dir: 'capyclaw-example-0.1.0', name: '@capyclaw/example', version: '0.1.0' })
    const { status, json } = await call(
      routes,
      'prepare',
      request({
        headers: { origin: ORIGIN, 'x-dsh-filename': encodeURIComponent('capyclaw-example-0.1.0.zip') },
        body: makeZip(entries),
      }),
    )

    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.equal(json.name, '@capyclaw/example')
    assert.equal(json.version, '0.1.0')
    assert.equal(json.description, '夹具插件')
    assert.equal(json.files, entries.length)
    assert.ok(path.isAbsolute(json.spec), 'spec 必须是绝对路径，安装器才认')
    assert.ok(fs.existsSync(path.join(json.spec, 'package.json')))
    assert.ok(fs.existsSync(path.join(json.spec, 'cordis.patch.yml')))
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(json.spec, 'package.json'), 'utf8')).name,
      '@capyclaw/example',
    )
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('prepare：不带 Origin 也放行（同进程的页面可能不发），tgz 一样能装', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-drop-tgz-'))
  const previous = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = base
  try {
    const { ctx, routes } = fakeContext()
    apply(ctx)

    const { status, json } = await call(
      routes,
      'prepare',
      request({ body: makeTgz(pluginEntries({ dir: 'pkg' })) }),
    )
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.equal(json.name, '@capyclaw/example')
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('prepare：空包与坏包的失败形状都是 200 + ok:false，前端只看 error', async () => {
  const { ctx, routes } = fakeContext()
  apply(ctx)

  const empty = await call(routes, 'prepare', request({ body: Buffer.alloc(0) }))
  assert.equal(empty.status, 200)
  assert.equal(empty.json.ok, false)
  assert.equal(empty.json.error, 'empty')

  const junk = await call(routes, 'prepare', request({ body: Buffer.from('这不是压缩包') }))
  assert.equal(junk.status, 200)
  assert.equal(junk.json.ok, false)
  assert.equal(junk.json.error, 'unpack-failed')
  assert.match(junk.json.message, /无法识别的压缩格式/)
  assert.ok(!junk.json.spec)

  // 结构对但不是插件包：错误要能指导用户
  const notPlugin = await call(
    routes,
    'prepare',
    request({ body: makeZip([{ path: 'notes.txt', data: 'hi' }]) }),
  )
  assert.equal(notPlugin.json.error, 'unpack-failed')
  assert.match(notPlugin.json.message, /没有找到 package\.json/)
})

test('prepare：超过条目上限的文件包被拒，而不是硬解', async () => {
  const { ctx, routes } = fakeContext()
  apply(ctx)

  const entries = Array.from({ length: 4097 }, (_, index) => ({ path: `f/${index}.txt`, data: 'x' }))
  const { status, json } = await call(routes, 'prepare', request({ body: makeZip(entries) }))
  assert.equal(status, 200)
  assert.equal(json.ok, false)
  assert.equal(json.error, 'unpack-failed')
  assert.match(json.message, /文件太多/)
})
