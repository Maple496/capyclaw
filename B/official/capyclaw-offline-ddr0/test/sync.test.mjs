/**
 * 主站同步验收（lib/sync.mjs + lib/remote.mjs）—— mock 传输，不打真网络。
 *
 * 用户语义：每件线上作品只拉一次，之后只有版本更新才拉，拉完落盘（work-store + mirror）。
 * 覆盖：
 *  - 首拉全量：新公开作品预装（seeded），代码/版本/台账落盘，mirror 刷新；
 *  - 版本门控：二次 run 零代码请求（只列表 pass），skipped 计数；
 *  - 上游升版：只拉该件，saveVersion 升版，旧版本归档可回读；
 *  - sha256 去重：force 重拉但内容未变 → 不重复升版（refreshed）；
 *  - includeNew=false：新作品跳过，只更新已预装；
 *  - 单件失败隔离：一件代码非200，其余照常；
 *  - 并发锁：running 时再 run 抛 E_SYNC_BUSY；
 *  - 离线优先：上游列表不可达 → ok:false，不抛、不落脏数据；
 *  - remote 客户端：注入 request 生效、getJson 非200/坏JSON 返回 null。
 *
 * 跑法：node --test --test-isolation=none test/*.test.mjs（包内 npm test）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createWorkStore } from '@capyclaw/work-store/src'
import { createSync } from '../lib/sync.mjs'
import { createRemoteClient } from '../lib/remote.mjs'
import { createWorkStoreSource } from '../lib/workstore.mjs'

function tmpDir(t, prefix = 'ddr0-sync-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  return dir
}
function newWS(t) {
  const home = tmpDir(t)
  const ws = createWorkStore({ env: { DSH_HOME: home } })
  t.after(() => { try { ws.close() } catch { /* ignore */ } })
  return ws
}

/** 构造一个上游作品 item（列表形状，自带 latest_version）。 */
function upItem(id, { version = 1, name = `作品${id}`, cat = 'ppt', decorator = '' } = {}) {
  return {
    id, ref: `WORKS-${id}`, name, tags: '示例', emoji: '📑', author: '站长',
    description: `描述${id}`, brief: `简介${id}`, status: 3,
    latest_version: version, default_version: version,
    code_url: `/api/works/works/${id}/version/${version}/js`,
    view: decorator ? { kind: 'code', decorator, source: '%%%WORKS-WORKFLOW-SOURCE%%%' } : { kind: 'code' },
    item_type: 'works',
  }
}

/**
 * mock 上游：按路径返回响应。state 可被测试改写以模拟升版/故障。
 * 记录每次请求路径，供「零代码请求」断言。
 */
function mockRemote(state) {
  const calls = []
  async function request(p, method = 'GET') {
    calls.push(p)
    // 列表
    const listM = /^\/api\/community\/category\/([a-z_]+)\?/.exec(p)
    if (listM) {
      const cat = listM[1]
      const items = (state.items || []).filter((it) => (it._cat || 'ppt') === cat)
      return json({ status: 'ok', items, total: items.length, limit: 100, offset: 0, has_more: false })
    }
    // 代码
    const codeM = /^\/api\/works\/works\/(\d+)\/version\/(\d+)\/js$/.exec(p)
    if (codeM) {
      const id = Number(codeM[1])
      if (state.failCode && state.failCode.has(id)) return { status: 500, headers: {}, body: Buffer.alloc(0) }
      const code = (state.code && state.code[id]) || `// code ${id} v${codeM[2]}`
      return { status: 200, headers: { 'content-type': 'application/javascript' }, body: Buffer.from(code, 'utf8') }
    }
    // 装饰器
    if (/\/decorator\.js$/.test(p)) {
      return { status: 200, headers: { 'content-type': 'application/javascript' }, body: Buffer.from('// decorator', 'utf8') }
    }
    // viewSource
    if (/\/description-md$/.test(p)) {
      return json({ view_source: '{"slides":[]}', description_md: '' })
    }
    // 详情
    const detM = /^\/api\/works\/(\d+)$/.exec(p)
    if (detM) {
      const it = (state.items || []).find((x) => x.id === Number(detM[1]))
      return json({ status: 'ok', item: it || null })
    }
    return { status: 404, headers: {}, body: Buffer.alloc(0) }
  }
  function json(obj) {
    return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(obj), 'utf8') }
  }
  const client = createRemoteClient({ request, originHost: 'ddr0.test' })
  return { client, calls }
}

/** 建一个空 mirror 目录（manifest=[] + files/）。 */
function newMirror(t) {
  const dir = tmpDir(t, 'ddr0-sync-mirror-')
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), '[]')
  return dir
}
function readManifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
}

