/**
 * 路由层测试：真 HTTP server + 假 npm。
 *
 * 覆盖插件页真正会走的路径：探活（含 whoami 缓存）、上传解包、闸门拦截、预演（dry-run）、
 * 真发布、放弃、并发发布锁、跨域拒绝、方法拒绝。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createRoutes } from '../../../official/capyclaw-publisher/server/routes.mjs'
import { fakeNpm, makeTarGz, pluginArchive, postBytes, postJson, serveRoutes } from './fixtures.mjs'

async function withRoutes(npmOptions, fn) {
  const { npm, calls } = fakeNpm(npmOptions)
  const state = { origin: '' }
  const routes = createRoutes({
    webServer: { getOrigin: () => state.origin },
    log: { warn() {}, debug() {} },
    packageVersion: '0.1.2',
    /* 每个用例都用同一个包名，必须关掉跨用例的版本缓存。 */
    publishedTtlMs: 0,
    npm,
  })
  const server = await serveRoutes(routes)
  state.origin = server.origin
  try {
    await fn({ origin: server.origin, calls })
  } finally {
    await server.close()
  }
}

const getHealth = async (origin) => (await fetch(`${origin}/publisher-drop/health`)).json()

test('health：返回 npm 身份与版本，whoami 只跑一次（60s 缓存）', async () => {
  await withRoutes({}, async ({ origin, calls }) => {
    const first = await getHealth(origin)
    assert.equal(first.ok, true)
    assert.equal(first.contractVersion, '1.0.0')
    assert.equal(first.packageVersion, '0.1.2')
    assert.deepEqual(first.npm, { ok: true, user: 'tester' })
    assert.equal(first.pending, 0)

    await getHealth(origin)
    await getHealth(origin)
    assert.equal(calls.filter((call) => call === 'whoami').length, 1)
  })
})

test('health：npm 未登录时给出 hint，不抛错', async () => {
  const state = { origin: '' }
  const routes = createRoutes({
    webServer: { getOrigin: () => state.origin },
    whoami: async () => ({ ok: false, hint: 'npm whoami 失败——在宿主机 npm login，或设置 NODE_AUTH_TOKEN' }),
    npm: async () => ({ status: 0, stdout: '', stderr: '' }),
  })
  const server = await serveRoutes(routes)
  state.origin = server.origin
  try {
    const health = await getHealth(server.origin)
    assert.equal(health.ok, true)
    assert.equal(health.npm.ok, false)
    assert.match(health.npm.hint, /npm login/)
  } finally {
    await server.close()
  }
})

test('方法/来源校验：非 GET 405，跨域 403', async () => {
  await withRoutes({}, async ({ origin }) => {
    const wrongMethod = await postJson(origin, 'health', {})
    assert.equal(wrongMethod.status, 405)
    assert.equal((await wrongMethod.json()).error, 'method-not-allowed')

    const foreign = await fetch(`${origin}/publisher-drop/health`, { headers: { origin: 'https://evil.example' } })
    assert.equal(foreign.status, 403)
    assert.equal((await foreign.json()).error, 'forbidden')

    const loopback = await fetch(`${origin}/publisher-drop/health`, { headers: { origin: 'http://localhost:1234' } })
    assert.equal(loopback.status, 200)
  })
})

test('prepare：第一次发布 → plan=first，返回 token 与文件数', async () => {
  await withRoutes({}, async ({ origin }) => {
    const { buffer, manifest } = pluginArchive()
    const response = await postBytes(origin, 'prepare', buffer)
    assert.equal(response.status, 200)
    const preview = await response.json()
    assert.equal(preview.ok, true)
    assert.equal(preview.name, manifest.name)
    assert.equal(preview.version, '0.1.0')
    assert.equal(preview.plan.mode, 'first')
    assert.equal(preview.plan.version, '0.1.0')
    assert.equal(typeof preview.token, 'string')
    assert.ok(preview.token.length > 10)
    assert.equal(preview.files, 3)
    assert.deepEqual(preview.blocking, [])

    const health = await getHealth(origin)
    assert.equal(health.pending, 1)

    const discarded = await postJson(origin, 'discard', { token: preview.token })
    assert.deepEqual(await discarded.json(), { ok: true, discarded: true })
    assert.equal((await getHealth(origin)).pending, 0)
  })
})

