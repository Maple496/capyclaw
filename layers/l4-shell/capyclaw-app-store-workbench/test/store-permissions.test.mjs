/** 商店核心的目录规范报告与安装预览权限：catalogReport 只报告不拦截；permissions 两级来源（目录 → 清单）合并、都没声明时 permissionsDeclared:false。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.mjs'
import { createRegistry } from '../lib/sources.mjs'
import { urlApp, fakeSource, TGZ } from './helpers.mjs'

function newStore(apps, { readPermissions } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'app-store-perm-store-'))
  const sources = createRegistry(); sources.register(fakeSource(apps))
  const backends = createRegistry()
  backends.register({ id: 'capyclaw-url', title: 'url', kind: 'url', canInstall: () => true, preview: (app) => ({ app, package: app.package }), install: async () => ({}), uninstall: async () => ({}) })
  const store = createStore({ sources, backends, statePath: path.join(dir, 'state.json'), profileDir: dir, log: { warn() {}, info() {} }, readPermissions })
  return store
}

test('catalogReport：合并后逐条校验，只列有问题的条目；不拦截 listApps', async () => {
  const store = newStore([
    urlApp('good', { engines: { dsh: '^0.3' }, permissions: ['tools'], capabilities: [{ id: 'good.x', title: 'X' }], install: { backend: 'capyclaw-url', package: '@capyclaw/good', version: '1.0.0', tarball: TGZ('good', '1.0.0'), bytes: 1000, integrity: 'sha512-abc=' } }),
    urlApp('thin'),
    { id: 'Broken', name: 'x' },
  ])
  const apps = await store.listApps()
  assert.equal(apps.length, 3, '不合规条目照常展示')
  const report = await store.catalogReport()
  assert.equal(report.entries, 3)
  assert.deepEqual(report.issues.map((i) => i.id), ['thin', 'Broken'])
  assert.ok(report.issues.find((i) => i.id === 'thin').warnings.includes('缺建议字段 permissions'))
  assert.ok(report.issues.find((i) => i.id === 'Broken').errors.some((e) => e.includes('缺必填字段')))
  assert.ok(report.errorCount >= 1 && report.warningCount >= 3)
})

test('installPreview.permissions：目录 permissions + 清单推导合并去重，按风险排序；来源注记', async () => {
  const seen = []
  const store = newStore(
    [urlApp('demo', { permissions: ['network', 'tools'] })],
    { readPermissions: async (id, { packageName }) => { seen.push([id, packageName]); return [{ id: 'subprocess', title: '启动子进程（执行系统命令）', risk: 'high', via: 'demo-workbench' }, { id: 'tools', title: '注册 AI 工具', risk: 'low', via: 'demo-workbench' }] } },
  )
  const p = await store.installPreview('demo')
  assert.equal(p.permissionsDeclared, true)
  assert.deepEqual(p.permissions.map((x) => `${x.id}:${x.source}`), ['subprocess:manifest', 'network:catalog', 'tools:catalog'], '目录的 tools 先到先得，不被清单覆盖')
  assert.match(p.permissionsNote, /目录 permissions 与套件清单/)
  assert.deepEqual(seen, [['demo', '@capyclaw/demo']], '把包名交给清单读取器（已装包优先）')
})

test('installPreview.permissions：只有清单 / 都没有 → 来源注记与 permissionsDeclared 如实', async () => {
  const onlyManifest = newStore([urlApp('demo')], { readPermissions: async () => [{ id: 'subprocess', title: '启动子进程（执行系统命令）', risk: 'high', via: 'w' }] })
  const a = await onlyManifest.installPreview('demo')
  assert.equal(a.permissionsDeclared, true)
  assert.equal(a.permissions[0].source, 'manifest')
  assert.match(a.permissionsNote, /目录未声明 permissions/)

  const none = newStore([urlApp('demo')])
  const b = await none.installPreview('demo')
  assert.equal(b.permissionsDeclared, false)
  assert.deepEqual(b.permissions, [])
  assert.match(b.permissionsNote, /都没有声明权限/)
  assert.equal(b.installable, true, '未声明权限不改变可安装性（只报告不拦截）')
})

test('readPermissions 抛错：预览不失败，退化为未声明', async () => {
  const store = newStore([urlApp('demo')], { readPermissions: async () => { throw new Error('boom') } })
  const p = await store.installPreview('demo')
  assert.equal(p.permissionsDeclared, false)
  assert.equal(p.installable, true)
})
