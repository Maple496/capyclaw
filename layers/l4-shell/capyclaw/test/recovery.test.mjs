import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { executeEnvironmentPlan, executeEnable } from '../index.js'

// Fault-recovery suite: the desktop (HMR) failure modes reported by real users —
// `already-installed` (a half-finished prior run left the dep declared) and
// `operation-error: service "X" has been registered` (a suite already brought the member
// plugin up, so installBundle's enable step collides). Recovery must re-read real state and
// report success ONLY when the goal is genuinely met, repair a wrong version once, and never
// mask a real failure or throw.
//
// Disk state is supplied through ctx.profileContext.dir (NOT the global DSH_PROFILE_DIR env)
// so tests are independent of process-wide state and safe under any scheduling.

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-recovery-')) }
function setDisk(dir, deps, versions = {}) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps }))
  for (const [name, ver] of Object.entries(versions)) {
    const p = path.join(dir, 'node_modules', name)
    fs.mkdirSync(p, { recursive: true })
    fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ name, version: ver }))
  }
}
// Run fn(dir) with a fresh profile dir, then clean it up. No global env mutation.
async function withDir(fn) {
  const dir = tmpDir()
  try { return await fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
const ctxWith = (m, dir) => ({ pluginManager: m, profileContext: { dir } })

function mkManager(o = {}) {
  const calls = []
  const rows = o.rows || []
  const plugins = o.plugins || []
  // Disabling a bundle really does stop it: the host disposes the fiber, so its entries stop
  // reporting 'active'. Modelled here because liveness is now part of the contract (a cold stop
  // the host does not actually apply is a no-op, not a success).
  const disabled = new Set()
  const rowList = () => (typeof rows === 'function' ? rows() : rows)
  // The real manager returns a fresh result object per call; recovery may annotate it
  // (e.g. surface a stop-bundle error). Clone configured results so shared test fixtures
  // (ALREADY/DUP) are never mutated across tests.
  const clone = (x) => (x && typeof x === 'object' ? structuredClone(x) : x)
  return {
    calls,
    async installBundle(spec) { calls.push(['install', spec]); return clone(typeof o.install === 'function' ? o.install(spec) : (o.install || { application: 'applied' })) },
    async updateBundle(name, ver) { calls.push(['update', name, ver]); return clone(typeof o.update === 'function' ? o.update(name, ver) : (o.update || { result: { application: 'applied' } })) },
    async removeBundle(name) { calls.push(['remove', name]); return clone(typeof o.remove === 'function' ? o.remove(name) : (o.remove || { application: 'applied' })) },
    async listBundles() { calls.push(['listBundles']); if (o.listThrows) throw new Error('inventory boom'); return clone(rowList()) },
    async listPlugins() {
      if (o.pluginsThrow) throw new Error('plugins boom')
      const list = typeof plugins === 'function' ? plugins() : plugins
      if (disabled.size === 0) return list
      // Everything a disabled bundle contributed is gone from the live set.
      const ownedIds = new Set()
      const ownedNames = new Set(disabled)
      for (const r of rowList()) {
        if (!r || !disabled.has(r.name)) continue
        for (const x of Array.isArray(r.rows) ? r.rows : []) {
          if (x?.entryId) ownedIds.add(x.entryId)
          if (x?.moduleName) ownedNames.add(x.moduleName)
        }
      }
      return list.filter((p) => !ownedIds.has(p?.entryId) && !ownedNames.has(p?.moduleName))
    },
    async setBundleEnabled(name, on) {
      calls.push(['enable', name, on])
      const res = clone(typeof o.enable === 'function' ? o.enable(name) : (o.enable || { application: 'applied' }))
      // A refused enable/disable does not change the running state.
      if (res?.application !== 'failed' && res?.application !== 'cancelled') { if (on) disabled.delete(name); else disabled.add(name) }
      return res
    },
    async setPluginEnabled(id, on) { calls.push(['plugin', id, on]); return clone(o.plugin || { application: 'applied' }) },
  }
}
const it = (name, version, action = 'install', extra = {}) => ({ name, spec: `${name}@${version}`, action, current: null, ...extra })
const planOf = (actions, bundles = []) => ({ actions, manifest: { bundles } })
const row = (name, version, entryIds = [], enabled = true) => ({ name, version, enabled, rows: entryIds.map((id) => ({ entryId: id })) })
// A suite-composed member: its standalone bundle row carries NO live entryId, but a live plugin
// entry exists under the bundle's module name (the suite brought it up inside its own fiber).
const suiteRow = (name, version, enabled = true) => ({ name, version, enabled, rows: [{ moduleName: name }] })
const DUP = { application: 'failed', error: { code: 'operation-error', diagnostic: 'ddr0-account (@capyclaw/ddr0-account): Error: service "deepseekAccount" has been registered at <DeepSeekAccount>' } }
const ALREADY = { application: 'failed', error: { code: 'already-installed', diagnostic: 'already installed' } }

test('already-installed with the exact pin on disk is recovered as success (no reinstall)', () => withDir(async (dir) => {
  setDisk(dir, { 'demo-pkg': 'demo-pkg@1.2.3' }, { 'demo-pkg': '1.2.3' })
  const m = mkManager({ install: ALREADY, rows: [row('demo-pkg', '1.2.3')] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('demo-pkg', '1.2.3')]))
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-installed')
  assert.equal(m.calls.filter((c) => c[0] === 'remove').length, 0)
}))

test('already-installed with disk missing but manager row at the exact pin is recovered', () => withDir(async (dir) => {
  const m = mkManager({ install: ALREADY, rows: [row('demo-pkg', '1.2.3')] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('demo-pkg', '1.2.3')]))
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-installed')
}))