test('prepare：同版本已发布 → plan=bump（patch+1）并给出预警', async () => {
  await withRoutes({ versions: ['0.1.0'], latest: '0.1.0' }, async ({ origin }) => {
    const { buffer } = pluginArchive()
    const preview = await (await postBytes(origin, 'prepare', buffer)).json()
    assert.equal(preview.ok, true)
    assert.equal(preview.plan.mode, 'bump')
    assert.equal(preview.plan.version, '0.1.1')
    assert.equal(preview.latest, '0.1.0')
    assert.ok(preview.warnings.some((line) => line.includes('0.1.1')))
    await postJson(origin, 'discard', { token: preview.token })
  })
})

test('prepare：包内版本更新 → plan=ahead 且不改版本', async () => {
  await withRoutes({ versions: ['0.1.0'], latest: '0.1.0' }, async ({ origin }) => {
    const { buffer } = pluginArchive({ manifest: { version: '0.2.0' } })
    const preview = await (await postBytes(origin, 'prepare', buffer)).json()
    assert.equal(preview.plan.mode, 'ahead')
    assert.equal(preview.plan.version, '0.2.0')
    await postJson(origin, 'discard', { token: preview.token })
  })
})

test('prepare：坏包 / 空包 / 没有 package.json / registry 不可达', async () => {
  await withRoutes({}, async ({ origin }) => {
    const garbage = await (await postBytes(origin, 'prepare', Buffer.from('not an archive at all'))).json()
    assert.equal(garbage.ok, false)
    assert.equal(garbage.error, 'unpack-failed')
    assert.match(garbage.message, /无法识别/)

    const empty = await (await postBytes(origin, 'prepare', Buffer.alloc(0))).json()
    assert.equal(empty.ok, false)
    assert.equal(empty.error, 'empty')

    const noManifest = makeTarGz([{ name: 'pkg/readme.md', content: 'hi' }])
    const missing = await (await postBytes(origin, 'prepare', noManifest)).json()
    assert.equal(missing.ok, false)
    assert.match(missing.message, /package\.json/)
  })

  await withRoutes({ viewStatus: 1 }, async ({ origin }) => {
    const { buffer } = pluginArchive()
    const preview = await (await postBytes(origin, 'prepare', buffer)).json()
    assert.equal(preview.ok, false)
    assert.equal(preview.error, 'registry-unreachable')
    assert.match(preview.message, /@test\/demo-plugin/)
  })
})

test('publish：token 不存在 → stage-missing', async () => {
  await withRoutes({}, async ({ origin }) => {
    const response = await postJson(origin, 'publish', { token: 'nope' })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.ok, false)
    assert.equal(result.error, 'stage-missing')
  })
})

test('publish：private 包被闸门拦住，不调用 npm publish', async () => {
  await withRoutes({}, async ({ origin, calls }) => {
    const { buffer } = pluginArchive({ manifest: { private: true } })
    const preview = await (await postBytes(origin, 'prepare', buffer)).json()
    assert.equal(preview.ok, true)
    assert.ok(preview.blocking.length > 0)

    const result = await (await postJson(origin, 'publish', { token: preview.token })).json()
    assert.equal(result.ok, false)
    assert.equal(result.error, 'gate-failed')
    assert.ok(result.blocking.length > 0)
    assert.equal(calls.some((call) => call.startsWith('publish')), false)
    await postJson(origin, 'discard', { token: preview.token })
  })
})

