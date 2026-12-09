import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createEnvironmentManifest,
  normalizeEnvironmentManifest,
  planEnvironment,
  providedMembers,
} from '../lib/environment.mjs'

// The contract this file pins down: a provider bundle (the environment framework) already carries
// other listed packages INSIDE itself, so a member must never be installed again — a second
// top-level copy runs the same plugins twice (two tool-host / service-host registries) and
// "repairing" it is exactly that bug. The member list comes from the installed provider's own
// declaration (dsh.framework.members), never from a second list in the manifest.

const BASE = {
  schemaVersion: 1,
  name: 'test environment',
  dsh: {},
  bundles: [],
  packages: [
    { name: 'framework', spec: 'framework@1.0.0', optional: true, provider: true },
    { name: 'core', spec: 'core@2.3.4' },
    { name: 'suite-a', spec: 'suite-a@1.0.0' },
  ],
}

const installedFramework = { framework: 'framework@1.0.0' }
const frameworkPackage = { dsh: { framework: { members: ['core'] } } }

function planFor({ platform = 'linux', installed = {}, local = {}, provided } = {}) {
  return planEnvironment({
    manifest: BASE,
    platform,
    installed,
    local,
    provided: provided ?? providedMembers({ packages: normalizeEnvironmentManifest(BASE).packages, installed, readPackage: () => frameworkPackage }),
  })
}

test('a member carried by an installed provider is kept, never installed again', () => {
  const plan = planFor({ installed: installedFramework })
  const core = plan.actions.find((a) => a.name === 'core')
  assert.equal(core.action, 'keep')
  assert.equal(core.provided, 'framework')
  assert.equal(core.duplicate, false)
  // The framework itself is present, so it is kept like any other installed optional package.
  assert.equal(plan.actions.find((a) => a.name === 'framework').action, 'keep')
  // A normal package is untouched by the provider rule.
  assert.equal(plan.actions.find((a) => a.name === 'suite-a').action, 'install')
  assert.equal(plan.ready, true)
})

test('a fresh profile without the provider still installs the members', () => {
  // The framework is optional and absent: it is skipped, and the members must be installed
  // normally — this is the pre-framework behavior and it must not regress.
  const plan = planFor({ installed: {} })
  assert.equal(plan.actions.find((a) => a.name === 'core').action, 'install')
  assert.equal(plan.actions.find((a) => a.name === 'framework'), undefined)
  assert.ok(plan.skipped.some((s) => s.name === 'framework' && s.reason === 'optional'))
})

test('a provider that is declared but not on disk provides nothing', () => {
  // package.json declares it, but its package.json cannot be read (half-installed profile):
  // members must fall back to ordinary installs instead of being silently "provided".
  const provided = providedMembers({
    packages: normalizeEnvironmentManifest(BASE).packages,
    installed: { framework: null },
    readPackage: () => null,
  })
  assert.equal(provided.size, 0)
  const plan = planFor({ installed: { framework: null }, provided })
  assert.equal(plan.actions.find((a) => a.name === 'core').action, 'install')
})

test('a member installed at top level next to the provider is reported as a duplicate, not removed', () => {
  const plan = planFor({ installed: { framework: 'framework@1.0.0', core: 'core@2.3.4' } })
  const core = plan.actions.find((a) => a.name === 'core')
  assert.equal(core.action, 'keep')
  assert.equal(core.duplicate, true)
  assert.equal(core.destructive, false)
  // Two live copies cannot be fixed automatically, so the plan must stay "ready" (nothing to
  // install/remove) and the duplicate is surfaced by the health payload instead.
  assert.equal(plan.ready, true)
})

test('a provided member is never version-changed, even when its pin differs', () => {
  const manifest = { ...BASE, packages: BASE.packages.map((p) => (p.name === 'core' ? { ...p, spec: 'core@9.9.9' } : p)) }
  const provided = new Map([['core', 'framework']])
  const plan = planEnvironment({
    manifest,
    platform: 'linux',
    installed: { framework: 'framework@1.0.0' },
    provided,
    allowUpgrade: true,
  })
  const core = plan.actions.find((a) => a.name === 'core')
  assert.equal(core.action, 'keep')
  assert.equal(core.provided, 'framework')
})

test('the member list is read from the installed provider, not from the manifest', () => {
  const packages = normalizeEnvironmentManifest(BASE).packages
  const fromProvider = providedMembers({ packages, installed: installedFramework, readPackage: () => ({ dsh: { framework: { members: ['core', '  suite-a  ', 'core', 42] } } }) })
  assert.deepEqual([...fromProvider.entries()], [['core', 'framework'], ['suite-a', 'framework']])
  // A provider that declares no members provides nothing (never "provides everything").
  const none = providedMembers({ packages, installed: installedFramework, readPackage: () => ({}) })
  assert.equal(none.size, 0)
})

test('the provider flag survives export/import', () => {
  const exported = createEnvironmentManifest({ name: 'x', packages: BASE.packages })
  assert.equal(exported.packages.find((p) => p.name === 'framework').provider, true)
  assert.equal(exported.packages.find((p) => p.name === 'core').provider, false)
  // Import normalization keeps the flag too, so a round-tripped profile cannot start installing
  // members that the framework already carries.
  assert.equal(normalizeEnvironmentManifest(JSON.parse(JSON.stringify(exported))).packages.find((p) => p.name === 'framework').provider, true)
})