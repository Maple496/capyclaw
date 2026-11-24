import test from 'node:test'
import assert from 'node:assert/strict'
import { createEnvironmentManifest, detectPlatform, normalizeEnvironmentManifest, planEnvironment } from '../lib/environment.mjs'

const manifest = {
  schemaVersion: 1,
  name: 'portable',
  dsh: {},
  packages: [
    { name: 'common', spec: 'common@1.0.0' },
    { name: 'win-only', spec: 'win-only@1.0.0', platforms: ['windows'] },
  ],
  bundles: [],
}

test('detects supported desktop operating systems', () => {
  assert.equal(detectPlatform('win32'), 'windows')
  assert.equal(detectPlatform('darwin'), 'macos')
  assert.equal(detectPlatform('linux'), 'linux')
  assert.equal(detectPlatform('freebsd'), 'unsupported')
})

test('plans only packages for the detected target platform', () => {
  const plan = planEnvironment({ manifest, platform: 'macos' })
  assert.deepEqual(plan.actions.map((item) => item.name), ['common'])
  assert.equal(plan.skipped[0].name, 'win-only')
  assert.equal(plan.ready, true)
})

test('requires explicit permission before changing installed versions', () => {
  const blocked = planEnvironment({ manifest, platform: 'linux', installed: { common: 'common@0.9.0' } })
  assert.equal(blocked.ready, false)
  assert.equal(blocked.actions[0].action, 'version-change')
  const allowed = planEnvironment({ manifest, platform: 'linux', installed: { common: 'common@0.9.0' }, allowUpgrade: true })
  assert.equal(allowed.ready, true)
})

test('compares actual installed versions with exact requested versions', () => {
  const ranged = { ...manifest, packages: [{ name: 'common', spec: 'common@^1.0.0' }] }
  const current = planEnvironment({ manifest: ranged, platform: 'linux', installed: { common: 'common@1.2.3' } })
  assert.equal(current.actions[0].action, 'version-change')
  assert.equal(current.ready, false)
  const exact = planEnvironment({ manifest, platform: 'linux', installed: { common: 'common@1.0.0' } })
  assert.equal(exact.actions[0].action, 'keep')
})

test('validates exact semver forms including prereleases', () => {
  const prerelease = { ...manifest, packages: [{ name: 'common', spec: 'common@1.0.0-rc.2' }] }
  assert.equal(planEnvironment({ manifest: prerelease, installed: { common: 'common@1.0.0-rc.2' } }).actions[0].action, 'keep')
  const invalid = { ...manifest, packages: [{ name: 'common', spec: 'common@01.0.0' }] }
  assert.equal(planEnvironment({ manifest: invalid, installed: { common: 'common@1.0.0' } }).actions[0].action, 'version-change')
})

test('rejects malformed manifests and duplicate package names', () => {
  assert.throws(() => normalizeEnvironmentManifest({ schemaVersion: 2, packages: [] }), /schemaVersion/)
  assert.throws(() => normalizeEnvironmentManifest({ ...manifest, packages: [manifest.packages[0], manifest.packages[0]] }), /Duplicate/)
  const ranged = { ...manifest, packages: [{ name: 'common', spec: 'common@^1.0.0' }] }
  const blocked = planEnvironment({ manifest: ranged, platform: 'linux' })
  assert.equal(blocked.ready, false)
  assert.match(blocked.blockers[0], /exact package@version/)
})

test('creates portable manifests without machine paths or host-derived names', () => {
  const exported = createEnvironmentManifest({ packages: [{ name: 'pkg', spec: 'pkg@1.2.3' }], platform: 'linux' })
  assert.equal(exported.name, 'Exported DSH profile')
  assert.equal(exported.packages[0].platforms.includes('linux'), true)
  assert.equal(JSON.stringify(exported).includes('C:\\Users'), false)
})
