/** 商店核心：目录合并（在线+本地）/安装/卸载/排序/刷新/过滤/持久化/数据空间（内存源 + 会改临时 profile 的内存后端直测）。
 *  安装状态以 profile 为唯一事实，所以内存后端也必须真的往 profile 写包/启用，商店才会判为已安装。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.mjs'
import { createRegistry } from '../lib/sources.mjs'
import { createManifestReader, sanitizeDataDirs, resolveManifestRoots } from '../lib/datadirs.mjs'
import { createStoreWorkbench } from '../lib/workbench.mjs'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createToolHost } from '@capyclaw/tool-host/src'
import { makeProfile, makeDshCli, quiet } from './helpers.mjs'

function fakeSource(apps) {
  return {
    id: 'fake', title: 'fake', kind: 'local', realtime: false,
    async listApps() { return apps.map((a) => ({ ...a, sourceId: 'fake' })) },
    async getApp(id) { return apps.find((a) => a.id === id) || null },
    async refresh() { this.refreshed = (this.refreshed || 0) + 1 },
  }
}
/** 内存后端：install 真往临时 profile 写包并启用（installedAt 取过去 → enabled）；uninstall 真移除。 */
function fakeBackend() {
  const calls = []
  const profile = makeProfile()
  return {
    id: 'fake-backend', title: 'fake', kind: 'test', calls, profile,
    canInstall(app) { return app?.install?.backend === 'fake-backend' && !!app.install.tarball },
    async install(app, { report }) {
      report('阶段一', 50); report('完成', 100); calls.push(['install', app.id])
      profile.putPkg(app.package); profile.addBundle(app.package)
      return { appId: app.id, backend: 'fake-backend', package: app.package, version: app.version, installedAt: '2020-01-01T00:00:00.000Z', needsRestart: true }
    },
    async uninstall(app) { calls.push(['uninstall', app.id]); profile.removePkg(app.package); profile.setBundles(profile.pkg().dsh.profile.bundles.filter((b) => b !== app.package)); return { needsRestart: true } },
  }
}
function newStore(apps) {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-test-'))
  const sources = createRegistry(); sources.register(fakeSource(apps))
  const backends = createRegistry(); const backend = fakeBackend(); backends.register(backend)
  const store = createStore({ sources, backends, statePath: path.join(dir, 'state.json'), profileDir: backend.profile.profileDir, log: { warn() {} } })
  return { store, dir, backend, sources }
}
const INSTALL = (id) => ({ backend: 'fake-backend', package: `@capyclaw/${id}`, tarball: `https://x/${id}.tgz` })
const APPS = [
  { id: 'a', name: 'A', package: '@capyclaw/a', tagline: '甲', intro: '做甲事', tags: ['x'], downloads: 10, install: INSTALL('a') },
  { id: 'b', name: 'B', package: '@capyclaw/b', tagline: '乙', intro: '做乙事', tags: ['y'], downloads: 99, install: INSTALL('b') },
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
  assert.equal(app.installState, 'enabled')
  await assert.rejects(() => store.install('a'), (e) => e.code === 'ALREADY_INSTALLED')
})

