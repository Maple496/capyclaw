import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { executeRepair, inspectHealth, planOutOfScope, isManagedPackage, MANAGED_SCOPE } from '../index.js'
import { MANIFEST } from '../manifest.js'

// ---------------------------------------------------------------------------
// Ownership rule (user-defined): the manager is responsible for its own namespace only.
//   * an @capyclaw/* dependency that is installed but missing from the manifest is a leftover
//     of an older manifest -> remove it;
//   * anything not named @capyclaw/* belongs to the user -> never removed, disabled, or
//     version-changed, and reported instead of silently skipped.
// Exemptions that keep working code working: the installer itself, machine-local dev links,
// and leftovers that a package we are keeping still depends on.

const manifestNames = new Set(MANIFEST.packages.map((p) => p.name))

function tmpProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cenv-scope-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'test-profile', dependencies: {}, dsh: { profile: { bundles: [] } } }), 'utf8')
  return dir
}

async function withProfile(dir, fn) {
  const prev = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = dir
  try { return await fn() } finally {
    if (prev === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function setProfile(dir, deps, bundles = []) {
  const file = path.join(dir, 'package.json')
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  j.dependencies = deps
  j.dsh = { profile: { bundles } }
  fs.writeFileSync(file, JSON.stringify(j), 'utf8')
}

function installPkg(dir, name, version, extra = null) {
  const d = path.join(dir, 'node_modules', name)
  fs.mkdirSync(d, { recursive: true })
  const pkg = { name, version }
  if (extra) Object.assign(pkg, extra)
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify(pkg), 'utf8')
}

function manager({ rows = [] } = {}) {
  const calls = []
  const enabled = new Set(rows.filter((r) => r.enabled).map((r) => r.name))
  return {
    calls,
    async listBundles() { return rows.map((r) => ({ ...r, enabled: enabled.has(r.name) })) },
    async listPlugins() { return { rows: [] } },
    async installBundle(spec) { calls.push(['install', spec]); return { application: 'applied' } },
    async updateBundle(name, version) { calls.push(['update', name, version]); return { result: { application: 'applied' } } },
    async removeBundle(name) { calls.push(['remove', name]); return { application: 'applied' } },
    async setBundleEnabled(name, on) { calls.push(['enable', name, on]); return { application: 'applied' } },
    async setPluginEnabled() { return { application: 'applied' } },
  }
}

// ---------- the pure decision ----------
test('only the @capyclaw namespace is ours', () => {
  assert.equal(MANAGED_SCOPE, '@capyclaw/')
  assert.equal(isManagedPackage('@capyclaw/core'), true)
  assert.equal(isManagedPackage('@capyclaw/anything-at-all'), true)
  assert.equal(isManagedPackage('billion-context'), false)
  assert.equal(isManagedPackage('@deepseek-ai/dsh-base'), false)
  assert.equal(isManagedPackage('@other/capyclaw'), false)
  assert.equal(isManagedPackage(undefined), false)
})

test('an installed @capyclaw leftover is removed; everything else is kept and explained', () => {
  const plan = planOutOfScope({
    manifestNames: new Set(['@capyclaw/core']),
    deps: {
      '@capyclaw/core': '@capyclaw/core@0.1.19',       // in manifest -> untouched
      '@capyclaw/legacy-skill': '@capyclaw/legacy-skill@0.0.9', // ours, not in manifest -> remove
      'user-plugin': 'user-plugin@1.2.3',              // not ours -> never touched
      '@capyclaw/dev-link': 'link:C:\\dev\\thing',     // dev checkout -> never touched
      'capyclaw': 'capyclaw@0.14.17', // the installer itself -> never touched
    },
    installed: {
      '@capyclaw/core': '@capyclaw/core@0.1.19',
      '@capyclaw/legacy-skill': '@capyclaw/legacy-skill@0.0.9',
      'user-plugin': 'user-plugin@1.2.3',
      '@capyclaw/dev-link': null,
      'capyclaw': 'capyclaw@0.14.17',
    },
    local: { '@capyclaw/dev-link': 'link:C:\\dev\\thing' },
    selfName: 'capyclaw',
  })
  assert.deepEqual(plan.remove, [{ name: '@capyclaw/legacy-skill', current: '@capyclaw/legacy-skill@0.0.9' }])
  const reasons = Object.fromEntries(plan.kept.map((k) => [k.name, k.reason]))
  assert.equal(reasons['user-plugin'], 'out-of-scope')
  assert.equal(reasons['@capyclaw/dev-link'], 'machine-local')
  assert.equal(reasons['capyclaw'], 'self')
})

test('a leftover that a kept plugin still needs is preserved, not deleted', () => {
  const plan = planOutOfScope({
    manifestNames: new Set(),
    deps: {
      '@capyclaw/shared-kit': '@capyclaw/shared-kit@1.0.0',
      '@capyclaw/other-leftover': '@capyclaw/other-leftover@1.0.0',
      'user-plugin': 'user-plugin@2.0.0',
    },
    installed: {
      '@capyclaw/shared-kit': '@capyclaw/shared-kit@1.0.0',
      '@capyclaw/other-leftover': '@capyclaw/other-leftover@1.0.0',
      'user-plugin': 'user-plugin@2.0.0',
    },
    dependents: new Map([['@capyclaw/shared-kit', new Set(['user-plugin'])]]),
  })
  assert.deepEqual(plan.remove.map((r) => r.name), ['@capyclaw/other-leftover'])
  const kept = plan.kept.find((k) => k.name === '@capyclaw/shared-kit')
  assert.equal(kept.reason, 'required-by-kept')
  assert.deepEqual(kept.because, ['user-plugin'])
})

test('leftovers that only depend on each other are still removed together', () => {
  const plan = planOutOfScope({
    manifestNames: new Set(),
    deps: { '@capyclaw/a': '@capyclaw/a@1.0.0', '@capyclaw/b': '@capyclaw/b@1.0.0' },
    installed: { '@capyclaw/a': '@capyclaw/a@1.0.0', '@capyclaw/b': '@capyclaw/b@1.0.0' },
    dependents: new Map([['@capyclaw/b', new Set(['@capyclaw/a'])]]),
  })
  assert.deepEqual(plan.remove.map((r) => r.name).sort(), ['@capyclaw/a', '@capyclaw/b'])
})

test('a declared-but-absent package is not a removal', () => {
  const plan = planOutOfScope({
    manifestNames: new Set(),
    deps: { '@capyclaw/ghost': '@capyclaw/ghost@1.0.0' },
    installed: { '@capyclaw/ghost': null },
  })
  assert.deepEqual(plan.remove, [])
  assert.equal(plan.kept[0].reason, 'not-installed')
})

// ---------- the health view ----------
test('health reports the leftover as an orphan and the user plugin as out of scope', async () => {
  const dir = tmpProfile()
  const leftover = '@capyclaw/legacy-skill@0.0.9'
  setProfile(dir, {
    '@capyclaw/legacy-skill': '0.0.9',
    'my-own-plugin': '1.2.3',
    'another-user-thing': '4.5.6',
  }, ['my-own-plugin'])
  installPkg(dir, '@capyclaw/legacy-skill', '0.0.9')
  installPkg(dir, 'my-own-plugin', '1.2.3')
  installPkg(dir, 'another-user-thing', '4.5.6')
  await withProfile(dir, async () => {
    const health = await inspectHealth({ pluginManager: manager(), profileContext: { dir } })
    assert.equal(health.ok, true)
    assert.deepEqual(health.orphans, ['@capyclaw/legacy-skill'])
    assert.equal(health.needsRepair, true)
    const orphanItem = health.items.find((i) => i.name === '@capyclaw/legacy-skill')
    assert.equal(orphanItem.state, 'orphan')
    const keptNames = health.outOfScope.map((k) => k.name)
    assert.ok(keptNames.includes('my-own-plugin'))
    assert.ok(keptNames.includes('another-user-thing'))
    assert.ok(!keptNames.includes('@capyclaw/legacy-skill'), 'the leftover is a removal, not a keep')
    // nothing outside the namespace may show up as a problem to fix
    const flagged = [...health.missing, ...health.mismatch, ...health.disabled, ...health.orphans]
    assert.ok(!flagged.includes('my-own-plugin'))
    assert.ok(!flagged.includes('another-user-thing'))
    assert.equal(health.items.some((i) => i.name === 'my-own-plugin'), false, 'user plugins are not even rows in the manifest plan')
    void leftover
  })
})

test('a user plugin that requires an @capyclaw leftover protects it from removal', async () => {
  const dir = tmpProfile()
  setProfile(dir, { '@capyclaw/shared-kit': '1.0.0', 'my-own-plugin': '1.0.0' }, [])
  installPkg(dir, '@capyclaw/shared-kit', '1.0.0')
  installPkg(dir, 'my-own-plugin', '1.0.0', { dependencies: { '@capyclaw/shared-kit': '^1.0.0' } })
  await withProfile(dir, async () => {
    const health = await inspectHealth({ pluginManager: manager(), profileContext: { dir } })
    assert.deepEqual(health.orphans, [])
    const kept = health.outOfScope.find((k) => k.name === '@capyclaw/shared-kit')
    assert.equal(kept.reason, 'required-by-kept')
    assert.deepEqual(kept.because, ['my-own-plugin'])
  })
})

test('a machine-local @capyclaw checkout is never removed', async () => {
  const dir = tmpProfile()
  setProfile(dir, { '@capyclaw/my-dev-thing': 'link:C:/dev/my-dev-thing' }, [])
  await withProfile(dir, async () => {
    const health = await inspectHealth({ pluginManager: manager(), profileContext: { dir } })
    assert.deepEqual(health.orphans, [])
    const kept = health.outOfScope.find((k) => k.name === '@capyclaw/my-dev-thing')
    assert.equal(kept.reason, 'machine-local')
  })
})

// ---------- the repair actually does it ----------
test('repair removes the leftover, installs the manifest, and never touches the user plugin', async () => {
  const dir = tmpProfile()
  setProfile(dir, {
    '@capyclaw/legacy-skill': '0.0.9',
    'my-own-plugin': '1.2.3',
  }, ['my-own-plugin'])
  installPkg(dir, '@capyclaw/legacy-skill', '0.0.9')
  installPkg(dir, 'my-own-plugin', '1.2.3')
  const mgr = manager()
  await withProfile(dir, async () => {
    await executeRepair({ pluginManager: mgr, profileContext: { dir } }, {})
  })
  const removed = mgr.calls.filter((c) => c[0] === 'remove').map((c) => c[1])
  assert.deepEqual(removed, ['@capyclaw/legacy-skill'], 'exactly the leftover, nothing else')
  const touchedUser = mgr.calls.filter((c) => c[1] === 'my-own-plugin')
  assert.deepEqual(touchedUser, [], 'a user plugin is never installed, removed, or enabled')
  const installedManifest = mgr.calls.filter((c) => c[0] === 'install').map((c) => c[1])
  assert.ok(installedManifest.length > 0, 'manifest deps still get installed')
  assert.ok(installedManifest.every((spec) => spec.startsWith('@capyclaw/') || spec.startsWith('billion-context@')))
})