import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { apply, __surfaceInternals } from '../index.js'
import { createSurfaceStore } from '../lib/store.mjs'
import { createNativeStore } from '../lib/native-store.mjs'
import { conversationSurfaces, sameOriginPath, workbenchPath, workbenchSurfaces } from '../lib/adapters.mjs'

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'surface-test-'))
}

function makeReq({ url = '/', method = 'GET', body = '' } = {}) {
  const req = Readable.from(body ? [Buffer.from(body)] : [])
  req.url = url
  req.method = method
  return req
}

function makeRes() {
  const out = { status: 0, headers: {}, text: '' }
  const res = {
    writeHead(status, headers) {
      out.status = status
      out.headers = headers || {}
      return res
    },
    end(chunk) {
      out.text = chunk === undefined ? '' : String(chunk)
    },
  }
  return { res, out, json: () => JSON.parse(out.text) }
}

function fakeCtx({ sessions = [], titles = new Map(), ledgerFile = '' } = {}) {
  const routes = []
  const effects = []
  const provided = {}
  const ctx = {
    webServer: {
      getOrigin: () => 'http://127.0.0.1:5337',
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    get(name) {
      if (name === 'sessionQuery') {
        return {
          async listSessions() {
            return sessions
          },
          async readTitleSnapshots(ids) {
            const map = new Map()
            for (const id of ids) if (titles.has(id)) map.set(id, { sessionId: id, title: titles.get(id) })
            return map
          },
        }
      }
      return undefined
    },
    effect(fn) {
      effects.push(fn())
    },
    provide(name, value) {
      provided[name] = value
    },
  }
  return { ctx, routes, effects, provided, ledgerFile }
}

async function callRoute(routes, pathname, { method = 'GET', body = '' } = {}) {
  const pathOnly = pathname.split('?')[0]
  const route = routes.find((one) => one.path === pathOnly)
  assert.ok(route, `没有注册路由 ${pathOnly}`)
  const { res, out, json } = makeRes()
  await route.handler(makeReq({ url: pathname, method, body }), res)
  return { out, json }
}

test('store：登记两个表面，能按 id 取回', () => {
  const store = createSurfaceStore({ root: tempRoot() })
  store.upsertAll([
    { id: 'conversation:s1', kind: 'conversation', label: '写一份 PPT', route: '/capyclaw/chatbox/s/s1/' },
    { id: 'workbench:ppt', kind: 'workbench', label: 'PPT 工作台', route: '/capyclaw/ppt/' },
  ])
  assert.equal(store.list().length, 2)
  assert.equal(store.get('workbench:ppt').label, 'PPT 工作台')
  assert.equal(store.get('nope'), null)
})

test('原生后端：用 ctx.state 的 backend 落盘，门面和自带后端一致', () => {
  const files = new Map()
  const makeBackend = (file, options = {}) => {
    let doc = files.has(file) ? JSON.parse(files.get(file)) : null
    if (!doc && options.initialDoc) doc = JSON.parse(JSON.stringify(options.initialDoc))
    const journal = []
    return {
      readState: () => (doc === null ? null : JSON.parse(JSON.stringify(doc))),
      writeState: (next) => { doc = JSON.parse(JSON.stringify(next)); files.set(file, JSON.stringify(doc)) },
      appendJournal: (event) => journal.push(event),
      journalTail: (limit = 8) => journal.slice(-limit),
      writeCheckpoint: () => {},
      listCheckpoints: () => [],
      readCheckpoint: () => null,
    }
  }
  const store = createNativeStore({ state: { createFileBackend: makeBackend }, root: path.join(tempRoot(), 'surfaces') })
  assert.equal(store.native, true)
  store.upsertAll([
    { id: 'conversation:s1', kind: 'conversation', label: '会话一', route: '/capyclaw/chatbox/s/s1/' },
    { id: 'workbench:ppt', kind: 'workbench', label: 'PPT' },
  ])
  assert.equal(store.list().length, 2)
  const state = store.patchState('workbench:ppt', { deck: 'demo', scroll: 2 })
  assert.deepEqual(state, { deck: 'demo', scroll: 2 })
  assert.deepEqual(store.readState('workbench:ppt'), { deck: 'demo', scroll: 2 })
  const generation = store.get('workbench:ppt').generation
  assert.ok(generation > 0)
  assert.deepEqual(store.readJournal('workbench:ppt').map((one) => one.op), ['state'])
  store.writeCache('workbench:ppt', { pages: 11 })
  assert.deepEqual(store.readCache('workbench:ppt'), { pages: 11 })
  store.patchState('workbench:ppt', { scroll: null })
  assert.equal(store.readCache('workbench:ppt'), null)
  assert.deepEqual(store.readState('workbench:ppt'), { deck: 'demo' })
})

test('store：重复登记同一 id 不会长出第二条，generation/geometry 保留', () => {
  const store = createSurfaceStore({ root: tempRoot() })
  store.upsertAll([{ id: 'workbench:ppt', kind: 'workbench', label: '旧名字', geometry: { x: 10 } }])
  store.patchState('workbench:ppt', { deck: 'demo' })
  const generation = store.get('workbench:ppt').generation
  store.upsertAll([{ id: 'workbench:ppt', kind: 'workbench', label: '新名字' }])
  assert.equal(store.list().length, 1)
  assert.equal(store.get('workbench:ppt').label, '新名字')
  assert.equal(store.get('workbench:ppt').generation, generation)
  assert.deepEqual(store.get('workbench:ppt').geometry, { x: 10 })
})

test('store：state 浅合并、null 删键、写 journal、推进 generation', () => {
  const store = createSurfaceStore({ root: tempRoot() })
  store.upsertAll([{ id: 'workbench:ppt', kind: 'workbench', label: 'ppt' }])
  const before = store.get('workbench:ppt').generation
  store.patchState('workbench:ppt', { deck: 'session-403761f7', scroll: 3 })
  assert.deepEqual(store.readState('workbench:ppt'), { deck: 'session-403761f7', scroll: 3 })
  store.patchState('workbench:ppt', { scroll: null })
  assert.deepEqual(store.readState('workbench:ppt'), { deck: 'session-403761f7' })
  assert.ok(store.get('workbench:ppt').generation > before)
  assert.deepEqual(
    store.readJournal('workbench:ppt').map((one) => one.op),
    ['state', 'state'],
  )
})

test('store：缓存按代失效', () => {
  const store = createSurfaceStore({ root: tempRoot() })
  store.upsertAll([{ id: 'workbench:ppt', kind: 'workbench', label: 'ppt' }])
  store.writeCache('workbench:ppt', { pages: 11 })
  assert.deepEqual(store.readCache('workbench:ppt'), { pages: 11 })
  store.patchState('workbench:ppt', { anything: 1 })
  assert.equal(store.readCache('workbench:ppt'), null)
})

test('adapters：工作台 id → 同源路径', () => {
  assert.equal(workbenchPath('ppt-workbench'), '/capyclaw/ppt/')
  assert.equal(workbenchPath('browser-workbench'), '/capyclaw/browser/')
  assert.equal(workbenchPath('随便'), '')
  assert.equal(sameOriginPath('http://127.0.0.1:5337/capyclaw/ppt', 'http://127.0.0.1:5337'), '/capyclaw/ppt/')
  assert.equal(sameOriginPath('http://127.0.0.1:29870/x/', 'http://127.0.0.1:5337'), '')
})

test('adapters：台账 → 工作台表面；异源退回 /capyclaw/<名字>/', () => {
  const root = tempRoot()
  const ledger = path.join(root, 'portal-ledger.json')
  fs.writeFileSync(
    ledger,
    JSON.stringify({
      version: 1,
      ports: [
        { id: 'ppt-workbench', title: 'PPT 工作台', url: 'http://127.0.0.1:5337/capyclaw/ppt/', lastAt: '2026-11-13T16:00:00Z' },
        { id: 'canvas-workbench', title: 'Canvas', url: 'http://127.0.0.1:26743/capyclaw/canvas/' },
      ],
    }),
  )
  const rows = workbenchSurfaces({ ledgerFile: ledger, origin: 'http://127.0.0.1:5337' })
  assert.equal(rows.length, 2)
  assert.equal(rows[0].id, 'workbench:ppt')
  assert.equal(rows[0].route, '/capyclaw/ppt/')
  assert.equal(rows[1].route, '/capyclaw/canvas/')
})

test('adapters：会话 → 表面，标题来自 dsh 的标题快照', async () => {
  const sessionQuery = {
    async listSessions() {
      return [
        { header: { id: 'session-a', workspace: 'W', createdAt: Date.parse('2026-11-14T00:00:00Z') }, live: true },
        { header: { id: 'session-b', workspace: 'W', createdAt: Date.parse('2026-11-13T00:00:00Z') }, live: false },
      ]
    },
    async readTitleSnapshots() {
      return new Map([['session-a', { sessionId: 'session-a', title: '把 demo 第二页换成图' }]])
    },
  }
  const rows = await conversationSurfaces({ sessionQuery, workspace: 'W' })
  assert.equal(rows.length, 2)
  assert.equal(rows[0].id, 'conversation:session-a')
  assert.equal(rows[0].label, '把 demo 第二页换成图')
  assert.equal(rows[0].route, '/capyclaw/chatbox/s/session-a/')
  assert.equal(rows[1].label, 'b') // 没有标题时退回 id 去掉 session- 前缀的短形式
})

test('路由：list / get / role / state 四条能走通', async () => {
  const root = tempRoot()
  const ledger = path.join(root, 'portal-ledger.json')
  fs.writeFileSync(ledger, JSON.stringify({ ports: [{ id: 'ppt-workbench', title: 'PPT', url: 'http://127.0.0.1:5337/capyclaw/ppt/' }] }))
  const { ctx, routes } = fakeCtx({
    sessions: [{ header: { id: 'session-a', workspace: '', createdAt: Date.now() } }],
    titles: new Map([['session-a', '会话一']]),
  })
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    fs.mkdirSync(root, { recursive: true })
    fs.copyFileSync(ledger, path.join(root, 'portal-ledger.json'))
    apply(ctx)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const listed = await callRoute(routes, `${__surfaceInternals.PREFIX}/api/list`)
    assert.equal(listed.json().ok, true)
    assert.ok(listed.json().surfaces.some((one) => one.id === 'workbench:ppt'))
    assert.ok(listed.json().surfaces.some((one) => one.id === 'conversation:session-a'))

    const role = await callRoute(routes, `${__surfaceInternals.PREFIX}/api/touch`, {
      method: 'POST',
      body: JSON.stringify({ id: 'workbench:ppt', geometry: { w: 520 } }),
    })
    assert.equal(role.json().ok, true)
    assert.equal(role.json().surface.geometry.w, 520)

    const state = await callRoute(routes, `${__surfaceInternals.PREFIX}/api/state`, {
      method: 'POST',
      body: JSON.stringify({ id: 'workbench:ppt', patch: { deck: 'demo' } }),
    })
    assert.deepEqual(state.json().state, { deck: 'demo' })

    const missing = await callRoute(routes, `${__surfaceInternals.PREFIX}/api/get?id=nope`)
    assert.equal(missing.out.status, 404)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('路由：state 写入不存在的表面返回 400', async () => {
  const root = tempRoot()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const { ctx, routes } = fakeCtx()
    apply(ctx)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const res = await callRoute(routes, `${__surfaceInternals.PREFIX}/api/state`, {
      method: 'POST',
      body: JSON.stringify({ id: 'nope', patch: { a: 1 } }),
    })
    assert.equal(res.out.status, 400)
    assert.equal(res.json().ok, false)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})
