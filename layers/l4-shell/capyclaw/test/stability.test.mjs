// Stability suite: fuzzed inputs, version/platform edge cases, idempotency,
// concurrency, disposal leaks, and export/sync robustness. All deterministic.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, executeEnvironmentPlan } from '../index.js'
import { MANIFEST } from '../manifest.js'
import { detectPlatform, normalizeEnvironmentManifest, planEnvironment, createEnvironmentManifest } from '../lib/environment.mjs'

// ---------- helpers ----------
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}
function tmpProfile(deps = {}, installed = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-stability-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps }))
  for (const [name, version] of Object.entries(installed)) {
    const pkgDir = path.join(dir, 'node_modules', ...name.split('/'))
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version }))
  }
  return dir
}
function harness({ dir = null, bundles = [], installResult = { application: 'applied' }, listBundlesError = null } = {}) {
  const tools = new Map()
  const calls = []
  const ctx = {
    profileContext: { dir },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    pluginManager: {
      async listBundles() { if (listBundlesError) throw listBundlesError; return bundles },
      async installBundle(...args) { calls.push(['install', ...args]); return installResult },
      async setBundleEnabled(...args) { calls.push(['enable', ...args]); return { application: 'applied' } },
    },
  }
  const dispose = apply(ctx)
  return { tools, calls, dispose, ctx }
}
const plan = (overrides = {}) => planEnvironment({
  manifest: { schemaVersion: 1, name: 't', packages: [{ name: 'demo', spec: 'demo@1.0.0' }], bundles: [] },
  platform: 'windows', installed: {}, dshVersion: null, allowUpgrade: false, ...overrides,
})

// ---------- platform detection ----------
test('detectPlatform maps every known OS and rejects the rest deterministically', () => {
  assert.equal(detectPlatform('win32'), 'windows')
  assert.equal(detectPlatform('darwin'), 'macos')
  assert.equal(detectPlatform('linux'), 'linux')
  for (const p of ['freebsd', 'aix', 'sunos', 'android', 'win64', 'WIN32', '', null, undefined, 0, {}]) {
    if (p === undefined) continue // defaults to process.platform
    assert.equal(detectPlatform(p), 'unsupported', `platform ${String(p)}`)
  }
  assert.equal(detectPlatform(), detectPlatform(process.platform))
})

// ---------- manifest normalization fuzz ----------
test('normalizeEnvironmentManifest rejects malformed shapes with TypeError only (300 fuzz cases)', () => {
  const rand = mulberry32(20261123)
  const pick = (arr) => arr[Math.floor(rand() * arr.length)]
  const weirdNames = ['', ' ', 'a b', '@', '@scope/', '工具', 'x'.repeat(500), '../evil', 'a/b', null, 42, {}]
  const weirdSpecs = ['', ' ', 'demo@', 'demo@^1.0.0', 'demo@latest', 'demo@1.0.0+build', 'demo@01.2.3', 'link:../x', 'file:../x', 'git+https://x/y.git', 'npm:other@1.0.0', '/abs/path', '../rel', null, 7, []]
  const weirdPlatforms = [null, 'windows', ['android'], ['windows', 'windows'], [null], [1], ['WINDOWS'], [], {}]
  let accepted = 0, rejected = 0
  for (let i = 0; i < 300; i++) {
    const raw = {
      schemaVersion: pick([1, 1, 1, 2, 0, '1', null]),
      name: pick(['ok', '', null, 12]),
      packages: pick([
        [{ name: pick(weirdNames), spec: pick(weirdSpecs), platforms: pick(weirdPlatforms), required: pick([true, false, 'yes', null]) }],
        [{ name: 'demo', spec: 'demo@1.0.0' }, { name: 'demo', spec: 'demo@1.0.0' }],
        null, 'nope', [null], [{}],
      ]),
      bundles: pick([[], ['ok', 42, null], 'nope', null]),
      dsh: pick([{}, { version: '0.2.0' }, null, 'nope']),
    }
    try {
      const normalized = normalizeEnvironmentManifest(raw)
      assert.equal(normalized.schemaVersion, 1)
      assert.ok(Array.isArray(normalized.packages))
      for (const p of normalized.packages) {
        assert.ok(typeof p.name === 'string' && p.name.trim())
        assert.ok(typeof p.spec === 'string' && p.spec.trim())
        assert.ok(p.platforms.every((x) => ['windows', 'macos', 'linux'].includes(x)))
      }
      accepted++
    } catch (error) {
      assert.ok(error instanceof TypeError, `case ${i} threw ${error.constructor.name}: ${error.message}`)
      rejected++
    }
  }
  assert.ok(accepted > 0 && rejected > 0, `fuzz should exercise both paths (accepted=${accepted}, rejected=${rejected})`)
})

