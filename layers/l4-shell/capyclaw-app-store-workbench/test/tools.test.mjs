/** 工具面契约：九个 appstore_* 工具、kind 划分、简介判断描述、错误码回传；路由表形状。
 *  安装走真实 capyclaw-url 后端 + 假 dsh CLI（真改临时 profile），没有模拟后端。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStoreCapabilities, text } from '../lib/tools.mjs'
import { createStore } from '../lib/store.mjs'
import { createRegistry, createLocalSource, createHttpSource, createUrlBackend } from '../lib/sources.mjs'
import { ROUTING } from '../lib/routing.mjs'
import { validateToolArguments } from '@capyclaw/plugin-kit/tools/validate'
import { makeProfile, makeDshCli, makeFetch, fakeSource, urlApp, quiet, makePluginManager, TGZ } from './helpers.mjs'

const stubToolHost = { defineTool: (d) => d, defineCapability: (d) => d }
const FETCH = makeFetch()

/** 真实后端 + 临时 profile；apps 缺省为本地目录。返回 { store, profile, cli }。 */
function newStore(apps, extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-tools-'))
  const p = makeProfile()
  const cli = makeDshCli(p)
  const sources = createRegistry(); sources.register(apps ? fakeSource(apps) : createLocalSource())
  const backends = createRegistry(); backends.register(createUrlBackend({ profileDir: p.profileDir, spawn: cli.spawn, dshBin: 'dsh', log: quiet }))
  const store = createStore({ sources, backends, statePath: path.join(dir, 's.json'), profileDir: p.profileDir, fetchImpl: FETCH, log: quiet, ...extra })
  return { store, profile: p, cli }
}
const parse = (result) => JSON.parse(result.content[0].text)
const capsOf = (store) => createStoreCapabilities({ toolHost: stubToolHost, store })
const toolsOf = (store) => Object.fromEntries(capsOf(store).flatMap((c) => c.tools).map((t) => [t.name, t]))

test('能力面：两个 capability、九个工具、read/write 划分', () => {
  const caps = capsOf(newStore().store)
  assert.deepEqual(caps.map((c) => c.id), ['appstore.catalog', 'appstore.manage'])
  const tools = caps.flatMap((c) => c.tools)
  assert.deepEqual(tools.map((t) => t.name).sort(), ['appstore_catalog', 'appstore_detail', 'appstore_install', 'appstore_install_preview', 'appstore_order', 'appstore_purge_data', 'appstore_sources', 'appstore_uninstall', 'appstore_uninstall_preview'])
  for (const t of tools) assert.equal(t.domain ?? 'app-store', 'app-store')
  assert.deepEqual(tools.filter((t) => t.kind === 'write').map((t) => t.name).sort(), ['appstore_install', 'appstore_order', 'appstore_purge_data', 'appstore_uninstall'])
  assert.deepEqual(tools.filter((t) => t.kind === 'read').map((t) => t.name).sort(), ['appstore_catalog', 'appstore_detail', 'appstore_install_preview', 'appstore_sources', 'appstore_uninstall_preview'], '预览工具只读')
  assert.match(tools.find((t) => t.name === 'appstore_catalog').description, /简介|intro/)
  for (const t of ['appstore_install', 'appstore_uninstall']) assert.match(tools.find((x) => x.name === t).description, /用户确认/)
})

