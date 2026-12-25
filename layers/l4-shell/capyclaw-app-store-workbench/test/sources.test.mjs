/** 信息源/后端接缝：本地源（local）读 catalog、refresh 重读；HTTP 在线源成功写缓存/失败回退缓存/无缓存返回 []；
 *  装后/卸后校验与安装预览（纯函数）；注册表约束。没有模拟后端。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRegistry, createLocalSource, createHttpSource, createUrlBackend, buildInstallPreview, verifyInstalled, verifyRemoved, npmTarballUrl, normalizeDshMarketIndex } from '../lib/sources.mjs'
import { makeProfile, makeDshCli, urlApp } from './helpers.mjs'

test('注册表：重复 id 拒绝、缺 id 拒绝、get/list/has', () => {
  const reg = createRegistry()
  reg.register({ id: 'x' })
  assert.throws(() => reg.register({ id: 'x' }), /重复注册/)
  assert.throws(() => reg.register({}), /必须有 id/)
  assert.equal(reg.has('x'), true)
  assert.equal(reg.get('nope'), null)
  assert.equal(reg.list().length, 1)
})

test('本地源：内置 catalog 形状完整（intro 供 AI 判断），源 id=local', async () => {
  const src = createLocalSource()
  const apps = await src.listApps()
  assert.ok(apps.length >= 8)
  assert.ok(!apps.some((a) => a.id === 'app-store' || a.package === '@capyclaw/app-store-suite'), '本地源不返回已退役的商店自身')
  assert.equal(src.id, 'local')
  assert.equal(src.title, '本地目录')
  assert.equal(src.kind, 'local')
  for (const app of apps) {
    assert.ok(app.id && app.name && app.intro, `${app.id} 缺简介`)
    assert.ok(Array.isArray(app.tags) && Array.isArray(app.capabilities) && Array.isArray(app.tools))
    assert.equal(app.sourceId, 'local')
  }
  const one = await src.getApp(apps[0].id)
  assert.equal(one.id, apps[0].id)
  assert.equal(await src.getApp('zzz'), null)
  assert.equal(await src.getApp('app-store'), null, 'getApp 也查不到商店自身')
  assert.equal(src.realtime, false)
  assert.equal(src.meta().id, 'local')
})

test('本地源：catalog.json 保留自引用占位条目（0.3.0），但 listApps/getApp 过滤掉商店自身', async () => {
  const raw = JSON.parse(readFileSync(new URL('../lib/catalog.json', import.meta.url), 'utf8'))
  const selfEntry = raw.apps.find((a) => a.id === 'app-store')
  assert.ok(selfEntry, 'catalog.json 自引用条目保留（兼容既有校验）')
  assert.equal(selfEntry.package, '@capyclaw/app-store-suite')
  assert.equal(selfEntry.version, '0.3.0')
  assert.equal(selfEntry.install.version, '0.3.0')
  assert.equal(selfEntry.install.tarball, 'https://capyclaw.com/packages/capyclaw/capyclaw-app-store-suite-0.3.0.tgz')
  const src = createLocalSource()
  const apps = await src.listApps()
  assert.equal(apps.length, raw.apps.length - 1, '只少商店自身这一条')
  assert.equal(apps.length, 17)
  assert.ok(!apps.some((a) => a.package === '@capyclaw/app-store-suite'))
  assert.equal(await src.getApp('app-store'), null)
})

test('本地源：refresh 重读文件＝改文件即更新目录（实时更新接缝）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-src-'))
  const file = path.join(dir, 'catalog.json')
  writeFileSync(file, JSON.stringify({ source: { id: 't' }, apps: [{ id: 'one', name: 'One', intro: 'i' }] }))
  const src = createLocalSource({ catalogPath: file })
  assert.equal((await src.listApps()).length, 1)
  writeFileSync(file, JSON.stringify({ source: { id: 't' }, apps: [{ id: 'one', name: 'One', intro: 'i' }, { id: 'two', name: 'Two', intro: 'i' }] }))
  assert.equal((await src.listApps()).length, 1, '未 refresh 前用缓存')
  await src.refresh()
  assert.equal((await src.listApps()).length, 2)
})

/* ---------- HTTP 在线源 ---------- */
const ONLINE = { source: { url: 'https://x/catalog.json', realtime: true }, apps: [{ id: 'one', name: 'One', intro: 'i' }, { id: 'two', name: 'Two', intro: 'i' }] }
const quiet = { warn() {}, info() {} }
function mockFetch(impl) {
  const calls = []
  const fn = async (url, opts) => { calls.push({ url, opts }); return impl(url, opts) }
  fn.calls = calls
  return fn
}
const okJson = (body) => ({ ok: true, status: 200, json: async () => body })