test('normalizeEnvironmentManifest rejects non-object roots', () => {
  for (const raw of [null, undefined, 0, 'x', [], true]) {
    assert.throws(() => normalizeEnvironmentManifest(raw), TypeError)
  }
})

// ---------- version edge cases through the planner ----------
test('exact-version gate rejects malformed, ranged, protocol, and mismatched specs', () => {
  const badSpecs = [
    'demo@^1.0.0', 'demo@~1.0.0', 'demo@*', 'demo@latest', 'demo@1.x', 'demo@>=1 <2',
    'demo@01.2.3', 'demo@1.02.3', 'demo@1.2.03', 'demo@1.0.0-01', 'demo@1.0.0-alpha.01',
    'demo@1.0.0+build', 'demo@1.0.0 ', 'demo@ 1.0.0', 'demo@v1.0.0', 'demo@1.0', 'demo@1.0.0.0',
    'demo@', 'other@1.0.0', 'link:../demo', 'file:../demo', 'git+https://x/demo.git', 'npm:demo@1.0.0',
    'demo@-1.0.0', 'demo@1.0.0-', 'demo@1.0.0-..a',
  ]
  for (const spec of badSpecs) {
    const result = plan({ manifest: { schemaVersion: 1, packages: [{ name: 'demo', spec }], bundles: [] } })
    assert.equal(result.ready, false, `spec ${spec} must block`)
    assert.ok(result.blockers.some((b) => b.includes('exact package@version')), `spec ${spec} blocker text`)
  }
})