test('未知 id / 无后端 / 没有可安装包：NOT_FOUND / NO_BACKEND / NO_PACKAGE', async () => {
  const { store } = newStore(APPS)
  await assert.rejects(() => store.install('zzz'), (e) => e.code === 'NOT_FOUND')
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-nb-'))
  const sources = createRegistry(); sources.register(fakeSource([{ id: 'c', name: 'C', package: '@capyclaw/c', install: { backend: 'nope', tarball: 'https://x/c.tgz' } }, { id: 'd', name: 'D', install: { backend: 'fake-backend' } }]))
  const backends = createRegistry()
  const bare = createStore({ sources, backends, statePath: path.join(dir, 's.json'), log: { warn() {} } })
  await assert.rejects(() => bare.install('c'), (e) => e.code === 'NO_BACKEND')
  await assert.rejects(() => bare.install('d'), (e) => e.code === 'NO_PACKAGE', '有后端但没有 tarball → NO_PACKAGE')
  assert.equal((await bare.installPreview('d')).code, 'NO_PACKAGE')
  assert.equal((await bare.installPreview('c')).code, 'NO_BACKEND')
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
  const { store, dir, backend, sources } = newStore(APPS)
  await store.install('a'); await store.install('b')
  const { order } = await store.setOrder(['b', 'ghost'])
  assert.deepEqual(order, ['b', 'a'])
  /* 重开 store（同一个 profile 与状态文件）：顺序保留，安装状态仍从 profile 读出 */
  const backends = createRegistry(); backends.register(fakeBackend())
  const again = createStore({ sources, backends, statePath: path.join(dir, 'state.json'), profileDir: backend.profile.profileDir, log: { warn() {} } })
  assert.deepEqual((await again.listApps({ installedOnly: true })).map((a) => a.id), ['b', 'a'])
  assert.deepEqual((await again.listApps()).map((a) => a.installState), ['enabled', 'enabled'])
  /* setOrder 的 known 只来自 profile：state.json 有记录但 profile 未装的 id 被丢弃，未入列的已装 id 追加末尾 */
  const disk = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8'))
  disk.installed.ghost = { appId: 'ghost', backend: 'fake-backend' }
  writeFileSync(path.join(dir, 'state.json'), JSON.stringify(disk), 'utf8')
  const again2 = createStore({ sources, backends, statePath: path.join(dir, 'state.json'), profileDir: backend.profile.profileDir, log: { warn() {} } })
  assert.deepEqual((await again2.listApps({ installedOnly: true })).map((a) => a.id), ['b', 'a'], 'ghost 记录不算已装')
  assert.deepEqual((await again2.setOrder(['ghost', 'a'])).order, ['a', 'b'], 'ghost 非 known 被丢弃；b 未列出追加末尾')
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')).order, ['a', 'b'])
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

test('目录合并：在线源 + 本地源合并、同 id 在线优先、在线源返回 [] 不影响本地', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-merge-'))
  const onlineApps = [{ id: 'ppt', name: '在线 PPT', intro: '在线版简介', downloads: 1 }, { id: 'online-only', name: 'Only', intro: 'i', downloads: 1 }]
  const localApps = [{ id: 'ppt', name: '本地 PPT', intro: '本地版简介', downloads: 5 }, { id: 'local-only', name: 'Local', intro: 'i', downloads: 5 }]
  const mk = (id, kind, apps) => ({
    id, kind, title: id, realtime: kind === 'http',
    async listApps() { return apps.map((a) => ({ ...a, sourceId: id })) },
    async getApp(appId) { const hit = apps.find((a) => a.id === appId); return hit ? { ...hit, sourceId: id } : null },
  })
  const sources = createRegistry()
  sources.register(mk('capyclaw-online', 'http', onlineApps)) /* 先注册＝在线优先 */
  sources.register(mk('local', 'local', localApps))
  const backends = createRegistry(); backends.register(fakeBackend())
  const store = createStore({ sources, backends, statePath: path.join(dir, 's.json'), log: { warn() {} } })
  const all = await store.listApps()
  assert.deepEqual(all.map((a) => a.id).sort(), ['local-only', 'online-only', 'ppt'])
  const ppt = all.find((a) => a.id === 'ppt')
  assert.equal(ppt.name, '在线 PPT', '同 id 在线优先（先到先得）')
  assert.equal(ppt.sourceId, 'capyclaw-online')
  assert.equal((await store.getApp('ppt')).intro, '在线版简介', 'getApp 也在线优先')
  assert.equal(all.find((a) => a.id === 'local-only').sourceId, 'local')

  /* 在线源返回 []（不可达且无缓存）→ 本地目录照常，不抛错 */
  const sources2 = createRegistry()
  sources2.register({ id: 'capyclaw-online', title: 'o', kind: 'http', realtime: true, async listApps() { return [] }, async getApp() { return null } })
  sources2.register(mk('local', 'local', localApps))
  const store2 = createStore({ sources: sources2, backends, statePath: path.join(dir, 's2.json'), log: { warn() {} } })
  assert.deepEqual((await store2.listApps()).map((a) => a.id).sort(), ['local-only', 'ppt'])
  const snap = await store2.snapshot()
  assert.deepEqual(snap.sources.map((s) => s.id), ['capyclaw-online', 'local'])
})

test('展示墙：wallOrder/wallHidden 缺省空数组；旧状态文件无两键兼容读取', async (t) => {
  const { store } = newStore(APPS)
  const snap0 = await store.snapshot()
  assert.deepEqual(snap0.wallOrder, [])
  assert.deepEqual(snap0.wallHidden, [])
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-wall-old-'))
  const file = path.join(dir, 'state.json')
  writeFileSync(file, JSON.stringify({ installed: {}, order: ['a'] }), 'utf8')
  const p = makeProfile(); t.after(p.clean)
  const sources = createRegistry(); sources.register(fakeSource(APPS))
  const backends = createRegistry(); backends.register(fakeBackend())
  const old = createStore({ sources, backends, statePath: file, profileDir: p.profileDir, log: { warn() {} } })
  const snap = await old.snapshot()
  assert.deepEqual(snap.wallOrder, [])
  assert.deepEqual(snap.wallHidden, [])
  /* order 投影只留 profile 已装：旧状态文件里的 order ['a'] 原样保留在 state.json，但 a 未装 → 不出现在投影里 */
  assert.deepEqual(snap.order, [], 'profile 里没有已装 app → 投影 order 为空（state.json 的旧 order 不算数）')
  assert.deepEqual(snap.installed, {})
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).order, ['a'], '旧文件里的 order 未被改写')
  /* 把 a 装进 profile → 投影 order 按 state.json 的历史顺序列出已装 id */
  p.putPkg('@capyclaw/a'); p.addBundle('@capyclaw/a')
  const snapInstalled = await old.snapshot()
  assert.deepEqual(snapInstalled.order, ['a'])
  assert.deepEqual(snapInstalled.installed, { a: { installState: 'enabled' } })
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
  const wb = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), config: { statePath: path.join(hostDir, 's.json'), catalogUrl: false } })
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