test('首拉全量：新公开作品预装 + 代码/版本/台账落盘 + mirror 刷新', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const state = { items: [upItem(3687, { version: 16 }), upItem(3686, { version: 15, decorator: 'WORKS-3686@15' })] }
  const { client } = mockRemote(state)
  const sync = createSync({ store: ws, remote: client, mirrorDir })
  const report = await sync.run({})
  assert.equal(report.ok, true)
  assert.equal(report.checked, 2)
  assert.equal(report.seeded, 2)
  assert.equal(report.fetched, 2)
  assert.equal(report.failed, 0)
  // work-store：两件预装，版本指针=上游版本，代码落盘。
  const a = ws.getWork('ddr0:ppt:ddr0-3687')
  assert.ok(a, '作品 3687 已预装')
  assert.equal(a.meta.ddr0.latest_version, 16)
  assert.equal(a.currentVersion, 1, 'saveVersion 一次 → v1')
  assert.equal(ws.readState(a.id).code, '// code 3687 v16')
  assert.equal(ws.listVersions(a.id).length, 1)
  // 台账。
  const ledger = ws.getMeta('ddr0.sync')
  assert.equal(ledger.works['3687'].version, 16)
  assert.ok(ledger.works['3687'].sha256)
  assert.ok(ledger.lastSyncAt)
  // mirror：代码条目 + 详情 + 列表快照。
  const manifest = readManifest(mirrorDir)
  assert.ok(manifest.some((e) => e.path === '/api/works/works/3687/version/16/js'))
  assert.ok(manifest.some((e) => e.path === '/api/works/3687'))
  assert.ok(manifest.some((e) => e.path.startsWith('/api/community/category/ppt')))
  // 装饰器作品 3686 的 decorator.js 也入 mirror。
  assert.ok(manifest.some((e) => e.path === '/api/works/works/3686/version/15/decorator.js'))
})

test('版本门控：二次 run 零代码请求，全部 skipped', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const state = { items: [upItem(3687, { version: 16 })] }
  const { client, calls } = mockRemote(state)
  const sync = createSync({ store: ws, remote: client, mirrorDir })
  await sync.run({})
  calls.length = 0
  const report = await sync.run({})
  assert.equal(report.skipped, 1)
  assert.equal(report.fetched, 0)
  // 只列表 pass，没有任何 /version/ 代码请求。
  assert.ok(calls.every((p) => p.startsWith('/api/community/category/')), `不应有代码请求：${calls.join(', ')}`)
  assert.equal(ws.listVersions(ws.getWork('ddr0:ppt:ddr0-3687').id).length, 1, '不重复升版')
})

test('上游升版：只拉该件，saveVersion 升版，旧版本归档可回读', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const state = { items: [upItem(3687, { version: 16 })], code: { 3687: '// v16 code' } }
  const { client } = mockRemote(state)
  const sync = createSync({ store: ws, remote: client, mirrorDir })
  await sync.run({})
  // 上游升到 v17，内容变化。
  state.items = [upItem(3687, { version: 17 })]
  state.code = { 3687: '// v17 code' }
  const report = await sync.run({})
  assert.equal(report.updated, 1)
  assert.equal(report.fetched, 1)
  const a = ws.getWork('ddr0:ppt:ddr0-3687')
  assert.equal(a.meta.ddr0.latest_version, 17)
  assert.equal(a.currentVersion, 2, '升版 → v2')
  assert.equal(ws.readState(a.id).code, '// v17 code')
  const versions = ws.listVersions(a.id)
  assert.equal(versions.length, 2)
  assert.equal(ws.getVersion(a.id, 1).payload.code, '// v16 code', '旧版本归档保真')
  assert.equal(ws.getMeta('ddr0.sync').works['3687'].version, 17)
  // mirror 代码条目刷新到 v17。
  assert.ok(readManifest(mirrorDir).some((e) => e.path === '/api/works/works/3687/version/17/js'))
})

test('sha256 去重：force 重拉但内容未变 → refreshed 不升版', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const state = { items: [upItem(3687, { version: 16 })], code: { 3687: '// stable' } }
  const { client } = mockRemote(state)
  const sync = createSync({ store: ws, remote: client, mirrorDir })
  await sync.run({})
  const report = await sync.run({ force: true })
  assert.equal(report.fetched, 1, 'force 会重拉代码')
  assert.equal(report.updated, 0, '内容未变不升版')
  const a = ws.getWork('ddr0:ppt:ddr0-3687')
  assert.equal(a.currentVersion, 1)
  assert.equal(ws.listVersions(a.id).length, 1)
  assert.ok(report.details.some((d) => d.status === 'refreshed'))
})

