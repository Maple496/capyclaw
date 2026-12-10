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

// --- providers that are about to be installed (2026-12-10) --------------------------------
//
// A fresh machine has no provider on disk, so `providedMembers` (which reads the installed
// package.json) knows nothing yet. Without the snapshot the batch installs the framework AND a
// second top-level copy of every member — including the top-bar tab host. These tests pin the
// two decisions that make a single batch safe.

const shipped = {
  schemaVersion: 1,
  name: 'shipped shape',
  dsh: {},
  bundles: [],
  packages: [
    { name: 'framework', spec: 'framework@2.0.0', provider: true },
    { name: 'core', spec: 'core@2.3.4' },
    { name: 'tab-host', spec: 'tab-host@1.0.0' },
    { name: 'app-suite', spec: 'app-suite@1.0.0' },
  ],
}
const memberSnapshot = new Map([['framework', ['core', 'tab-host', 'installer-not-in-manifest']]])

test('a provider installed by this batch makes its members provided instead of installing them twice', () => {
  // The installer itself is always installed and is also a framework member: it must not be read
  // as "a member is already there, so skip the framework".
  const plan = planEnvironment({
    manifest: shipped,
    platform: 'linux',
    installed: { 'installer-not-in-manifest': 'installer-not-in-manifest@1.0.0' },
    providerMembers: memberSnapshot,
  })
  assert.equal(plan.actions.find((a) => a.name === 'framework').action, 'install')
  for (const member of ['core', 'tab-host']) {
    const action = plan.actions.find((a) => a.name === member)
    assert.equal(action.action, 'keep', `${member} must not be installed again`)
    assert.equal(action.provided, 'framework')
    assert.equal(action.pending, true, `${member} is provided only after the framework installs`)
    assert.equal(action.duplicate, false)
  }
  // Something the framework does not carry is still installed normally.
  assert.equal(plan.actions.find((a) => a.name === 'app-suite').action, 'install')
  assert.equal(plan.ready, true)
})

test('a provider ADOPTS a profile that predates it: install the carrier, then drop the standalone copies', () => {
  // Older profiles have the members installed one by one and no provider at all — that is exactly
  // the shape that has no top-bar tab host (its top bar reports "宿主标签服务未就绪"). Installing
  // the provider on top would run two copies of every member, so the plan migrates in one batch:
  // the carrier install comes first, then the standalone copies it supersedes are removed. The
  // removal is destructive and carries `supersededBy` so a failed install skips it (see
  // executeEnvironmentPlan).
  const plan = planEnvironment({
    manifest: shipped,
    platform: 'linux',
    installed: { core: 'core@2.3.4' },
    providerMembers: memberSnapshot,
  })
  assert.equal(plan.actions.find((a) => a.name === 'framework').action, 'install')
  const core = plan.actions.find((a) => a.name === 'core')
  assert.equal(core.action, 'remove')
  assert.equal(core.destructive, true)
  assert.equal(core.supersededBy, 'framework')
  // Never before the carrier: the profile must not lose a member it cannot get back yet.
  const order = plan.actions.map((a) => a.name)
  assert.ok(order.indexOf('framework') < order.indexOf('core'), `carrier must be installed first: ${order.join(' > ')}`)
  // The member row no longer claims to be provided — it is leaving.
  assert.equal(core.provided, undefined)
  assert.ok(!plan.skipped.some((s) => s.name === 'framework' && s.reason === 'members-installed'))
  assert.equal(plan.ready, true)
})

test('a machine-local member link is kept as-is and keeps the provider OUT of the plan', () => {
  // A dev checkout is not ours to unlink, so it is neither removed nor claimed as provided: the
  // `local` check runs before the provider logic and keeps the link exactly as it is. Because the
  // link already brings that plugin up, installing the framework beside it would insert the same
  // plugin a second time (the framework patch carries every member by name), so the provider is
  // reported as carried by local checkouts instead of being installed.
  const plan = planEnvironment({
    manifest: shipped,
    platform: 'linux',
    installed: { core: null },
    local: { core: 'file:../core' },
    providerMembers: memberSnapshot,
  })
  const core = plan.actions.find((a) => a.name === 'core')
  assert.equal(core.action, 'keep')
  assert.equal(core.local, true)
  const framework = plan.actions.find((a) => a.name === 'framework')
  assert.equal(framework.action, 'keep', 'the framework must not be installed on top of a dev link')
  assert.equal(framework.localProvider, true)
  assert.deepEqual(framework.localMembers, ['core'])
  assert.ok(!plan.actions.some((a) => a.supersededBy === 'framework'))
  assert.equal(plan.ready, true)
})

test('the provider installs normally once no member is machine-local any more', () => {
  // The dev link is gone (unlinked checkout), so nothing carries the members locally and the
  // framework is the install that brings the tab host back.
  const plan = planEnvironment({
    manifest: shipped,
    platform: 'linux',
    installed: { core: 'core@2.3.4' },
    providerMembers: memberSnapshot,
  })
  assert.equal(plan.actions.find((a) => a.name === 'framework').action, 'install')
  assert.ok(!plan.actions.some((a) => a.localProvider))
})

test('without a member snapshot the planner keeps the old per-member behavior', () => {
  // No snapshot = no knowledge about what the provider carries. The planner must not guess: it
  // installs the members (the provider is installed too, but nothing claims to provide them).
  const plan = planEnvironment({ manifest: shipped, platform: 'linux', installed: {} })
  assert.equal(plan.actions.find((a) => a.name === 'core').action, 'install')
  assert.equal(plan.actions.find((a) => a.name === 'framework').action, 'install')
})