test('catalog→detail→install_preview→install→order→uninstall_preview→uninstall 全链路（AI 安装通道，真实后端 + 假 CLI）', async () => {
  const { store, profile, cli } = newStore([urlApp('ppt', { tagline: 'PPT 套件', intro: '做幻灯片' }), urlApp('demo', { install: { backend: 'local-demo' } })])
  const byName = toolsOf(store)
  const list = parse(await byName.appstore_catalog.handler({ query: '幻灯片' }))
  assert.equal(list.apps.length, 1)
  assert.equal(list.apps[0].installState, 'not-installed')
  const id = list.apps[0].id
  const detail = parse(await byName.appstore_detail.handler({ id }))
  assert.ok(detail.intro)
  assert.equal(detail.installed, false)

  const pv = parse(await byName.appstore_install_preview.handler({ id }))
  assert.equal(pv.ok, true); assert.equal(pv.installable, true); assert.equal(pv.code, null)
  assert.equal(pv.package, '@capyclaw/ppt')
  assert.equal(cli.calls.length, 0, '预览不发命令')

  const installed = parse(await byName.appstore_install.handler({ id }))
  assert.equal(installed.ok, true)
  assert.equal(installed.needsRestart, true, '刚装完仍需重启宿主加载新插件')
  assert.equal(installed.hotEffectConfirmed, false)
  assert.equal(installed.restartReason, 'no-plugin-manager')
  assert.equal(installed.app.installed, true)
  assert.equal(installed.app.installState, 'enabled', 'profile 里已启用且包在 → enabled（不按记录时间变 pending-restart）')
  assert.deepEqual(installed.record.steps.map((s) => s.step), ['preflight', 'run', 'verify'])
  assert.ok(profile.hasPkg('@capyclaw/ppt'))
  const dup = await byName.appstore_install.handler({ id })
  assert.equal(dup.isError, true)
  assert.equal(parse(dup).code, 'ALREADY_INSTALLED')
  assert.equal(parse(await byName.appstore_install_preview.handler({ id })).code, 'ALREADY_INSTALLED')

  const ordered = parse(await byName.appstore_order.handler({ order: [id] }))
  assert.deepEqual(ordered.order, [id])

  const up = parse(await byName.appstore_uninstall_preview.handler({ id }))
  assert.equal(up.ok, true); assert.equal(up.protected, false); assert.equal(up.package, '@capyclaw/ppt')
  assert.deepEqual(up.dependents, [])
  const removed = parse(await byName.appstore_uninstall.handler({ id }))
  assert.equal(removed.ok, true)
  assert.equal(removed.needsRestart, true)
  assert.equal(removed.hotEffectConfirmed, false)
  assert.equal(removed.restartReason, 'no-plugin-manager')
  assert.equal(profile.hasPkg('@capyclaw/ppt'), false)
  const missing = await byName.appstore_detail.handler({ id: 'zzz' })
  assert.equal(missing.isError, true)
  assert.equal(parse(missing).code, 'NOT_FOUND')
  /* 卸载后同一工具面立刻读回：detail installed:false、catalog installedOnly 不含、install_preview 可装（不再 ALREADY_INSTALLED） */
  const afterDetail = parse(await byName.appstore_detail.handler({ id }))
  assert.equal(afterDetail.installed, false)
  assert.equal(afterDetail.installState, 'not-installed')
  assert.equal(afterDetail.installRecord, null, '卸载清掉商店记录（记录字段为 null）；即使残留也不影响判定')
  assert.deepEqual(parse(await byName.appstore_catalog.handler({ installedOnly: true })).apps, [])
  const pvAfter = parse(await byName.appstore_install_preview.handler({ id }))
  assert.equal(pvAfter.installable, true, 'profile 里已卸 → 预览可装')
  assert.equal(pvAfter.code, null)
})

test('没有可安装包 → NO_PACKAGE；未知 id → NOT_FOUND；预览与执行同码', async () => {
  const { store, cli } = newStore([urlApp('demo', { install: { backend: 'local-demo' } })])
  const byName = toolsOf(store)
  const pv = parse(await byName.appstore_install_preview.handler({ id: 'demo' }))
  assert.equal(pv.ok, true); assert.equal(pv.installable, false); assert.equal(pv.code, 'NO_PACKAGE')
  const res = await byName.appstore_install.handler({ id: 'demo' })
  assert.equal(res.isError, true)
  assert.equal(parse(res).code, 'NO_PACKAGE')
  assert.equal(cli.calls.length, 0, '不发命令')
  assert.equal(parse(await byName.appstore_install_preview.handler({ id: 'zzz' })).code, 'NOT_FOUND')
  assert.equal(parse(await byName.appstore_uninstall_preview.handler({ id: 'demo' })).code, 'NOT_INSTALLED')
})