test('includeNew=false：新作品跳过，只更新已预装', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const state = { items: [upItem(3687, { version: 16 })] }
  const { client } = mockRemote(state)
  const sync = createSync({ store: ws, remote: client, mirrorDir })
  await sync.run({}) // 先预装 3687
  // 上游新增 3688，同时 3687 升版。
  state.items = [upItem(3687, { version: 17 }), upItem(3688, { version: 1 })]
  const report = await sync.run({ includeNew: false })
  assert.equal(report.updated, 1, '3687 升版')
  assert.equal(report.seeded, 0, '3688 不预装')
  assert.equal(report.skipped, 1, '3688 跳过')
  assert.equal(ws.getWork('ddr0:ppt:ddr0-3688'), null)
})

test('单件失败隔离：一件代码非200，其余照常落盘', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const state = {
    items: [upItem(3687, { version: 16 }), upItem(3686, { version: 15 })],
    failCode: new Set([3686]),
  }
  const { client } = mockRemote(state)
  const sync = createSync({ store: ws, remote: client, mirrorDir })
  const report = await sync.run({})
  assert.equal(report.failed, 1)
  assert.equal(report.seeded, 1, '3687 照常预装')
  assert.ok(ws.getWork('ddr0:ppt:ddr0-3687'))
  assert.equal(ws.getWork('ddr0:ppt:ddr0-3686'), null, '失败件不落脏数据')
  assert.ok(report.details.some((d) => d.id === 3686 && d.status === 'failed'))
})

test('并发锁：running 时再 run 抛 E_SYNC_BUSY', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const state = { items: [upItem(3687, { version: 16 })] }
  const { client } = mockRemote(state)
  const sync = createSync({ store: ws, remote: client, mirrorDir })
  const first = sync.run({})
  // 同一 tick 内再触发（running 仍为 true）。
  await assert.rejects(() => sync.run({}), (e) => e.code === 'E_SYNC_BUSY')
  await first
})

test('离线优先：上游列表不可达 → ok:false，不抛、不落脏数据', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const client = createRemoteClient({
    request: async () => ({ status: 0, headers: {}, body: Buffer.alloc(0), error: 'offline' }),
  })
  const sync = createSync({ store: ws, remote: client, mirrorDir })
  const report = await sync.run({})
  assert.equal(report.ok, false)
  assert.equal(report.checked, 0)
  assert.equal(ws.getMeta('ddr0.sync', null), null, '不写脏台账')
  assert.deepEqual(readManifest(mirrorDir), [], 'manifest 不被破坏')
})

test('remote 客户端：注入 request 生效，getJson 非200/坏JSON 返回 null', async () => {
  const seen = []
  const client = createRemoteClient({
    originHost: 'x.test',
    request: async (p) => {
      seen.push(p)
      if (p === '/ok') return { status: 200, headers: {}, body: Buffer.from('{"a":1}') }
      if (p === '/bad') return { status: 200, headers: {}, body: Buffer.from('not-json') }
      return { status: 404, headers: {}, body: Buffer.alloc(0) }
    },
  })
  assert.deepEqual(await client.getJson('/ok'), { a: 1 })
  assert.equal(await client.getJson('/bad'), null)
  assert.equal(await client.getJson('/missing'), null)
  assert.equal(client.originHost, 'x.test')
  assert.deepEqual(seen, ['/ok', '/bad', '/missing'])
})

test('同步后桥代码缓存失效：getCode 读到新版本（mtime 键）', async (t) => {
  const ws = newWS(t)
  const mirrorDir = newMirror(t)
  const state = { items: [upItem(3687, { version: 16 })], code: { 3687: '// v16' } }
  const { client } = mockRemote(state)
  const wsSource = createWorkStoreSource({ dir: tmpDir(t), mirrorDir, store: ws })
  const sync = createSync({ store: ws, remote: client, mirrorDir, wsSource })
  await sync.run({})
  // 桥按数字 id 取代码：先分配 id（listItems），再 getCode。
  const items = wsSource.listItems()
  const it = items.find((x) => x.ddr0_id === 3687)
  assert.ok(it, '预装作品进画廊')
  assert.equal(wsSource.getCode(it.id).toString('utf8'), '// v16')
  // 升版后 getCode 应读到新码（缓存按 manifest mtime 失效）。
  state.items = [upItem(3687, { version: 17 })]
  state.code = { 3687: '// v17' }
  await sync.run({})
  assert.equal(wsSource.getCode(it.id).toString('utf8'), '// v17')
  assert.equal(it.latest_version, 16, '旧 wire 快照仍是 16')
  const fresh = wsSource.listItems().find((x) => x.ddr0_id === 3687)
  assert.equal(fresh.latest_version, 17, '新 wire 透传上游版本')
})