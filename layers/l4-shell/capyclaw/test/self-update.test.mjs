import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { selfCheck, executeSelfUpdate, dispatchWizard, selfUpdatePendingOf } from '../index.js'
import { createJobEngine } from '../lib/jobs.mjs'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, tries = 200) {
  for (let i = 0; i < tries; i += 1) { if (fn()) return; await delay(5) }
  throw new Error('waitFor timed out')
}

function tmpCtx(manager) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-self-'))
  return { dir, ctx: { pluginManager: manager, profileContext: { dir } } }
}
const markerPath = (dir) => path.join(dir, 'plugin-data', 'capyclaw', 'self-update.json')
const readMarker = (dir) => JSON.parse(fs.readFileSync(markerPath(dir), 'utf8'))

// Versions far above any real SELF_VERSION so the "must be newer" guard passes
// regardless of the shipped package version.
const NEWER = '99.0.0'

// ---------- selfCheck (read-only registry query) ----------
test('selfCheck reports unavailable pluginManager honestly', async () => {
  const r = await selfCheck({})
  assert.equal(r.ok, false)
  assert.equal(r.updatable, false)
})

test('selfCheck flags local/link installs as not updatable (not "up to date")', async () => {
  const mgr = { async listVersions() { return { status: 'refused', problem: 'not-updatable', reason: 'installed from link:' } } }
  const r = await selfCheck({ pluginManager: mgr })
  assert.equal(r.ok, true)
  assert.equal(r.updatable, false)
  assert.equal(r.upToDate, false)
  assert.equal(r.notUpdatable, true)
})

test('selfCheck picks newest compatible stable version, skipping incompatible and preferring stable', async () => {
  const mgr = {
    async listVersions(name) {
      assert.equal(name, 'capyclaw')
      return {
        status: 'listed',
        versions: [
          { version: '99.1.0-rc.1', prerelease: true },
          { version: '99.0.0', incompatible: true },
          { version: '98.0.0' },
          { version: '97.0.0' },
        ],
      }
    },
  }
  const r = await selfCheck({ pluginManager: mgr })
  assert.equal(r.ok, true)
  assert.equal(r.updatable, true)
  assert.equal(r.latest, '98.0.0', 'incompatible 99.0.0 skipped; stable 98 preferred over rc')
})

test('selfCheck falls back to a compatible prerelease when no stable newer exists', async () => {
  const mgr = { async listVersions() { return { status: 'listed', versions: [{ version: '99.0.0-rc.2', prerelease: true }] } } }
  const r = await selfCheck({ pluginManager: mgr })
  assert.equal(r.updatable, true)
  assert.equal(r.latest, '99.0.0-rc.2')
  assert.equal(r.prerelease, true)
})

test('selfCheck reports up-to-date when no compatible newer version exists', async () => {
  const mgr = { async listVersions() { return { status: 'listed', versions: [{ version: '99.0.0', incompatible: true }] } } }
  const r = await selfCheck({ pluginManager: mgr })
  assert.equal(r.ok, true)
  assert.equal(r.updatable, false)
  assert.equal(r.upToDate, true)
})

// ---------- executeSelfUpdate ----------
test('executeSelfUpdate refuses a target that is not newer than installed', async () => {
  const { dir, ctx } = tmpCtx({ async updateBundle() { throw new Error('should not be called') } })
  const results = await executeSelfUpdate(ctx, { version: '0.0.1' })
  assert.equal(results.length, 1)
  assert.equal(results[0].ok, false)
  assert.match(results[0].error, /not newer/)
  assert.equal(fs.existsSync(markerPath(dir)), false, 'no marker written for a refused target')
})