test('HTTP 在线源：workbench 默认注册在 local 之前；/api/status 带 online meta；/api/refresh 重拉；catalogUrl:false 关闭', async (t) => {
  const hostDir = mkdtempSync(path.join(tmpdir(), 'app-store-http-src-'))
  const calls = []
  let online = { apps: [{ id: 'ppt', name: 'PPT（在线）', intro: '在线简介', tags: [], capabilities: [], tools: [], downloads: 1 }, { id: 'net-only', name: 'Net', intro: 'i', tags: [], capabilities: [], tools: [], downloads: 1 }] }
  const fetchImpl = async (url, opts) => {
    calls.push(url)
    if (online instanceof Error) return { ok: false, status: 502 }
    return { ok: true, status: 200, json: async () => online }
  }
  const cachePath = path.join(hostDir, 'catalog-cache.json')
  const wb = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), config: { statePath: path.join(hostDir, 's.json'), catalogUrl: 'https://test/catalog.json', catalogCachePath: cachePath, fetchImpl, repoRoot: hostDir, log: { warn() {}, info() {} } } })
  const listening = await wb.app.listen({ port: 0, hostDir })
  t.after(async () => { await wb.close() })
  const url = listening.url

  const status0 = await (await fetch(url + '/api/status')).json()
  assert.equal(status0.online.url, 'https://test/catalog.json')
  assert.equal(status0.online.stale, false)
  assert.equal(status0.online.count, 2)
  assert.equal(status0.online.error, null)
  const cat = await (await fetch(url + '/api/catalog')).json()
  assert.ok(cat.apps.some((a) => a.id === 'ppt' && a.sourceId === 'capyclaw-online' && a.name === 'PPT（在线）'), '同 id 在线优先')
  assert.ok(cat.apps.some((a) => a.id === 'net-only'), '在线独有 app 进目录')
  assert.ok(cat.apps.some((a) => a.sourceId === 'local'), '本地源仍在')
  assert.ok(existsSync(cachePath), '成功后写缓存快照')
  const state = await (await fetch(url + '/api/state')).json()
  assert.deepEqual(state.sources.map((s) => s.id), ['capyclaw-online', 'local'])
  assert.equal(state.sources[0].kind, 'http')
  assert.equal(state.sources[0].meta.count, 2)
  assert.equal(state.backends.length, 1, '没有模拟后端')
  assert.deepEqual(state.backends.map((b) => b.id), ['capyclaw-url'], '只有云端真安装后端')

  /* 在线不可达 → 回退缓存快照，stale:true，带 error */
  online = new Error('down')
  const refreshed = await (await fetch(url + '/api/refresh', { method: 'POST' })).json()
  assert.equal(refreshed.results.find((r) => r.id === 'capyclaw-online').refreshed, true)
  const status1 = await (await fetch(url + '/api/status')).json()
  assert.equal(status1.online.stale, true)
  assert.match(status1.online.error, /HTTP 502/)
  assert.equal(status1.online.count, 2, '缓存快照仍提供目录')
  const cat1 = await (await fetch(url + '/api/catalog')).json()
  assert.ok(cat1.apps.some((a) => a.id === 'net-only'))

  /* catalogUrl:false → 不注册在线源 */
  const wb2 = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), config: { statePath: path.join(hostDir, 's2.json'), catalogUrl: false, repoRoot: hostDir, log: { warn() {}, info() {} } } })
  t.after(async () => { await wb2.close() })
  const state2 = await wb2.store.snapshot()
  assert.deepEqual(state2.sources.map((s) => s.id), ['local'])
  assert.deepEqual(state2.backends.map((b) => b.id), ['capyclaw-url'])
})