test('sources 工具回注册表、realtime 标记与安装状态来源；只有 capyclaw-url 一个后端', async () => {
  const { store, profile } = newStore()
  const snap = parse(await toolsOf(store).appstore_sources.handler({}))
  assert.deepEqual(snap.sources.map((s) => s.id), ['local'])
  assert.equal(snap.sources[0].realtime, false)
  assert.deepEqual(snap.backends.map((b) => b.id), ['capyclaw-url'])
  assert.deepEqual(snap.installStateSource, { dir: profile.profileDir, readable: true, reason: null })
})

test('路由表：store 领域、入口工具、技能名', () => {
  assert.equal(ROUTING.skill, 'app-store-guide')
  assert.ok(ROUTING.entryTools.includes('appstore_catalog'))
  assert.ok(ROUTING.entryTools.includes('appstore_install'))
  assert.ok(Array.isArray(ROUTING.triggers) && ROUTING.triggers.length > 0)
  assert.ok(typeof ROUTING.order === 'number')
})

test('sources 工具：http 源附 meta（url/fetchedAt/stale/error）；描述文案不再写「不联网」', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-tools-http-'))
  const p = makeProfile()
  const sources = createRegistry()
  sources.register(createHttpSource({ url: 'https://x/catalog.json', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ apps: [{ id: 'n', name: 'N', intro: 'i' }] }) }), log: { warn() {} } }))
  sources.register(createLocalSource())
  const backends = createRegistry(); backends.register(createUrlBackend({ profileDir: p.profileDir, log: quiet }))
  const store = createStore({ sources, backends, statePath: path.join(dir, 's.json'), profileDir: p.profileDir, fetchImpl: FETCH, log: { warn() {} } })
  const byName = toolsOf(store)
  await byName.appstore_catalog.handler({})
  const snap = parse(await byName.appstore_sources.handler({}))
  assert.equal(snap.sources[0].id, 'capyclaw-online')
  assert.equal(snap.sources[0].meta.url, 'https://x/catalog.json')
  assert.equal(snap.sources[0].meta.stale, false)
  assert.equal(snap.sources[0].meta.error, null)
  assert.equal(snap.sources[0].meta.count, 1)
  assert.deepEqual(snap.online, [{ id: 'capyclaw-online', url: 'https://x/catalog.json', fetchedAt: snap.sources[0].meta.fetchedAt, stale: false, error: null, count: 1 }])
  assert.ok(!snap.sources[1].meta?.url, '本地源的 meta 不是在线状态（无 url）')
  assert.deepEqual(snap.online.map((s) => s.id), ['capyclaw-online'], 'online 只汇总 http 源')
  assert.ok(!byName.appstore_catalog.description.includes('不联网'))
  assert.match(byName.appstore_catalog.description, /在线源/)
  p.clean()
})

test('text()：对象 JSON 化、字符串原样', () => {
  assert.equal(parse(text({ a: 1 })).a, 1)
  assert.equal(text('hi').content[0].text, 'hi')
  assert.equal(text('hi').isError, false)
})

test('appstore_order：scope=wall 写 wallOrder 不动 installed；缺省 installed；enum 真被执行', async () => {
  const { store } = newStore([urlApp('ppt')])
  await store.install('ppt')
  const orderTool = toolsOf(store).appstore_order
  assert.deepEqual(orderTool.inputSchema.properties.scope.enum, ['installed', 'wall'])
  assert.equal(validateToolArguments(orderTool, { order: [], scope: 'wall' }).ok, true)
  assert.equal(validateToolArguments(orderTool, { order: [], scope: 'bogus' }).ok, false)

  const wall = parse(await orderTool.handler({ order: ['ppt-workbench', 'canvas-workbench'], scope: 'wall' }))
  assert.equal(wall.ok, true)
  assert.equal(wall.scope, 'wall')
  assert.deepEqual(wall.wallOrder, ['ppt-workbench', 'canvas-workbench'])
  let snap = await store.snapshot()
  assert.deepEqual(snap.wallOrder, ['ppt-workbench', 'canvas-workbench'])
  assert.deepEqual(snap.order, ['ppt'])

  const inst = parse(await orderTool.handler({ order: ['ppt'] }))
  assert.equal(inst.scope, 'installed')
  assert.deepEqual(inst.order, ['ppt'])
  snap = await store.snapshot()
  assert.deepEqual(snap.wallOrder, ['ppt-workbench', 'canvas-workbench'])
})