test('already-installed at the WRONG version is repaired once via remove+install', () => withDir(async (dir) => {
  const m = mkManager({ install: (spec) => (m.calls.filter((c) => c[0] === 'install').length <= 1 ? ALREADY : { application: 'applied' }), remove: { application: 'applied' }, rows: [row('demo-pkg', '0.9.0')] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('demo-pkg', '1.2.3')]))
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'reinstalled')
  assert.ok(m.calls.some((c) => c[0] === 'remove' && c[1] === 'demo-pkg'))
  assert.ok(m.calls.filter((c) => c[0] === 'install').length >= 2)
}))

test('already-installed wrong version with remove refused stays an honest stop-bundle manual step', () => withDir(async (dir) => {
  const m = mkManager({ install: ALREADY, remove: { application: 'failed', error: { code: 'bundle-in-use', diagnostic: 'in use' } }, rows: [row('demo-pkg', '0.9.0')] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('demo-pkg', '1.2.3')]))
  assert.equal(r[0].ok, false)
  assert.equal(r[0].manual.kind, 'stop-bundle')
}))

test('duplicate-service registration with the exact pin installed is recovered as already-running', () => withDir(async (dir) => {
  setDisk(dir, { '@capyclaw/ddr0-account': '@capyclaw/ddr0-account@0.1.0' }, { '@capyclaw/ddr0-account': '0.1.0' })
  const m = mkManager({ install: DUP, rows: [row('@capyclaw/ddr0-account', '0.1.0')] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('@capyclaw/ddr0-account', '0.1.0')]))
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-running')
}))

test('duplicate-service registration with a live fiber (disk missing) is recovered as already-running', () => withDir(async (dir) => {
  const m = mkManager({ install: DUP, rows: [row('@capyclaw/ddr0-account', '0.1.0', ['e1'])], plugins: [{ entryId: 'e1', fiberPhase: 'active' }] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('@capyclaw/ddr0-account', '0.1.0')]))
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-running')
}))

test('duplicate-service registration NOT installed and NOT live stays a real failure (no false success)', () => withDir(async (dir) => {
  const m = mkManager({ install: DUP, rows: [], plugins: [] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('@capyclaw/ddr0-account', '0.1.0')]))
  assert.equal(r[0].ok, false)
  assert.equal(r[0].recovered, undefined)
  // A service-registration collision is a conflict (not a blind retry): the user gets the
  // offending service name and concrete guidance instead of a generic retry.
  assert.equal(r[0].manual.kind, 'conflict')
  assert.equal(r[0].manual.service, 'deepseekAccount')
}))