/* ---------- 数据空间（dataDirs 契约复活） ---------- */
function dataFixture(dataDirs, { surface } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-data-'))
  const manifestRoot = path.join(root, 'manifests')
  const home = path.join(root, 'home')
  const manifestDir = path.join(manifestRoot, 'a')
  mkdirSync(manifestDir, { recursive: true })
  const manifestFile = path.join(manifestDir, 'capyclaw.app.json')
  writeFileSync(manifestFile, JSON.stringify({ id: 'a', surface: surface || '@capyclaw/a-workbench', lifecycle: { dataDirs } }), 'utf8')
  mkdirSync(home, { recursive: true })
  const sources = createRegistry(); sources.register(fakeSource(APPS))
  const backends = createRegistry(); const backend = fakeBackend(); backends.register(backend)
  const profile = backend.profile.profileDir /* 内存后端真写这个临时 profile */
  const reader = createManifestReader({ manifestRoots: [manifestRoot], log: { warn() {} } })
  const store = createStore({
    sources, backends, statePath: path.join(root, 'state.json'), profileDir: profile, log: { warn() {} },
    readDataDirs: reader.readDataDirs, readSurface: reader.readSurface, dataRoots: { home, profile },
  })
  return { store, root, manifestRoot, home, profile, backend, reader, manifestFile }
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

test('展示墙：重新安装自动解除「从主区移除」的隐藏（之前被隐藏的 `${id}-workbench` 回墙），其它隐藏项不受影响', async () => {
  const { store } = dataFixture(DECL)
  await store.install('a')
  await store.uninstall('a')
  await store.hideFromWall('a-workbench')
  await store.hideFromWall('b-workbench')
  assert.deepEqual((await store.snapshot()).wallHidden, ['a-workbench', 'b-workbench'])
  await store.install('a')
  assert.deepEqual((await store.snapshot()).wallHidden, ['b-workbench'], '只解除本次安装的工作台')
  /* 未隐藏过的工作台：安装不改动 wallHidden */
  assert.deepEqual((await store.snapshot()).wallHidden, ['b-workbench'])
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
  assert.equal((await store.getApp('a')).installState, 'enabled')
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

test('数据空间：清单只在显式清单根内查找（根顺序优先，根内工作区布局优先于 package 布局）；读不到→[]', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-reader-'))
  const firstRoot = path.join(root, 'apps')
  const secondRoot = path.join(root, 'built')
  const art = path.join(firstRoot, 'a', 'package')
  mkdirSync(art, { recursive: true })
  writeFileSync(path.join(art, 'capyclaw.app.json'), JSON.stringify({ lifecycle: { dataDirs: [{ scope: 'home', path: 'from-artifacts' }] } }), 'utf8')
  const second = path.join(secondRoot, 'a')
  mkdirSync(second, { recursive: true })
  writeFileSync(path.join(second, 'capyclaw.app.json'), JSON.stringify({ lifecycle: { dataDirs: [{ scope: 'home', path: 'from-second-root' }] } }), 'utf8')
  const reader = createManifestReader({ manifestRoots: [firstRoot, secondRoot], log: { warn() {} } })
  assert.deepEqual(await reader.readDataDirs('a'), [{ scope: 'home', path: 'from-artifacts' }])
  const ws = path.join(firstRoot, 'a')
  mkdirSync(ws, { recursive: true })
  writeFileSync(path.join(ws, 'capyclaw.app.json'), JSON.stringify({ lifecycle: { dataDirs: [{ scope: 'home', path: 'from-workspace' }] } }), 'utf8')
  assert.deepEqual(await reader.readDataDirs('a'), [{ scope: 'home', path: 'from-workspace' }])
  assert.deepEqual(await reader.readDataDirs('nope'), [])
  const noRoots = createManifestReader({ log: { warn() {} } })
  assert.deepEqual(await noRoots.readDataDirs('a'), [])
})

test('数据空间：resolveManifestRoots 配置优先、环境变量兜底、支持分隔符字符串与去重', () => {
  const first = path.resolve('/explicit-a')
  const second = path.resolve('/explicit-b')
  const envValue = [path.resolve('/env-a'), path.resolve('/env-b')].join(path.delimiter)
  assert.deepEqual(resolveManifestRoots({ manifestRoots: [first, second], env: { CAPYCLAW_APP_MANIFEST_ROOTS: '/env-ignored' } }), [first, second])
  assert.deepEqual(resolveManifestRoots({ manifestRoots: [first, second].join(path.delimiter), env: {} }), [first, second])
  assert.deepEqual(resolveManifestRoots({ env: { CAPYCLAW_APP_MANIFEST_ROOTS: envValue } }), [path.resolve('/env-a'), path.resolve('/env-b')])
  assert.deepEqual(resolveManifestRoots({ manifestRoots: [first, first, ' '], env: {} }), [first])
  assert.deepEqual(resolveManifestRoots({ env: {} }), [])
})

test('HTTP：/api/app-data 预览与 guard；/api/uninstall purgeData 布尔校验；/api/purge-data', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-data-http-'))
  const manifestRoot = path.join(root, 'manifests')
  const home = path.join(root, 'home')
  /* ppt 是本地目录里带 tarball 的云端条目；工作台走真实 capyclaw-url 后端 + 假 dsh CLI（真改临时 profile） */
  mkdirSync(path.join(manifestRoot, 'ppt'), { recursive: true })
  writeFileSync(path.join(manifestRoot, 'ppt', 'capyclaw.app.json'), JSON.stringify({ id: 'ppt', lifecycle: { dataDirs: [{ scope: 'home', path: 't-data' }] } }), 'utf8')
  mkdirSync(home, { recursive: true })
  seed(path.join(home, 't-data'), 64)
  const hostDir = path.join(root, 'host')
  mkdirSync(hostDir, { recursive: true })
  const p = makeProfile(); t.after(p.clean)
  const cli = makeDshCli(p)
  const wb = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), spawn: cli.spawn, config: { statePath: path.join(hostDir, 's.json'), catalogUrl: false, manifestRoots: [manifestRoot], dataRoots: { home, profile: home }, profileDir: p.profileDir, fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => '1' } }), log: quiet } })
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
  const preview = await (await fetch(url + '/api/app-data?id=ppt')).json()
  assert.equal(preview.ok, true)
  assert.equal(preview.totalBytes, 64)
  assert.equal(preview.dirs[0].path, 't-data')

  assert.equal((await post('/api/install', { id: 'ink' })).status, 501, '没有 tarball 的本地条目 → NO_PACKAGE')
  assert.equal((await post('/api/install', { id: 'ppt' })).status, 200)
  assert.ok(p.hasPkg('@capyclaw/ppt-suite'), 'dsh plugin add 真把包装进 profile')
  const badPurge = await post('/api/uninstall', { id: 'ppt', purgeData: 'yes' })
  assert.equal(badPurge.status, 400)
  assert.equal((await badPurge.json()).code, 'BAD_ARGUMENT')
  const badPurgeId = await post('/api/purge-data', {})
  assert.equal(badPurgeId.status, 400)
  const purged = await (await post('/api/purge-data', { id: 'ppt' })).json()
  assert.equal(purged.ok, true)
  assert.equal(purged.totalBytes, 64)
  assert.ok(!existsSync(path.join(home, 't-data')))
  assert.ok((await (await fetch(url + '/api/state')).json()).installed.ppt, '清除数据不卸载')
  const removed = await (await post('/api/uninstall', { id: 'ppt', purgeData: true })).json()
  assert.equal(removed.ok, true)
  assert.deepEqual(removed.purged, [])
  assert.equal(p.hasPkg('@capyclaw/ppt-suite'), false)
})

