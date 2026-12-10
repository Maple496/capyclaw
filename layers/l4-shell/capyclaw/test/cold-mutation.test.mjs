import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { executeEnvironmentPlan, manualActionFor } from '../index.js'

// Cold-mutation contract (2026-11-25 desktop crash): core service/suite bundles mount global
// webserver prefixes; re-applying their OLD code live (manager updateBundle rollback, or an
// enable after a failed mutation) lets a duplicate-prefix rejection escape as a cordis fatal
// load failure that kills the host. The wizard must therefore disable a live core bundle
// BEFORE the mutation, re-enable only after success, and convert a bailed live re-enable into
// an honest restart-required instead of retrying live. Non-core packages keep the old path.

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-cold-')) }
function setDisk(dir, deps, versions = {}) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps }))
  for (const [name, ver] of Object.entries(versions)) {
    const p = path.join(dir, 'node_modules', name)
    fs.mkdirSync(p, { recursive: true })
    fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ name, version: ver }))
  }
}
async function withDir(fn) {
  const dir = tmpDir()
  try { return await fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
const ctxWith = (m, dir) => ({ pluginManager: m, profileContext: { dir } })
// The app-carrying suite is @capyclaw/framework since 2026-12-09 (the old
// @capyclaw/capyclaw-suite app was retired; its workbenches moved into the framework).
const SUITE = '@capyclaw/framework'

// Manager mock with a mutable bundle inventory so enable/disable transitions are observable.
function mkManager(o = {}) {
  const calls = []
  const state = { rows: (o.rows || []).map((r) => ({ ...r })) }
  const clone = (x) => (x && typeof x === 'object' ? structuredClone(x) : x)
  return {
    calls,
    state,
    async installBundle(spec) {
      calls.push(['install', spec])
      const name = spec.slice(0, spec.lastIndexOf('@'))
      const ver = spec.slice(name.length + 1)
      const res = clone(typeof o.install === 'function' ? o.install(spec) : (o.install || { application: 'applied' }))
      // Real manager semantics: a failed install never leaves the bundle enabled.
      if (res?.application === 'failed' || res?.application === 'cancelled') {
        state.rows = state.rows.filter((r) => r.name !== name)
      } else if (!state.rows.some((r) => r.name === name)) state.rows.push({ name, version: ver, enabled: true })
      return res
    },
    async updateBundle(name, ver) {
      calls.push(['update', name, ver])
      const r = state.rows.find((x) => x.name === name)
      if (r) r.version = ver
      return clone(typeof o.update === 'function' ? o.update(name, ver) : (o.update || { result: { application: 'applied' } }))
    },
    async removeBundle(name) {
      calls.push(['remove', name])
      state.rows = state.rows.filter((r) => r.name !== name)
      return clone(o.remove || { application: 'applied' })
    },
    async listBundles() { calls.push(['listBundles']); return clone(state.rows) },
    async listPlugins() { return clone(o.plugins || []) },
    async setBundleEnabled(name, on) {
      calls.push(['enable', name, on])
      const r = state.rows.find((x) => x.name === name)
      const res = clone(typeof o.enable === 'function' ? o.enable(name, on) : (o.enable || { application: 'applied' }))
      // A failed enable does not persist the selection (real manager semantics).
      if (r && res?.application !== 'failed') r.enabled = on
      return res
    },
    async setPluginEnabled(id, on) { calls.push(['plugin', id, on]); return clone(o.plugin || { application: 'applied' }) },
  }
}
const upgrade = (name, want, have) => ({ name, spec: `${name}@${want}`, action: 'version-change', direction: 'upgrade', current: have })
const planOf = (actions, bundles = []) => ({ actions, manifest: { bundles } })
const enableCalls = (m, name) => m.calls.filter((c) => c[0] === 'enable' && c[1] === name)

test('core suite upgrade disables the live bundle before updateBundle and re-enables after success', () => withDir(async (dir) => {
  setDisk(dir, { [SUITE]: `${SUITE}@0.1.0` }, { [SUITE]: '0.1.0' })
  const m = mkManager({ rows: [{ name: SUITE, version: '0.1.0', enabled: true }] })
  const results = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgrade(SUITE, '0.1.1', '0.1.0')], [SUITE]))
  const seq = m.calls.filter((c) => c[0] !== 'listBundles').map((c) => c[0] === 'enable' ? `enable:${c[2]}` : c[0])
  assert.deepEqual(seq, ['enable:false', 'update', 'enable:true'])
  assert.equal(results[0].ok, true)
  assert.equal(results[0].application, 'applied')
}))