// Suite-composed members: live under the suite's fiber, no standalone entryId. Liveness must be
// detected by module name so health/repair treat them as running instead of colliding with them.
test('duplicate-service on a suite-composed member (no entryId, live by module name) is recovered', () => withDir(async (dir) => {
  const m = mkManager({ install: DUP, rows: [suiteRow('@capyclaw/ddr0-account', '0.1.0')], plugins: [{ entryId: 'suite-fiber', moduleName: '@capyclaw/ddr0-account', fiberPhase: 'active' }] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('@capyclaw/ddr0-account', '0.1.0')]))
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-running')
}))

test('install loop skips a dependency already installed at the exact pin AND live (zero install calls)', () => withDir(async (dir) => {
  setDisk(dir, { '@capyclaw/ddr0-account': '@capyclaw/ddr0-account@0.1.0' }, { '@capyclaw/ddr0-account': '0.1.0' })
  const m = mkManager({ rows: [row('@capyclaw/ddr0-account', '0.1.0', ['e1'])], plugins: [{ entryId: 'e1', fiberPhase: 'active' }] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('@capyclaw/ddr0-account', '0.1.0')]))
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-running')
  assert.equal(m.calls.filter((c) => c[0] === 'install').length, 0)
}))

test('install loop skips a suite-composed member already at the exact pin AND live by module name', () => withDir(async (dir) => {
  setDisk(dir, { '@capyclaw/ddr0-account': '@capyclaw/ddr0-account@0.1.0' }, { '@capyclaw/ddr0-account': '0.1.0' })
  const m = mkManager({ rows: [suiteRow('@capyclaw/ddr0-account', '0.1.0')], plugins: [{ entryId: 'suite-fiber', moduleName: '@capyclaw/ddr0-account', fiberPhase: 'active' }] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('@capyclaw/ddr0-account', '0.1.0')]))
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-running')
  assert.equal(m.calls.filter((c) => c[0] === 'install').length, 0)
}))

test('install loop does NOT skip a live dependency at the WRONG version (still repairs)', () => withDir(async (dir) => {
  setDisk(dir, { '@capyclaw/ddr0-account': '@capyclaw/ddr0-account@0.0.9' }, { '@capyclaw/ddr0-account': '0.0.9' })
  const m = mkManager({ rows: [row('@capyclaw/ddr0-account', '0.0.9', ['e1'])], plugins: [{ entryId: 'e1', fiberPhase: 'active' }] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('@capyclaw/ddr0-account', '0.1.0')]))
  assert.equal(m.calls.filter((c) => c[0] === 'install').length, 1)
}))

test('executeEnable skips a suite-composed member already live by module name (zero toggles)', () => withDir(async (dir) => {
  const m = mkManager({ rows: [suiteRow('demo-bundle', '1.0.0')], plugins: [{ entryId: 'suite-fiber', moduleName: 'demo-bundle', fiberPhase: 'active' }] })
  const r = await executeEnable(ctxWith(m, dir), ['demo-bundle'])
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-running')
  assert.equal(m.calls.filter((c) => c[0] === 'enable').length, 0)
}))

test('a genuine non-duplicate operation-error is never masked by recovery', () => withDir(async (dir) => {
  const m = mkManager({ install: { application: 'failed', error: { code: 'operation-error', diagnostic: 'ERR_PNPM_FETCH 500 registry timeout' } }, rows: [] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('demo-pkg', '1.2.3')]))
  assert.equal(r[0].ok, false)
  assert.equal(r[0].recovered, undefined)
}))

test('enable loop recovers a duplicate-service refusal when the bundle is already live', () => withDir(async (dir) => {
  const m = mkManager({ rows: [row('demo-bundle', '1.0.0', ['e1'], false)], plugins: [{ entryId: 'e1', fiberPhase: 'active' }], enable: DUP })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([], ['demo-bundle']))
  const enableResult = r.find((x) => x.action === 'enable')
  assert.equal(enableResult.ok, true)
  assert.equal(enableResult.recovered, 'already-running')
}))