/* ---------- 状态文件数据空间（profile:plugin-data/app-store） ---------- */
const profilePkg = JSON.stringify({ name: 'dsh-profile-state-test', private: true, dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }, null, 2)
function putInP(profile, name) {
  const dir = path.join(profile, 'node_modules', ...name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }), 'utf8')
}
function stateFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-state-'))
  const profile = path.join(root, 'profile')
  const legacy = path.join(root, 'old', 'app-store-state.json')
  mkdirSync(profile, { recursive: true })
  writeFileSync(path.join(profile, 'package.json'), profilePkg)
  const p = {
    profileDir: profile,
    pkg: () => JSON.parse(readFileSync(path.join(profile, 'package.json'), 'utf8')),
    setBundles(b) { const j = this.pkg(); j.dsh.profile.bundles = b; writeFileSync(path.join(profile, 'package.json'), JSON.stringify(j, null, 2)) },
    putPkg(name) { putInP(profile, name) },
    removePkg(name) { rmSync(path.join(profile, 'node_modules', ...name.split('/')), { recursive: true, force: true }) },
  }
  p.addBundle = (b) => { const lst = p.pkg().dsh.profile.bundles; if (!lst.includes(b)) p.setBundles([...lst, b]) }
  const sources = createRegistry(); sources.register(fakeSource(APPS))
  /* 后端写入的是同一份 profile（而不是 fakeBackend 自带的另一个临时 profile），这样测试里 profile 写入可见 */
  const backends = createRegistry()
  backends.register({
    id: 'fake-backend', title: 'fake', kind: 'test',
    canInstall(app) { return app?.install?.backend === 'fake-backend' && !!app.install.tarball },
    async install(app) { p.putPkg(app.package); p.addBundle(app.package); return { appId: app.id, backend: 'fake-backend', package: app.package, version: app.version, installedAt: new Date().toISOString(), needsRestart: true } },
    async uninstall(app) { p.removePkg(app.package); p.setBundles(p.pkg().dsh.profile.bundles.filter((b) => b !== app.package)); return { needsRestart: true } },
  })
  const newStoreAt = (extra = {}) => createStore({ sources, backends, profileDir: profile, legacyStatePath: legacy, log: { info() {}, warn() {} }, ...extra })
  return { root, profile, legacy, newStoreAt, p, sources, backends }
}

