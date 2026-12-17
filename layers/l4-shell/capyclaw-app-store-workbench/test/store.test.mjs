/** 商店核心：安装/卸载/排序/刷新/过滤/持久化/数据空间（内存源+内存后端直测）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.mjs'
import { createRegistry } from '../lib/sources.mjs'
import { createManifestReader, sanitizeDataDirs, resolveRepoRoot } from '../lib/datadirs.mjs'
import { createStoreWorkbench } from '../lib/workbench.mjs'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createToolHost } from '@capyclaw/tool-host/src'

function fakeSource(apps) {
  return {
    id: 'fake', title: 'fake', kind: 'local', realtime: false,
    async listApps() { return apps.map((a) => ({ ...a, sourceId: 'fake' })) },
    async getApp(id) { return apps.find((a) => a.id === id) || null },
    async refresh() { this.refreshed = (this.refreshed || 0) + 1 },
  }
}
function fakeBackend() {
  const calls = []
  return {
    id: 'fake-backend', title: 'fake', kind: 'demo', calls,
    canInstall() { return true },
    async install(app, { report }) { report('阶段一', 50); report('完成', 100); calls.push(['install', app.id]); return { appId: app.id, backend: 'fake-backend', simulated: true } },
    async uninstall(app) { calls.push(['uninstall', app.id]) },
  }
}
function newStore(apps) {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-test-'))
  const sources = createRegistry(); sources.register(fakeSource(apps))
  const backends = createRegistry(); const backend = fakeBackend(); backends.register(backend)
  const store = createStore({ sources, backends, statePath: path.join(dir, 'state.json'), log: { warn() {} } })
  return { store, dir, backend, sources }
}
const APPS = [
  { id: 'a', name: 'A', tagline: '甲', intro: '做甲事', tags: ['x'], downloads: 10, install: { backend: 'fake-backend' } },
  { id: 'b', name: 'B', tagline: '乙', intro: '做乙事', tags: ['y'], downloads: 99, install: { backend: 'fake-backend' } },
]

test('目录：未安装按下载量降序；query/tag/installedOnly 过滤', async () => {
  const { store } = newStore(APPS)
  const all = await store.listApps()
  assert.deepEqual(all.map((a) => a.id), ['b', 'a'])
  assert.equal((await store.listApps({ query: '甲' })).length, 1)
  assert.equal((await store.listApps({ tag: 'y' }))[0].id, 'b')
  assert.deepEqual(await store.listApps({ installedOnly: true }), [])
})

test('安装：进度回调+记录落盘+已安装置顶；重复安装报 ALREADY_INSTALLED', async () => {
  const { store, dir } = newStore(APPS)
  const stages = []
  const { app, record } = await store.install('a', { report: (s, p) => stages.push([s, p]) })
  assert.equal(app.installed, true)
  assert.equal(record.backend, 'fake-backend')
  assert.deepEqual(stages, [['阶段一', 50], ['完成', 100]])
  const file = path.join(dir, 'state.json')
  assert.ok(existsSync(file))
  assert.ok(!existsSync(`${file}.tmp-${process.pid}`), 'tmp 应被 rename 掉')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).order, ['a'])
  assert.deepEqual((await store.listApps()).map((a) => a.id), ['a', 'b'])
  await assert.rejects(() => store.install('a'), (e) => e.code === 'ALREADY_INSTALLED')
})

test('未知 id / 无后端：NOT_FOUND / NO_BACKEND', async () => {
  const { store } = newStore(APPS)
  await assert.rejects(() => store.install('zzz'), (e) => e.code === 'NOT_FOUND')
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-nb-'))
  const sources = createRegistry(); sources.register(fakeSource([{ id: 'c', name: 'C', install: { backend: 'nope' } }]))
  const backends = createRegistry()
  const bare = createStore({ sources, backends, statePath: path.join(dir, 's.json'), log: { warn() {} } })
  await assert.rejects(() => bare.install('c'), (e) => e.code === 'NO_BACKEND')
})

test('卸载：清记录与顺序；未安装报 NOT_INSTALLED；后端 uninstall 被调用', async () => {
  const { store, backend } = newStore(APPS)
  await store.install('a')
  await store.uninstall('a')
  assert.deepEqual((await store.snapshot()).order, [])
  assert.deepEqual(backend.calls, [['install', 'a'], ['uninstall', 'a']])
  await assert.rejects(() => store.uninstall('a'), (e) => e.code === 'NOT_INSTALLED')
})

test('排序：只认已安装 id，漏掉的追加末尾；重启后顺序保留', async () => {
  const { store, dir } = newStore(APPS)
  await store.install('a'); await store.install('b')
  const { order } = await store.setOrder(['b', 'ghost'])
  assert.deepEqual(order, ['b', 'a'])
  const sources = createRegistry(); sources.register(fakeSource(APPS))
  const backends = createRegistry(); backends.register(fakeBackend())
  const again = createStore({ sources, backends, statePath: path.join(dir, 'state.json'), log: { warn() {} } })
  assert.deepEqual((await again.listApps({ installedOnly: true })).map((a) => a.id), ['b', 'a'])
})

test('刷新与事件：refresh 触达源；onChange 收到 installed/order', async () => {
  const { store, sources } = newStore(APPS)
  const events = []
  store.onChange((e) => events.push(e.type))
  const { results } = await store.refreshSources()
  assert.deepEqual(results, [{ id: 'fake', refreshed: true }])
  assert.equal(sources.get('fake').refreshed, 1)
  await store.install('a')
  await store.setOrder(['a'])
  assert.deepEqual(events, ['refresh', 'installed', 'order'])
})

test('enabledSources/enabledBackends 配置过滤生效', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-en-'))
  const sources = createRegistry(); sources.register(fakeSource(APPS))
  const backends = createRegistry(); backends.register(fakeBackend())
  const store = createStore({ sources, backends, statePath: path.join(dir, 's.json'), enabledSources: ['other'], log: { warn() {} } })
  assert.deepEqual(await store.listApps(), [])
})

test('展示墙：wallOrder/wallHidden 缺省空数组；旧状态文件无两键兼容读取', async () => {
  const { store } = newStore(APPS)
  const snap0 = await store.snapshot()
  assert.deepEqual(snap0.wallOrder, [])
  assert.deepEqual(snap0.wallHidden, [])
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-wall-old-'))
  const file = path.join(dir, 'state.json')
  writeFileSync(file, JSON.stringify({ installed: {}, order: ['a'] }), 'utf8')
  const sources = createRegistry(); sources.register(fakeSource(APPS))
  const backends = createRegistry(); backends.register(fakeBackend())
  const old = createStore({ sources, backends, statePath: file, log: { warn() {} } })
  const snap = await old.snapshot()
  assert.deepEqual(snap.wallOrder, [])
  assert.deepEqual(snap.wallHidden, [])
  assert.deepEqual(snap.order, ['a'])
})

test('展示墙：setWallOrder 去重保序/hide/unhide 幂等落盘+事件；重启保留', async () => {
  const { store, dir } = newStore(APPS)
  const events = []
  store.onChange((e) => events.push(e.type))
  const { wallOrder } = await store.setWallOrder(['ppt-workbench', 'canvas-workbench', 'ppt-workbench'])
  assert.deepEqual(wallOrder, ['ppt-workbench', 'canvas-workbench'])
  await store.hideFromWall('canvas-workbench')
  await store.hideFromWall('canvas-workbench')
  assert.deepEqual((await store.snapshot()).wallHidden, ['canvas-workbench'])
  await store.unhideFromWall('canvas-workbench')
  assert.deepEqual((await store.snapshot()).wallHidden, [])
  const persisted = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8'))
  assert.deepEqual(persisted.wallOrder, ['ppt-workbench', 'canvas-workbench'])
  assert.deepEqual(persisted.wallHidden, [])
  const sources = createRegistry(); sources.register(fakeSource(APPS))
  const backends = createRegistry(); backends.register(fakeBackend())
  const again = createStore({ sources, backends, statePath: path.join(dir, 'state.json'), log: { warn() {} } })
  assert.deepEqual((await again.snapshot()).wallOrder, ['ppt-workbench', 'canvas-workbench'])
  assert.deepEqual(events, ['wall-order', 'wall-hide', 'wall-unhide'])
})

test('HTTP：wall-order/wall-hide/wall-unhide 与 api/order 同 guard；/api/state 带两键', async (t) => {
  const hostDir = mkdtempSync(path.join(tmpdir(), 'app-store-http-'))
  const wb = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), config: { statePath: path.join(hostDir, 's.json') } })
  const listening = await wb.app.listen({ port: 0, hostDir })
  t.after(async () => { await wb.close() })
  const url = listening.url
  const post = (p, payload) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })

  const state0 = await (await fetch(url + '/api/state')).json()
  assert.deepEqual(state0.wallOrder, [])
  assert.deepEqual(state0.wallHidden, [])

  const badOrder = await post('/api/wall-order', { order: 'nope' })
  assert.equal(badOrder.status, 400)
  assert.equal((await badOrder.json()).code, 'BAD_ARGUMENT')
  const okOrder = await (await post('/api/wall-order', { order: ['x-workbench', 'y-workbench'] })).json()
  assert.deepEqual(okOrder.wallOrder, ['x-workbench', 'y-workbench'])

  const badHide = await post('/api/wall-hide', {})
  assert.equal(badHide.status, 400)
  assert.equal((await badHide.json()).code, 'BAD_ARGUMENT')
  const hid = await (await post('/api/wall-hide', { id: 'x-workbench' })).json()
  assert.deepEqual(hid.wallHidden, ['x-workbench'])
  const badUnhide = await post('/api/wall-unhide', { id: 1 })
  assert.equal(badUnhide.status, 400)
  const un = await (await post('/api/wall-unhide', { id: 'x-workbench' })).json()
  assert.deepEqual(un.wallHidden, [])

  const state1 = await (await fetch(url + '/api/state')).json()
  assert.deepEqual(state1.wallOrder, ['x-workbench', 'y-workbench'])
  assert.deepEqual(state1.wallHidden, [])
})

/* ---------- 数据空间（dataDirs 契约复活） ---------- */
function dataFixture(dataDirs, { surface } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-data-'))
  const repoRoot = path.join(root, 'repo')
  const home = path.join(root, 'home')
  const profile = path.join(root, 'profile')
  const manifestDir = path.join(repoRoot, 'layers', 'l3-suites', 'a')
  mkdirSync(manifestDir, { recursive: true })
  const manifestFile = path.join(manifestDir, 'capyclaw.app.json')
  writeFileSync(manifestFile, JSON.stringify({ id: 'a', surface: surface || '@capyclaw/a-workbench', lifecycle: { dataDirs } }), 'utf8')
  mkdirSync(home, { recursive: true })
  mkdirSync(profile, { recursive: true })
  const sources = createRegistry(); sources.register(fakeSource(APPS))
  const backends = createRegistry(); const backend = fakeBackend(); backends.register(backend)
  const reader = createManifestReader({ repoRoot, log: { warn() {} } })
  const store = createStore({
    sources, backends, statePath: path.join(root, 'state.json'), log: { warn() {} },
    readDataDirs: reader.readDataDirs, readSurface: reader.readSurface, dataRoots: { home, profile },
  })
  return { store, root, repoRoot, home, profile, backend, reader, manifestFile }
}
const DECL = [{ scope: 'home', path: 'a-data' }, { scope: 'profile', path: 'plugin-data/a' }]
function seed(dir, bytes) { mkdirSync(dir, { recursive: true }); writeFileSync(path.join(dir, 'f.bin'), 'x'.repeat(bytes), 'utf8') }

