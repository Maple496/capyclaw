/**
 * 展示墙 relay 行为测试（从 artifacts 导入，与 browser/ppt/canvas 同形）。
 * 覆盖：零工具面、健康/桥声明、静态选择器页、/claim 显式认领（explicit/冲突/降级/
 * 会话段/body.sid 优先）、以及 idleDefault 标记落进 suite 清单与 cordis.patch.yml。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const WORKBENCH = path.join(ROOT, 'artifacts', 'plugin', 'capyclaw-wall-workbench')
const SUITE = path.join(ROOT, 'artifacts', 'plugin', 'capyclaw-wall-suite')
const BROWSER_SUITE = path.resolve(ROOT, '..', 'browser', 'artifacts', 'plugin', 'capyclaw-browser-suite')

const { startRelay } = await import(pathToFileURL(path.join(WORKBENCH, 'server', 'relay.mjs')).href)

function randomPort() { return 20000 + Math.floor(Math.random() * 18000) }

async function withRelay(options, fn) {
  const hostDir = mkdtempSync(path.join(os.tmpdir(), 'wall-test-'))
  const relay = await startRelay({ port: randomPort(), hostDir, ...options })
  assert.equal(relay.reused, false, '测试应拿到新实例而非复用')
  try {
    await fn(relay)
  } finally {
    await relay.stop()
    rmSync(hostDir, { recursive: true, force: true })
  }
}

function fakeWorkStore(behavior = {}) {
  const calls = []
  return {
    calls,
    claimSessionMode(sessionId, kind, claimedBy = '', opts = {}) {
      calls.push({ sessionId, kind, claimedBy, opts })
      if (behavior.conflict) {
        return { ok: false, kind, lockedTo: behavior.conflict, claimedAt: '2026-01-01T00:00:00.000Z' }
      }
      return { ok: true, kind, fresh: true, explicit: !!opts.explicit }
    },
    getSessionMode: () => null,
  }
}

async function postJson(base, pathname, body) {
  const res = await fetch(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

test('零工具面：relay.tools=null，健康声明 model:null 的桥', async () => {
  await withRelay({}, async (relay) => {
    assert.equal(relay.tools, null, '展示墙不提供 MCP 工具')
    const health = await (await fetch(relay.url + '/healthz')).json()
    assert.equal(health.bridgeInfo.id, 'wall-workbench')
    assert.equal(health.bridgeInfo.model, null)
    assert.equal(health.contractsOk, true)
    assert.equal(health.selector, true)
  })
})

test('静态选择器页：白名单命中 200，未命中 404', async () => {
  await withRelay({}, async (relay) => {
    const home = await fetch(relay.url + '/')
    assert.equal(home.status, 200)
    assert.match(await home.text(), /选择要做什么/)
    assert.equal((await fetch(relay.url + '/app.js')).status, 200)
    assert.equal((await fetch(relay.url + '/style.css')).status, 200)
    assert.equal((await fetch(relay.url + '/nope.txt')).status, 404)
  })
})

test('/claim 显式认领：explicit:true 透传，claimedBy=wall-workbench', async () => {
  const store = fakeWorkStore()
  await withRelay({ getWorkStore: () => store }, async (relay) => {
    const { status, json } = await postJson(relay.url, '/claim', { sid: 's-wall-1', kind: 'ppt' })
    assert.equal(status, 200)
    assert.deepEqual(json, { ok: true, kind: 'ppt', fresh: true, explicit: true })
    assert.deepEqual(store.calls[0], { sessionId: 's-wall-1', kind: 'ppt', claimedBy: 'wall-workbench', opts: { explicit: true } })
  })
})

test('/claim 冲突：已固化种类硬拒，HTTP 仍 200 带 lockedTo', async () => {
  const store = fakeWorkStore({ conflict: 'canvas' })
  await withRelay({ getWorkStore: () => store }, async (relay) => {
    const { status, json } = await postJson(relay.url, '/claim', { sid: 's-wall-2', kind: 'ppt' })
    assert.equal(status, 200)
    assert.equal(json.ok, false)
    assert.equal(json.lockedTo, 'canvas')
  })
})

test('/claim 底座缺席：降级 skipped（不启用模式锁）', async () => {
  await withRelay({}, async (relay) => {
    const { status, json } = await postJson(relay.url, '/claim', { sid: 's-wall-3', kind: 'browser' })
    assert.equal(status, 200)
    assert.deepEqual(json, { ok: true, kind: 'browser', skipped: true })
  })
})

test('/claim 非法 kind → 400', async () => {
  await withRelay({}, async (relay) => {
    assert.equal((await postJson(relay.url, '/claim', { sid: 's', kind: 'Bad Kind!' })).status, 400)
    assert.equal((await postJson(relay.url, '/claim', { sid: 's' })).status, 400)
  })
})

test('/claim 会话段兜底：URL 的 /s/<sid> 作 sid', async () => {
  const store = fakeWorkStore()
  await withRelay({ getWorkStore: () => store }, async (relay) => {
    const { status, json } = await postJson(relay.url, '/s/s-url-9/claim', { kind: 'browser' })
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.equal(store.calls[0].sessionId, 's-url-9')
  })
})

test('/claim body.sid 优先于 URL 会话段（retarget 后 URL 仍是旧 sid）', async () => {
  const store = fakeWorkStore()
  await withRelay({ getWorkStore: () => store }, async (relay) => {
    const { json } = await postJson(relay.url, '/s/s-old/claim', { sid: 's-new', kind: 'ppt' })
    assert.equal(json.ok, true)
    assert.equal(store.calls[0].sessionId, 's-new')
  })
})

test('idleDefault 标记：落进 wall suite 清单 rows 与 cordis.patch.yml；browser 不带', () => {
  const manifest = JSON.parse(readFileSync(path.join(SUITE, 'dsh-suite.json'), 'utf8'))
  const row = manifest.rows.find((r) => r.id === 'wall-workbench')
  assert.ok(row, 'wall-workbench 注册行存在')
  assert.equal(row.config.mountPath, '/capyclaw/wall')
  assert.equal(row.config.idleDefault, true, '空态兜底标记')
  const patch = readFileSync(path.join(SUITE, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /"idleDefault":true/, 'cordis.patch.yml 透传 idleDefault')

  /* 负向对照：普通工作台不带 idleDefault。 */
  const browserManifest = JSON.parse(readFileSync(path.join(BROWSER_SUITE, 'dsh-suite.json'), 'utf8'))
  for (const r of browserManifest.rows) {
    assert.notEqual(r.config && r.config.idleDefault, true, 'browser 注册行不应带 idleDefault')
  }
})