const OLD_STATE = { installed: { a: { id: 'a', backend: 'fake-backend' } }, order: ['a'], wallOrder: ['a-workbench', 'b-workbench'], wallHidden: ['b-workbench'] }

test('状态空间：默认 statePath = <profileDir>/plugin-data/app-store/state.json', async () => {
  const { profile, newStoreAt } = stateFixture()
  const snap = await newStoreAt().snapshot()
  assert.equal(snap.statePath, path.join(profile, 'plugin-data', 'app-store', 'state.json'))
})

test('状态空间：首载迁移旧→新整体复制（installed/order/wallOrder/wallHidden 一个键不丢）；旧文件保留；投影只认 profile', async () => {
  const { profile, legacy, newStoreAt, p } = stateFixture()
  mkdirSync(path.dirname(legacy), { recursive: true })
  writeFileSync(legacy, JSON.stringify(OLD_STATE), 'utf8')
  const snap = await newStoreAt().snapshot()
  const expected = path.join(profile, 'plugin-data', 'app-store', 'state.json')
  assert.equal(snap.statePath, expected)
  assert.deepEqual(JSON.parse(readFileSync(expected, 'utf8')), OLD_STATE, '四键原样搬进新文件')
  assert.deepEqual(snap.installRecords, OLD_STATE.installed, '记录只作历史展示')
  assert.deepEqual(snap.wallOrder, ['a-workbench', 'b-workbench'])
  assert.deepEqual(snap.wallHidden, ['b-workbench'])
  assert.ok(!snap.installed.a, '仅 state.json 有记录的 a 不算已安装')
  assert.deepEqual(snap.order, [], '投影 order 只留 profile 已装')
  assert.ok(existsSync(legacy), '旧文件保留不删')
  /* profile 里真启用 a → 投影立刻出现且沿用搬过来的 order */
  const live = newStoreAt()
  p.putPkg('@capyclaw/a'); p.addBundle('@capyclaw/a')
  const snap2 = await live.snapshot()
  assert.deepEqual(snap2.installed, { a: { installState: 'enabled' } })
  assert.deepEqual(snap2.order, ['a'], '沿用历史 order 排列已装 app')
})