test('http 源：成功拉取→每项带 sourceId、原子写缓存、meta stale:false', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-http-'))
  const cachePath = path.join(dir, 'nested', 'catalog-cache.json')
  const fetchImpl = mockFetch(() => okJson(ONLINE))
  const src = createHttpSource({ url: 'https://x/catalog.json', cachePath, fetchImpl, log: quiet })
  assert.equal(src.kind, 'http')
  assert.equal(src.realtime, true)
  assert.match(src.description, /https:\/\/x\/catalog\.json/)
  const apps = await src.listApps()
  assert.deepEqual(apps.map((a) => a.id), ['one', 'two'])
  assert.ok(apps.every((a) => a.sourceId === 'capyclaw-online'))
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].opts.cache, 'no-store')
  assert.ok(fetchImpl.calls[0].opts.signal, '应带 AbortSignal')
  assert.equal((await src.listApps()).length, 2, '第二次用内存快照不再 fetch')
  assert.equal(fetchImpl.calls.length, 1)
  const cached = JSON.parse(readFileSync(cachePath, 'utf8'))
  assert.deepEqual(cached.apps.map((a) => a.id), ['one', 'two'])
  assert.equal(cached.source.url, 'https://x/catalog.json')
  assert.ok(cached.fetchedAt)
  assert.ok(!existsSync(`${cachePath}.tmp-${process.pid}`), 'tmp 应被 rename 掉')
  const meta = src.meta()
  assert.equal(meta.url, 'https://x/catalog.json')
  assert.equal(meta.stale, false)
  assert.equal(meta.error, null)
  assert.equal(meta.count, 2)
  assert.equal(meta.fetchedAt, cached.fetchedAt)
  assert.equal((await src.getApp('two')).id, 'two')
  assert.equal(await src.getApp('zzz'), null)
})

test('http 源：超时/非 2xx/坏 JSON → 回退缓存快照 stale:true 并记 error；绝不抛错', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-http-'))
  const cachePath = path.join(dir, 'catalog-cache.json')
  writeFileSync(cachePath, JSON.stringify({ fetchedAt: '2026-01-01T00:00:00.000Z', apps: [{ id: 'old', name: 'Old', intro: 'i' }] }))
  const cases = [
    ['超时', async (url, { signal }) => { const e = new Error('aborted'); e.name = 'AbortError'; throw e }, /超时/],
    ['非 2xx', async () => ({ ok: false, status: 503, json: async () => ({}) }), /HTTP 503/],
    ['坏 JSON', async () => okJson({ nope: 1 }), /apps 不是数组/],
    ['JSON 解析失败', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token') } }), /Unexpected token/],
  ]
  for (const [label, impl, pattern] of cases) {
    const src = createHttpSource({ url: 'https://x/catalog.json', cachePath, fetchImpl: mockFetch(impl), log: quiet })
    const apps = await src.listApps()
    assert.deepEqual(apps.map((a) => a.id), ['old'], label)
    assert.equal(apps[0].sourceId, 'capyclaw-online')
    const meta = src.meta()
    assert.equal(meta.stale, true, label)
    assert.match(meta.error, pattern, label)
    assert.equal(meta.fetchedAt, '2026-01-01T00:00:00.000Z', '回退时沿用缓存时间')
    assert.equal(meta.count, 1)
  }
  /* 缓存文件被清掉时 readCache 容错不抛 */
  writeFileSync(cachePath, 'not json')
  const src = createHttpSource({ url: 'https://x/catalog.json', cachePath, fetchImpl: mockFetch(cases[1][1]), log: quiet })
  assert.deepEqual(await src.listApps(), [])
  assert.equal(src.meta().stale, true)
})

test('http 源：失败且无缓存 → 返回 []、stale:true、meta.error 有值；refresh 清缓存后重拉', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-http-'))
  const cachePath = path.join(dir, 'catalog-cache.json')
  let fail = true
  const fetchImpl = mockFetch(() => (fail ? Promise.resolve({ ok: false, status: 500 }) : Promise.resolve(okJson(ONLINE))))
  const src = createHttpSource({ url: 'https://x/catalog.json', cachePath, fetchImpl, log: quiet })
  assert.deepEqual(await src.listApps(), [])
  const meta = src.meta()
  assert.equal(meta.stale, true)
  assert.equal(meta.count, 0)
  assert.equal(meta.fetchedAt, null)
  assert.match(meta.error, /HTTP 500/)
  assert.ok(!existsSync(cachePath), '失败不写缓存')

  fail = false
  await src.refresh()
  assert.equal((await src.listApps()).length, 2)
  assert.equal(src.meta().stale, false)
  assert.equal(src.meta().error, null)
  assert.ok(existsSync(cachePath), '成功后写缓存')

  /* refresh 再失败且缓存已被清 → 回退最近成功快照（内存），不抛错 */
  fail = true
  await src.refresh()
  assert.equal((await src.listApps()).length, 2)
  assert.equal(src.meta().stale, true)
  assert.match(src.meta().error, /HTTP 500/)
})

test('http 源：缺 url 拒绝；无 cachePath 时仍能工作（不落盘）', async () => {
  assert.throws(() => createHttpSource({}), /缺少 url/)
  assert.throws(() => createHttpSource({ url: 'u', fetchImpl: null }), /没有 fetch/)
  const src = createHttpSource({ url: 'https://x/catalog.json', fetchImpl: mockFetch(() => okJson(ONLINE)), log: quiet })
  assert.equal((await src.listApps()).length, 2)
  assert.equal(src.meta().stale, false)
})