test('executeSelfUpdate success writes a done marker and calls native updateBundle', async () => {
  const calls = []
  const mgr = {
    async updateBundle(name, version, opts) {
      calls.push([name, version, opts])
      return { from: '0.0.1', to: version, step: 'install', result: { application: 'applied' } }
    },
  }
  const { dir, ctx } = tmpCtx(mgr)
  const events = []
  const results = await executeSelfUpdate(ctx, { version: NEWER, requestId: 'req-self', jobId: 'job-1', onProgress: (e) => events.push(e) })
  assert.equal(results[0].ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'capyclaw')
  assert.equal(calls[0][1], NEWER)
  assert.equal(calls[0][2].requestId, 'req-self')
  const marker = readMarker(dir)
  assert.equal(marker.status, 'done')
  assert.equal(marker.ok, true)
  assert.equal(marker.to, NEWER)
  assert.equal(marker.jobId, 'job-1')
  assert.ok(events.some((e) => e.state === 'running'))
  assert.ok(events.some((e) => e.state === 'done'))
})

// The panel used to keep showing the OLD version after a successful update, because the ESM
// loader keeps the already-imported module alive: "installed" and "running" are two facts.
// These two fields make the difference visible instead of silently lying.
test('executeSelfUpdate reports installed and running versions separately', async () => {
  const mgr = { async updateBundle(name, version) { return { result: { application: 'applied' }, to: version } } }
  const { dir, ctx } = tmpCtx(mgr)
  const results = await executeSelfUpdate(ctx, { version: NEWER, jobId: 'job-vers' })
  assert.equal(results[0].ok, true)
  assert.ok(results[0].installedVersion, 'installed version is reported')
  assert.ok(results[0].runningVersion, 'running version is reported')
  const marker = readMarker(dir)
  assert.ok(marker.installedVersion, 'marker keeps the installed version for the next start')
  assert.ok(marker.runningVersion, 'marker keeps the running version for the next start')
  if (results[0].installedVersion === results[0].runningVersion) {
    assert.equal(results[0].restartRequired, false, 'same build on disk and in memory needs no restart')
  } else {
    assert.equal(results[0].restartRequired, true, 'a different build on disk means the old code still runs')
  }
})

test('executeSelfUpdate failure writes a failed marker (survives fiber disposal)', async () => {
  const mgr = { async updateBundle() { return { result: { application: 'failed', error: { code: 'operation-error', diagnostic: 'ERR_PNPM_FETCH' } }, restore: { ok: true } } } }
  const { dir, ctx } = tmpCtx(mgr)
  const results = await executeSelfUpdate(ctx, { version: NEWER, jobId: 'job-2' })
  assert.equal(results[0].ok, false)
  assert.equal(results[0].restored, true)
  const marker = readMarker(dir)
  assert.equal(marker.status, 'failed')
  assert.equal(marker.ok, false)
  assert.equal(marker.restored, true)
  assert.equal(marker.jobId, 'job-2')
})

test('executeSelfUpdate records restart-required without failing', async () => {
  const mgr = { async updateBundle() { return { result: { application: 'restart-required' } } } }
  const { dir, ctx } = tmpCtx(mgr)
  const results = await executeSelfUpdate(ctx, { version: NEWER })
  assert.equal(results[0].ok, true)
  assert.equal(results[0].restartRequired, true)
  assert.equal(readMarker(dir).restartRequired, true)
})

// ---------- self-update fallbacks (parity with the repair path) ----------
// The native updateBundle removes the old bundle FIRST and refuses a running one
// (bundle-in-use / stop-profile). Without autoStop the self-update fails on exactly the
// profile where the wizard is open. These pin the disable -> retry -> re-enable loop.
test('executeSelfUpdate auto-stops a running wizard on bundle-in-use, retries, then re-enables', async () => {
  let enabled = true
  const updates = []
  const toggles = []
  const mgr = {
    async updateBundle(name, version) {
      updates.push(enabled)
      if (enabled) return { result: { application: 'failed', error: { code: 'bundle-in-use' } } }
      return { from: '0.0.1', to: version, step: 'install', result: { application: 'applied' } }
    },
    async setBundleEnabled(name, on) { toggles.push(on); enabled = on; return { application: 'applied' } },
    async listBundles() { return [{ name: 'capyclaw', enabled }] },
  }
  const { dir, ctx } = tmpCtx(mgr)
  const results = await executeSelfUpdate(ctx, { version: NEWER })
  assert.equal(results[0].ok, true)
  assert.equal(updates.length, 2, 'refused once while enabled, retried once after disable')
  assert.deepEqual(toggles, [false, true], 'disabled to unblock, then re-enabled the upgraded wizard')
  assert.equal(enabled, true, 'wizard left running, not dead')
  assert.equal(readMarker(dir).status, 'done')
})