test('executeEnable skips an already-live bundle entirely (idempotent, zero toggles)', () => withDir(async (dir) => {
  const m = mkManager({ rows: [row('demo-bundle', '1.0.0', ['e1'])], plugins: [{ entryId: 'e1', fiberPhase: 'active' }] })
  const r = await executeEnable(ctxWith(m, dir), ['demo-bundle'])
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-running')
  assert.equal(m.calls.filter((c) => c[0] === 'enable').length, 0)
}))

test('executeEnable recovers a duplicate-service refusal via liveness', () => withDir(async (dir) => {
  const m = mkManager({ rows: [row('demo-bundle', '1.0.0', ['e1'], false)], plugins: [{ entryId: 'e1', fiberPhase: 'active' }], enable: DUP })
  const r = await executeEnable(ctxWith(m, dir), ['demo-bundle'])
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-running')
}))

test('recovery survives a throwing listBundles and falls back to the honest failure', () => withDir(async (dir) => {
  const m = mkManager({ install: ALREADY, listThrows: true })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('demo-pkg', '1.2.3')]))
  assert.ok(Array.isArray(r))
  assert.ok(r.every((x) => x.ok === false))
}))

test('recovery survives an unreadable disk profile and uses the manager row version', () => withDir(async (dir) => {
  // package.json is a directory → readJson yields undefined; recovery must fall back to row.version.
  fs.mkdirSync(path.join(dir, 'package.json'), { recursive: true })
  const m = mkManager({ install: ALREADY, rows: [row('demo-pkg', '1.2.3')] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('demo-pkg', '1.2.3')]))
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-installed')
}))

test('a cascade of mixed faults recovers the met goals and keeps the genuine failure honest', () => withDir(async (dir) => {
  setDisk(dir, { 'pkg-a': 'pkg-a@1.0.0', 'pkg-b': 'pkg-b@2.0.0' }, { 'pkg-a': '1.0.0', 'pkg-b': '2.0.0' })
  const m = mkManager({
    install: (spec) => (spec.startsWith('pkg-c@') ? { application: 'failed', error: { code: 'operation-error', diagnostic: 'ERR_PNPM_FETCH 500' } } : (spec.startsWith('pkg-a@') ? DUP : ALREADY)),
    rows: [row('pkg-a', '1.0.0'), row('pkg-b', '2.0.0')],
  })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('pkg-a', '1.0.0'), it('pkg-b', '2.0.0'), it('pkg-c', '3.0.0')]))
  assert.equal(r[0].ok, true); assert.equal(r[0].recovered, 'already-running')
  assert.equal(r[1].ok, true); assert.equal(r[1].recovered, 'already-installed')
  assert.equal(r[2].ok, false); assert.equal(r[2].recovered, undefined)
}))

test('version-change upgrade with a duplicate-service refusal at the exact target is recovered', () => withDir(async (dir) => {
  setDisk(dir, { 'demo-pkg': 'demo-pkg@2.0.0' }, { 'demo-pkg': '2.0.0' })
  const m = mkManager({ update: { result: DUP }, rows: [row('demo-pkg', '2.0.0')] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('demo-pkg', '2.0.0', 'version-change', { direction: 'upgrade' })]))
  assert.equal(r[0].ok, true)
  assert.equal(r[0].recovered, 'already-running')
}))

// Upgrade (native updateBundle) removes the old bundle first; a running bundle refuses that
// remove with bundle-in-use. Repair (autoStop) must disable that one bundle, retry the update,
// and restore its prior enabled state — the same consented reconciliation as remove/replace.
const IN_USE = { application: 'failed', error: { code: 'bundle-in-use', diagnostic: 'other configurations still use components of this bundle' } }
const upgradeItem = (name, want, current) => it(name, want, 'version-change', { direction: 'upgrade', current: `${name}@${current}` })