test('没有模拟后端：sources.mjs 不再导出 createLocalDemoBackend / createLocalDemoSource；url 后端 canInstall 只认带 tarball 的 capyclaw-url', async () => {
  const mod = await import('../lib/sources.mjs')
  assert.equal(mod.createLocalDemoBackend, undefined)
  assert.equal(mod.createLocalDemoSource, undefined)
  const p = makeProfile()
  const stages = []
  const backend = createUrlBackend({ profileDir: p.profileDir, spawn: makeDshCli(p).spawn, dshBin: 'dsh', log: quiet })
  assert.equal(backend.id, 'capyclaw-url')
  assert.equal(backend.canInstall(urlApp('a')), true)
  assert.equal(backend.canInstall({ install: { backend: 'local-demo' } }), false)
  assert.equal(backend.canInstall({ install: { backend: 'capyclaw-url' } }), false, '缺 tarball')
  assert.equal(backend.canInstall({}), false)
  await assert.rejects(() => backend.install({ id: 'ink', install: { backend: 'local-demo' } }, { report: (s, pct) => stages.push([s, pct]), fetchImpl: null }), (e) => e.code === 'NO_PACKAGE')
  assert.deepEqual(stages.map((s) => s[0]), ['预检'])
  assert.equal(backend.preview(urlApp('a')).tarball, urlApp('a').install.tarball)
  p.clean()
})

test('安装预览 / 装后校验 / 卸后校验：包在 node_modules 且版本一致、bundle 在启用列表才算通过；不通过列出实际值', async (t) => {
  const p = makeProfile(); t.after(p.clean)
  const appA = urlApp('a')
  const pv = buildInstallPreview(appA, { baseUrl: 'https://b/', profileDir: p.profileDir, dataDirs: [{ scope: 'home', path: 'a-data' }] })
  assert.equal(pv.package, '@capyclaw/a')
  assert.equal(pv.version, '1.0.0')
  assert.equal(pv.tarball, urlApp('a').install.tarball)
  assert.equal(pv.bytes, 1000)
  assert.equal(pv.profile, p.profileDir)
  assert.equal(pv.engines, null, '没有 engines 要求 → null')
  assert.deepEqual(pv.dataDirs, [{ scope: 'home', path: 'a-data' }])
  assert.equal(buildInstallPreview({ id: 'x', install: { file: 'f.tgz' } }, { baseUrl: 'https://b/' }).tarball, 'https://b/f.tgz', 'install.file 按 baseUrl 拼')

  /* 没装 → 不通过，列出两项 */
  const none = await verifyInstalled(appA, {}, { profileDir: p.profileDir })
  assert.equal(none.ok, false)
  assert.match(none.problems.join('；'), /没有 @capyclaw\/a\/package\.json/)
  assert.match(none.problems.join('；'), /dsh\.profile\.bundles 里没有 @capyclaw\/a/)
  /* 装了但没启用 → 不通过 */
  p.putPkg('@capyclaw/a', { version: '1.0.0' })
  const noEnable = await verifyInstalled(appA, {}, { profileDir: p.profileDir })
  assert.equal(noEnable.ok, false)
  assert.equal(noEnable.problems.length, 1, '装了但没启用：只缺 bundle 这一项')
  assert.equal(noEnable.actualVersion, '1.0.0', '带实际查到的版本')
  /* 版本不符 → 不通过并给出实际版本 */
  p.removePkg('@capyclaw/a')
  p.putPkg('@capyclaw/a', { version: '0.9.0' })
  p.addBundle('@capyclaw/a')
  const mismatch = await verifyInstalled(appA, {}, { profileDir: p.profileDir })
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.problems.join('；'), /版本不符：目录 1\.0\.0，实际 0\.9\.0/)
  assert.equal(mismatch.bundles.length, 1, 'bundle 匹配本身是命中的')
  /* 包 + 版本 + 启用都对的完整情形 */
  p.putPkg('@capyclaw/a', { version: '1.0.0' })
  const ok = await verifyInstalled(appA, {}, { profileDir: p.profileDir })
  assert.equal(ok.ok, true)
  assert.equal(ok.actualVersion, '1.0.0')
  assert.deepEqual(ok.bundles, ['@capyclaw/a'])
  /* 短名 bundle 也算启用 */
  p.setBundles(['a'])
  assert.equal((await verifyInstalled(appA, {}, { profileDir: p.profileDir })).ok, true)
  /* 读不到 profile → 不通过且注明 */
  assert.equal((await verifyInstalled(appA, {}, { profileDir: null })).ok, false)

  /* 卸后校验 */
  assert.equal((await verifyRemoved('@capyclaw/a', { profileDir: p.profileDir })).ok, false, '包与启用项都还在')
  p.setBundles([])
  assert.match((await verifyRemoved('@capyclaw/a', { profileDir: p.profileDir })).problems.join(), /仍在 node_modules/)
  p.removePkg('@capyclaw/a')
  assert.equal((await verifyRemoved('@capyclaw/a', { profileDir: p.profileDir })).ok, true)
  assert.equal((await verifyRemoved('@capyclaw/a', { profileDir: null })).ok, false)
})