test('数据空间：install 快照 dataDirs（只存 scope+相对路径，不存绝对路径）', async () => {
  const { store, root } = dataFixture(DECL)
  const { record } = await store.install('a')
  assert.deepEqual(record.dataDirs, DECL)
  assert.ok(!JSON.stringify(record).includes(root), '记录里不得存绝对路径')
  const persisted = JSON.parse(readFileSync(path.join(root, 'state.json'), 'utf8'))
  assert.deepEqual(persisted.installed.a.dataDirs, DECL)
})

test('数据空间：appData 递归求和；缺失目录 exists:false bytes:0；未知 id NOT_FOUND', async () => {
  const { store, home } = dataFixture(DECL)
  seed(path.join(home, 'a-data'), 100)
  seed(path.join(home, 'a-data', 'nested'), 50)
  const data = await store.appData('a')
  assert.equal(data.dirs.length, 2)
  assert.equal(data.dirs[0].abs, path.join(home, 'a-data'))
  assert.equal(data.dirs[0].exists, true)
  assert.equal(data.dirs[0].bytes, 150)
  assert.equal(data.dirs[1].exists, false)
  assert.equal(data.dirs[1].bytes, 0)
  assert.equal(data.totalBytes, 150)
  await assert.rejects(() => store.appData('zzz'), (e) => e.code === 'NOT_FOUND')
})

