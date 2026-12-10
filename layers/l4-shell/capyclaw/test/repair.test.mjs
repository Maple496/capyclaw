import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { executeEnvironmentPlan, executeRepair, inspectHealth } from '../index.js'
import { MANIFEST } from '../manifest.js'
import { FRAMEWORK_MEMBERS } from '../lib/framework-members.mjs'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- disk-profile helpers (repair reconciles the shipped manifest against real disk state) ----
function tmpProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cenv-repair-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'test-profile', dependencies: {}, dsh: { profile: { bundles: [] } } }), 'utf8')
  return dir
}
function setProfile(dir, deps, bundles) {
  const file = path.join(dir, 'package.json')
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  j.dependencies = deps
  j.dsh = { profile: { bundles } }
  fs.writeFileSync(file, JSON.stringify(j), 'utf8')
}
function installPkg(dir, name, version) {
  const d = path.join(dir, 'node_modules', name)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version }), 'utf8')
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
const verOf = (p) => p.spec.slice(p.name.length + 1)
const WIN = MANIFEST.packages.filter((p) => p.platforms.includes('windows'))
const PICK = WIN.filter((p) => p.platforms.includes('macos') && p.platforms.includes('linux')).slice(0, 4)
// Managed rows the framework does NOT carry (and not the framework itself). A framework member
// installed standalone is now an adoption MIGRATION (the framework installs and takes it over), so
// it never reaches the plain install/enable path these tests are about.
const FRAMEWORK_SET = new Set(FRAMEWORK_MEMBERS['@capyclaw/framework'] || [])
const PLAIN = WIN.filter((p) => p.optional !== true && !FRAMEWORK_SET.has(p.name) && p.name !== '@capyclaw/framework')

// A recording manager. `blocked` names refuse removeBundle until they are disabled in this
// profile (mirrors the real bundle-in-use conflict that autoStop resolves). `plugins` enables
// liveness verification when provided.
function repairManager({ rows = [], plugins = null, blocked = [] } = {}) {
  const calls = []
  const disabled = new Set()
  const enabled = new Set(rows.filter((r) => r.enabled).map((r) => r.name))
  const mgr = {
    calls,
    async listBundles() { return rows.map((r) => ({ ...r, enabled: enabled.has(r.name) })) },
    async installBundle(spec) { calls.push(['install', spec]); return { application: 'applied' } },
    async updateBundle(name, version) { calls.push(['update', name, version]); return { result: { application: 'applied' } } },
    async removeBundle(name) {
      calls.push(['remove', name])
      if (blocked.includes(name) && !disabled.has(name)) return { application: 'failed', error: { code: 'bundle-in-use', diagnostic: 'bundle is running' } }
      return { application: 'applied' }
    },
    async setBundleEnabled(name, on) { calls.push(['enable', name, on]); if (on) enabled.add(name); else disabled.add(name); return { application: 'applied' } },
    async setPluginEnabled(id, on) { calls.push(['plugin', id, on]); return { application: 'applied' } },
  }
  if (plugins) mgr.listPlugins = async () => plugins
  return mgr
}

// ---------- autoStop: resolve a running-bundle conflict during repair ----------
test('autoStop disables a bundle-in-use conflict then retries the remove', async () => {
  const mgr = repairManager({ blocked: ['hot'] })
  const plan = { manifest: { bundles: [] }, actions: [{ name: 'hot', action: 'remove' }] }
  const results = await executeEnvironmentPlan({ pluginManager: mgr }, plan, { autoStop: true })
  assert.equal(results[0].ok, true)
  assert.deepEqual(mgr.calls, [['remove', 'hot'], ['enable', 'hot', false], ['remove', 'hot']])
})

