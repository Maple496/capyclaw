/** 工具面契约：七个 appstore_* 工具、kind 划分、简介判断描述、错误码回传；路由表形状。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStoreCapabilities, text } from '../lib/tools.mjs'
import { createStore } from '../lib/store.mjs'
import { createRegistry, createLocalDemoSource, createLocalDemoBackend } from '../lib/sources.mjs'
import { ROUTING } from '../lib/routing.mjs'
import { validateToolArguments } from '@capyclaw/plugin-kit/tools/validate'

const stubToolHost = { defineTool: (d) => d, defineCapability: (d) => d }
function newStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-tools-'))
  const sources = createRegistry(); sources.register(createLocalDemoSource())
  const backends = createRegistry(); backends.register(createLocalDemoBackend({ stageDelayMs: 1 }))
  return createStore({ sources, backends, statePath: path.join(dir, 's.json'), log: { warn() {} } })
}
const parse = (result) => JSON.parse(result.content[0].text)

test('能力面：两个 capability、七个工具、read/write 划分', () => {
  const caps = createStoreCapabilities({ toolHost: stubToolHost, store: newStore() })
  assert.deepEqual(caps.map((c) => c.id), ['appstore.catalog', 'appstore.manage'])
  const tools = caps.flatMap((c) => c.tools)
  assert.deepEqual(tools.map((t) => t.name).sort(), ['appstore_catalog', 'appstore_detail', 'appstore_install', 'appstore_order', 'appstore_purge_data', 'appstore_sources', 'appstore_uninstall'])
  for (const t of tools) assert.equal(t.domain ?? 'app-store', 'app-store')
  assert.deepEqual(tools.filter((t) => t.kind === 'write').map((t) => t.name).sort(), ['appstore_install', 'appstore_order', 'appstore_purge_data', 'appstore_uninstall'])
  assert.match(tools.find((t) => t.name === 'appstore_catalog').description, /简介|intro/)
})

test('catalog→detail→install→order→uninstall 全链路（AI 安装通道）', async () => {
  const store = newStore()
  const caps = createStoreCapabilities({ toolHost: stubToolHost, store })
  const byName = Object.fromEntries(caps.flatMap((c) => c.tools).map((t) => [t.name, t]))
  const list = parse(await byName.appstore_catalog.handler({ query: '翻译' }))
  assert.ok(list.apps.length >= 1)
  const id = list.apps[0].id
  const detail = parse(await byName.appstore_detail.handler({ id }))
  assert.ok(detail.intro)
  assert.equal(detail.installed, false)
  const installed = parse(await byName.appstore_install.handler({ id }))
  assert.equal(installed.ok, true)
  assert.equal(installed.app.installed, true)
  const dup = await byName.appstore_install.handler({ id })
  assert.equal(dup.isError, true)
  assert.equal(parse(dup).code, 'ALREADY_INSTALLED')
  const ordered = parse(await byName.appstore_order.handler({ order: [id] }))
  assert.deepEqual(ordered.order, [id])
  const removed = parse(await byName.appstore_uninstall.handler({ id }))
  assert.equal(removed.ok, true)
  const missing = await byName.appstore_detail.handler({ id: 'zzz' })
  assert.equal(missing.isError, true)
  assert.equal(parse(missing).code, 'NOT_FOUND')
})

test('sources 工具回注册表与 realtime 标记', async () => {
  const caps = createStoreCapabilities({ toolHost: stubToolHost, store: newStore() })
  const sourcesTool = caps.flatMap((c) => c.tools).find((t) => t.name === 'appstore_sources')
  const snap = parse(await sourcesTool.handler({}))
  assert.equal(snap.sources[0].id, 'local-demo')
  assert.equal(snap.sources[0].realtime, false)
  assert.equal(snap.backends[0].id, 'local-demo')
})

test('路由表：store 领域、入口工具、技能名', () => {
  assert.equal(ROUTING.skill, 'app-store-guide')
  assert.ok(ROUTING.entryTools.includes('appstore_catalog'))
  assert.ok(ROUTING.entryTools.includes('appstore_install'))
  assert.ok(Array.isArray(ROUTING.triggers) && ROUTING.triggers.length > 0)
  assert.ok(typeof ROUTING.order === 'number')
})

test('text()：对象 JSON 化、字符串原样', () => {
  assert.equal(parse(text({ a: 1 })).a, 1)
  assert.equal(text('hi').content[0].text, 'hi')
  assert.equal(text('hi').isError, false)
})

test('appstore_order：scope=wall 写 wallOrder 不动 installed；缺省 installed；enum 真被执行', async () => {
  const store = newStore()
  await store.install('translate')
  const caps = createStoreCapabilities({ toolHost: stubToolHost, store })
  const orderTool = caps.flatMap((c) => c.tools).find((t) => t.name === 'appstore_order')
  assert.deepEqual(orderTool.inputSchema.properties.scope.enum, ['installed', 'wall'])
  assert.equal(validateToolArguments(orderTool, { order: [], scope: 'wall' }).ok, true)
  assert.equal(validateToolArguments(orderTool, { order: [], scope: 'bogus' }).ok, false)

  const wall = parse(await orderTool.handler({ order: ['ppt-workbench', 'canvas-workbench'], scope: 'wall' }))
  assert.equal(wall.ok, true)
  assert.equal(wall.scope, 'wall')
  assert.deepEqual(wall.wallOrder, ['ppt-workbench', 'canvas-workbench'])
  let snap = await store.snapshot()
  assert.deepEqual(snap.wallOrder, ['ppt-workbench', 'canvas-workbench'])
  assert.deepEqual(snap.order, ['translate'])

  const inst = parse(await orderTool.handler({ order: ['translate'] }))
  assert.equal(inst.scope, 'installed')
  assert.deepEqual(inst.order, ['translate'])
  snap = await store.snapshot()
  assert.deepEqual(snap.wallOrder, ['ppt-workbench', 'canvas-workbench'])
})

test('数据空间工具：uninstall purgeData 透传/默认 false；purge_data 只删声明目录不卸载', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'app-store-tools-data-'))
  const home = path.join(root, 'home')
  mkdirSync(home, { recursive: true })
  const sources = createRegistry(); sources.register(createLocalDemoSource())
  const backends = createRegistry(); backends.register(createLocalDemoBackend({ stageDelayMs: 1 }))
  const store = createStore({
    sources, backends, statePath: path.join(root, 's.json'), log: { warn() {} },
    readDataDirs: async () => [{ scope: 'home', path: 't-data' }],
    dataRoots: { home, profile: home },
  })
  const caps = createStoreCapabilities({ toolHost: stubToolHost, store })
  const byName = Object.fromEntries(caps.flatMap((c) => c.tools).map((t) => [t.name, t]))
  const uninstall = byName.appstore_uninstall
  const purge = byName.appstore_purge_data
  assert.equal(uninstall.inputSchema.properties.purgeData.type, 'boolean')
  assert.equal(validateToolArguments(uninstall, { id: 'translate', purgeData: true }).ok, true)
  assert.equal(validateToolArguments(uninstall, { id: 'translate', purgeData: 'yes' }).ok, false)
  assert.equal(validateToolArguments(purge, { id: 'translate' }).ok, true)
  assert.equal(validateToolArguments(purge, {}).ok, false)
  assert.match(uninstall.description, /不可恢复/)
  assert.match(uninstall.description, /用户确认/)
  assert.match(purge.description, /不可恢复/)
  assert.match(purge.description, /用户确认/)

  await store.install('translate')
  mkdirSync(path.join(home, 't-data'), { recursive: true })
  writeFileSync(path.join(home, 't-data', 'f.bin'), 'x'.repeat(80), 'utf8')
  const kept = parse(await uninstall.handler({ id: 'translate' }))
  assert.equal(kept.ok, true)
  assert.deepEqual(kept.purged, [])
  assert.ok(existsSync(path.join(home, 't-data', 'f.bin')), '默认 false 数据保留')

  await store.install('translate')
  const purged = parse(await purge.handler({ id: 'translate' }))
  assert.equal(purged.ok, true)
  assert.equal(purged.totalBytes, 80)
  assert.ok(!existsSync(path.join(home, 't-data')))
  assert.ok((await store.snapshot()).installed.translate, '清除数据不卸载')

  /* purge_data 不卸载：直接再播种数据，随卸载清除 */
  mkdirSync(path.join(home, 't-data'), { recursive: true })
  writeFileSync(path.join(home, 't-data', 'f.bin'), 'y'.repeat(10), 'utf8')
  const gone = parse(await uninstall.handler({ id: 'translate', purgeData: true }))
  assert.equal(gone.ok, true)
  assert.equal(gone.totalBytes, 10)
  assert.ok(!existsSync(path.join(home, 't-data')))
  assert.ok(!(await store.snapshot()).installed.translate)
})
