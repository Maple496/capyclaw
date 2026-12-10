import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildRuntimeManifest, normalizeDataDirPath, validateRuntimeManifest } from '@capyclaw/foundation/app-manifest'
import { findInstalledApp, planUninstall, purgePlannedDataDirs, readInstalledApps } from '../lib/app-manifest.mjs'
import { dispatchWizard } from '../index.js'

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-apps-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
  return dir
}

function installedManifest(over = {}) {
  return {
    schemaVersion: 1,
    id: 'demo',
    kind: 'direct',
    title: '演示工作台',
    surface: '@capyclaw/demo-workbench',
    version: '0.1.0',
    runtime: { suite: '@capyclaw/demo-suite', mountPath: '/capyclaw/demo' },
    ...over,
  }
}

function installApp(profileDir, bundle, manifest) {
  const dir = path.join(profileDir, 'node_modules', bundle)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'capyclaw.app.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return dir
}

// ---------- 契约：随包清单 ----------
test('runtime manifest accepts a shipped manifest and rejects drifted fields', () => {
  const ok = validateRuntimeManifest(installedManifest())
  assert.deepEqual(ok.errors, [])
  assert.equal(ok.manifest.id, 'demo')

  const checks = [
    [{ schemaVersion: 2 }, 'schemaVersion'],
    [{ extra: true }, '未知字段'],
    [{ runtime: { suite: '@capyclaw/demo-suite', mountPath: 'no-slash' } }, 'mountPath'],
    [{ runtime: { suite: 'demo suite' } }, 'runtime.suite'],
    [{ lifecycle: { dataDirs: [{ scope: 'home', path: '../escape' }] } }, '..'],
    [{ lifecycle: { dataDirs: [{ scope: 'home', path: 'C:/abs' }] } }, '相对路径'],
    [{ lifecycle: { dataDirs: [{ scope: 'cwd', path: 'x' }] } }, 'scope'],
    [{ supersedes: ['not a package'] }, 'supersedes'],
  ]
  for (const [patch, hint] of checks) {
    const result = validateRuntimeManifest(installedManifest(patch))
    assert.ok(result.errors.length > 0, `should reject ${JSON.stringify(patch)}`)
    assert.ok(result.errors.some((error) => error.includes(hint)), `error should mention ${hint}: ${result.errors.join(' | ')}`)
  }
})

test('declared data dirs are relative, normalized, and cannot escape their root', () => {
  assert.deepEqual(normalizeDataDirPath('ppt-sessions'), { ok: true, path: 'ppt-sessions' })
  assert.deepEqual(normalizeDataDirPath('plugin-data\\unkernel'), { ok: true, path: 'plugin-data/unkernel' })
  for (const bad of ['/abs', 'C:\\abs', '..', '../x', 'a/../../b', '', '  ']) {
    assert.equal(normalizeDataDirPath(bad).ok, false, bad)
  }
})

test('shipped manifest is derived from the declaration plus suite facts', () => {
  const declaration = {
    title: 'PPT 演示套件',
    surface: '@capyclaw/ppt-workbench',
    categories: ['办公'],
    lifecycle: { dataDirs: [{ scope: 'home', path: 'ppt-sessions' }] },
    supersedes: ['@capyclaw/ppt-skill-api', '@capyclaw/ppt-skill-proposal'],
  }
  const { manifest, errors } = buildRuntimeManifest({
    declaration,
    id: 'ppt',
    kind: 'bridge',
    version: '1.2.3',
    suiteName: '@capyclaw/ppt-suite',
    mountPath: '/capyclaw/ppt',
    hasTools: true,
    description: '套件清单里的描述',
  })
  assert.deepEqual(errors, [])
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.id, 'ppt')
  assert.equal(manifest.version, '1.2.3')
  assert.equal(manifest.runtime.suite, '@capyclaw/ppt-suite')
  assert.equal(manifest.runtime.mountPath, '/capyclaw/ppt')
  assert.equal(manifest.description, '套件清单里的描述')
  assert.deepEqual(manifest.lifecycle.dataDirs, [{ scope: 'home', path: 'ppt-sessions' }])
  assert.deepEqual(manifest.supersedes, ['@capyclaw/ppt-skill-api', '@capyclaw/ppt-skill-proposal'])
  assert.equal(manifest.hasTools, undefined, 'hasTools 只在 false 时写入')

  const noTools = buildRuntimeManifest({ declaration, id: 'wall', kind: 'bridge', version: '0.1.0', suiteName: '@capyclaw/wall-suite', hasTools: false })
  assert.equal(noTools.manifest.hasTools, false)

  const bad = buildRuntimeManifest({ declaration: {}, id: 'x', kind: 'direct', version: '^1.0.0', suiteName: '@capyclaw/x-suite' })
  assert.ok(bad.errors.some((error) => error.includes('版本')))
})