test('数据空间：purgeData:true 只删声明目录，未声明兄弟目录存活', async () => {
  const { store, home, profile } = dataFixture(DECL)
  seed(path.join(home, 'a-data'), 100)
  seed(path.join(profile, 'plugin-data', 'a'), 30)
  seed(path.join(home, 'keep-sibling'), 7)
  await store.install('a')
  const res = await store.uninstall('a', { purgeData: true })
  assert.deepEqual(res.errors, [])
  assert.equal(res.purged.length, 2)
  assert.equal(res.totalBytes, 130)
  assert.ok(!existsSync(path.join(home, 'a-data')))
  assert.ok(!existsSync(path.join(profile, 'plugin-data', 'a')))
  assert.ok(existsSync(path.join(home, 'keep-sibling', 'f.bin')), '未声明目录必须存活')
  assert.deepEqual((await store.snapshot()).order, [])
})

test('数据空间：缺省 purgeData:false 数据原样保留', async () => {
  const { store, home } = dataFixture(DECL)
  seed(path.join(home, 'a-data'), 100)
  await store.install('a')
  const res = await store.uninstall('a')
  assert.deepEqual(res.purged, [])
  assert.equal(res.totalBytes, 0)
  assert.ok(existsSync(path.join(home, 'a-data', 'f.bin')))
})