test('publish：预演 dry-run 成功但不落 registry、不清 staging', async () => {
  await withRoutes({}, async ({ origin, calls }) => {
    const { buffer } = pluginArchive()
    const preview = await (await postBytes(origin, 'prepare', buffer)).json()
    const result = await (await postJson(origin, 'publish', { token: preview.token, dryRun: true })).json()

    assert.equal(result.ok, true)
    assert.equal(result.dryRun, true)
    assert.equal(result.name, preview.name)
    assert.equal(calls.some((call) => call.startsWith('publish') && call.includes('--dry-run')), true)
    assert.equal(calls.some((call) => call.startsWith('view ') && call.includes('@0.1.0')), false)

    const health = await getHealth(origin)
    assert.equal(health.pending, 1)
    assert.equal(health.recent[0].dryRun, true)

    await postJson(origin, 'discard', { token: preview.token })
  })
})

test('publish：真发布成功后回收 staging，recent 留痕', async () => {
  await withRoutes({}, async ({ origin }) => {
    const { buffer } = pluginArchive()
    const preview = await (await postBytes(origin, 'prepare', buffer)).json()

    const result = await (await postJson(origin, 'publish', { token: preview.token })).json()
    assert.equal(result.ok, true)
    assert.equal(result.version, '0.1.0')
    assert.equal(result.tag, 'latest')
    assert.equal(result.dryRun, false)
    assert.match(result.url, /npmjs\.com\/package\/@test\/demo-plugin\/v\/0\.1\.0/)

    const health = await getHealth(origin)
    assert.equal(health.pending, 0)
    assert.equal(health.recent[0].ok, true)
    assert.equal(health.recent[0].version, '0.1.0')
  })
})

test('publish：可覆盖目标版本（version 字段生效）', async () => {
  await withRoutes({}, async ({ origin }) => {
    const { buffer } = pluginArchive()
    const preview = await (await postBytes(origin, 'prepare', buffer)).json()
    const result = await (await postJson(origin, 'publish', { token: preview.token, version: '1.4.0', tag: 'beta' })).json()
    assert.equal(result.ok, true)
    assert.equal(result.version, '1.4.0')
    assert.equal(result.tag, 'beta')
  })
})

test('publish：npm 拒绝 → publish-failed 且保留 staging 供重试', async () => {
  await withRoutes({ publishStatus: 1, publishStderr: 'npm error code E403\nnpm error 403 Forbidden' }, async ({ origin }) => {
    const { buffer } = pluginArchive()
    const preview = await (await postBytes(origin, 'prepare', buffer)).json()
    const result = await (await postJson(origin, 'publish', { token: preview.token })).json()

    assert.equal(result.ok, false)
    assert.equal(result.error, 'publish-failed')
    assert.match(result.message, /E403|403/)

    const health = await getHealth(origin)
    assert.equal(health.pending, 1)
    assert.equal(health.recent[0].ok, false)
    await postJson(origin, 'discard', { token: preview.token })
  })
})

test('publish：并发第二发被 busy 拦住（单飞锁）', async () => {
  await withRoutes({ delayMs: 250 }, async ({ origin }) => {
    const first = await (await postBytes(origin, 'prepare', pluginArchive().buffer)).json()
    const second = await (await postBytes(origin, 'prepare', pluginArchive({ manifest: { name: '@test/other-plugin' } }).buffer)).json()
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)

    const publishing = postJson(origin, 'publish', { token: first.token })
    await new Promise((resolve) => setTimeout(resolve, 60))
    const blocked = await (await postJson(origin, 'publish', { token: second.token })).json()
    assert.equal(blocked.ok, false)
    assert.equal(blocked.error, 'busy')

    const finished = await (await publishing).json()
    assert.equal(finished.ok, true)
    await postJson(origin, 'discard', { token: second.token })
  })
})

