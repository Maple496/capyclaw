/** 信息源/后端接缝：本地 demo 源读 catalog、refresh 重读；模拟后端阶段进度；注册表约束。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRegistry, createLocalDemoSource, createLocalDemoBackend } from '../lib/sources.mjs'

test('注册表：重复 id 拒绝、缺 id 拒绝、get/list/has', () => {
  const reg = createRegistry()
  reg.register({ id: 'x' })
  assert.throws(() => reg.register({ id: 'x' }), /重复注册/)
  assert.throws(() => reg.register({}), /必须有 id/)
  assert.equal(reg.has('x'), true)
  assert.equal(reg.get('nope'), null)
  assert.equal(reg.list().length, 1)
})

test('本地 demo 源：内置 catalog 形状完整（intro 供 AI 判断）', async () => {
  const src = createLocalDemoSource()
  const apps = await src.listApps()
  assert.ok(apps.length >= 8)
  for (const app of apps) {
    assert.ok(app.id && app.name && app.intro, `${app.id} 缺简介`)
    assert.ok(Array.isArray(app.tags) && Array.isArray(app.capabilities) && Array.isArray(app.tools))
    assert.equal(app.sourceId, 'local-demo')
  }
  const one = await src.getApp(apps[0].id)
  assert.equal(one.id, apps[0].id)
  assert.equal(await src.getApp('zzz'), null)
  assert.equal(src.realtime, false)
})

test('本地 demo 源：refresh 重读文件＝改文件即更新目录（实时更新接缝）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-src-'))
  const file = path.join(dir, 'catalog.json')
  writeFileSync(file, JSON.stringify({ source: { id: 't' }, apps: [{ id: 'one', name: 'One', intro: 'i' }] }))
  const src = createLocalDemoSource({ catalogPath: file })
  assert.equal((await src.listApps()).length, 1)
  writeFileSync(file, JSON.stringify({ source: { id: 't' }, apps: [{ id: 'one', name: 'One', intro: 'i' }, { id: 'two', name: 'Two', intro: 'i' }] }))
  assert.equal((await src.listApps()).length, 1, '未 refresh 前用缓存')
  await src.refresh()
  assert.equal((await src.listApps()).length, 2)
})

test('模拟后端：五阶段+完成进度、记录形状、canInstall 只认 local-demo', async () => {
  const backend = createLocalDemoBackend({ stageDelayMs: 1 })
  const stages = []
  const record = await backend.install({ id: 'a', version: '1.0.0', install: { backend: 'local-demo' } }, { report: (s, p) => stages.push([s, p]) })
  assert.equal(stages.length, 6)
  assert.equal(stages.at(-1)[1], 100)
  assert.equal(record.simulated, true)
  assert.equal(record.backend, 'local-demo')
  assert.equal(backend.canInstall({ install: { backend: 'npm' } }), false)
  assert.equal(backend.canInstall({}), true)
  await backend.uninstall({}, record)
})