// ---------- 运行时视图 ----------
test('readInstalledApps reads shipped manifests, reports issues, and skips non-app bundles', (t) => {
  const profileDir = workspace(t)
  installApp(profileDir, '@capyclaw/demo-suite', installedManifest())
  installApp(profileDir, '@capyclaw/other-suite', installedManifest()) // duplicate id
  installApp(profileDir, '@capyclaw/broken-suite', installedManifest({ id: 'broken', schemaVersion: 9 }))
  fs.mkdirSync(path.join(profileDir, 'node_modules', '@capyclaw', 'plain'), { recursive: true })

  const { apps, issues } = readInstalledApps({
    profileDir,
    rows: [
      { name: '@capyclaw/demo-suite', enabled: true },
      { name: '@capyclaw/other-suite', enabled: false },
      { name: '@capyclaw/broken-suite', enabled: true },
      { name: '@capyclaw/plain', enabled: true },
    ],
  })
  assert.equal(apps.length, 1)
  assert.equal(apps[0].id, 'demo')
  assert.equal(apps[0].bundle, '@capyclaw/demo-suite')
  assert.equal(apps[0].enabled, true)
  assert.equal(apps[0].mountPath, '/capyclaw/demo')
  assert.equal(issues.length, 2)
  assert.ok(issues.some((issue) => issue.bundle === '@capyclaw/other-suite' && issue.error.includes('重复')))
  assert.ok(issues.some((issue) => issue.bundle === '@capyclaw/broken-suite'))
})

test('findInstalledApp resolves by id, surface, or bundle name', (t) => {
  const profileDir = workspace(t)
  installApp(profileDir, '@capyclaw/demo-suite', installedManifest())
  const rows = [{ name: '@capyclaw/demo-suite', enabled: true }]
  for (const id of ['demo', '@capyclaw/demo-suite', '@capyclaw/demo-workbench']) {
    assert.equal(findInstalledApp({ profileDir, rows, id }).app?.id, 'demo', id)
  }
  assert.ok(findInstalledApp({ profileDir, rows, id: 'ghost' }).error.includes('未找到'))
})

// ---------- 卸载计划 ----------
test('uninstall plan lists declared data dirs and purges only with purgeData', (t) => {
  const profileDir = workspace(t)
  installApp(profileDir, '@capyclaw/demo-suite', installedManifest({
    lifecycle: { dataDirs: [{ scope: 'home', path: 'ppt-sessions' }, { scope: 'profile', path: 'plugin-data/unkernel' }, { scope: 'home', path: 'missing-dir' }] },
  }))
  const home = path.join(profileDir, 'home')
  fs.mkdirSync(path.join(home, 'ppt-sessions'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'plugin-data', 'unkernel'), { recursive: true })
  const { app } = findInstalledApp({ profileDir, rows: [{ name: '@capyclaw/demo-suite', enabled: true }], id: 'demo' })

  const preview = planUninstall({ app, profileDir, home, purgeData: false })
  assert.equal(preview.ok, true)
  assert.deepEqual(preview.actions, [{ type: 'remove-bundle', name: '@capyclaw/demo-suite' }])
  assert.ok(preview.dataDirs.every((dir) => dir.willPurge === false))
  assert.equal(preview.dataDirs.find((dir) => dir.path === 'missing-dir').exists, false)

  const purge = planUninstall({ app, profileDir, home, purgeData: true })
  assert.equal(purge.dataDirs.find((dir) => dir.path === 'ppt-sessions').willPurge, true)
  assert.equal(purge.dataDirs.find((dir) => dir.path === 'missing-dir').willPurge, false)
  assert.equal(purge.actions.filter((action) => action.type === 'purge-data').length, 2)

  const blocked = planUninstall({ app, profileDir, home: null, purgeData: true })
  assert.equal(blocked.ok, false)
  assert.ok(blocked.blockers.some((blocker) => blocker.includes('home')))

  const purged = purgePlannedDataDirs(purge)
  assert.ok(purged.every((item) => item.ok))
  assert.equal(fs.existsSync(path.join(home, 'ppt-sessions')), false)
  assert.equal(fs.existsSync(path.join(profileDir, 'plugin-data', 'unkernel')), false)
})

test('uninstall refuses to follow a symlinked data dir', (t) => {
  const profileDir = workspace(t)
  const home = path.join(profileDir, 'home')
  fs.mkdirSync(path.join(home, 'target'), { recursive: true })
  try {
    fs.symlinkSync(path.join(home, 'target'), path.join(home, 'linked'), 'dir')
  } catch {
    t.skip?.('本机不允许创建符号链接')
    return
  }
  const app = { id: 'x', bundle: 'x-suite', version: '1.0.0', dataDirs: [{ scope: 'home', path: 'linked' }] }
  const plan = planUninstall({ app, profileDir, home, purgeData: true })
  assert.equal(plan.ok, false)
  assert.ok(plan.blockers.some((blocker) => blocker.includes('符号链接')))
})

// ---------- HTTP 只读路由 ----------
test('wizard apps route serves the installed registry without full manifests by default', async (t) => {
  const profileDir = workspace(t)
  installApp(profileDir, '@capyclaw/demo-suite', installedManifest())
  const ctx = {
    profileContext: { dir: profileDir },
    pluginManager: { async listBundles() { return [{ name: '@capyclaw/demo-suite', enabled: true }] } },
  }
  const call = (query) => dispatchWizard({ ctx, engine: {}, diag: {}, oplog: { add() {} } }, 'apps', new URLSearchParams(query))

  const slim = await call()
  assert.equal(slim.status, 200)
  assert.equal(slim.body.ok, true)
  assert.equal(slim.body.schemaVersion, 1)
  assert.equal(slim.body.apps[0].id, 'demo')
  assert.equal(slim.body.apps[0].manifest, undefined)
  assert.deepEqual(slim.body.issues, [])

  const full = await call('manifest=1')
  assert.equal(full.body.apps[0].manifest.runtime.suite, '@capyclaw/demo-suite')
})