test('数据空间：缺失目录容忍（跳过、不报错）', async () => {
  const { store, home, profile } = dataFixture([{ scope: 'home', path: 'ghost' }, { scope: 'home', path: 'a-data' }, { scope: 'profile', path: 'plugin-data/a' }])
  seed(path.join(home, 'a-data'), 10)
  seed(path.join(profile, 'plugin-data', 'a'), 20)
  await store.install('a')
  const res = await store.uninstall('a', { purgeData: true })
  assert.equal(res.purged.length, 2)
  assert.equal(res.totalBytes, 30)
  assert.deepEqual(res.errors, [])
})

test('数据空间：声明路径是文件→记 error 跳过，其余目录照删（不中断）', async () => {
  const { store, home } = dataFixture([{ scope: 'home', path: 'a-file' }, { scope: 'home', path: 'a-data' }])
  writeFileSync(path.join(home, 'a-file'), 'not a dir', 'utf8')
  seed(path.join(home, 'a-data'), 10)
  await store.install('a')
  const res = await store.uninstall('a', { purgeData: true })
  assert.equal(res.purged.length, 1)
  assert.equal(res.errors.length, 1)
  assert.equal(res.errors[0].path, 'a-file')
  assert.ok(existsSync(path.join(home, 'a-file')), '非目录不删')
  assert.ok(!existsSync(path.join(home, 'a-data')))
})