/* ---------- DSH 插件市场索引 format-1 ---------- */
const MARKET_URL = 'https://capyclaw.com/api/client/dsh-market/index.json'
const ISO_1800000000 = new Date(1800000000 * 1000).toISOString()
const ISO_1700000000 = new Date(1700000000 * 1000).toISOString()
const LONG_DESC = '笔记套件：记录想法、整理资料与标签检索，预览、安装、校验与卸载，并管理导出顺序。'
/* 已退役的商店自身：市场索引里仍可能出现，必须被自过滤跳过。 */
const selfMarketPlugin = (over = {}) => ({
  name: '@capyclaw/app-store-suite',
  title: '应用商店（市场标题）',
  description: LONG_DESC.repeat(3),
  author: 'capyclaw',
  homepage: 'https://capyclaw.com/apps/app-store',
  repository: 'https://github.com/capyclaw/app-store-suite',
  metadata: { keywords: ['商店', '插件', '目录', '安装', '卸载', '排序'] },
  versions: [
    { version: '0.1.0', publishTimestamp: 1700000000, engines: { dsh: '^0.1.0' } },
    { version: '0.1.1', publishTimestamp: 1800000000, engines: { dsh: '^0.3.0' } },
    { version: '0.2.0', publishTimestamp: 1900000000, engines: { dsh: '^0.3.0' } },
  ],
  ...over,
})
/* 普通市场插件：多版本（最新版本按 publishTimestamp 取，不是数组最后一项）、带 engines/keywords。 */
const marketPlugin = (over = {}) => ({
  name: '@capyclaw/note-suite',
  title: '笔记（市场标题）',
  description: LONG_DESC.repeat(3),
  author: 'capyclaw',
  homepage: 'https://capyclaw.com/apps/note',
  repository: 'https://github.com/capyclaw/note-suite',
  metadata: { keywords: ['笔记', '资料', '标签', '记录', '检索', '整理', '第七个', '第八个'] },
  versions: [
    { version: '0.1.0', publishTimestamp: 1700000000, engines: { dsh: '^0.1.0' } },
    { version: '0.1.1', publishTimestamp: 1800000000, engines: { dsh: '^0.3.0' } },
    { version: '0.1.2', publishTimestamp: 1750000000, engines: { dsh: '^9.9.9' } },
  ],
  ...over,
})
const MARKET = {
  format: 1,
  source: { name: 'capyclaw-market', realtime: true },
  title: { en: 'CapyClaw Market', zh: 'CapyClaw 插件市场' },
  description: { en: 'Plugins', zh: '插件' },
  plugins: [
    selfMarketPlugin(),
    marketPlugin(),
    {
      name: '@capyclaw/dev-suite',
      title: '开发工作台',
      description: '开发工具集',
      metadata: { keywords: ['开发', 'git'] },
      versions: [
        { version: '1.0.0', publishTimestamp: 1700000000 },
        { version: '0.9.0', publishTimestamp: 1600000000, engines: { dsh: '^1.0.0' } },
      ],
    },
    {
      name: '@capyclaw/framework',
      title: '框架',
      description: '底座',
      versions: [{ version: '0.5.0', publishTimestamp: 1700000000 }],
    },
    { name: '@capyclaw/mini-suite', title: '迷你套件', description: '短描述', versions: [{ version: '1.2.3', publishTimestamp: 1700000000 }] },
    /* 非法 / 空 / 重复 / 无版本：一律跳过，先到先得 */
    { title: '没有 name', versions: [{ version: '1.0.0', publishTimestamp: 1700000000 }] },
    { name: '', versions: [{ version: '1.0.0', publishTimestamp: 1700000000 }] },
    { name: '@capyclaw/', versions: [{ version: '1.0.0', publishTimestamp: 1700000000 }] },
    { name: '@capyclaw/bad name', title: '带空格', versions: [{ version: '1.0.0', publishTimestamp: 1700000000 }] },
    { name: '@capyclaw/bad_name', title: '非法 id 字符', versions: [{ version: '1.0.0', publishTimestamp: 1700000000 }] },
    { name: '@capyclaw/-suite', title: '去掉 -suite 后为空', versions: [{ version: '1.0.0', publishTimestamp: 1700000000 }] },
    { name: '@capyclaw/no-versions', title: '没有版本', versions: [] },
    { name: '@capyclaw/no-versions-2', title: '缺 versions 字段' },
    selfMarketPlugin({ title: '重复的商店（应被跳过）', versions: [{ version: '9.9.9', publishTimestamp: 1900000000 }] }),
    null,
  ],
}
const MARKET_FALLBACK = [
  {
    id: 'app-store',
    package: '@capyclaw/app-store-suite',
    name: '应用商店（本地富化：不应出现）',
    tagline: '商店本地 tagline',
    intro: '商店本地 intro',
    tags: ['商店'],
    capabilities: [],
    tools: ['appstore_catalog'],
    icon: '🛍️',
    color: '#1f883d',
    license: 'MIT',
    community: false,
    downloads: 999,
    views: 88,
  },
  {
    id: 'note-local',
    package: '@capyclaw/note-suite',
    name: '笔记（本地富化）',
    tagline: '本地 tagline',
    intro: '本地 intro：离线目录里的完整简介',
    tags: ['笔记', '标签', 'DSH'],
    capabilities: [{ id: 'note.catalog', title: '笔记目录与详情' }],
    tools: ['note_catalog', 'note_detail'],
    icon: '📝',
    color: '#1f883d',
    license: 'MIT',
    community: false,
    downloads: 999,
    views: 88,
  },
  {
    id: 'dev-local',
    package: '@capyclaw/dev-suite',
    name: '开发工作台（按包名匹配）',
    tagline: 'dev 本地 tagline',
    intro: 'dev 本地 intro',
    tags: ['开发'],
    capabilities: [],
    tools: ['dev_run'],
    icon: '🛠️',
    color: '#123456',
    license: 'Apache-2.0',
    community: true,
  },
]