test('valid exact and prerelease versions plan cleanly; huge versions are accepted', () => {
  for (const version of ['1.0.0', '0.0.0', '10.20.30', '1.0.0-0', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-rc.1', '1.0.0-x.7.z.92', '999999999999.0.0']) {
    const result = plan({ manifest: { schemaVersion: 1, packages: [{ name: 'demo', spec: `demo@${version}` }], bundles: [] } })
    assert.equal(result.ready, true, `version ${version}`)
    assert.equal(result.actions[0].action, 'install')
  }
})

test('installed version comparison is exact, scoped-name safe, and gates changes', () => {
  const manifest = { schemaVersion: 1, packages: [{ name: '@scope/pkg', spec: '@scope/pkg@1.2.3' }], bundles: [] }
  const keep = plan({ manifest, installed: { '@scope/pkg': '@scope/pkg@1.2.3' } })
  assert.equal(keep.actions[0].action, 'keep')
  assert.equal(keep.ready, true)
  // An OLDER installed version is an upgrade: a gated version-change.
  const older = plan({ manifest, installed: { '@scope/pkg': '@scope/pkg@1.2.2' } })
  assert.equal(older.actions[0].action, 'version-change')
  assert.equal(older.actions[0].direction, 'upgrade')
  assert.equal(older.ready, false)
  const allowed = plan({ manifest, installed: { '@scope/pkg': '@scope/pkg@1.2.2' }, allowUpgrade: true })
  assert.equal(allowed.ready, true)
  // A NEWER installed version is NEVER downgraded to a stale pin by default: kept + flagged.
  const newer = plan({ manifest, installed: { '@scope/pkg': '@scope/pkg@1.2.4' }, allowUpgrade: true })
  assert.equal(newer.actions[0].action, 'keep')
  assert.equal(newer.actions[0].newerThanPin, true)
  assert.equal(newer.ready, true)
  // Explicit allowDowngrade opts back into a deliberate downgrade.
  const downgrade = plan({ manifest, installed: { '@scope/pkg': '@scope/pkg@1.2.4' }, allowUpgrade: true, allowDowngrade: true })
  assert.equal(downgrade.actions[0].action, 'version-change')
  assert.equal(downgrade.actions[0].direction, 'downgrade')
  const prereleaseNewer = plan({ manifest: { schemaVersion: 1, packages: [{ name: 'demo', spec: 'demo@1.0.0-rc.1' }], bundles: [] }, installed: { demo: 'demo@1.0.0-rc.2' } })
  assert.equal(prereleaseNewer.actions[0].action, 'keep')
  assert.equal(prereleaseNewer.actions[0].newerThanPin, true)
  const prereleaseOlder = plan({ manifest: { schemaVersion: 1, packages: [{ name: 'demo', spec: 'demo@1.0.0-rc.2' }], bundles: [] }, installed: { demo: 'demo@1.0.0-rc.1' } })
  assert.equal(prereleaseOlder.actions[0].action, 'version-change')
  assert.equal(prereleaseOlder.actions[0].direction, 'upgrade')
  const localLink = plan({ installed: { demo: null } })
  assert.equal(localLink.actions[0].action, 'install')
})

// ---------- platform matrix ----------
test('platform matrix: every OS x platform-subset combination plans consistently', () => {
  const subsets = [['windows'], ['macos'], ['linux'], ['windows', 'macos'], ['windows', 'linux'], ['macos', 'linux'], ['windows', 'macos', 'linux']]
  for (const platform of ['windows', 'macos', 'linux']) {
    for (const platforms of subsets) {
      const result = plan({ platform, manifest: { schemaVersion: 1, packages: [{ name: 'demo', spec: 'demo@1.0.0', platforms }], bundles: [] } })
      if (platforms.includes(platform)) {
        assert.equal(result.actions.length, 1, `${platform} ${platforms}`)
        assert.equal(result.skipped.length, 0)
      } else {
        assert.equal(result.actions.length, 0)
        assert.equal(result.skipped[0].reason, 'unsupported-platform')
      }
      assert.equal(result.ready, true)
    }
  }
})

test('unsupported OS blocks only when a package is required', () => {
  const required = plan({ platform: 'unsupported', manifest: { schemaVersion: 1, packages: [{ name: 'demo', spec: 'demo@1.0.0', required: true }], bundles: [] } })
  assert.equal(required.ready, false)
  assert.ok(required.blockers.includes('Unsupported operating system'))
  const optional = plan({ platform: 'unsupported', manifest: { schemaVersion: 1, packages: [{ name: 'demo', spec: 'demo@1.0.0', required: false }], bundles: [] } })
  assert.equal(optional.ready, true)
  assert.equal(optional.actions.length, 0)
})

// ---------- DSH version gate ----------
test('DSH version requirement gates mismatch and unknown, passes match and absence', () => {
  const manifest = { schemaVersion: 1, dsh: { version: '0.2.2-rc.5' }, packages: [], bundles: [] }
  assert.equal(plan({ manifest, dshVersion: '0.2.2-rc.5' }).ready, true)
  const mismatch = plan({ manifest, dshVersion: '0.2.1' })
  assert.equal(mismatch.ready, false)
  assert.ok(mismatch.blockers.some((b) => b.startsWith('DSH 0.2.2-rc.5 required')))
  const unknown = plan({ manifest, dshVersion: null })
  assert.equal(unknown.ready, false)
  assert.ok(unknown.blockers.some((b) => b.startsWith('Cannot verify required DSH version')))
  assert.equal(plan({ dshVersion: null }).ready, true)
})

// ---------- determinism, purity, scale ----------
test('planner is deterministic, pure (frozen inputs), and idempotent across 100 repeats', () => {
  const manifest = deepFreeze({ schemaVersion: 1, name: 'frozen', dsh: { version: '0.2.0' }, packages: [{ name: 'demo', spec: 'demo@1.0.0', platforms: ['windows', 'linux'] }, { name: 'opt', spec: 'opt@2.0.0', required: false }], bundles: ['demo'] })
  const installed = deepFreeze({ demo: 'demo@1.0.0' })
  const first = plan({ manifest, installed, dshVersion: '0.2.0' })
  for (let i = 0; i < 100; i++) {
    assert.deepEqual(plan({ manifest, installed, dshVersion: '0.2.0' }), first)
  }
  assert.equal(first.actions.find((a) => a.name === 'demo').action, 'keep')
  assert.equal(first.actions.find((a) => a.name === 'opt').action, 'install')
})

test('starter MANIFEST normalizes and plans ready on every platform, 100 repeats', () => {
  for (let i = 0; i < 100; i++) {
    const normalized = normalizeEnvironmentManifest(MANIFEST)
    assert.equal(normalized.packages.length, MANIFEST.packages.length)
    /* 下限只是「starter 没有塌成空壳」的护栏；2026-12-01 删除 @capyclaw/work-store 后 15 → 14。 */
    assert.ok(normalized.packages.length >= 14)
    for (const platform of ['windows', 'macos', 'linux', 'unsupported']) {
      const result = planEnvironment({ manifest: MANIFEST, platform, installed: {}, dshVersion: null })
      assert.equal(result.ready, true, `starter on ${platform}`)
    }
  }
})

test('large manifest (500 packages) plans without degradation or mutation', () => {
  const packages = Array.from({ length: 500 }, (_, i) => ({ name: `pkg-${i}`, spec: `pkg-${i}@1.${i % 50}.0` }))
  const manifest = deepFreeze({ schemaVersion: 1, packages, bundles: [] })
  const result = plan({ manifest })
  assert.equal(result.actions.length, 500)
  assert.equal(result.ready, true)
  assert.ok(result.actions.every((a) => a.action === 'install'))
})

test('unicode and scoped names survive normalization and planning', () => {
  const manifest = { schemaVersion: 1, packages: [{ name: '工具', spec: '工具@1.0.0' }, { name: '@a/b', spec: '@a/b@2.0.0' }], bundles: [] }
  const result = plan({ manifest, installed: { 工具: '工具@1.0.0', '@a/b': '@a/b@2.0.0' } })
  assert.equal(result.ready, true)
  assert.ok(result.actions.every((a) => a.action === 'keep'))
})

// ---------- export robustness ----------
test('export survives missing/corrupt profile and non-object dependencies', async () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-stability-'))
  const h = harness({ dir: emptyDir })
  const out = path.join(emptyDir, 'nested', 'deep', 'export.json')
  const result = await h.tools.get('capyclaw_export_environment').execute({ outputPath: out })
  assert.equal(result.ok, true)
  assert.equal(result.packageCount, 0)
  h.dispose()
  fs.rmSync(emptyDir, { recursive: true, force: true })

  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-stability-'))
  fs.writeFileSync(path.join(corruptDir, 'package.json'), '{broken json!!')
  const h2 = harness({ dir: corruptDir })
  const result2 = await h2.tools.get('capyclaw_export_environment').execute({ outputPath: path.join(corruptDir, 'e.json') })
  assert.equal(result2.packageCount, 0)
  h2.dispose()
  fs.rmSync(corruptDir, { recursive: true, force: true })

  for (const deps of ['weird', ['a', 'b'], null, 42]) {
    const dir = tmpProfile(deps)
    const h3 = harness({ dir })
    const r = await h3.tools.get('capyclaw_export_environment').execute({ outputPath: path.join(dir, 'e.json') })
    assert.equal(r.packageCount, 0)
    h3.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('export omits every machine-local spec form even when node_modules resolves a version', async () => {
  const localSpecs = ['link:../local', 'file:../local', 'workspace:*', 'git+https://x/y.git', 'github:u/r', 'npm:other@1.0.0', '../relative', '/absolute/path', 'C:\\abs\\path']
  const deps = { 'reg-pkg': '^1.0.0' }
  const installed = { 'reg-pkg': '1.2.3' }
  for (const [i, spec] of localSpecs.entries()) {
    deps[`local-${i}`] = spec
    installed[`local-${i}`] = '9.9.9' // resolvable version must NOT leak
  }
  const dir = tmpProfile(deps, installed)
  const h = harness({ dir, bundles: [{ name: 'reg-pkg', enabled: true }, { name: 'off', enabled: false }] })
  const out = path.join(dir, 'export.json')
  const result = await h.tools.get('capyclaw_export_environment').execute({ outputPath: out })
  const manifest = JSON.parse(fs.readFileSync(out, 'utf8'))
  assert.deepEqual(manifest.packages.map((p) => p.spec), ['reg-pkg@1.2.3'])
  assert.deepEqual(manifest.bundles, ['reg-pkg'])
  assert.equal(result.omittedLocalLinks, localSpecs.length)
  h.dispose()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('export is byte-deterministic across 10 runs and survives bundle inventory failure', async () => {
  const dir = tmpProfile({ a: '^1.0.0', b: '~2.0.0' }, { a: '1.5.0', b: '2.3.4' })
  const h = harness({ dir, bundles: [{ name: 'a', enabled: true }] })
  const out = path.join(dir, 'export.json')
  let first = null
  for (let i = 0; i < 10; i++) {
    await h.tools.get('capyclaw_export_environment').execute({ outputPath: out })
    const bytes = fs.readFileSync(out, 'utf8')
    if (first === null) first = bytes
    assert.equal(bytes, first)
  }
  h.dispose()
  const h2 = harness({ dir, listBundlesError: new Error('inventory down') })
  const result = await h2.tools.get('capyclaw_export_environment').execute({ outputPath: out })
  assert.equal(result.ok, true)
  assert.equal(result.bundleCount, 0)
  assert.equal(result.packageCount, 2)
  h2.dispose()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('export rejects missing outputPath and status rejects bad manifest paths', async () => {
  const h = harness()
  await assert.rejects(() => h.tools.get('capyclaw_export_environment').execute({}), TypeError)
  await assert.rejects(() => h.tools.get('capyclaw_status').execute({ manifestPath: path.join(os.tmpdir(), 'capyclaw-does-not-exist-12345.json') }))
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-stability-'))
  const badFile = path.join(badDir, 'bad.json')
  fs.writeFileSync(badFile, '{not json')
  await assert.rejects(() => h.tools.get('capyclaw_status').execute({ manifestPath: badFile }))
  await assert.rejects(() => h.tools.get('capyclaw_status').execute({ manifestPath: badDir })) // directory
  const wrongSchema = path.join(badDir, 'wrong.json')
  fs.writeFileSync(wrongSchema, JSON.stringify({ schemaVersion: 2, packages: [] }))
  await assert.rejects(() => h.tools.get('capyclaw_sync').execute({ manifestPath: wrongSchema }), TypeError)
  h.dispose()
  fs.rmSync(badDir, { recursive: true, force: true })
})

// ---------- sync/apply robustness ----------
function applyHarness({ failInstall = false, throwInstall = false, application = 'applied', failEnable = false, inventoryFailsAfterInstall = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-stability-'))
  const deps = {}
  const enabled = new Set()
  const calls = []
  let installedOnce = false
  const writeProfile = () => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps }))
  writeProfile()
  const ctx = {
    profileContext: { dir },
    tools: { register() { return () => {} } },
    pluginManager: {
      async listBundles() {
        if (inventoryFailsAfterInstall && installedOnce) throw new Error('inventory exploded')
        return Object.keys(deps).map((name) => ({ name, enabled: enabled.has(name) }))
      },
      async installBundle(spec, options) {
        calls.push(['install', spec, options])
        if (throwInstall) throw new Error('install threw')
        if (failInstall) return { application: 'failed', error: 'registry unavailable' }
        const at = spec.lastIndexOf('@')
        const name = spec.slice(0, at), version = spec.slice(at + 1)
        deps[name] = version
        const pkgDir = path.join(dir, 'node_modules', ...name.split('/'))
        fs.mkdirSync(pkgDir, { recursive: true })
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version }))
        writeProfile()
        enabled.add(name)
        installedOnce = true
        return { application }
      },
      async setBundleEnabled(name, on) {
        calls.push(['enable', name, on])
        if (failEnable) return { application: 'failed', error: 'enable denied' }
        if (on) enabled.add(name); else enabled.delete(name)
        return { application: 'applied' }
      },
      async updateBundle(name, version) {
        calls.push(['update', name, version])
        if (failInstall) return { from: deps[name], to: version, step: 'install', result: { application: 'failed', error: 'registry unavailable' } }
        const from = deps[name]
        deps[name] = version
        const pkgDir = path.join(dir, 'node_modules', ...name.split('/'))
        fs.mkdirSync(pkgDir, { recursive: true })
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version }))
        writeProfile()
        enabled.add(name)
        installedOnce = true
        return { from, to: version, step: 'install', result: { application } }
      },
      async removeBundle(name) {
        calls.push(['remove', name])
        delete deps[name]
        enabled.delete(name)
        fs.rmSync(path.join(dir, 'node_modules', ...name.split('/')), { recursive: true, force: true })
        writeProfile()
        return { stage: 'remove', target: name, application: 'applied' }
      },
    },
  }
  const tools = new Map()
  ctx.tools.register = (tool) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) }
  const dispose = apply(ctx)
  return { dir, deps, calls, tools, dispose, enabled, ctx }
}
function writeManifest(dir, manifest) {
  const file = path.join(dir, 'manifest.json')
  fs.writeFileSync(file, JSON.stringify(manifest))
  return file
}