test('core suite upgrade whose live re-enable hits the held prefix reports restart-required, not a live retry', () => withDir(async (dir) => {
  setDisk(dir, { [SUITE]: `${SUITE}@0.1.0` }, { [SUITE]: '0.1.0' })
  const m = mkManager({
    rows: [{ name: SUITE, version: '0.1.0', enabled: true }],
    enable: (name, on) => (on ? { application: 'failed', error: { code: 'operation-error', diagnostic: 'webserver: duplicate prefix route "/capyclaw/capyclaw" has been registered' } } : { application: 'applied' }),
  })
  const results = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgrade(SUITE, '0.1.1', '0.1.0')], [SUITE]))
  assert.deepEqual(enableCalls(m, SUITE).map((c) => c[2]), [false, true])
  const install = results.find((r) => r.action === 'version-change')
  assert.equal(install.application, 'restart-required')
  assert.equal(install.ok, true)
  assert.equal(install.recovered, 'cold-restart')
  // The enable phase must NOT attempt another live enable of the bailed bundle.
  const enablePhase = results.filter((r) => r.action === 'enable')
  assert.equal(enablePhase.length, 1)
  assert.equal(enablePhase[0].application, 'restart-required')
  assert.equal(enablePhase[0].ok, true)
}))

test('failed core mutation is never re-enabled live: enable phase hands over a cold restart', () => withDir(async (dir) => {
  setDisk(dir, { [SUITE]: `${SUITE}@0.1.0` }, { [SUITE]: '0.1.0' })
  const m = mkManager({
    rows: [{ name: SUITE, version: '0.1.0', enabled: true }],
    update: () => ({ result: { application: 'failed', error: { code: 'operation-error', diagnostic: 'ERR_PNPM_FETCH registry unreachable' } } }),
  })
  const results = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgrade(SUITE, '0.1.1', '0.1.0')], [SUITE]))
  // disable happened, but NO enable:true anywhere (rollback/re-enable of old code is the fatal leg).
  assert.deepEqual(enableCalls(m, SUITE).map((c) => c[2]), [false])
  const enablePhase = results.filter((r) => r.action === 'enable')
  assert.equal(enablePhase.length, 1)
  assert.equal(enablePhase[0].application, 'restart-required')
  assert.equal(enablePhase[0].ok, false)
  assert.equal(enablePhase[0].error.code, 'cold-mutation-failed')
}))

test('core suite downgrade disables before remove so the replace never meets a running bundle', () => withDir(async (dir) => {
  setDisk(dir, { [SUITE]: `${SUITE}@0.1.1` }, { [SUITE]: '0.1.1' })
  const m = mkManager({ rows: [{ name: SUITE, version: '0.1.1', enabled: true }] })
  const results = await executeEnvironmentPlan(ctxWith(m, dir), planOf([{ name: SUITE, spec: `${SUITE}@0.1.0`, action: 'version-change', direction: 'downgrade', current: '0.1.1' }], [SUITE]))
  const seq = m.calls.filter((c) => c[0] !== 'listBundles').map((c) => c[0] === 'enable' ? `enable:${c[2]}` : c[0])
  assert.deepEqual(seq, ['enable:false', 'remove', 'install'])
  assert.equal(results[0].ok, true)
}))

test('non-core packages keep the plain live path (no cold stop/restart toggling)', () => withDir(async (dir) => {
  setDisk(dir, { 'demo-pkg': 'demo-pkg@1.0.0' }, { 'demo-pkg': '1.0.0' })
  const m = mkManager({ rows: [{ name: 'demo-pkg', version: '1.0.0', enabled: true }] })
  const results = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgrade('demo-pkg', '1.2.3', '1.0.0')], ['demo-pkg']))
  assert.deepEqual(enableCalls(m, 'demo-pkg'), [])
  assert.equal(m.calls.some((c) => c[0] === 'update'), true)
  assert.equal(results[0].ok, true)
}))