test('npmTarballUrl：scoped 包 tarball 文件名去 scope，unscoped 同名；registry 可覆盖、去尾斜杠', () => {
  assert.equal(npmTarballUrl('@capyclaw/ppt-suite', '2.5.84'), 'https://registry.npmjs.org/@capyclaw/ppt-suite/-/ppt-suite-2.5.84.tgz')
  assert.equal(npmTarballUrl('@capyclaw/app-store-suite', '0.2.0'), 'https://registry.npmjs.org/@capyclaw/app-store-suite/-/app-store-suite-0.2.0.tgz')
  assert.equal(npmTarballUrl('left-pad', '1.3.0'), 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz')
  assert.equal(npmTarballUrl('@capyclaw/ppt-suite', '2.5.84', 'https://registry.npmmirror.com/'), 'https://registry.npmmirror.com/@capyclaw/ppt-suite/-/ppt-suite-2.5.84.tgz')
  assert.throws(() => npmTarballUrl('', '1.0.0'), /缺少包名/)
  assert.throws(() => npmTarballUrl('x', ''), /缺少版本/)
})

test('normalizeDshMarketIndex：format-1 → 商店 app（最新版本/tarball/engines/字段/去重/跳过非法/跳过商店自身）', () => {
  const apps = normalizeDshMarketIndex(MARKET)
  assert.deepEqual(apps.map((a) => a.id), ['note', 'dev', 'framework', 'mini'], '非法/空/重复/无版本跳过；去 scope 与尾部 -suite；@capyclaw/app-store-suite 自身被过滤')
  assert.ok(!apps.some((a) => a.id === 'app-store' || a.package === '@capyclaw/app-store-suite'), '商店自身不进目录')
  assert.ok(apps.every((a) => a.sourceId === 'capyclaw-online'))
  const note = apps.find((a) => a.id === 'note')
  assert.equal(note.package, '@capyclaw/note-suite')
  assert.equal(note.version, '0.1.1', '按 publishTimestamp 降序取最新（不是数组最后一项）')
  assert.equal(note.publishedAt, ISO_1800000000)
  assert.equal(note.install.backend, 'capyclaw-url')
  assert.equal(note.install.package, '@capyclaw/note-suite')
  assert.equal(note.install.version, '0.1.1')
  assert.equal(note.install.tarball, 'https://registry.npmjs.org/@capyclaw/note-suite/-/note-suite-0.1.1.tgz')
  assert.deepEqual(note.engines, { dsh: '^0.3.0' }, 'engines 只看最新版本')
  assert.deepEqual(note.install.engines, { dsh: '^0.3.0' })
  assert.equal(note.name, '笔记（市场标题）')
  assert.equal(note.author, 'capyclaw')
  assert.equal(note.homepage, 'https://capyclaw.com/apps/note')
  assert.equal(note.repository, 'https://github.com/capyclaw/note-suite')
  assert.equal(note.intro, LONG_DESC.repeat(3), '无 fallback：intro 是完整 description')
  assert.equal(note.tagline, `${LONG_DESC.repeat(3).slice(0, 72)}…`, 'tagline 截到约 72 字加省略号')
  assert.ok(note.tagline.length <= 73)
  assert.deepEqual(note.tags, ['笔记', '资料', '标签', '记录', '检索', '整理'], 'tags 取 keywords 前 6 个')
  assert.deepEqual(note.capabilities, [])
  assert.deepEqual(note.tools, [])
  assert.equal(note.icon, '🧩')
  assert.equal(note.color, '#5b9bd5')
  assert.equal(note.community, false)
  assert.equal('license' in note, false)
  for (const a of apps) {
    assert.equal('downloads' in a, false, `${a.id} 不应伪造 downloads`)
    assert.equal('views' in a, false, `${a.id} 不应伪造 views`)
    assert.equal('size' in a, false, `${a.id} 不应伪造 size`)
    assert.equal('stats' in a, false, `${a.id} 不应伪造 stats`)
  }

  const dev = apps.find((a) => a.id === 'dev')
  assert.equal(dev.name, '开发工作台')
  assert.equal(dev.version, '1.0.0', '最新版本 1.0.0 没有 engines')
  assert.equal(dev.publishedAt, ISO_1700000000)
  assert.equal('engines' in dev, false, '旧版本有 engines 但最新版本没有 → 不带')
  assert.equal('engines' in dev.install, false)
  assert.equal(dev.install.tarball, 'https://registry.npmjs.org/@capyclaw/dev-suite/-/dev-suite-1.0.0.tgz')
  assert.deepEqual(dev.tags, ['开发', 'git'])
  const framework = apps.find((a) => a.id === 'framework')
  assert.equal(framework.package, '@capyclaw/framework')
  assert.equal(framework.install.tarball, 'https://registry.npmjs.org/@capyclaw/framework/-/framework-0.5.0.tgz')
  assert.equal(apps.find((a) => a.id === 'mini').package, '@capyclaw/mini-suite')
})

test('normalizeDshMarketIndex：已退役的商店自身 @capyclaw/app-store-suite 被跳过（仅自身/改名/多版本/与普通插件混合）', () => {
  assert.deepEqual(normalizeDshMarketIndex({ format: 1, plugins: [selfMarketPlugin()] }), [])
  assert.deepEqual(normalizeDshMarketIndex({ format: 1, plugins: [selfMarketPlugin({ title: '改名的商店' })] }), [], '只按包名跳过，不按标题/版本')
  const mixed = normalizeDshMarketIndex({ format: 1, plugins: [selfMarketPlugin(), marketPlugin()] })
  assert.deepEqual(mixed.map((a) => a.id), ['note'], '只过滤商店自身，其它插件不受影响')
})

test('normalizeDshMarketIndex：fallbackApps（数组按 id 或 package 匹配 / Map）富化，不复制下载量等数字字段；自身不复活', () => {
  const apps = normalizeDshMarketIndex(MARKET, { sourceId: 'custom-src', fallbackApps: MARKET_FALLBACK })
  assert.ok(apps.every((a) => a.sourceId === 'custom-src'))
  assert.ok(!apps.some((a) => a.id === 'app-store' || a.package === '@capyclaw/app-store-suite'), 'fallback 里有商店自身也不得复活它')
  assert.equal(apps.length, 4)
  const note = apps.find((a) => a.id === 'note')
  assert.equal(note.name, '笔记（本地富化）')
  assert.equal(note.tagline, '本地 tagline')
  assert.equal(note.intro, '本地 intro：离线目录里的完整简介')
  assert.deepEqual(note.tags, ['笔记', '标签', 'DSH'])
  assert.deepEqual(note.capabilities, [{ id: 'note.catalog', title: '笔记目录与详情' }])
  assert.deepEqual(note.tools, ['note_catalog', 'note_detail'])
  assert.equal(note.icon, '📝')
  assert.equal(note.color, '#1f883d')
  assert.equal(note.license, 'MIT')
  assert.equal(note.community, false)
  assert.equal('downloads' in note, false)
  assert.equal('views' in note, false)
  assert.equal(note.version, '0.1.1', '版本与 tarball 始终取市场插件最新版本，不由 fallback 覆盖')
  assert.equal(note.install.tarball, 'https://registry.npmjs.org/@capyclaw/note-suite/-/note-suite-0.1.1.tgz')

  const dev = apps.find((a) => a.id === 'dev')
  assert.equal(dev.name, '开发工作台（按包名匹配）', 'fallback.id 不同但 package 命中')
  assert.equal(dev.tagline, 'dev 本地 tagline')
  assert.equal(dev.intro, 'dev 本地 intro')
  assert.deepEqual(dev.tags, ['开发'])
  assert.deepEqual(dev.tools, ['dev_run'])
  assert.equal(dev.icon, '🛠️')
  assert.equal(dev.color, '#123456')
  assert.equal(dev.license, 'Apache-2.0')
  assert.equal(dev.community, true)

  const framework = apps.find((a) => a.id === 'framework')
  assert.equal(framework.name, '框架', '未命中 fallback 用插件 title')
  assert.equal(framework.icon, '🧩')
  assert.equal(framework.community, false)
  assert.equal(framework.intro, '底座')

  /* Map（按 id 建）：同 id 命中 */
  const byId = new Map([['framework', { id: 'framework', name: '框架（Map 富化）', icon: '🧱' }]])
  const viaMap = normalizeDshMarketIndex(MARKET, { fallbackApps: byId })
  assert.equal(viaMap.find((a) => a.id === 'framework').name, '框架（Map 富化）')
  assert.equal(viaMap.find((a) => a.id === 'framework').icon, '🧱')
  assert.equal(viaMap.find((a) => a.id === 'note').name, '笔记（市场标题）')
  assert.ok(!viaMap.some((a) => a.id === 'app-store'))
})

test('normalizeDshMarketIndex：非 format-1 / plugins 非数组 → BAD_CATALOG', () => {
  for (const bad of [null, undefined, {}, { apps: [] }, { format: 0, plugins: [] }, { format: '1', plugins: [] }, { format: 1 }, { format: 1, plugins: {} }]) {
    assert.throws(() => normalizeDshMarketIndex(bad), (e) => e.code === 'BAD_CATALOG' && /format: 1/.test(e.message))
  }
  assert.deepEqual(normalizeDshMarketIndex({ format: 1, plugins: [] }), [])
})

test('http 源（format-1）：归一响应、sourceId、meta.count、写缓存带 format:1 与 source、缓存回退', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-market-'))
  const cachePath = path.join(dir, 'catalog-cache.json')
  const fetchImpl = mockFetch(() => okJson(MARKET))
  const src = createHttpSource({ url: MARKET_URL, cachePath, fetchImpl, log: quiet })
  const apps = await src.listApps()
  assert.deepEqual(apps.map((a) => a.id), ['note', 'dev', 'framework', 'mini'])
  assert.ok(!apps.some((a) => a.id === 'app-store'), 'format-1 里的商店自身 @capyclaw/app-store-suite 被过滤')
  assert.ok(apps.every((a) => a.sourceId === 'capyclaw-online'))
  /* 默认 enrichCatalogPath 懒读包内 lib/catalog.json：dev 被本地目录富化；note 本地目录无条目 → 用市场 title */
  const note = apps.find((a) => a.id === 'note')
  assert.equal(note.name, '笔记（市场标题）', '本地目录无 note 条目 → 用市场 title')
  assert.equal(note.icon, '🧩')
  assert.equal(note.intro, LONG_DESC.repeat(3))
  assert.equal('downloads' in note, false, '不得把本地目录之外的伪造数字带进来')
  assert.equal(note.version, '0.1.1', 'version/tarball 仍取市场插件最新版本')
  const dev = apps.find((a) => a.id === 'dev')
  assert.equal(dev.name, 'CapyClaw 开发工作台', '本地目录有 dev 条目 → 同样被富化')
  assert.equal(dev.icon, '🛠️')
  assert.equal(dev.version, '1.0.0', 'version/tarball 仍取市场插件最新版本')
  const framework = apps.find((a) => a.id === 'framework')
  assert.equal(framework.name, '框架', '本地目录无此条目 → 用插件 title')
  assert.equal(framework.icon, '🧩', '无 fallback → 默认图标')

  const meta = src.meta()
  assert.equal(meta.url, MARKET_URL)
  assert.equal(meta.stale, false)
  assert.equal(meta.error, null)
  assert.equal(meta.count, 4)
  assert.ok(meta.fetchedAt)
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].url, MARKET_URL)
  assert.equal((await src.listApps()).length, 4, '第二次用内存快照，不再 fetch')
  assert.equal(fetchImpl.calls.length, 1)

  const cached = JSON.parse(readFileSync(cachePath, 'utf8'))
  assert.deepEqual(cached.apps.map((a) => a.id), ['note', 'dev', 'framework', 'mini'])
  assert.ok(!cached.apps.some((a) => a.id === 'app-store'), '缓存也不落商店自身')
  assert.equal(cached.apps.find((a) => a.id === 'note').version, '0.1.1')
  assert.equal(cached.apps.find((a) => a.id === 'note').install.tarball, 'https://registry.npmjs.org/@capyclaw/note-suite/-/note-suite-0.1.1.tgz')
  assert.equal(cached.source.id, 'capyclaw-online')
  assert.equal(cached.source.url, MARKET_URL)
  assert.equal(cached.source.format, 1, 'source 元数据写 format:1')
  assert.equal(cached.source.name, 'capyclaw-market', '原 source 字段保留')
  assert.equal(cached.fetchedAt, meta.fetchedAt)
  assert.ok(!existsSync(`${cachePath}.tmp-${process.pid}`))
})