test('apply is idempotent: second run keeps everything and installs nothing new', async () => {
  const h = applyHarness()
  const manifestPath = writeManifest(h.dir, { schemaVersion: 1, name: 'idem', packages: [{ name: 'alpha', spec: 'alpha@1.0.0' }, { name: '@s/beta', spec: '@s/beta@2.0.0' }], bundles: [] })
  const first = await h.tools.get('capyclaw_sync').execute({ manifestPath, apply: true })
  assert.equal(first.mode, 'applied')
  assert.equal(first.ok, true)
  assert.equal(h.calls.filter((c) => c[0] === 'install').length, 2)
  assert.ok(first.profileBackup && fs.existsSync(first.profileBackup))
  const backup = JSON.parse(fs.readFileSync(first.profileBackup, 'utf8'))
  assert.deepEqual(backup.dependencies, {}) // backup captured pre-apply state
  const installCalls = h.calls.length
  const second = await h.tools.get('capyclaw_sync').execute({ manifestPath, apply: true })
  assert.equal(second.ok, true)
  assert.ok(second.final.actions.every((a) => a.action === 'keep'))
  assert.equal(h.calls.length, installCalls) // no new manager calls
  h.dispose()
  fs.rmSync(h.dir, { recursive: true, force: true })
})

test('apply blocks version changes without allowUpgrade and never touches the profile', async () => {
  const h = applyHarness()
  const manifestPath = writeManifest(h.dir, { schemaVersion: 1, packages: [{ name: 'alpha', spec: 'alpha@1.0.0' }], bundles: [] })
  await h.tools.get('capyclaw_sync').execute({ manifestPath, apply: true })
  const before = fs.readFileSync(path.join(h.dir, 'package.json'), 'utf8')
  const upgradeManifest = writeManifest(h.dir, { schemaVersion: 1, name: 'up', packages: [{ name: 'alpha', spec: 'alpha@2.0.0' }], bundles: [] })
  const blocked = await h.tools.get('capyclaw_sync').execute({ manifestPath: upgradeManifest, apply: true })
  assert.equal(blocked.mode, 'blocked')
  assert.equal(blocked.ok, false)
  assert.equal(fs.readFileSync(path.join(h.dir, 'package.json'), 'utf8'), before)
  const allowed = await h.tools.get('capyclaw_sync').execute({ manifestPath: upgradeManifest, apply: true, allowUpgrade: true })
  assert.equal(allowed.ok, true)
  assert.equal(h.deps.alpha, '2.0.0')
  h.dispose()
  fs.rmSync(h.dir, { recursive: true, force: true })
})