test('数据空间：卸载清理 wallOrder/wallHidden 孤儿（`${id}-workbench` 与 manifest.surface）', async () => {
  const { store } = dataFixture(DECL)
  await store.install('a')
  await store.setWallOrder(['a-workbench', 'b-workbench', '@capyclaw/a-workbench'])
  await store.hideFromWall('a-workbench')
  await store.uninstall('a')
  const snap = await store.snapshot()
  assert.deepEqual(snap.wallOrder, ['b-workbench'])
  assert.deepEqual(snap.wallHidden, [])
})

test('数据空间：非法 path/scope/重复被跳过并 warn', () => {
  const warns = []
  const out = sanitizeDataDirs([
    { scope: 'home', path: 'ok' },
    { scope: 'home', path: '/abs' },
    { scope: 'home', path: '../evil' },
    { scope: 'home', path: 'a/../b' },
    { scope: 'home', path: './x' },
    { scope: 'bogus', path: 'y' },
    { scope: 'home', path: 'ok' },
    { scope: 'profile', path: 'plugin-data/a' },
  ], { warn: (m) => warns.push(m) })
  assert.deepEqual(out, [{ scope: 'home', path: 'ok' }, { scope: 'profile', path: 'plugin-data/a' }])
  assert.equal(warns.length, 6)
})

test('数据空间：独立 purgeData 只删数据不卸载；事件 data-purged；未知 id NOT_FOUND', async () => {
  const { store, home } = dataFixture(DECL)
  seed(path.join(home, 'a-data'), 42)
  await store.install('a')
  const events = []
  store.onChange((e) => events.push(e))
  const res = await store.purgeData('a')
  assert.equal(res.totalBytes, 42)
  assert.ok(!existsSync(path.join(home, 'a-data')))
  assert.ok((await store.snapshot()).installed.a, '清除数据不改变安装状态')
  assert.equal(events[0].type, 'data-purged')
  await assert.rejects(() => store.purgeData('zzz'), (e) => e.code === 'NOT_FOUND')
})

test('数据空间：活读清单优先（改声明无需重装）；清单无声明回退安装快照', async () => {
  const { store, home, manifestFile } = dataFixture(DECL)
  seed(path.join(home, 'a-data'), 10)
  await store.install('a')
  writeFileSync(manifestFile, JSON.stringify({ id: 'a', lifecycle: { dataDirs: [{ scope: 'home', path: 'a-data-v2' }] } }), 'utf8')
  seed(path.join(home, 'a-data-v2'), 20)
  const live = await store.appData('a')
  assert.deepEqual(live.dirs.map((d) => d.path), ['a-data-v2'])
  assert.equal(live.totalBytes, 20)
  writeFileSync(manifestFile, JSON.stringify({ id: 'a' }), 'utf8')
  const fallback = await store.appData('a')
  assert.deepEqual(fallback.dirs.map((d) => d.path), ['a-data', 'plugin-data/a'])
})

test('数据空间：清单解析先工作区真源，回退拼装产物；读不到→[]', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-reader-'))
  const repoRoot = path.join(root, 'repo')
  const art = path.join(repoRoot, 'artifacts', 'suites', 'a', 'package')
  mkdirSync(art, { recursive: true })
  writeFileSync(path.join(art, 'capyclaw.app.json'), JSON.stringify({ lifecycle: { dataDirs: [{ scope: 'home', path: 'from-artifacts' }] } }), 'utf8')
  const reader = createManifestReader({ repoRoot, log: { warn() {} } })
  assert.deepEqual(await reader.readDataDirs('a'), [{ scope: 'home', path: 'from-artifacts' }])
  const ws = path.join(repoRoot, 'layers', 'l3-suites', 'a')
  mkdirSync(ws, { recursive: true })
  writeFileSync(path.join(ws, 'capyclaw.app.json'), JSON.stringify({ lifecycle: { dataDirs: [{ scope: 'home', path: 'from-workspace' }] } }), 'utf8')
  assert.deepEqual(await reader.readDataDirs('a'), [{ scope: 'home', path: 'from-workspace' }])
  assert.deepEqual(await reader.readDataDirs('nope'), [])
})