test('数据空间工具：uninstall purgeData 透传/默认 false；purge_data 只删声明目录不卸载', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-tools-data-'))
  const home = path.join(root, 'home')
  mkdirSync(home, { recursive: true })
  const { store, profile } = newStore([urlApp('ppt')], {
    readDataDirs: async () => [{ scope: 'home', path: 't-data' }],
    dataRoots: { home, profile: home },
  })
  const byName = toolsOf(store)
  const uninstall = byName.appstore_uninstall
  const purge = byName.appstore_purge_data
  assert.equal(uninstall.inputSchema.properties.purgeData.type, 'boolean')
  assert.equal(validateToolArguments(uninstall, { id: 'ppt', purgeData: true }).ok, true)
  assert.equal(validateToolArguments(uninstall, { id: 'ppt', purgeData: 'yes' }).ok, false)
  assert.equal(validateToolArguments(purge, { id: 'ppt' }).ok, true)
  assert.equal(validateToolArguments(purge, {}).ok, false)
  assert.match(uninstall.description, /不可恢复/)
  assert.match(uninstall.description, /用户确认/)
  assert.match(purge.description, /不可恢复/)
  assert.match(purge.description, /用户确认/)

  await store.install('ppt')
  mkdirSync(path.join(home, 't-data'), { recursive: true })
  writeFileSync(path.join(home, 't-data', 'f.bin'), 'x'.repeat(80), 'utf8')
  const kept = parse(await uninstall.handler({ id: 'ppt' }))
  assert.equal(kept.ok, true)
  assert.deepEqual(kept.purged, [])
  assert.ok(existsSync(path.join(home, 't-data', 'f.bin')), '默认 false 数据保留')

  await store.install('ppt')
  const purged = parse(await purge.handler({ id: 'ppt' }))
  assert.equal(purged.ok, true)
  assert.equal(purged.totalBytes, 80)
  assert.ok(!existsSync(path.join(home, 't-data')))
  assert.ok((await store.snapshot()).installed.ppt, '清除数据不卸载')
  assert.equal((await store.getApp('ppt')).installed, true)
  assert.ok(profile.hasPkg('@capyclaw/ppt'))

  /* purge_data 不卸载：直接再播种数据，随卸载清除 */
  mkdirSync(path.join(home, 't-data'), { recursive: true })
  writeFileSync(path.join(home, 't-data', 'f.bin'), 'y'.repeat(10), 'utf8')
  const gone = parse(await uninstall.handler({ id: 'ppt', purgeData: true }))
  assert.equal(gone.ok, true)
  assert.equal(gone.totalBytes, 10)
  assert.ok(!existsSync(path.join(home, 't-data')))
  assert.ok(!(await store.snapshot()).installed.ppt)
  assert.ok(!profile.hasPkg('@capyclaw/ppt'))
})