test('http 源（format-1）：拉取失败回退缓存/内存最近成功快照；refresh 正常重拉', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-market-'))
  const cachePath = path.join(dir, 'catalog-cache.json')
  /* 1) 已有缓存快照 + 拉取失败 → 用缓存、stale:true、error 有值 */
  writeFileSync(cachePath, JSON.stringify({
    fetchedAt: '2026-12-01T00:00:00.000Z',
    apps: [{ id: 'cached', name: 'Cached', intro: 'i', package: '@capyclaw/cached-suite', version: '1.0.0', install: { backend: 'capyclaw-url', package: '@capyclaw/cached-suite', version: '1.0.0', tarball: 'https://registry.npmjs.org/@capyclaw/cached-suite/-/cached-suite-1.0.0.tgz' } }],
  }))
  const failing = mockFetch(() => ({ ok: false, status: 503 }))
  const src = createHttpSource({ url: MARKET_URL, cachePath, fetchImpl: failing, log: quiet })
  const cachedApps = await src.listApps()
  assert.deepEqual(cachedApps.map((a) => a.id), ['cached'])
  assert.equal(cachedApps[0].sourceId, 'capyclaw-online')
  assert.equal(src.meta().stale, true)
  assert.equal(src.meta().count, 1)
  assert.match(src.meta().error, /HTTP 503/)
  assert.equal(src.meta().fetchedAt, '2026-12-01T00:00:00.000Z')

  /* 2) 成功后 refresh 失败且缓存被清 → 回退内存最近成功快照（归一后的 apps） */
  let fail = false
  const fetchImpl = mockFetch(() => (fail ? { ok: false, status: 500 } : okJson(MARKET)))
  const src2 = createHttpSource({ url: MARKET_URL, cachePath: path.join(dir, 'cache2.json'), fetchImpl, enrichCatalogPath: null, log: quiet })
  assert.equal((await src2.listApps()).length, 4)
  fail = true
  await src2.refresh()
  const after = await src2.listApps()
  assert.deepEqual(after.map((a) => a.id), ['note', 'dev', 'framework', 'mini'])
  assert.ok(!after.some((a) => a.id === 'app-store'))
  assert.equal(src2.meta().stale, true)
  assert.match(src2.meta().error, /HTTP 500/)
  assert.equal(src2.meta().count, 4)
  fail = false
  await src2.refresh()
  assert.equal(src2.meta().stale, false)
  assert.equal((await src2.listApps()).length, 4)

  /* 3) 非法响应（format 错/plugins 非数组）在有缓存时同样回退 */
  const badFetch = mockFetch(() => okJson({ format: 2, plugins: [] }))
  const src3 = createHttpSource({ url: MARKET_URL, cachePath, fetchImpl: badFetch, log: quiet })
  assert.deepEqual((await src3.listApps()).map((a) => a.id), ['cached'])
  assert.equal(src3.meta().stale, true)
  assert.match(src3.meta().error, /apps 不是数组.*format: 1.*plugins/)
})