test('数据空间：resolveRepoRoot 显式优先/cwd 标志/模块祖先游走', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-root-'))
  const repoRoot = path.join(root, 'repo')
  mkdirSync(path.join(repoRoot, 'layers', 'l3-suites'), { recursive: true })
  assert.equal(resolveRepoRoot({ repoRoot: '/explicit', cwd: repoRoot }), '/explicit')
  assert.equal(resolveRepoRoot({ cwd: repoRoot }), repoRoot)
  const deep = path.join(repoRoot, 'artifacts', 'suites', 'a', 'package', 'workbench', 'lib')
  mkdirSync(deep, { recursive: true })
  assert.equal(resolveRepoRoot({ cwd: root, moduleDir: deep }), repoRoot)
})

test('数据空间：商店住在框架仓时，app 清单回退到兄弟仓 ../capyclaw-app-suites', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-sibling-'))
  const fw = path.join(root, 'deepseekharness_dev', 'layers', 'l4-shell', 'capyclaw-app-store-workbench', 'lib')
  const suites = path.join(root, 'capyclaw-app-suites')
  mkdirSync(fw, { recursive: true })
  /* 兄弟仓尚未就位：框架仓没有标志目录，回退 cwd。 */
  assert.equal(resolveRepoRoot({ cwd: root, moduleDir: fw }), root)
  mkdirSync(path.join(suites, 'layers', 'l3-suites'), { recursive: true })
  assert.equal(resolveRepoRoot({ cwd: root, moduleDir: fw }), suites)
})

test('HTTP：/api/app-data 预览与 guard；/api/uninstall purgeData 布尔校验；/api/purge-data', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-data-http-'))
  const repoRoot = path.join(root, 'repo')
  const home = path.join(root, 'home')
  mkdirSync(path.join(repoRoot, 'layers', 'l3-suites', 'translate'), { recursive: true })
  writeFileSync(path.join(repoRoot, 'layers', 'l3-suites', 'translate', 'capyclaw.app.json'), JSON.stringify({ id: 'translate', lifecycle: { dataDirs: [{ scope: 'home', path: 't-data' }] } }), 'utf8')
  mkdirSync(home, { recursive: true })
  seed(path.join(home, 't-data'), 64)
  const hostDir = path.join(root, 'host')
  mkdirSync(hostDir, { recursive: true })
  const wb = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), config: { statePath: path.join(hostDir, 's.json'), repoRoot, dataRoots: { home, profile: home } } })
  const listening = await wb.app.listen({ port: 0, hostDir })
  t.after(async () => { await wb.close() })
  const url = listening.url
  const post = (p, payload) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })

  const noId = await fetch(url + '/api/app-data')
  assert.equal(noId.status, 400)
  assert.equal((await noId.json()).code, 'BAD_ARGUMENT')
  const unknown = await fetch(url + '/api/app-data?id=zzz')
  assert.equal(unknown.status, 404)
  assert.equal((await unknown.json()).code, 'NOT_FOUND')
  const preview = await (await fetch(url + '/api/app-data?id=translate')).json()
  assert.equal(preview.ok, true)
  assert.equal(preview.totalBytes, 64)
  assert.equal(preview.dirs[0].path, 't-data')

  await post('/api/install', { id: 'translate' })
  const badPurge = await post('/api/uninstall', { id: 'translate', purgeData: 'yes' })
  assert.equal(badPurge.status, 400)
  assert.equal((await badPurge.json()).code, 'BAD_ARGUMENT')
  const badPurgeId = await post('/api/purge-data', {})
  assert.equal(badPurgeId.status, 400)
  const purged = await (await post('/api/purge-data', { id: 'translate' })).json()
  assert.equal(purged.ok, true)
  assert.equal(purged.totalBytes, 64)
  assert.ok(!existsSync(path.join(home, 't-data')))
  assert.ok((await (await fetch(url + '/api/state')).json()).installed.translate, '清除数据不卸载')
  const removed = await (await post('/api/uninstall', { id: 'translate', purgeData: true })).json()
  assert.equal(removed.ok, true)
  assert.deepEqual(removed.purged, [])
})