test('工具面与 profile 单一真源：已启用/停用/损坏都算已装 → 预览 ALREADY_INSTALLED；state.json 残留记录不让未装变已装，清理记录不让已装变未装', async () => {
  const { store, profile, cli } = newStore([urlApp('ppt'), urlApp('keynote'), urlApp('demo2'), urlApp('paper')])
  const byName = toolsOf(store)
  /* ppt：profile 里已启用但没有任何 state.json 记录（直接 link / dsh plugin add 装进 profile 的情形） */
  profile.putPkg('@capyclaw/ppt'); profile.addBundle('@capyclaw/ppt')
  /* keynote：包在 profile、未启用（disabled）；paper：启用列表里有但包丢了（broken）；demo2：profile 里没有，只在 state.json 残留「已安装」记录 */
  profile.putPkg('@capyclaw/keynote')
  profile.addBundle('@capyclaw/paper')

  /* 已装（installed）仍按 profile 判定；installable：enabled → false（ALREADY_INSTALLED）；disabled / broken → true（可重新启用/重装）。 */
  const expect = { ppt: ['enabled', true, false], keynote: ['disabled', true, true], paper: ['broken', true, true], demo2: ['not-installed', false, true] }
  const check = async (tools, label) => {
    const s = await store.snapshot()
    const cat = parse(await tools.appstore_catalog.handler({})).apps
    const ins = parse(await tools.appstore_catalog.handler({ installedOnly: true })).apps
    assert.deepEqual(ins.map((a) => a.id).sort(), ['keynote', 'paper', 'ppt'], `${label}: installedOnly = profile 已装`)
    assert.deepEqual(s.order.slice().sort(), ['keynote', 'paper', 'ppt'], `${label}: snapshot.order 只含 profile 已装`)
    for (const [id, [state, installed, installable]] of Object.entries(expect)) {
      const c = cat.find((a) => a.id === id)
      const det = parse(await tools.appstore_detail.handler({ id }))
      const pv = parse(await tools.appstore_install_preview.handler({ id }))
      assert.equal(c.installState, state, `${label}: catalog ${id}`)
      assert.equal(c.installed, installed, `${label}: catalog.installed ${id}`)
      assert.equal(det.installState, state, `${label}: detail ${id}`)
      assert.equal(det.installed, installed, `${label}: detail.installed ${id}`)
      assert.equal(pv.installable, installable, `${label}: preview installable ${id}`)
      assert.equal(pv.app.installed, installed, `${label}: preview.app.installed ${id}`)
      assert.equal(pv.code, installable ? null : 'ALREADY_INSTALLED', `${label}: preview code ${id}`)
      assert.equal(pv.app.installState, state, `${label}: preview.app.installState ${id}`)
      assert.equal(!!s.installed[id], installed, `${label}: /api/state 投影 installed ${id}`)
    }
  }
  await check(byName, '无商店记录')

  /* state.json 残留：demo2 有一条非 simulated 的「已安装」记录（不会被启动清理）；order 里也列着 demo2 */
  const stateFile = (await store.snapshot()).statePath
  const disk = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { installed: {}, order: [], wallOrder: [], wallHidden: [] }
  disk.installed = { demo2: { appId: 'demo2', backend: 'capyclaw-url', package: '@capyclaw/demo2', installedAt: new Date().toISOString() } }
  disk.order = ['demo2', 'ppt']
  writeFileSync(stateFile, JSON.stringify(disk), 'utf8')
  await check(byName, 'state.json 有 demo2 残留记录且无 ppt 记录')
  const snapStale = await store.snapshot()
  assert.deepEqual(Object.keys(snapStale.installed).sort(), ['keynote', 'paper', 'ppt'], '快照投影与工具同一结论')
  assert.deepEqual(snapStale.order, ['ppt', 'keynote', 'paper'], 'order 投影：列出已装（ppt 沿用旧顺序，其余按目录顺序追加），绝无 demo2')

  /* 另一个 store（同一 profile、另一个 state 文件）启动时清掉 simulated/local-demo 记录并写回：已装事实不受影响 */
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-tools-stale-'))
  const sources = createRegistry(); sources.register(fakeSource([urlApp('ppt'), urlApp('keynote'), urlApp('paper'), urlApp('demo2')]))
  const backends = createRegistry(); backends.register(createUrlBackend({ profileDir: profile.profileDir, spawn: cli.spawn, dshBin: 'dsh', log: quiet }))
  const staleState = path.join(dir, 's.json')
  writeFileSync(staleState, JSON.stringify({ installed: { demo2: { appId: 'demo2', backend: 'capyclaw-url', package: '@capyclaw/demo2' }, ppt: { appId: 'ppt', backend: 'local-demo', simulated: true } }, order: ['ppt', 'demo2', 'paper', 'keynote'], wallOrder: [], wallHidden: [] }), 'utf8')
  /* 先让 store2 读同目录的正式 state.json（含 demo2 手写残留、无 ppt 记录）→ 各面与 profile 一致 */
  const reopened = createStore({ sources, backends, statePath: stateFile, profileDir: profile.profileDir, fetchImpl: FETCH, log: quiet })
  const byReopen = toolsOf(reopened)
  await check(byReopen, '新 store 读出 state.json 残留记录')
  assert.equal(parse(await byReopen.appstore_detail.handler({ id: 'demo2' })).installRecord.package, '@capyclaw/demo2', '残留记录只在 installRecord 历史里')
  assert.equal(parse(await byReopen.appstore_detail.handler({ id: 'ppt' })).installRecord, null, '无记录也按 profile 判已装')
  assert.deepEqual(Object.keys((await reopened.snapshot()).installRecords), ['demo2'])
  /* 另一个 state 文件（含模拟记录）启动清理并写回 */
  const store2 = createStore({ sources, backends, statePath: staleState, profileDir: profile.profileDir, fetchImpl: FETCH, log: quiet })
  const byName2 = toolsOf(store2)
  const snap2 = await store2.snapshot()
  assert.deepEqual(Object.keys(snap2.installed).sort(), ['keynote', 'paper', 'ppt'], 'demo2 的 state.json 记录不让它显示已安装')
  assert.deepEqual(snap2.order.slice().sort(), ['keynote', 'paper', 'ppt'], 'order 投影只留 profile 已装')
  assert.deepEqual(Object.keys(snap2.installRecords), ['demo2'], '历史记录：模拟安装记录已清，非模拟记录保留（只作历史）')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(staleState, 'utf8')).installed), ['demo2'], '清理写回 state.json')
  await check(byName2, 'state.json 含 simulated 记录、无 ppt 记录')
  /* install 工具：profile 未装 → 真装成功；profile 已装 → ALREADY_INSTALLED */
  const ok = await byName2.appstore_install.handler({ id: 'demo2' })
  assert.equal(ok.isError, false, 'demo2 在 profile 里没装 → 真安装成功')
  assert.ok(profile.hasPkg('@capyclaw/demo2'))
  assert.equal(parse(await byName2.appstore_detail.handler({ id: 'demo2' })).installState, 'enabled')
  assert.equal(parse(await byName2.appstore_install_preview.handler({ id: 'demo2' })).code, 'ALREADY_INSTALLED')
  const dup = await byName2.appstore_install.handler({ id: 'ppt' })
  assert.equal(parse(dup).code, 'ALREADY_INSTALLED', 'profile 已装 → 工具 install 拒绝重复安装')
})