test('discard：未知 token 是幂等成功，重复放弃也安全', async () => {
  await withRoutes({}, async ({ origin }) => {
    assert.deepEqual(await (await postJson(origin, 'discard', {})).json(), { ok: true, discarded: false })
    const { buffer } = pluginArchive()
    const preview = await (await postBytes(origin, 'prepare', buffer)).json()
    assert.deepEqual(await (await postJson(origin, 'discard', { token: preview.token })).json(), { ok: true, discarded: true })
    assert.deepEqual(await (await postJson(origin, 'discard', { token: preview.token })).json(), { ok: true, discarded: false })
  })
})

test('稳定性：发布进行中时 health 仍然秒回（npm 调用不阻塞事件循环）', async () => {
  await withRoutes({ delayMs: 700 }, async ({ origin }) => {
    await getHealth(origin) /* 先预热 whoami 缓存 */
    const preview = await (await postBytes(origin, 'prepare', pluginArchive().buffer)).json()

    const publishing = postJson(origin, 'publish', { token: preview.token })
    await new Promise((resolve) => setTimeout(resolve, 120))

    const started = Date.now()
    const health = await getHealth(origin)
    const elapsed = Date.now() - started
    assert.equal(health.ok, true)
    assert.ok(elapsed < 400, `发布期间 health 被阻塞了 ${elapsed}ms`)

    const result = await (await publishing).json()
    assert.equal(result.ok, true)
  })
})

test('稳定性：多轮 prepare + discard 不泄漏 staging 句柄', async () => {
  await withRoutes({}, async ({ origin }) => {
    const tokens = []
    for (let index = 0; index < 5; index += 1) {
      const preview = await (await postBytes(origin, 'prepare', pluginArchive({
        manifest: { name: `@test/leak-${index}` },
      }).buffer)).json()
      assert.equal(preview.ok, true)
      tokens.push(preview.token)
    }
    assert.equal((await getHealth(origin)).pending, 5)
    for (const token of tokens) await postJson(origin, 'discard', { token })
    assert.equal((await getHealth(origin)).pending, 0)
  })
})

test('dispose：插件卸载时回收未发布的 staging', async () => {
  const { npm } = fakeNpm({})
  const state = { origin: '' }
  const routes = createRoutes({ webServer: { getOrigin: () => state.origin }, npm })
  const server = await serveRoutes(routes)
  state.origin = server.origin
  try {
    const preview = await (await postBytes(server.origin, 'prepare', pluginArchive().buffer)).json()
    assert.equal(preview.ok, true)
    assert.equal((await getHealth(server.origin)).pending, 1)

    routes.dispose()
    assert.equal((await getHealth(server.origin)).pending, 0)
  } finally {
    await server.close()
  }
})

test('prepare：坏 JSON 的 publish body 不会打崩路由', async () => {  await withRoutes({}, async ({ origin }) => {
    const response = await fetch(`${origin}/publisher-drop/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"token":',
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).error, 'bad-request')
  })
})

test('prepare：响应不泄漏本机路径（stagedDir 已移除，token 是唯一句柄）', async () => {
  await withRoutes({}, async ({ origin }) => {
    const { buffer } = pluginArchive()
    const response = await postBytes(origin, 'prepare', buffer)
    const text = await response.text()
    const preview = JSON.parse(text)
    assert.equal(preview.ok, true)
    assert.equal('stagedDir' in preview, false)
    assert.equal(/capyclaw-publisher[\\/]+drop/.test(text), false, '响应里不能出现 staging 根目录')
    assert.equal(/[A-Za-z]:\\/.test(text), false, '响应里不能出现盘符路径')
    assert.equal(/\/(home|Users)\//.test(text), false, '响应里不能出现 POSIX 家目录')
    /* token 仍然是唯一句柄：拿着它能正常放弃 staging。 */
    assert.deepEqual(await (await postJson(origin, 'discard', { token: preview.token })).json(), { ok: true, discarded: true })
  })
})