test('executeSelfUpdate re-enables the previous version when the auto-stopped retry still fails', async () => {
  let enabled = true
  const mgr = {
    async updateBundle() { return { result: { application: 'failed', error: { code: 'bundle-in-use' } }, restore: { ok: true } } },
    async setBundleEnabled(name, on) { enabled = on; return { application: 'applied' } },
    async listBundles() { return [{ name: 'capyclaw', enabled }] },
  }
  const { dir, ctx } = tmpCtx(mgr)
  const results = await executeSelfUpdate(ctx, { version: NEWER })
  assert.equal(results[0].ok, false)
  assert.equal(enabled, true, 'old wizard brought back up so the panel is not left dead')
  assert.equal(readMarker(dir).status, 'failed')
})

test('executeSelfUpdate surfaces the actionable reason when it cannot disable itself', async () => {
  const mgr = {
    async updateBundle() { return { result: { application: 'failed', error: { code: 'bundle-in-use' } } } },
    async setBundleEnabled() { return { application: 'failed', error: { code: 'management-required' } } },
  }
  const { ctx } = tmpCtx(mgr)
  const results = await executeSelfUpdate(ctx, { version: NEWER })
  assert.equal(results[0].ok, false)
  assert.equal(results[0].error.code, 'management-required', 'reports WHY it could not stop, not the raw bundle-in-use')
})

test('executeSelfUpdate reports restart-required (not failure) when re-enable hits a held prefix', async () => {
  let enabled = true
  const mgr = {
    async updateBundle() {
      if (enabled) return { result: { application: 'failed', error: { code: 'bundle-in-use' } } }
      return { from: '0.0.1', to: NEWER, step: 'install', result: { application: 'applied' } }
    },
    async setBundleEnabled(name, on) {
      enabled = on
      if (on) return { application: 'failed', error: { code: 'operation-error', diagnostic: 'prefix /capyclaw has been registered' } }
      return { application: 'applied' }
    },
    async listBundles() { return [{ name: 'capyclaw', enabled }] },
  }
  const { dir, ctx } = tmpCtx(mgr)
  const results = await executeSelfUpdate(ctx, { version: NEWER })
  assert.equal(results[0].ok, true, 'new code is on disk and selected; a cold boot mounts it')
  assert.equal(results[0].restartRequired, true)
  assert.equal(results[0].recovered, 'self-restart')
  assert.equal(readMarker(dir).restartRequired, true)
})

test('executeSelfUpdate retries once on a transient registry error', async () => {
  let n = 0
  const mgr = {
    async updateBundle() {
      n += 1
      if (n === 1) return { result: { application: 'failed', error: { code: 'operation-error', diagnostic: 'ECONNRESET' } } }
      return { from: '0.0.1', to: NEWER, step: 'install', result: { application: 'applied' } }
    },
  }
  const { ctx } = tmpCtx(mgr)
  const results = await executeSelfUpdate(ctx, { version: NEWER })
  assert.equal(results[0].ok, true)
  assert.equal(n, 2, 'one automatic retry absorbs the transient glitch')
})