test('apply blocks missing bundles, reports install/enable failures, and flags restart-required', async () => {
  const h = applyHarness()
  const missing = writeManifest(h.dir, { schemaVersion: 1, packages: [], bundles: ['ghost'] })
  const blocked = await h.tools.get('capyclaw_sync').execute({ manifestPath: missing, apply: true })
  assert.equal(blocked.mode, 'blocked')
  assert.ok(blocked.blockers.some((b) => b.includes('Bundle is not installed: ghost')))
  h.dispose()

  const failing = applyHarness({ failInstall: true })
  const m1 = writeManifest(failing.dir, { schemaVersion: 1, packages: [{ name: 'alpha', spec: 'alpha@1.0.0' }], bundles: [] })
  const r1 = await failing.tools.get('capyclaw_sync').execute({ manifestPath: m1, apply: true })
  assert.equal(r1.ok, false)
  assert.equal(r1.results[0].error, 'registry unavailable')
  failing.dispose()
  fs.rmSync(failing.dir, { recursive: true, force: true })

  const throwing = applyHarness({ throwInstall: true })
  const m2 = writeManifest(throwing.dir, { schemaVersion: 1, packages: [{ name: 'alpha', spec: 'alpha@1.0.0' }], bundles: [] })
  const r2 = await throwing.tools.get('capyclaw_sync').execute({ manifestPath: m2, apply: true })
  assert.equal(r2.ok, false)
  assert.match(r2.results[0].error, /install threw/)
  throwing.dispose()
  fs.rmSync(throwing.dir, { recursive: true, force: true })

  const restarting = applyHarness({ application: 'restart-required' })
  const m3 = writeManifest(restarting.dir, { schemaVersion: 1, packages: [{ name: 'alpha', spec: 'alpha@1.0.0' }], bundles: [] })
  const r3 = await restarting.tools.get('capyclaw_sync').execute({ manifestPath: m3, apply: true })
  assert.equal(r3.restartRequired, true)
  assert.equal(r3.ok, true)
  restarting.dispose()
  fs.rmSync(restarting.dir, { recursive: true, force: true })
})