test('upgrade refused with bundle-in-use is auto-stopped, retried, and re-enabled (repair autoStop)', () => withDir(async (dir) => {
  setDisk(dir, { 'demo-pkg': 'demo-pkg@1.0.0' }, { 'demo-pkg': '1.0.0' })
  let updates = 0
  const m = mkManager({
    update: () => { updates += 1; return updates === 1 ? { step: 'remove', result: IN_USE } : { step: 'install', result: { application: 'applied' } } },
    rows: () => [row('demo-pkg', updates >= 2 ? '1.2.3' : '1.0.0', ['e1'], updates < 2)],
    plugins: [{ entryId: 'e1', fiberPhase: 'active' }],
  })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgradeItem('demo-pkg', '1.2.3', '1.0.0')]), { autoStop: true })
  assert.equal(r[0].ok, true)
  assert.equal(updates, 2)
  assert.ok(m.calls.some((c) => c[0] === 'enable' && c[1] === 'demo-pkg' && c[2] === false), 'must disable the running bundle')
  assert.ok(m.calls.some((c) => c[0] === 'enable' && c[1] === 'demo-pkg' && c[2] === true), 'must restore the prior enabled state')
}))

test('upgrade still in use after auto-stop stays an honest stop-bundle failure (other session holds it)', () => withDir(async (dir) => {
  setDisk(dir, { 'demo-pkg': 'demo-pkg@1.0.0' }, { 'demo-pkg': '1.0.0' })
  const m = mkManager({ update: { step: 'remove', result: IN_USE }, rows: [row('demo-pkg', '1.0.0', ['e1'])], plugins: [{ entryId: 'e1', fiberPhase: 'active' }] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgradeItem('demo-pkg', '1.2.3', '1.0.0')]), { autoStop: true })
  assert.equal(r[0].ok, false)
  assert.equal(r[0].manual.kind, 'stop-bundle')
  assert.equal(m.calls.filter((c) => c[0] === 'update').length, 2)
  assert.ok(m.calls.some((c) => c[0] === 'enable' && c[2] === false))
  assert.ok(!m.calls.some((c) => c[0] === 'enable' && c[2] === true), 'must not re-enable a failed update')
}))

test('upgrade auto-stop does not force-enable a bundle that was previously disabled', () => withDir(async (dir) => {
  setDisk(dir, { 'demo-pkg': 'demo-pkg@1.0.0' }, { 'demo-pkg': '1.0.0' })
  let updates = 0
  const m = mkManager({
    update: () => { updates += 1; return updates === 1 ? { step: 'remove', result: IN_USE } : { step: 'install', result: { application: 'applied' } } },
    rows: () => [row('demo-pkg', updates >= 2 ? '1.2.3' : '1.0.0', [], false)],
  })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgradeItem('demo-pkg', '1.2.3', '1.0.0')]), { autoStop: true })
  assert.equal(r[0].ok, true)
  assert.ok(!m.calls.some((c) => c[0] === 'enable' && c[2] === true), 'a previously disabled bundle stays disabled')
}))

test('upgrade without autoStop keeps the honest manual step (agent apply path never auto-disables)', () => withDir(async (dir) => {
  setDisk(dir, { 'demo-pkg': 'demo-pkg@1.0.0' }, { 'demo-pkg': '1.0.0' })
  const m = mkManager({ update: { step: 'remove', result: IN_USE }, rows: [row('demo-pkg', '1.0.0', ['e1'])], plugins: [{ entryId: 'e1', fiberPhase: 'active' }] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgradeItem('demo-pkg', '1.2.3', '1.0.0')]))
  assert.equal(r[0].ok, false)
  assert.equal(r[0].manual.kind, 'stop-bundle')
  assert.equal(m.calls.filter((c) => c[0] === 'update').length, 1)
  assert.equal(m.calls.filter((c) => c[0] === 'enable').length, 0)
}))