test('状态空间：新文件已存在→不迁移不覆盖；显式 statePath 不触发迁移', async () => {
  const { root, profile, legacy, newStoreAt, p } = stateFixture()
  p.putPkg('@capyclaw/b'); p.addBundle('@capyclaw/b') /* profile 里启用 b：/api/state.order 投影会列出它 */
  mkdirSync(path.dirname(legacy), { recursive: true })
  writeFileSync(legacy, JSON.stringify(OLD_STATE), 'utf8')
  const expected = path.join(profile, 'plugin-data', 'app-store', 'state.json')
  mkdirSync(path.dirname(expected), { recursive: true })
  const keep = { installed: {}, order: ['b'], wallOrder: [], wallHidden: [] }
  writeFileSync(expected, JSON.stringify(keep), 'utf8')
  const snap = await newStoreAt().snapshot()
  assert.deepEqual(snap.order, ['b'], '新文件优先，不被旧文件覆盖（投影 = 新文件 order 里的 profile 已装 id）')
  assert.deepEqual(JSON.parse(readFileSync(expected, 'utf8')), keep)
  /* 快照的 order/installed 只投影 profile：state.json 里的 order ['b'] 在上述断言里是已装的 b；旧文件的 a 记录不出现在投影 installed 里 */
  assert.equal(snap.installed.a, undefined, '旧文件记录 a 不在投影 installed 里（只列出 profile 已装的 b）')
  assert.deepEqual(snap.order, ['b'], '残留 order 里的 a（未安装）不进入投影；b 已装按目录顺序出现')
  assert.deepEqual(Object.keys(snap.installRecords), [], '新文件 installed 为空 → 历史记录为空（旧文件的记录没搬来）')
  const explicit = path.join(root, 'explicit.json')
  const snap2 = await newStoreAt({ statePath: explicit }).snapshot()
  assert.equal(snap2.statePath, explicit)
  /* 显式 statePath：不搬旧状态文件；b 是 profile 里启用的 app，order 投影按目录顺序列出已装，仅此而已（不是搬来的旧状态） */
  assert.deepEqual(snap2.order, ['b'], '显式 statePath：投影只来自当前 profile，b 已装所以按目录顺序出现')
  assert.deepEqual(snap2.installed, { b: { installState: 'enabled' } })
  assert.equal(snap2.order.includes('a'), false, '旧文件里的 order/installed 没被搬来（a 未装）')
  assert.deepEqual(snap2.installRecords, {}, '历史记录只来自显式 statePath 新文件（旧文件的 installed 没被搬来）')
  assert.ok(!existsSync(explicit), '未写入前不落盘')
})