test('工具面 + pluginManager：install/uninstall 返回热生效回执（needsRestart/hotEffectConfirmed/restartReason）；描述写明优先 pluginManager、缺席回退 CLI', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-tools-hot-'))
  const p = makeProfile()
  const manager = makePluginManager(p)
  const sources = createRegistry(); sources.register(fakeSource([urlApp('ppt')]))
  const backends = createRegistry(); backends.register(createUrlBackend({ profileDir: p.profileDir, pluginManager: manager, log: quiet }))
  const store = createStore({ sources, backends, statePath: path.join(dir, 's.json'), profileDir: p.profileDir, fetchImpl: FETCH, log: quiet })
  const byName = toolsOf(store)
  for (const name of ['appstore_install', 'appstore_uninstall']) {
    const description = byName[name].description
    assert.match(description, /pluginManager/)
    assert.match(description, /回退/)
    assert.match(description, /needsRestart/)
    assert.match(description, /hotEffectConfirmed/)
    assert.match(description, /restartReason/)
    assert.match(description, /PLUGIN_MANAGER_FAILED/)
  }
  assert.match(byName.appstore_install.description, /优先调用宿主注入的 pluginManager\.installBundle/)
  assert.match(byName.appstore_uninstall.description, /优先调用宿主注入的 pluginManager\.removeBundle/)
  assert.match(byName.appstore_uninstall_preview.description, /hotApply/)

  const pv = parse(await byName.appstore_install_preview.handler({ id: 'ppt' }))
  assert.equal(pv.ok, true); assert.equal(pv.hotApply, true); assert.equal(pv.installable, true)
  assert.equal(manager.calls.installBundle.length, 0, '预览不调用 pluginManager')

  const installed = parse(await byName.appstore_install.handler({ id: 'ppt' }))
  assert.equal(installed.ok, true)
  assert.equal(installed.needsRestart, false)
  assert.equal(installed.hotEffectConfirmed, true)
  assert.equal(installed.restartReason, null)
  assert.match(installed.note, /已热生效/)
  assert.ok(!/重启 DSH 后/.test(installed.note), '热生效回执不再提示重启')
  assert.equal(installed.record.application, 'applied')
  assert.equal(installed.record.needsRestart, false)
  assert.equal(installed.record.hotEffectConfirmed, true)
  assert.equal(installed.record.command, `plugin-manager install ${TGZ('ppt', '1.0.0')}`)
  assert.equal(manager.calls.installBundle.length, 1)
  assert.deepEqual(manager.calls.installBundle[0].options, { enabled: true, expected: { name: '@capyclaw/ppt', version: '1.0.0' } })
  assert.equal(installed.app.installState, 'enabled')

  const up = parse(await byName.appstore_uninstall_preview.handler({ id: 'ppt' }))
  assert.equal(up.ok, true); assert.equal(up.hotApply, true)
  assert.equal(up.needsRestart, undefined)
  assert.match(up.needsRestartNote, /支持 HMR 热重载时立即生效；否则重启 DSH 后生效/)

  const removed = parse(await byName.appstore_uninstall.handler({ id: 'ppt' }))
  assert.equal(removed.ok, true)
  assert.equal(removed.needsRestart, false)
  assert.equal(removed.hotEffectConfirmed, true)
  assert.equal(removed.restartReason, null)
  assert.equal(removed.application, 'applied')
  assert.equal(removed.command, 'plugin-manager remove @capyclaw/ppt')
  assert.deepEqual(manager.calls.removeBundle, ['@capyclaw/ppt'])
  assert.equal(profileHas(p, '@capyclaw/ppt'), false)
  p.clean()
})