test('executeSelfUpdate bypasses an expected-guard false positive via remove+install without expected', async () => {
  const installs = []
  const mgr = {
    async updateBundle() { return { result: { application: 'failed', error: { code: 'unexpected-package' } }, restore: { ok: true } } },
    async removeBundle() { return { application: 'applied' } },
    async installBundle(spec, opts) { installs.push([spec, opts]); return { application: 'applied' } },
  }
  const { dir, ctx } = tmpCtx(mgr)
  const results = await executeSelfUpdate(ctx, { version: NEWER, requestId: 'req-bypass' })
  assert.equal(results[0].ok, true)
  assert.equal(results[0].recovered, 'expected-guard-bypass')
  assert.equal(installs.length, 1)
  assert.equal(installs[0][0], `capyclaw@${NEWER}`)
  assert.equal(installs[0][1].expected, undefined, 'the guard that false-positived must NOT be passed')
  assert.equal(installs[0][1].saveExact, true)
  assert.equal(installs[0][1].enabled, true)
  assert.equal(readMarker(dir).recovered, 'expected-guard-bypass')
})

test('executeSelfUpdate restores the previous version when the guard-bypass install fails', async () => {
  const installs = []
  const mgr = {
    async updateBundle() { return { result: { application: 'failed', error: { code: 'unexpected-package' } } } },
    async removeBundle() { return { application: 'applied' } },
    async installBundle(spec) {
      installs.push(spec)
      if (spec.endsWith(`@${NEWER}`)) return { application: 'failed', error: { code: 'operation-error' } }
      return { application: 'applied' }
    },
  }
  const { dir, ctx } = tmpCtx(mgr)
  const results = await executeSelfUpdate(ctx, { version: NEWER })
  assert.equal(results[0].ok, false)
  assert.equal(installs.length, 2, 'attempted the new version, then restored the old')
  assert.equal(installs[0], `capyclaw@${NEWER}`)
  assert.ok(installs[1].startsWith('capyclaw@') && installs[1] !== installs[0], 'never leaves the wizard uninstalled')
  assert.equal(readMarker(dir).status, 'failed')
})

// ---------- routes ----------
test('state exposes the persisted selfUpdate marker; self-check is GET-able', async () => {
  const mgr = { async listVersions() { return { status: 'listed', versions: [{ version: NEWER }] } } }
  const { dir, ctx } = tmpCtx(mgr)
  fs.mkdirSync(path.dirname(markerPath(dir)), { recursive: true })
  fs.writeFileSync(markerPath(dir), JSON.stringify({ status: 'done', ok: true, jobId: 'old-job', to: NEWER }))
  const engine = createJobEngine({})
  const state = await dispatchWizard({ ctx, engine }, 'state', new URLSearchParams())
  assert.equal(state.status, 200)
  assert.equal(state.body.selfUpdate.jobId, 'old-job')
  assert.equal(state.body.selfUpdate.status, 'done')
  const check = await dispatchWizard({ ctx, engine }, 'self-check', new URLSearchParams())
  assert.equal(check.body.updatable, true)
  assert.equal(check.body.latest, NEWER)
})

test('self-update route requires a version and starts a job', async () => {
  const mgr = { async updateBundle() { return { result: { application: 'applied' } } } }
  const { ctx } = tmpCtx(mgr)
  const engine = createJobEngine({ runSelfUpdate: (opts) => executeSelfUpdate(ctx, opts) })
  const missing = await dispatchWizard({ ctx, engine }, 'self-update', new URLSearchParams())
  assert.equal(missing.status, 400)
  const started = await dispatchWizard({ ctx, engine }, 'self-update', new URLSearchParams({ version: NEWER }))
  assert.equal(started.status, 200)
  assert.equal(started.body.ok, true)
  assert.equal(started.body.job.kind, 'self-update')
  await waitFor(() => engine.get(started.body.job.id)?.status === 'done')
  const job = engine.get(started.body.job.id)
  assert.equal(job.ok, true)
  assert.equal(job.percent, 100)
})