/* ---------- 状态文件数据空间（profile:plugin-data/app-store） ---------- */
function stateFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-state-'))
  const profile = path.join(root, 'profile')
  const legacy = path.join(root, 'old', 'app-store-state.json')
  const sources = createRegistry(); sources.register(fakeSource(APPS))
  const backends = createRegistry(); backends.register(fakeBackend())
  const newStoreAt = (extra = {}) => createStore({ sources, backends, profileDir: profile, legacyStatePath: legacy, log: { info() {}, warn() {} }, ...extra })
  return { root, profile, legacy, newStoreAt }
}
const OLD_STATE = { installed: { a: { id: 'a', backend: 'fake-backend' } }, order: ['a'], wallOrder: ['a-workbench', 'b-workbench'], wallHidden: ['b-workbench'] }

test('状态空间：默认 statePath = <profileDir>/plugin-data/app-store/state.json', async () => {
  const { profile, newStoreAt } = stateFixture()
  const snap = await newStoreAt().snapshot()
  assert.equal(snap.statePath, path.join(profile, 'plugin-data', 'app-store', 'state.json'))
})

test('状态空间：首载迁移旧→新整体复制（installed/order/wallOrder/wallHidden 一个键不丢）；旧文件保留', async () => {
  const { profile, legacy, newStoreAt } = stateFixture()
  mkdirSync(path.dirname(legacy), { recursive: true })
  writeFileSync(legacy, JSON.stringify(OLD_STATE), 'utf8')
  const snap = await newStoreAt().snapshot()
  const expected = path.join(profile, 'plugin-data', 'app-store', 'state.json')
  assert.equal(snap.statePath, expected)
  assert.deepEqual(JSON.parse(readFileSync(expected, 'utf8')), OLD_STATE)
  assert.deepEqual(snap.order, ['a'])
  assert.deepEqual(snap.wallOrder, ['a-workbench', 'b-workbench'])
  assert.deepEqual(snap.wallHidden, ['b-workbench'])
  assert.ok(snap.installed.a)
  assert.ok(existsSync(legacy), '旧文件保留不删')
})

test('状态空间：新文件已存在→不迁移不覆盖；显式 statePath 不触发迁移', async () => {
  const { root, profile, legacy, newStoreAt } = stateFixture()
  mkdirSync(path.dirname(legacy), { recursive: true })
  writeFileSync(legacy, JSON.stringify(OLD_STATE), 'utf8')
  const expected = path.join(profile, 'plugin-data', 'app-store', 'state.json')
  mkdirSync(path.dirname(expected), { recursive: true })
  const keep = { installed: {}, order: ['b'], wallOrder: [], wallHidden: [] }
  writeFileSync(expected, JSON.stringify(keep), 'utf8')
  const snap = await newStoreAt().snapshot()
  assert.deepEqual(snap.order, ['b'], '新文件优先，不被旧文件覆盖')
  assert.deepEqual(JSON.parse(readFileSync(expected, 'utf8')), keep)
  const explicit = path.join(root, 'explicit.json')
  const snap2 = await newStoreAt({ statePath: explicit }).snapshot()
  assert.equal(snap2.statePath, explicit)
  assert.deepEqual(snap2.order, [], '显式 statePath 不搬旧状态')
  assert.ok(!existsSync(explicit), '未写入前不落盘')
})