test('http 源：enrichCatalogPath 可传 null 关闭、传数组直接富化、坏路径只警告；旧 {apps} 形状仍优先走旧逻辑', async () => {
  /* enrichCatalogPath: null → 不读本地富化目录，只用插件字段/默认值 */
  const off = createHttpSource({ url: MARKET_URL, fetchImpl: mockFetch(() => okJson(MARKET)), enrichCatalogPath: null, log: quiet })
  const offApps = await off.listApps()
  assert.ok(!offApps.some((a) => a.id === 'app-store'), '关闭富化也仍然过滤商店自身')
  assert.equal(offApps.find((a) => a.id === 'note').name, '笔记（市场标题）')
  assert.equal(offApps.find((a) => a.id === 'note').icon, '🧩')
  assert.deepEqual(offApps.find((a) => a.id === 'note').tags, ['笔记', '资料', '标签', '记录', '检索', '整理'])

  /* enrichCatalogPath: 数组 → 直接作 fallbackApps */
  const arr = createHttpSource({ url: MARKET_URL, fetchImpl: mockFetch(() => okJson(MARKET)), enrichCatalogPath: [{ id: 'note-local', package: '@capyclaw/note-suite', name: '数组富化', icon: '🧪' }, { package: '@capyclaw/framework', name: '框架（按包名数组富化）' }], log: quiet })
  const arrApps = await arr.listApps()
  assert.ok(!arrApps.some((a) => a.id === 'app-store'))
  assert.equal(arrApps.find((a) => a.id === 'note').name, '数组富化')
  assert.equal(arrApps.find((a) => a.id === 'note').icon, '🧪')
  assert.equal(arrApps.find((a) => a.id === 'framework').name, '框架（按包名数组富化）')
  assert.equal(arrApps.find((a) => a.id === 'dev').name, '开发工作台')

  /* 坏路径 → 警告但不失败，按无 fallback 归一 */
  const warns = []
  const badPath = createHttpSource({ url: MARKET_URL, fetchImpl: mockFetch(() => okJson(MARKET)), enrichCatalogPath: path.join(tmpdir(), 'no-such-app-store-catalog.json'), log: { warn: (m) => warns.push(m) } })
  const badApps = await badPath.listApps()
  assert.equal(badApps.length, 4)
  assert.ok(!badApps.some((a) => a.id === 'app-store'))
  assert.equal(badApps.find((a) => a.id === 'note').name, '笔记（市场标题）')
  assert.ok(warns.some((m) => /本地富化目录不可用/.test(m)))
  assert.equal(badPath.meta().stale, false)
  assert.equal(badPath.meta().error, null)

  /* 同时带 apps 和 format:1/plugins：按旧目录原样使用（apps 优先，向后兼容） */
  const both = { format: 1, plugins: MARKET.plugins, source: { legacy: true }, apps: [{ id: 'legacy-only', name: 'Legacy', intro: 'i' }] }
  const legacy = createHttpSource({ url: 'https://x/catalog.json', fetchImpl: mockFetch(() => okJson(both)), log: quiet })
  const legacyApps = await legacy.listApps()
  assert.deepEqual(legacyApps.map((a) => a.id), ['legacy-only'])
  assert.equal(legacyApps[0].sourceId, 'capyclaw-online')
  assert.equal(legacy.meta().count, 1)
  assert.equal(legacy.meta().stale, false)
})