test('autoStop only disables the specific conflicting bundle, never unrelated plugins', async () => {
  const mgr = repairManager({ blocked: ['hot'] })
  const plan = { manifest: { bundles: [] }, actions: [{ name: 'hot', action: 'remove' }, { name: 'innocent', action: 'keep' }] }
  await executeEnvironmentPlan({ pluginManager: mgr }, plan, { autoStop: true })
  assert.ok(mgr.calls.every((c) => c[0] !== 'enable' || (c[1] === 'hot' && c[2] === false)))
})

test('agent apply (autoStop=false) never auto-disables; reports a stop-bundle manual step', async () => {
  const mgr = repairManager({ blocked: ['hot'] })
  const plan = { manifest: { bundles: [] }, actions: [{ name: 'hot', action: 'remove' }] }
  const results = await executeEnvironmentPlan({ pluginManager: mgr }, plan, {})
  assert.equal(results[0].ok, false)
  assert.equal(results[0].manual.kind, 'stop-bundle')
  assert.ok(!mgr.calls.some((c) => c[0] === 'enable'))
})

test('autoStop also unblocks a downgrade whose old version is running', async () => {
  const mgr = repairManager({ blocked: ['down'] })
  const plan = { manifest: { bundles: [] }, actions: [{ name: 'down', spec: 'down@1.0.0', action: 'version-change', direction: 'downgrade' }] }
  const results = await executeEnvironmentPlan({ pluginManager: mgr }, plan, { autoStop: true })
  assert.equal(results[0].ok, true)
  assert.ok(mgr.calls.some((c) => c[0] === 'enable' && c[1] === 'down' && c[2] === false))
  assert.ok(mgr.calls.some((c) => c[0] === 'install' && c[1] === 'down@1.0.0'))
})

test('a stop-profile conflict (no HMR) stays a restart manual step even with autoStop', async () => {
  const calls = []
  const mgr = {
    async listBundles() { return [] },
    async removeBundle(name) { calls.push(['remove', name]); return { application: 'failed', error: { code: 'stop-profile' } } },
    async setBundleEnabled(name, on) { calls.push(['enable', name, on]); return { application: 'applied' } },
  }
  const plan = { manifest: { bundles: [] }, actions: [{ name: 'hot', action: 'remove' }] }
  const results = await executeEnvironmentPlan({ pluginManager: mgr }, plan, { autoStop: true })
  assert.equal(results[0].ok, false)
  assert.equal(results[0].manual.kind, 'restart')
})

// ---------- executeRepair: full reconciliation ----------
test('executeRepair installs missing AND enables disabled manifest deps (全部同步版本 + 全部启用)', async () => {
  const [A, B, C] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    // Reconcile the FULL manifest: install every Windows package at its pin except C (missing),
    // and enable all except B (installed but disabled). A stays installed+enabled (running).
    const deps = {}; const bundles = []
    for (const p of WIN) {
      if (p.name === C.name) continue
      installPkg(dir, p.name, verOf(p)); deps[p.name] = p.spec
      if (p.name !== B.name) bundles.push(p.name)
    }
    setProfile(dir, deps, bundles)
    const rows = WIN.filter((p) => p.name !== C.name).map((p) => ({ name: p.name, enabled: p.name !== B.name, installed: verOf(p), availability: 'profile', rows: [] }))
    const mgr = repairManager({ rows })
    let total = -1
    const results = await executeRepair({ pluginManager: mgr, profileContext: { dir } }, { setTotal: (n) => { total = n } })
    // 1 install (C) + 1 enable (B): repair = sync all versions + enable all manifest deps.
    assert.equal(total, 2)
    assert.ok(results.every((r) => r.ok))
    assert.ok(mgr.calls.some((c) => c[0] === 'install' && c[1] === C.spec))
    assert.ok(mgr.calls.some((c) => c[0] === 'enable' && c[1] === B.name && c[2] === true))
  })
})