// ---------- job engine ----------
test('startSelfUpdate shares the single-mutation mutex and is not cancellable', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const engine = createJobEngine({
    runSelfUpdate: async () => { await gate; return [{ name: 'capyclaw', action: 'version-change', ok: true }] },
  })
  const job = engine.startSelfUpdate({ version: NEWER })
  assert.throws(() => engine.startSelfUpdate({ version: NEWER }), /already running/)
  const cancelled = await engine.cancel(job.id)
  assert.equal(cancelled.status, 'not-running', 'self-update cannot be cancelled mid-flight')
  release()
  await waitFor(() => engine.get(job.id)?.status === 'done')
  assert.equal(engine.get(job.id).ok, true)
})

test('startSelfUpdate validates inputs', () => {
  const engine = createJobEngine({ runSelfUpdate: async () => [] })
  assert.throws(() => engine.startSelfUpdate({}), /version is required/)
  const noRunner = createJobEngine({})
  assert.throws(() => noRunner.startSelfUpdate({ version: NEWER }), /not available/)
})

// ---------- pendingRestart: installed vs running ----------
// These pin the 2026-11-26 rule: "restart required" is a fact about the PROCESS, derived from
// what is executing vs what is on disk — never a flag copied forward from a marker file. The
// bug this prevents: after the user DID restart, the persisted marker kept claiming a restart
// was still needed, so the panel nagged forever and the update looked like it never worked.
const doneMarker = (extra = {}) => ({ status: 'done', ok: true, to: '99.0.0', ...extra })

test('pendingRestartOf is silent once the running build IS the installed build', () => {
  assert.equal(selfUpdatePendingOf(doneMarker({ restartRequired: true }), '99.0.0', '99.0.0'), null)
  assert.equal(selfUpdatePendingOf(doneMarker({ restartRequired: false }), '99.0.0', '99.0.0'), null)
})

test('pendingRestartOf reports the gap while old code still runs', () => {
  assert.deepEqual(selfUpdatePendingOf(doneMarker({ restartRequired: true }), '98.0.0', '99.0.0'), { from: '98.0.0', to: '99.0.0' })
  // Not trusting the flag: a done marker whose recorded flag was lost still reports the gap,
  // because the versions are what actually decide it.
  assert.deepEqual(selfUpdatePendingOf(doneMarker(), '98.0.0', '99.0.0'), { from: '98.0.0', to: '99.0.0' })
})

test('pendingRestartOf stays silent for failed or absent updates', () => {
  assert.equal(selfUpdatePendingOf({ status: 'failed', ok: false }, '98.0.0', '99.0.0'), null)
  assert.equal(selfUpdatePendingOf({ status: 'running', ok: true }, '98.0.0', '99.0.0'), null)
  assert.equal(selfUpdatePendingOf(null, '98.0.0', '99.0.0'), null)
  assert.equal(selfUpdatePendingOf(doneMarker(), null, '99.0.0'), null)
  assert.equal(selfUpdatePendingOf(doneMarker(), '98.0.0', null), null)
})

test('state exposes a live pendingRestart instead of trusting the stale marker flag', async () => {
  const { dir, ctx } = tmpCtx({ async listVersions() { return { status: 'listed', versions: [] } } })
  fs.mkdirSync(path.dirname(markerPath(dir)), { recursive: true })
  // A marker left behind by an update that the user has ALREADY restarted into.
  fs.writeFileSync(markerPath(dir), JSON.stringify({ status: 'done', ok: true, jobId: 'j1', to: NEWER, restartRequired: true }))
  const engine = createJobEngine({})
  const state = await dispatchWizard({ ctx, engine }, 'state', new URLSearchParams())
  assert.equal(state.status, 200)
  // This process runs the shipped build, which is also what is on disk: nothing is pending.
  assert.equal(state.body.pendingRestart, null)
  assert.equal(state.body.runningVersion, state.body.version)
  // The marker itself is history and is left untouched by the read-only state route.
  assert.equal(readMarker(dir).restartRequired, true)
})