test('post-install inventory failure is reported honestly instead of crashing or claiming success', async () => {
  const h = applyHarness({ inventoryFailsAfterInstall: true })
  const manifestPath = writeManifest(h.dir, { schemaVersion: 1, packages: [{ name: 'alpha', spec: 'alpha@1.0.0' }], bundles: ['alpha'] })
  const result = await h.tools.get('capyclaw_sync').execute({ manifestPath, apply: true })
  assert.equal(result.ok, false)
  assert.ok(result.results.some((r) => r.ok === false && /inventory/.test(r.error)))
  h.dispose()
  fs.rmSync(h.dir, { recursive: true, force: true })

  const direct = applyHarness({ inventoryFailsAfterInstall: true })
  const results = await executeEnvironmentPlan(direct.ctx, { manifest: { bundles: [] }, actions: [{ name: 'alpha', spec: 'alpha@1.0.0', action: 'install' }] })
  assert.ok(results.some((r) => r.ok === false && /inventory/.test(r.error)))
  direct.dispose()
  fs.rmSync(direct.dir, { recursive: true, force: true })
})

test('enable failure after successful install is reported as not ok', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-stability-'))
  const calls = []
  const ctx = {
    profileContext: { dir },
    tools: { register() { return () => {} } },
    pluginManager: {
      async listBundles() { return [{ name: 'alpha', enabled: false }] },
      async installBundle() { return { application: 'applied' } },
      async setBundleEnabled() { calls.push('enable'); return { application: 'failed', error: 'enable denied' } },
    },
  }
  const results = await executeEnvironmentPlan(ctx, { manifest: { bundles: ['alpha'] }, actions: [] })
  assert.equal(results.length, 1)
  assert.equal(results[0].ok, false)
  assert.equal(results[0].error, 'enable denied')
  fs.rmSync(dir, { recursive: true, force: true })
})