// Stale loader entry URLs: after a layout flip the first live re-enable re-imports the boot-time
// module path (registry inline layout) and fails ENOENT against the new nested layout. The wizard
// must refresh the composition with a SAME-SPEC reinstall (link specs preserved!) and mount live.
const ENOENT_DIAG = 'dsh: warning: 1 entry did not activate / capyclaw-workbench (@capyclaw/capyclaw-workbench): failed to import: Error: ENOENT: no such file or directory, open \'C:\\profile\\node_modules\\@capyclaw\\framework\\node_modules\\@capyclaw\\capyclaw-workbench\\plugin.mjs\''
function staleManager(o = {}) {
  const state = { recomposed: false }
  const m = mkManager({
    rows: [{ name: SUITE, version: '0.1.0', enabled: true }],
    enable: (name, on) => {
      if (on && o.staleImport && !state.recomposed) return { application: 'failed', error: { code: 'operation-error', diagnostic: ENOENT_DIAG } }
      return { application: 'applied' }
    },
    install: (spec) => {
      if (o.brokenInstall) return { application: 'failed', error: { code: 'operation-error', diagnostic: ENOENT_DIAG } }
      state.recomposed = true
      return { application: 'applied' }
    },
  })
  return m
}

test('stale-entry ENOENT on cold re-enable triggers a same-spec reinstall and mounts live', () => withDir(async (dir) => {
  // A registry dependency: a machine-local link can no longer reach a version-change at all
  // (the planner keeps it, and the executor re-checks), so the reachable recompose case is a
  // registry pin whose boot-time entry URL went stale after a layout flip.
  setDisk(dir, { [SUITE]: `${SUITE}@0.1.0` }, { [SUITE]: '0.1.0' })
  const m = staleManager({ staleImport: true })
  const results = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgrade(SUITE, '0.1.1', '0.1.0')], [SUITE]))
  const install = results.find((r) => r.action === 'version-change')
  assert.equal(install.ok, true)
  assert.equal(install.application, 'applied')
  assert.equal(install.recovered, 'cold-recompose')
  // exactly one recompose remove+install pair, and the reinstall reused the spec that was
  // already on disk instead of jumping to the requested version
  const removes = m.calls.filter((c) => c[0] === 'remove' && c[1] === SUITE)
  const installs = m.calls.filter((c) => c[0] === 'install')
  assert.equal(removes.length, 1)
  assert.equal(installs.length, 1)
  assert.equal(installs[0][1], `${SUITE}@0.1.0`)
}))

// Machine-local links are development checkouts, not installs: replacing one with a registry
// version would silently overwrite the user's working tree. planEnvironment already keeps them
// (that is why the wizard has never legitimately planned a version-change for a link), and the
// executor re-checks so a replayed/imported plan cannot do it either.
test('machine-local link is never version-replaced even when the plan asks for it', () => withDir(async (dir) => {
  const linkSpec = 'link:C:/fake/artifacts/suites/capyclaw/package'
  setDisk(dir, { [SUITE]: linkSpec }, { [SUITE]: '0.1.0' })
  const m = mkManager({ rows: [{ name: SUITE, version: '0.1.0', enabled: true }] })
  const results = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgrade(SUITE, '0.1.1', '0.1.0')], [SUITE]))
  const result = results.find((r) => r.name === SUITE)
  assert.equal(result.action, 'keep')
  assert.equal(result.ok, true)
  assert.equal(result.recovered, 'machine-local')
  assert.equal(m.calls.some((c) => c[0] === 'update'), false)
  assert.equal(m.calls.some((c) => c[0] === 'install'), false)
  assert.equal(m.calls.some((c) => c[0] === 'remove'), false)
}))