test('单一真源：/api/state 的 installed/order 只投影 profile（state.json 残留记录不算已装）；profile 变化后下一读即一致', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-truth-'))
  const p = makeProfile(); t.after(p.clean)
  const dir = path.join(root, 'host'); mkdirSync(dir, { recursive: true })
  const statePath = path.join(dir, 's.json')
  writeFileSync(statePath, JSON.stringify({ installed: { ppt: { appId: 'ppt', backend: 'capyclaw-url', package: '@capyclaw/ppt-suite', installedAt: new Date().toISOString() } }, order: ['ppt'], wallOrder: [], wallHidden: [] }), 'utf8')
  const wb = createStoreWorkbench({ toolHost: createToolHost({}), serviceHost: createServiceHost({}), config: { statePath, catalogUrl: false, profileDir: p.profileDir, log: quiet } })
  const listening = await wb.app.listen({ port: 0, hostDir: dir })
  t.after(async () => { await wb.close() })
  const url = listening.url
  const j = async (pth) => (await fetch(url + pth)).json()
  const truth = async () => {
    const st = await j('/api/state'); const cat = await j('/api/catalog'); const a = await j('/api/app?id=ppt'); const ip = await j('/api/install-preview?id=ppt')
    return { st, cat, a: a.app, ip }
  }
  const catOf = (r) => r.cat.apps.find((x) => x.id === 'ppt')
  /* ① profile 里没有 ppt：state.json 的「已安装」记录无效 —— 所有面都说未安装、可装 */
  let r = await truth()
  assert.deepEqual(r.st.installed, {})
  assert.deepEqual(r.st.order, [])
  assert.deepEqual(Object.keys(r.st.installRecords), ['ppt'], '记录只在历史字段里')
  assert.equal(catOf(r).installed, false)
  assert.equal(catOf(r).installState, 'not-installed')
  assert.equal(r.a.installed, false); assert.equal(r.a.installState, 'not-installed')
  assert.equal(r.ip.installable, true); assert.equal(r.ip.code, null)
  assert.equal(r.ip.app.installed, false)
  /* ② 外部把 ppt 装进 profile（如 DSH 插件管理/CLI 直接改 bundles + node_modules）→ 下一读立刻一致，已安装 */
  p.putPkg('@capyclaw/ppt-suite'); p.addBundle('@capyclaw/ppt-suite')
  r = await truth()
  assert.deepEqual(r.st.installed, { ppt: { installState: 'enabled' } })
  assert.deepEqual(r.st.order, ['ppt'])
  assert.equal(catOf(r).installed, true)
  assert.equal(catOf(r).installState, 'enabled')
  assert.equal(r.a.installed, true); assert.equal(r.a.installState, 'enabled')
  assert.equal(r.ip.installable, false); assert.equal(r.ip.code, 'ALREADY_INSTALLED')
  /* ③ 外部停用它（从启用列表移除，包仍在）→ disabled，仍算已安装；现在可「重新安装（启用）」→ installable:true */
  p.setBundles(p.pkg().dsh.profile.bundles.filter((b) => b !== '@capyclaw/ppt-suite'))
  r = await truth()
  assert.deepEqual(r.st.installed, { ppt: { installState: 'disabled' } })
  assert.equal(catOf(r).installed, true); assert.equal(catOf(r).installState, 'disabled')
  assert.equal(r.a.installed, true); assert.equal(r.a.installState, 'disabled')
  assert.equal(r.ip.installable, true); assert.equal(r.ip.code, null, 'disabled 可重新安装启用')
  /* ④ 外部删除包（启用列表留着）→ broken，仍算已安装；broken 可重新安装 → installable:true */
  p.addBundle('@capyclaw/ppt-suite'); p.removePkg('@capyclaw/ppt-suite')
  r = await truth()
  assert.deepEqual(r.st.installed, { ppt: { installState: 'broken' } })
  assert.equal(catOf(r).installed, true); assert.equal(catOf(r).installState, 'broken')
  assert.equal(r.a.installed, true); assert.equal(r.a.installState, 'broken')
  assert.equal(r.ip.installable, true); assert.equal(r.ip.code, null, 'broken 可重新安装')
  /* ⑤ 外部把包和启用都清掉 → not-installed，可再装；state.json 原记录还在但无效 */
  p.setBundles(p.pkg().dsh.profile.bundles.filter((b) => b !== '@capyclaw/ppt-suite'))
  r = await truth()
  assert.deepEqual(r.st.installed, {}); assert.deepEqual(r.st.order, [])
  assert.equal(r.a.installed, false); assert.equal(r.a.installState, 'not-installed')
  assert.equal(r.ip.installable, true); assert.equal(r.ip.code, null)
  assert.equal((await j('/api/status')).ok, true)
  /* ⑥ state.json 没有任何记录：profile 里启用 app-store（已退役的商店自身，被目录过滤）→ 商店目录/状态不暴露它 */
  p.putPkg('@capyclaw/app-store-suite'); p.addBundle('@capyclaw/app-store-suite')
  r = await truth()
  assert.deepEqual(r.st.installed, {}, '商店自身不在目录里，也不进 /api/state 的 installed 投影')
  assert.equal(r.cat.apps.some((x) => x.id === 'app-store' || x.package === '@capyclaw/app-store-suite'), false, '目录不显示已退役的商店自身')
  assert.equal((await fetch(url + '/api/app?id=app-store')).status, 404, '/api/app 也查不到商店自身')
  /* ⑦ order 数据面只收目录里已装的 app：恢复 ppt（已装）→ 残留 order 里有已装/未装/已过滤 id */
  p.putPkg('@capyclaw/ppt-suite'); p.addBundle('@capyclaw/ppt-suite')
  const postOrder = async (order) => (await fetch(url + '/api/order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order }) })).json()
  const ord = await postOrder(['ppt', 'ghost', 'app-store'])
  assert.deepEqual(ord.order, ['ppt'], '只保留目录里已装的 id；未装的 ghost / 已过滤的 app-store 不算')
  assert.deepEqual((await j('/api/state')).order, ['ppt'])
  const ord2 = await postOrder(['ppt'])
  assert.deepEqual(ord2.order, ['ppt'], '未列出的目录已装 app 追加到末尾（这里只有 ppt）')
  assert.deepEqual((await j('/api/state')).order, ['ppt'])
})