test('executeRepair is idempotent: a reconciled profile yields no mutations', async () => {
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    // Install + enable every Windows-applicable manifest package at its exact pin.
    const deps = {}; const bundles = []
    for (const p of WIN) { installPkg(dir, p.name, verOf(p)); deps[p.name] = p.spec; bundles.push(p.name) }
    setProfile(dir, deps, bundles)
    const rows = WIN.map((p) => ({ name: p.name, enabled: true, installed: verOf(p), availability: 'profile', rows: [] }))
    const mgr = repairManager({ rows })
    let total = -1
    const results = await executeRepair({ pluginManager: mgr, profileContext: { dir } }, { setTotal: (n) => { total = n } })
    assert.equal(total, 0)
    assert.equal(results.length, 0)
    assert.equal(mgr.calls.length, 0)
    const h = await inspectHealth({ pluginManager: mgr, profileContext: { dir } })
    assert.equal(h.needsRepair, false)
    assert.equal(h.needsActivate, false)
  })
})

test('executeRepair with allowVersionChange=false keeps wrong versions but still installs missing and enables disabled', async () => {
  const [A, B, C] = PLAIN
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, '0.0.1'); installPkg(dir, B.name, verOf(B)) // A wrong version, B disabled
    setProfile(dir, { [A.name]: A.spec, [B.name]: B.spec }, [A.name])
    const mgr = repairManager({ rows: [{ name: A.name, enabled: true, installed: '0.0.1', availability: 'profile', rows: [] }, { name: B.name, enabled: false, installed: verOf(B), availability: 'profile', rows: [] }] })
    const results = await executeRepair({ pluginManager: mgr, profileContext: { dir } }, { allowVersionChange: false })
    assert.ok(results.every((r) => r.ok))
    assert.ok(!mgr.calls.some((c) => c[0] === 'update' || c[0] === 'install' && c[1] === A.spec)) // A not upgraded
    assert.ok(mgr.calls.some((c) => c[0] === 'install' && c[1] === C.spec)) // C still installed
    assert.ok(mgr.calls.some((c) => c[0] === 'enable' && c[1] === B.name && c[2] === true)) // disabled B enabled (全部启用)
  })
})

test('executeRepair brings up an enabled-but-failed dep that has a live entry', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A))
    setProfile(dir, { [A.name]: A.spec }, [A.name]) // enabled, but its fiber failed -> pending
    const rows = [{ name: A.name, enabled: true, installed: verOf(A), availability: 'profile', rows: [{ rowId: 'r1', entryId: 'entry-a' }] }]
    const plugins = [{ entryId: 'entry-a', fiberPhase: 'failed', diagnostic: 'boom' }]
    const mgr = repairManager({ rows, plugins })
    const results = await executeRepair({ pluginManager: mgr, profileContext: { dir } }, {})
    // The failed fiber is restarted via a disable/enable toggle of its live entry.
    assert.ok(mgr.calls.some((c) => c[0] === 'plugin' && c[1] === 'entry-a' && c[2] === false))
    assert.ok(mgr.calls.some((c) => c[0] === 'plugin' && c[1] === 'entry-a' && c[2] === true))
    assert.ok(results.some((r) => r.name === A.name && r.action === 'activate'))
  })
})

test('executeRepair leaves a no-live-entry pending dep honestly pending (needs host restart)', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A))
    setProfile(dir, { [A.name]: A.spec }, [A.name]) // enabled but no live entry at all
    const rows = [{ name: A.name, enabled: true, installed: verOf(A), availability: 'profile', rows: [] }]
    const plugins = [] // no entries -> liveness verified, but A has no entry -> pending, not restartable
    const mgr = repairManager({ rows, plugins })
    const results = await executeRepair({ pluginManager: mgr, profileContext: { dir } }, {})
    assert.ok(!mgr.calls.some((c) => c[0] === 'plugin')) // never toggles a non-existent entry
    assert.ok(!results.some((r) => r.action === 'activate' && !r.ok)) // not counted as a repair failure
    const h = await inspectHealth({ pluginManager: mgr, profileContext: { dir } })
    assert.ok(h.pending.includes(A.name))
  })
})