test('upgrade auto-stop whose disable is refused surfaces the actionable refusal (no pointless retry)', () => withDir(async (dir) => {
  setDisk(dir, { 'demo-pkg': 'demo-pkg@1.0.0' }, { 'demo-pkg': '1.0.0' })
  const m = mkManager({
    update: { step: 'remove', result: IN_USE },
    enable: () => ({ application: 'failed', error: { code: 'management-required', diagnostic: 'protected bundle' } }),
    rows: [row('demo-pkg', '1.0.0', ['e1'])],
    plugins: [{ entryId: 'e1', fiberPhase: 'active' }],
  })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgradeItem('demo-pkg', '1.2.3', '1.0.0')]), { autoStop: true })
  assert.equal(r[0].ok, false)
  assert.equal(r[0].error.code, 'management-required')
  assert.equal(r[0].manual.kind, 'blocked')
  assert.equal(m.calls.filter((c) => c[0] === 'update').length, 1)
}))

test('a refused removal is never recovered into success', () => withDir(async (dir) => {
  const m = mkManager({ remove: { application: 'failed', error: { code: 'bundle-in-use', diagnostic: 'in use' } }, rows: [row('demo-pkg', '1.0.0')] })
  const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('demo-pkg', '1.0.0', 'remove')]))
  assert.equal(r[0].ok, false)
  assert.equal(r[0].recovered, undefined)
  assert.equal(r[0].manual.kind, 'stop-bundle')
}))

test('no manager yields a clean manager-unavailable result, never a throw', async () => {
  const r = await executeEnvironmentPlan({}, planOf([it('demo-pkg', '1.2.3')]))
  assert.equal(r[0].ok, false)
  assert.equal(r[0].error.code, 'manager-unavailable')
})

test('recoverEnable does not fabricate success for a non-duplicate enable failure', () => withDir(async (dir) => {
  const m = mkManager({ rows: [row('demo-bundle', '1.0.0', [], false)], enable: { application: 'failed', error: { code: 'operation-error', diagnostic: 'ERR_PNPM_FETCH 500' } } })
  const r = await executeEnable(ctxWith(m, dir), ['demo-bundle'])
  assert.equal(r[0].ok, false)
  assert.equal(r[0].recovered, undefined)
}))

// Seeded fuzz: recovery must NEVER throw and must never claim success without evidence.
function mulberry32(a) { return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }
test('300 seeded fault combinations: recovery never throws and never fabricates success', () => withDir(async (dir) => {
  const rand = mulberry32(20261124)
  const pick = (arr) => arr[Math.floor(rand() * arr.length)]
  const codes = ['already-installed', 'operation-error', 'not-bundle', 'incompatible-version', 'management-required']
  const diags = ['', 'ERR_PNPM_FETCH 500', 'service "x" has been registered at <X>', 'already registered', 'network timeout']
  for (let i = 0; i < 300; i += 1) {
    const want = '1.0.0'
    const diskVer = pick([null, '1.0.0', '0.9.0', '2.0.0'])
    const rowVer = pick([null, '1.0.0', '0.9.0'])
    const live = rand() < 0.3
    const code = pick(codes)
    const diag = pick(diags)
    const install = { application: 'failed', error: { code, diagnostic: diag } }
    // reset disk for this iteration
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true })
    if (diskVer) setDisk(dir, { 'fz-pkg': 'fz-pkg@' + diskVer }, { 'fz-pkg': diskVer })
    const m = mkManager({ install, remove: { application: 'applied' }, rows: rowVer ? [row('fz-pkg', rowVer, live ? ['e1'] : [])] : [], plugins: live ? [{ entryId: 'e1', fiberPhase: 'active' }] : [] })
    m.installBundle = async (spec) => { m.calls.push(['install', spec]); return m.calls.filter((c) => c[0] === 'install').length <= 1 ? install : { application: 'applied' } }
    const r = await executeEnvironmentPlan(ctxWith(m, dir), planOf([it('fz-pkg', want)]))
    assert.ok(Array.isArray(r) && r.length >= 1, 'must return results')
    const res = r[0]
    if (res.ok && res.recovered === 'already-installed') assert.ok(diskVer === want || rowVer === want, 'already-installed needs exact version evidence')
    if (res.ok && res.recovered === 'already-running') assert.ok(diskVer === want || rowVer === want || live, 'already-running needs version or live evidence')
    if (res.ok && res.recovered === 'reinstalled') assert.ok(code === 'already-installed', 'reinstall only for already-installed')
  }
}))