// A cold stop that the host refuses to apply live is a NO-OP, not a success. DSH's recompose
// stops the rows first, then refuses to publish a generation it cannot mount (restartReason
// 'package-moved' / 'module-comparison') and its finally-block re-creates and resumes exactly
// those rows (app-boot recompose). The bundle is therefore still running with its OLD code, and
// the following remove/replace is refused as `bundle-in-use` — the 2026-11-26 sync failure.
// The wizard must probe liveness after the stop and hand over a restart instead of walking into
// an impossible remove.
const liveRow = (name, { enabled = true } = {}) => ({ name, version: '0.1.0', enabled, rows: [{ entryId: `entry:${name}`, moduleName: name }] })
const livePlugin = (name) => ({ entryId: `entry:${name}`, moduleName: name, fiberPhase: 'active' })

test('a cold stop the host silently undid is reported as a restart, never as an update attempt', () => withDir(async (dir) => {
  setDisk(dir, { [SUITE]: `${SUITE}@0.1.0` }, { [SUITE]: '0.1.0' })
  const m = mkManager({ rows: [liveRow(SUITE)], plugins: [livePlugin(SUITE)] })
  const results = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgrade(SUITE, '0.1.1', '0.1.0')], [SUITE]))
  const result = results.find((r) => r.action === 'version-change')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'cold-stop-refused')
  // Nothing was replaced: the update never ran.
  assert.equal(m.calls.some((c) => c[0] === 'update'), false)
  assert.equal(m.calls.some((c) => c[0] === 'install'), false)
  // The selection we toggled was put back, so a restart restores the bundle instead of leaving
  // the user's plugin silently switched off.
  assert.deepEqual(enableCalls(m, SUITE).map((c) => c[2]), [false, true])
  assert.equal(m.state.rows.find((r) => r.name === SUITE).enabled, true)
  // The wizard offers the one action that works: a full restart.
  assert.equal(manualActionFor(result).kind, 'restart')
}))

test('a deselected bundle that is still live is not mutated and defers the enable phase to a restart', () => withDir(async (dir) => {
  setDisk(dir, { [SUITE]: `${SUITE}@0.1.0` }, { [SUITE]: '0.1.0' })
  // Left behind by an earlier refusal: the row is disabled but the code is still running.
  const m = mkManager({ rows: [liveRow(SUITE, { enabled: false })], plugins: [livePlugin(SUITE)] })
  const results = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgrade(SUITE, '0.1.1', '0.1.0')], [SUITE]))
  assert.equal(m.calls.some((c) => c[0] === 'update'), false)
  // Nothing to toggle — the selection was never ours — and the refusal is still honest.
  assert.deepEqual(enableCalls(m, SUITE), [])
  const action = results.find((r) => r.action === 'version-change')
  assert.equal(action.error.code, 'cold-stop-refused')
  // Enabling old code live here would collide with the running rows, so the enable phase defers.
  const enablePhase = results.filter((r) => r.action === 'enable')
  assert.equal(enablePhase.length, 1)
  assert.equal(enablePhase[0].application, 'restart-required')
  assert.equal(enablePhase[0].ok, false)
  assert.equal(enablePhase[0].error.code, 'cold-stop-refused')
}))

test('still-broken import after one recompose hands over to a cold restart, never loops live', () => withDir(async (dir) => {
  setDisk(dir, { [SUITE]: `${SUITE}@0.1.0` }, { [SUITE]: '0.1.0' })
  const m = staleManager({ staleImport: true, brokenInstall: true })
  const results = await executeEnvironmentPlan(ctxWith(m, dir), planOf([upgrade(SUITE, '0.1.1', '0.1.0')], [SUITE]))
  const install = results.find((r) => r.action === 'version-change')
  assert.equal(install.application, 'restart-required')
  assert.equal(install.ok, true)
  assert.equal(install.recovered, 'cold-restart')
  assert.equal(m.calls.filter((c) => c[0] === 'remove' && c[1] === SUITE).length, 1)
  assert.equal(m.calls.filter((c) => c[0] === 'install').length, 1)
  const enablePhase = results.filter((r) => r.action === 'enable')
  assert.equal(enablePhase.length, 1)
  assert.equal(enablePhase[0].application, 'restart-required')
  assert.equal(enablePhase[0].ok, true)
}))