// ---------- concurrency ----------
test('40 concurrent status/preview calls stay consistent and read-only', async () => {
  const dir = tmpProfile({ demo: '^1.0.0' }, { demo: '1.0.0' })
  const before = fs.readFileSync(path.join(dir, 'package.json'), 'utf8')
  const h = harness({ dir })
  const jobs = []
  for (let i = 0; i < 40; i++) {
    jobs.push(i % 2 === 0
      ? h.tools.get('capyclaw_status').execute({})
      : h.tools.get('capyclaw_sync').execute({ platform: ['windows', 'macos', 'linux'][i % 3] }))
  }
  const results = await Promise.all(jobs)
  for (const [i, r] of results.entries()) {
    if (i % 2 === 0) assert.equal(r.platform, detectPlatform())
    else { assert.equal(r.mode, 'preview'); assert.equal(r.platform, ['windows', 'macos', 'linux'][i % 3]) }
  }
  assert.equal(h.calls.length, 0)
  assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'), before)
  h.dispose()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('20 concurrent exports to distinct paths produce identical manifests', async () => {
  const dir = tmpProfile({ a: '^1.0.0' }, { a: '1.2.3' })
  const h = harness({ dir, bundles: [{ name: 'a', enabled: true }] })
  const outs = Array.from({ length: 20 }, (_, i) => path.join(dir, `out-${i}.json`))
  await Promise.all(outs.map((outputPath) => h.tools.get('capyclaw_export_environment').execute({ outputPath })))
  const contents = outs.map((p) => fs.readFileSync(p, 'utf8'))
  assert.ok(contents.every((c) => c === contents[0]))
  h.dispose()
  fs.rmSync(dir, { recursive: true, force: true })
})

// ---------- registration/disposal leak stress ----------
test('500 apply/dispose cycles leave no registered tools and tolerate double dispose', () => {
  const tools = new Map()
  const ctx = {
    profileContext: { dir: null },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    pluginManager: { async listBundles() { return [] } },
  }
  for (let i = 0; i < 500; i++) {
    const dispose = apply(ctx)
    assert.equal(tools.size, 10) // setup/manifest/health/plugin_log/status/export/sync/apps/app_install/app_uninstall
    dispose()
    assert.equal(tools.size, 0)
    dispose() // double dispose must be safe
    assert.equal(tools.size, 0)
  }
})

test('createEnvironmentManifest round-trips through normalize 100 times without drift', () => {
  const packages = [{ name: 'a', spec: 'a@1.0.0' }, { name: '@s/b', spec: '@s/b@2.0.0', platforms: ['linux'], required: false }]
  let current = createEnvironmentManifest({ name: 'round', dshVersion: '0.2.0', packages, bundles: ['a'] })
  for (let i = 0; i < 100; i++) {
    const next = normalizeEnvironmentManifest(JSON.parse(JSON.stringify(current)))
    assert.deepEqual(next, current)
    current = next
  }
})

test('planner protects machine-local dev packages on every platform and even with allowUpgrade', () => {
  const manifest = { schemaVersion: 1, name: 'm', packages: [
    { name: 'dev', spec: 'dev@1.0.0' },
    { name: 'fresh', spec: 'fresh@2.0.0' },
  ], bundles: [] }
  for (const platform of ['windows', 'macos', 'linux', 'unsupported']) {
    for (const allowUpgrade of [false, true]) {
      const plan = planEnvironment({ manifest, platform, installed: { dev: null }, local: { dev: 'link:C:/dev/checkout' }, allowUpgrade })
      const dev = plan.actions.find((a) => a.name === 'dev')
      assert.equal(dev.action, 'keep', `${platform}/${allowUpgrade}`)
      assert.equal(dev.local, true)
      assert.equal(dev.current, 'link:C:/dev/checkout')
      assert.equal(dev.destructive, false)
      assert.deepEqual(plan.localPackages, [{ name: 'dev', spec: 'link:C:/dev/checkout' }])
      const fresh = plan.actions.find((a) => a.name === 'fresh')
      if (platform === 'unsupported') assert.equal(fresh, undefined)
      else assert.equal(fresh.action, 'install')
    }
  }
})
