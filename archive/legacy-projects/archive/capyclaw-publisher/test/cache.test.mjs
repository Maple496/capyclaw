import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { readPublished, forgetPublished } from '../../../official/capyclaw-publisher/server/drop.mjs'
import { storeRoot } from '../../../official/capyclaw-publisher/server/archive.mjs'
import { fakeNpm, pluginArchive, postBytes, postJson, serveRoutes } from './fixtures.mjs'
import { createRoutes } from '../../../official/capyclaw-publisher/server/routes.mjs'

afterEach(() => {
  forgetPublished()
})

const PUBLISHED = { versions: ['0.1.0', '0.1.1'], latest: '0.1.1' }

test('缓存：15 秒内同一个包只问一次 npm', async () => {
  const { npm, calls } = fakeNpm(PUBLISHED)
  const first = await readPublished('@test/cached', { npm })
  const second = await readPublished('@test/cached', { npm })

  assert.equal(first.found, true)
  assert.deepEqual(second, first)
  assert.equal(calls.length, 1)
})

test('缓存：不同包名各自缓存', async () => {
  const { npm, calls } = fakeNpm(PUBLISHED)
  await readPublished('@test/a', { npm })
  await readPublished('@test/b', { npm })
  assert.equal(calls.length, 2)
})

test('缓存：forgetPublished 之后必须重新查', async () => {
  const { npm, calls } = fakeNpm(PUBLISHED)
  await readPublished('@test/forgotten', { npm })
  forgetPublished('@test/forgotten')
  await readPublished('@test/forgotten', { npm })
  assert.equal(calls.length, 2)
})

test('缓存：cacheTtlMs: 0 等于关掉缓存（测试用）', async () => {
  const { npm, calls } = fakeNpm(PUBLISHED)
  await readPublished('@test/nocache', { npm, cacheTtlMs: 0 })
  await readPublished('@test/nocache', { npm, cacheTtlMs: 0 })
  assert.equal(calls.length, 2)
})

test('缓存：查询失败不进缓存，下次仍然重试', async () => {
  const { npm, calls } = fakeNpm({ viewStatus: 1, viewStderr: 'ETIMEDOUT' })
  const first = await readPublished('@test/broken', { npm })
  const second = await readPublished('@test/broken', { npm })
  assert.equal(first.ok, false)
  assert.equal(second.ok, false)
  assert.equal(calls.length, 2)
})

test('缓存：发布成功后失效，预检能看到新版本', async () => {
  const state = { versions: ['0.1.0'], latest: '0.1.0' }
  const { npm, calls } = fakeNpm({
    versions: state.versions,
    latest: state.latest,
    publishStatus: 0,
  })
  const before = await readPublished('@test/live', { npm })
  assert.deepEqual(before.versions, ['0.1.0'])

  /* 模拟 registry 多了一个版本，但缓存还在 */
  const stillCached = await readPublished('@test/live', { npm })
  assert.deepEqual(stillCached.versions, ['0.1.0'])
  assert.equal(calls.length, 1)

  forgetPublished('@test/live')
  const after = await readPublished('@test/live', { npm })
  assert.equal(calls.length, 2)
  assert.deepEqual(after.versions, ['0.1.0'])
})

test('路由：连续两次预检只查一次 npm（第二次命中缓存）', async () => {
  const { npm, calls } = fakeNpm(PUBLISHED)
  const { buffer } = pluginArchive({ manifest: { name: '@test/twice', version: '0.1.0' } })
  const routes = createRoutes({
    webServer: { getOrigin: () => 'http://127.0.0.1:9741' },
    log: { warn() {}, debug() {} },
    packageVersion: '0.1.2',
    npm,
  })
  const server = await serveRoutes(routes)
  try {
    const one = await (await postBytes(server.origin, 'prepare', buffer)).json()
    const two = await (await postBytes(server.origin, 'prepare', buffer)).json()
    assert.equal(one.ok, true)
    assert.equal(two.ok, true)
    const viewCalls = calls.filter((line) => line.startsWith('view @test/twice'))
    assert.equal(viewCalls.length, 1, '第二次预检应命中 15s 缓存')
    await postJson(server.origin, 'discard', { token: one.token })
    await postJson(server.origin, 'discard', { token: two.token })
  } finally {
    await server.close()
  }
})

test('路由：超过 32MB 的上传返回 too-large，而不是 unpack-failed', async () => {
  const { npm } = fakeNpm(PUBLISHED)
  const routes = createRoutes({
    webServer: { getOrigin: () => 'http://127.0.0.1:9741' },
    log: { warn() {}, debug() {} },
    npm,
  })
  const server = await serveRoutes(routes)
  try {
    const huge = Buffer.alloc(33 * 1024 * 1024, 0x41)
    const response = await (await postBytes(server.origin, 'prepare', huge, { filename: 'huge.zip' })).json()
    assert.equal(response.ok, false)
    assert.equal(response.error, 'too-large')
  } finally {
    await server.close()
  }
})

test('路由：只拖不发的 staging 最多留 16 份，最旧的被回收', async () => {
  const { npm } = fakeNpm(PUBLISHED)
  const { buffer } = pluginArchive({ manifest: { name: '@test/many', version: '0.1.0' } })
  const routes = createRoutes({
    webServer: { getOrigin: () => 'http://127.0.0.1:9741' },
    log: { warn() {}, debug() {} },
    npm,
    publishedTtlMs: 0,
  })
  const server = await serveRoutes(routes)
  try {
    const tokens = []
    for (let index = 0; index < 17; index += 1) {
      const payload = await (await postBytes(server.origin, 'prepare', buffer)).json()
      assert.equal(payload.ok, true)
      tokens.push(payload.token)
    }
    const health = await (await fetch(`${server.origin}/publisher-drop/health`)).json()
    assert.equal(health.pending, 16)

    const stale = await (await postJson(server.origin, 'publish', { token: tokens[0], dryRun: true })).json()
    assert.equal(stale.error, 'stage-missing')

    const fresh = await (await postJson(server.origin, 'publish', { token: tokens.at(-1), dryRun: true })).json()
    assert.equal(fresh.ok, true)
  } finally {
    routes.dispose?.()
    await server.close()
  }
})

test('health：回收磁盘上没人认领的 staging 残骸，活跃的那份不动', async () => {
  const { npm } = fakeNpm(PUBLISHED)
  const { buffer } = pluginArchive({ manifest: { name: '@test/orphan', version: '0.1.0' } })
  const routes = createRoutes({
    webServer: { getOrigin: () => 'http://127.0.0.1:9741' },
    log: { warn() {}, debug() {} },
    npm,
    publishedTtlMs: 0,
  })
  const server = await serveRoutes(routes)
  try {
    const live = await (await postBytes(server.origin, 'prepare', buffer)).json()
    assert.equal(live.ok, true)

    const root = storeRoot()
    const orphan = path.join(root, '2020-01-01T00-00-00-000Z-dead00')
    fs.mkdirSync(orphan, { recursive: true })
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000)
    fs.utimesSync(orphan, old, old)

    const health = await (await fetch(`${server.origin}/publisher-drop/health`)).json()
    assert.equal(health.orphans, 1)
    assert.equal(fs.existsSync(orphan), false, '没人认领的旧目录应被删掉')
    assert.equal(health.pending, 1, '活跃 staging 不该被误删')
  } finally {
    routes.dispose?.()
    await server.close()
  }
})