const profileHas = (p, name) => existsSync(path.join(p.profileDir, 'node_modules', ...name.split('/'), 'package.json'))

test('工具面：pluginManager 失败 → isError，code/application/managerError 透出给 AI（不伪造成功）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-tools-hot-fail-'))
  const p = makeProfile()
  const manager = makePluginManager(p, { install: async () => ({ application: 'failed', error: { code: 'bundle-rejected', message: 'DSH 拒绝启用该 bundle' } }) })
  const sources = createRegistry(); sources.register(fakeSource([urlApp('ppt')]))
  const backends = createRegistry(); backends.register(createUrlBackend({ profileDir: p.profileDir, pluginManager: manager, log: quiet }))
  const store = createStore({ sources, backends, statePath: path.join(dir, 's.json'), profileDir: p.profileDir, fetchImpl: FETCH, log: quiet })
  const byName = toolsOf(store)
  const res = await byName.appstore_install.handler({ id: 'ppt' })
  assert.equal(res.isError, true)
  const body = parse(res)
  assert.equal(body.ok, false)
  assert.equal(body.code, 'PLUGIN_MANAGER_FAILED')
  assert.match(body.error, /DSH 拒绝启用该 bundle/)
  assert.equal(body.application, 'failed')
  assert.equal(body.managerError.code, 'bundle-rejected')
  assert.equal(body.kind, 'plugin-manager')
  assert.equal(profileHas(p, '@capyclaw/ppt'), false, '失败不写 profile')
  assert.equal((await store.snapshot()).installRecords.ppt, undefined, '失败不落安装记录')
  p.clean()
})
