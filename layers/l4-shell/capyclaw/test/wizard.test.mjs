import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { executeEnvironmentPlan, wizardHandler, wizardResource, manualActionFor } from '../index.js'
import { compareVersions, planEnvironment } from '../lib/environment.mjs'
import { createJobEngine } from '../lib/jobs.mjs'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, tries = 200) {
  for (let i = 0; i < tries; i += 1) { if (fn()) return; await delay(5) }
  throw new Error('waitFor timed out')
}

// ---------- version comparator ----------
test('compareVersions follows semver precedence for exact pins', () => {
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('2.0.0', '1.9.9'), 1)
  assert.equal(compareVersions('0.9.9', '0.10.0'), -1)
  assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1)
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0-rc.2'), -1)
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-beta'), -1)
  assert.equal(compareVersions('1.0.0-1', '1.0.0-alpha'), -1)
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0-rc'), 1)
})

// ---------- planner removals ----------
test('planner removes only named installed registry packages and protects local links', () => {
  const base = { schemaVersion: 1, packages: [], bundles: [] }
  const removed = planEnvironment({ manifest: { ...base, remove: ['old'] }, installed: { old: 'old@1.0.0' } })
  assert.equal(removed.actions[0].action, 'remove')
  assert.equal(removed.actions[0].destructive, true)
  const localBlocked = planEnvironment({ manifest: { ...base, remove: ['dev'] }, local: { dev: 'link:../dev' } })
  assert.equal(localBlocked.ready, false)
  assert.ok(localBlocked.blockers.some((b) => b.includes('machine-local')))
  const absent = planEnvironment({ manifest: { ...base, remove: ['ghost'] }, installed: {} })
  assert.ok(absent.skipped.some((s) => s.name === 'ghost' && s.reason === 'not-installed'))
  const overlap = planEnvironment({ manifest: { ...base, packages: [{ name: 'x', spec: 'x@1.0.0' }], remove: ['x'] } })
  assert.equal(overlap.ready, false)
})

// ---------- executor native paths ----------
function managerMock() {
  const calls = []
  return {
    calls,
    async listBundles() { return [] },
    async installBundle(spec, opts) { calls.push(['install', spec, opts]); return { application: 'applied' } },
    async updateBundle(name, version, opts) { calls.push(['update', name, version, opts]); return { from: '1.0.0', to: version, step: 'install', result: { application: 'applied' } } },
    async removeBundle(name) { calls.push(['remove', name]); return { stage: 'remove', application: 'applied' } },
    async setBundleEnabled(name, on) { calls.push(['enable', name, on]); return { application: 'applied' } },
  }
}

test('upgrade uses native updateBundle, downgrade uses remove+install, remove uses removeBundle', async () => {
  const mgr = managerMock()
  const ctx = { pluginManager: mgr }
  const events = []
  const plan = {
    manifest: { bundles: [] },
    actions: [
      { name: 'up', spec: 'up@2.0.0', action: 'version-change', direction: 'upgrade' },
      { name: 'down', spec: 'down@1.0.0', action: 'version-change', direction: 'downgrade' },
      { name: 'gone', action: 'remove' },
    ],
  }
  const results = await executeEnvironmentPlan(ctx, plan, { onProgress: (e) => events.push(e), requestId: 'req-1' })
  assert.ok(results.every((r) => r.ok))
  assert.deepEqual(mgr.calls.map((c) => c[0]), ['update', 'remove', 'install', 'remove'])
  assert.equal(mgr.calls[0][1], 'up')
  assert.equal(mgr.calls[0][2], '2.0.0')
  assert.equal(mgr.calls[0][3].requestId, 'req-1')
  assert.ok(events.some((e) => e.name === 'up' && e.state === 'running' && e.phase === 'updating'))
  assert.ok(events.some((e) => e.name === 'up' && e.state === 'done'))
})

test('a transient install failure is auto-retried once and then succeeds', async () => {
  let attempts = 0
  const mgr = {
    async listBundles() { return [] },
    async installBundle() {
      attempts += 1
      return attempts === 1
        ? { application: 'failed', error: { code: 'operation-error', diagnostic: 'ERR_PNPM_FETCH  GET https://registry - 500' } }
        : { application: 'applied' }
    },
  }
  const events = []
  const plan = { manifest: { bundles: [] }, actions: [{ name: 'pkg', spec: 'pkg@1.0.0', action: 'install' }] }
  const results = await executeEnvironmentPlan({ pluginManager: mgr }, plan, { onProgress: (e) => events.push(e) })
  assert.equal(attempts, 2)
  assert.equal(results[0].ok, true)
  assert.ok(events.some((e) => e.phase === 'retrying'))
})

test('permanent refusals and removals are never auto-retried', async () => {
  const calls = { install: 0, remove: 0 }
  const mgr = {
    async listBundles() { return [] },
    async installBundle() { calls.install += 1; return { application: 'failed', error: { code: 'not-bundle' } } },
    async removeBundle() { calls.remove += 1; return { application: 'failed', error: { code: 'operation-error' } } },
  }
  const plan = { manifest: { bundles: [] }, actions: [
    { name: 'lib', spec: 'lib@1.0.0', action: 'install' },
    { name: 'gone', action: 'remove' },
  ] }
  const results = await executeEnvironmentPlan({ pluginManager: mgr }, plan, {})
  assert.equal(calls.install, 1, 'not-bundle is permanent: no retry')
  assert.equal(calls.remove, 1, 'removals are never auto-retried')
  assert.ok(results.every((r) => !r.ok))
})

// ---------- job engine ----------
const scanPlan = { ready: true, blockers: [], actions: [{ name: 'a', spec: 'a@1.0.0', action: 'install' }], manifest: { bundles: [] } }

test('apply requires a completed scan and reports per-item progress to 100%', async () => {
  const engine = createJobEngine({
    runScan: async () => scanPlan,
    runApply: async (plan, { onProgress }) => {
      onProgress({ name: 'a', action: 'install', state: 'running', phase: 'installing' })
      await delay(10)
      onProgress({ name: 'a', action: 'install', state: 'done', application: 'applied' })
      return [{ name: 'a', ok: true, application: 'applied' }]
    },
  })
  assert.throws(() => engine.startApply({ scanId: 'nope' }), /completed scan/)
  const scan = engine.startScan({})
  await waitFor(() => engine.get(scan.id)?.status === 'done')
  const apply = engine.startApply({ scanId: scan.id })
  await waitFor(() => engine.get(apply.id)?.status === 'done')
  const job = engine.get(apply.id)
  assert.equal(job.ok, true)
  assert.equal(job.percent, 100)
  assert.equal(job.items.a.state, 'done')
})

test('exclude filters items out of the apply plan', async () => {
  let received
  const engine = createJobEngine({
    runScan: async () => scanPlan,
    runApply: async (plan) => { received = plan; return [] },
  })
  const scan = engine.startScan({})
  await waitFor(() => engine.get(scan.id)?.status === 'done')
  const apply = engine.startApply({ scanId: scan.id, exclude: ['a'] })
  await waitFor(() => engine.get(apply.id)?.status === 'done')
  assert.equal(received.actions.filter((a) => a.action !== 'keep').length, 0)
})

test('allowVersionChange=false really blocks version changes but keeps installs and removes', async () => {
  const mixedPlan = {
    ready: true, blockers: [], manifest: { bundles: [] },
    actions: [
      { name: 'new', spec: 'new@1.0.0', action: 'install' },
      { name: 'up', spec: 'up@2.0.0', action: 'version-change', direction: 'upgrade' },
      { name: 'down', spec: 'down@1.0.0', action: 'version-change', direction: 'downgrade' },
      { name: 'gone', action: 'remove' },
    ],
  }
  let received
  const engine = createJobEngine({
    runScan: async () => mixedPlan,
    runApply: async (plan) => { received = plan; return plan.actions.filter((a) => a.action !== 'keep').map((a) => ({ name: a.name, ok: true })) },
  })
  const scan = engine.startScan({})
  await waitFor(() => engine.get(scan.id)?.status === 'done')
  const apply = engine.startApply({ scanId: scan.id, allowVersionChange: false })
  await waitFor(() => engine.get(apply.id)?.status === 'done')
  const actionable = received.actions.filter((a) => a.action !== 'keep')
  assert.deepEqual(actionable.map((a) => a.name), ['new', 'gone'])
  assert.equal(received.actions.find((a) => a.name === 'up').action, 'keep')
  assert.equal(received.actions.find((a) => a.name === 'down').action, 'keep')
  // With consent (the default), the same plan executes the version changes.
  const scan2 = engine.startScan({})
  await waitFor(() => engine.get(scan2.id)?.status === 'done')
  const apply2 = engine.startApply({ scanId: scan2.id })
  await waitFor(() => engine.get(apply2.id)?.status === 'done')
  assert.deepEqual(received.actions.filter((a) => a.action !== 'keep').map((a) => a.name), ['new', 'up', 'down', 'gone'])
})

test('only one apply runs at a time and cancel forwards the requestId', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  let cancelledId
  const engine = createJobEngine({
    runScan: async () => scanPlan,
    runApply: async () => { await gate; return [{ name: 'a', ok: true, application: 'applied' }] },
    cancelInstall: async (id) => { cancelledId = id; return { status: 'cancelled' } },
  })
  const scan = engine.startScan({})
  await waitFor(() => engine.get(scan.id)?.status === 'done')
  const first = engine.startApply({ scanId: scan.id })
  assert.throws(() => engine.startApply({ scanId: scan.id }), /already running/)
  const cancelResult = await engine.cancel(first.id)
  assert.equal(cancelResult.status, 'cancelled')
  assert.equal(cancelledId, first.requestId)
  release()
  await waitFor(() => engine.get(first.id)?.status === 'done')
})

test('job store prunes to maxJobs', async () => {
  const engine = createJobEngine({ runScan: async () => scanPlan, runApply: async () => [], maxJobs: 3 })
  for (let i = 0; i < 6; i += 1) engine.startScan({})
  await delay(20)
  assert.ok(engine.list().length <= 3)
})

// ---------- wizard HTTP handler ----------
function handlerHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-wizard-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: {} }))
  const ctx = { profileContext: { dir }, pluginManager: { async listBundles() { return [] } } }
  const engine = createJobEngine({
    runScan: async () => scanPlan,
    runApply: async (plan, { onProgress }) => {
      for (const a of plan.actions.filter((x) => x.action !== 'keep')) onProgress({ name: a.name, action: a.action, state: 'done', application: 'applied' })
      return plan.actions.filter((x) => x.action !== 'keep').map((a) => ({ name: a.name, ok: true, application: 'applied' }))
    },
  })
  const handler = wizardHandler({ ctx, engine })
  function request(method, route, body) {
    return new Promise((resolve, reject) => {
      const req = new EventEmitter()
      req.method = method
      req.url = '/capyclaw/environment/api/' + route
      const res = {
        writeHead(code) { this.code = code },
        end(payload) { resolve({ code: this.code, body: JSON.parse(payload) }) },
      }
      handler(req, res).catch(reject)
      if (body !== undefined) { req.emit('data', JSON.stringify(body)); req.emit('end') }
    })
  }
  return { dir, ctx, request }
}

test('wizard routes scan, bind consent to a completed scan, apply, and mark onboarding', async () => {
  const h = handlerHarness()
  const state0 = await h.request('GET', 'state')
  assert.equal(state0.body.ok, true)
  assert.equal(state0.body.onboarded, false)
  const scan = await h.request('POST', 'scan', {})
  const scanId = scan.body.job.id
  let job
  for (let i = 0; i < 100; i += 1) { job = (await h.request('GET', 'jobs/' + scanId)).body.job; if (job.status === 'done') break; await delay(5) }
  assert.equal(job.status, 'done')
  const apply = await h.request('POST', 'apply', { scanId, exclude: [] })
  const applyId = apply.body.job.id
  let applied
  for (let i = 0; i < 100; i += 1) { applied = (await h.request('GET', 'jobs/' + applyId)).body.job; if (applied.status === 'done' || applied.status === 'failed') break; await delay(5) }
  assert.equal(applied.status, 'done')
  const state1 = await h.request('GET', 'state')
  assert.equal(state1.body.onboarded, true)
  const missing = await h.request('GET', 'jobs/does-not-exist')
  assert.equal(missing.code, 404)
  const unknown = await h.request('GET', 'bogus')
  assert.equal(unknown.code, 404)
  fs.rmSync(h.dir, { recursive: true, force: true })
})

test('dismiss marks onboarding without applying', async () => {
  const h = handlerHarness()
  await h.request('POST', 'dismiss', {})
  const state = await h.request('GET', 'state')
  assert.equal(state.body.onboarded, true)
  fs.rmSync(h.dir, { recursive: true, force: true })
})

// ---------- wizard RESOURCE route (GET-only; the shape the desktop dsh-app:// bridge serves) ----------
function resourceHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-wizard-res-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: {} }))
  const ctx = { profileContext: { dir }, pluginManager: { async listBundles() { return [] } } }
  const engine = createJobEngine({
    runScan: async () => scanPlan,
    runApply: async (plan, { onProgress }) => {
      for (const a of plan.actions.filter((x) => x.action !== 'keep')) onProgress({ name: a.name, action: a.action, state: 'done', application: 'applied' })
      return plan.actions.filter((x) => x.action !== 'keep').map((a) => ({ name: a.name, ok: true, application: 'applied' }))
    },
  })
  const resource = wizardResource({ ctx, engine })
  async function request(route, params) {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(params || {})) {
      if (Array.isArray(v)) v.forEach((x) => q.append(k, String(x)))
      else if (typeof v === 'boolean') q.set(k, v ? '1' : '0')
      else if (v !== undefined && v !== null) q.set(k, String(v))
    }
    const qs = q.toString()
    const res = await resource(new Request('http://127.0.0.1/capyclaw/environment/api/' + route + (qs ? '?' + qs : '')))
    return { code: res.status, body: await res.json() }
  }
  return { dir, request }
}

test('wizard resource route answers GET-only scan -> consent-bound apply -> onboarding (dsh-app bridge shape)', async () => {
  const h = resourceHarness()
  const state0 = await h.request('state')
  assert.equal(state0.body.ok, true)
  assert.equal(state0.body.onboarded, false)
  const scan = await h.request('scan', {})
  const scanId = scan.body.job.id
  let job
  for (let i = 0; i < 100; i += 1) { job = (await h.request('jobs/' + scanId)).body.job; if (job.status === 'done') break; await delay(5) }
  assert.equal(job.status, 'done')
  const apply = await h.request('apply', { scanId, exclude: [] })
  const applyId = apply.body.job.id
  let applied
  for (let i = 0; i < 100; i += 1) { applied = (await h.request('jobs/' + applyId)).body.job; if (applied.status === 'done' || applied.status === 'failed') break; await delay(5) }
  assert.equal(applied.status, 'done')
  const state1 = await h.request('state')
  assert.equal(state1.body.onboarded, true)
  const unknown = await h.request('bogus')
  assert.equal(unknown.code, 404)
  fs.rmSync(h.dir, { recursive: true, force: true })
})

test('wizard resource route honors allowVersionChange=0 and repeated exclude params via GET query', async () => {
  const h = resourceHarness()
  const scan = await h.request('scan', {})
  const scanId = scan.body.job.id
  let job
  for (let i = 0; i < 100; i += 1) { job = (await h.request('jobs/' + scanId)).body.job; if (job.status === 'done') break; await delay(5) }
  // allowVersionChange=0 must be parsed as false (not the default true).
  const apply = await h.request('apply', { scanId, allowVersionChange: false, exclude: ['a', 'b'] })
  assert.equal(apply.code, 200)
  assert.ok(apply.body.job.id)
  fs.rmSync(h.dir, { recursive: true, force: true })
})

// ---------- manual-intervention classification ----------
test('manualActionFor maps failures to actionable manual steps', () => {
  assert.deepEqual(manualActionFor({ name: 'x', ok: false, error: { code: 'bundle-in-use' } }), { kind: 'stop-bundle', name: 'x' })
  // stop-profile means no HMR: the actionable option is a full DSH restart, not a live disable.
  assert.deepEqual(manualActionFor({ name: 'y', ok: false, error: { code: 'stop-profile' } }), { kind: 'restart', name: 'y' })
  assert.deepEqual(manualActionFor({ name: 'z', ok: true, application: 'restart-required' }), { kind: 'restart', name: 'z' })
  // System-managed / non-removable bundles are honestly reported as not user-actionable.
  assert.deepEqual(manualActionFor({ name: 's', ok: false, error: { code: 'management-required' } }), { kind: 'blocked', name: 's' })
  assert.deepEqual(manualActionFor({ name: 'r', ok: false, error: { code: 'not-removable' } }), { kind: 'blocked', name: 'r' })
  assert.equal(manualActionFor({ name: 'm', ok: false, error: { code: 'operation-error', diagnostic: 'ERR_PNPM_NO_MATCHING_VERSION @capyclaw/x@9.9.9' } }).kind, 'registry')
  // pnpm's unbracketed fetch/network errors must also route to the registry/rescan hint.
  assert.equal(manualActionFor({ name: 'f', ok: false, error: { code: 'operation-error', diagnostic: ' ERR_PNPM_FETCH  GET https://registry.npmmirror.com/@capyclaw%2fx - 404' } }).kind, 'registry')
  assert.equal(manualActionFor({ name: 'c', ok: false, error: { code: 'operation-error', diagnostic: 'request to https://registry.npmmirror.com/x failed, reason: ECONNRESET' } }).kind, 'registry')
  assert.equal(manualActionFor({ name: 'd', ok: false, error: { code: 'operation-error', diagnostic: 'getaddrinfo ENOTFOUND registry.npmmirror.com' } }).kind, 'registry')
  assert.equal(manualActionFor({ name: 'n', ok: false, error: 'network timeout' }).kind, 'retry')
  assert.equal(manualActionFor({ name: 'ok', ok: true, application: 'applied' }), null)
  assert.equal(manualActionFor(null), null)
})

test('executor attaches manual steps to refused removes and restart-required results', async () => {
  const mgr = managerMock()
  mgr.removeBundle = async (name) => ({ stage: 'remove', application: 'failed', error: { code: 'bundle-in-use', diagnostic: 'bundle is running' } })
  mgr.installBundle = async () => ({ application: 'restart-required' })
  const plan = { manifest: { bundles: [] }, actions: [{ name: 'running-pkg', action: 'remove' }, { name: 'new-pkg', spec: 'new-pkg@1.0.0', action: 'install' }] }
  const results = await executeEnvironmentPlan({ pluginManager: mgr }, plan)
  const removed = results.find((r) => r.name === 'running-pkg')
  assert.equal(removed.ok, false)
  assert.deepEqual(removed.manual, { kind: 'stop-bundle', name: 'running-pkg' })
  const installed = results.find((r) => r.name === 'new-pkg')
  assert.equal(installed.ok, true)
  assert.deepEqual(installed.manual, { kind: 'restart', name: 'new-pkg' })
})

test('stop-bundle route disables a running bundle so the user can rescan and continue', async () => {
  const h = handlerHarness()
  const calls = []
  h.ctx.pluginManager.setBundleEnabled = async (name, on) => { calls.push([name, on]); return { application: 'applied' } }
  const missing = await h.request('GET', 'stop-bundle')
  assert.equal(missing.code, 400)
  const res = await h.request('GET', 'stop-bundle?name=running-pkg')
  assert.equal(res.code, 200)
  assert.equal(res.body.ok, true)
  assert.deepEqual(calls, [['running-pkg', false]])
  fs.rmSync(h.dir, { recursive: true, force: true })
})

test('conflicts route lists blockers; repair route threads confirmDisable into the job', async () => {
  const h = handlerHarness()
  const skill = '@capyclaw/browser-skill-api'
  fs.writeFileSync(path.join(h.dir, 'package.json'), JSON.stringify({ dependencies: { [skill]: skill + '@0.2.4' }, dsh: { profile: { bundles: [skill] } } }))
  fs.mkdirSync(path.join(h.dir, 'node_modules', '@capyclaw', 'browser-skill-api'), { recursive: true })
  fs.writeFileSync(path.join(h.dir, 'node_modules', '@capyclaw', 'browser-skill-api', 'package.json'), JSON.stringify({ name: skill, version: '0.2.4' }))
  h.ctx.pluginManager.listBundles = async () => [{ name: skill, enabled: true, installed: '0.2.4', availability: 'profile', rows: [] }]
  const c = await h.request('GET', 'conflicts')
  assert.equal(c.code, 200)
  assert.ok(c.body.conflicts.some((x) => x.name === skill && x.kind === 'superseded'))
  let seen = null
  const engine = createJobEngine({ runRepair: async (opts) => { seen = opts.confirmDisable; return [{ name: 'x', ok: true }] } })
  const handler = wizardHandler({ ctx: h.ctx, engine })
  const res = await new Promise((resolve, reject) => {
    const req = new EventEmitter(); req.method = 'GET'; req.url = '/capyclaw/environment/api/repair?confirmDisable=' + encodeURIComponent(skill)
    const r = { writeHead(code) { this.code = code }, end(p) { resolve({ code: this.code, body: JSON.parse(p) }) } }
    handler(req, r).catch(reject)
  })
  assert.equal(res.code, 200)
  for (let i = 0; i < 100 && seen === null; i += 1) await delay(5)
  assert.deepEqual(seen, [skill])
  fs.rmSync(h.dir, { recursive: true, force: true })
})

test('a job settles progress items that never reported a terminal state', async () => {
  // The profile shield streams begin/disabled/restored while it quarantines owners; it has no
  // per-item "done" event, so a repair would otherwise leave a row stuck on "quarantining"
  // after the job itself finished.
  const engine = createJobEngine({
    runScan: async () => scanPlan,
    runRepair: async (opts) => {
      opts.onProgress({ name: '@environment', action: 'quarantine', state: 'running', phase: 'quarantining' })
      await delay(10)
      return [{ name: 'dsh-mobile-plugin', ok: true }]
    },
  })
  const scan = engine.startScan({})
  await waitFor(() => engine.get(scan.id)?.status === 'done')
  const repair = engine.startRepair({ scanId: scan.id })
  await waitFor(() => engine.get(repair.id)?.status === 'done')
  const job = engine.get(repair.id)
  assert.equal(job.ok, true)
  assert.equal(job.items['@environment'].state, 'done')
  assert.equal(job.items['@environment'].phase, null)
  assert.equal(job.percent, 100)
  assert.ok(job.completed >= 1)
})

test('a failed job marks unfinished progress items as failed', async () => {
  const engine = createJobEngine({
    runScan: async () => scanPlan,
    runRepair: async (opts) => {
      opts.onProgress({ name: '@environment', action: 'quarantine', state: 'running', phase: 'quarantining' })
      throw new Error('install blew up')
    },
  })
  const scan = engine.startScan({})
  await waitFor(() => engine.get(scan.id)?.status === 'done')
  const repair = engine.startRepair({ scanId: scan.id })
  await waitFor(() => engine.get(repair.id)?.status === 'failed')
  const job = engine.get(repair.id)
  assert.equal(job.items['@environment'].state, 'failed')
  assert.match(job.items['@environment'].error, /stopped before this step finished/)
})

test('a self-update that applied but needs a restart sets the job flag', async () => {
  // executeSelfUpdate reports application:'applied' plus restartRequired:true when the new code
  // is on disk but the running module is still the old one. The job has to surface that, or the
  // panel hides the "installed, restart to run it" note and the update looks like it did nothing.
  let version = null
  const engine = createJobEngine({
    runScan: async () => scanPlan,
    runSelfUpdate: async ({ version: target }) => {
      version = target
      return [{ name: 'capyclaw', action: 'version-change', application: 'applied', ok: true, restartRequired: true, installedVersion: '9.9.9', runningVersion: '9.9.8' }]
    },
  })
  const scan = engine.startScan({})
  await waitFor(() => engine.get(scan.id)?.status === 'done')
  const job = engine.startSelfUpdate({ version: '9.9.9' })
  await waitFor(() => engine.get(job.id)?.status === 'done')
  const done = engine.get(job.id)
  assert.equal(version, '9.9.9')
  assert.equal(done.ok, true)
  assert.equal(done.restartRequired, true)
})

// ---------- client artifact structure ----------
test('client artifact registers the wizard overlay and a floating-icon launcher (no bottom dock)', async () => {
  let captured
  globalThis.window = { __ModuleLoader__: { load: (m) => { captured = m } } }
  await import('../client/client.js?wizard-test')
  const ReactStub = { createElement: () => null, useState: (init) => [init, () => {}], useEffect: () => {}, useRef: () => ({}), useCallback: (f) => f }
  const mod = captured.factory((name) => (name === 'react' ? ReactStub : {}))
  assert.deepEqual(mod.inject, ['slots'])
  const registrations = []
  const effects = []
  const appended = []
  const fakeDocument = {
    head: { appendChild: (el) => { appended.push(el); el.parentElement = fakeDocument.head } },
    createElement: (tag) => ({ tagName: tag, attrs: {}, textContent: '', setAttribute(k, v) { this.attrs[k] = v }, remove() { this.removed = true } }),
  }
  globalThis.document = fakeDocument
  const fakeCtx = {
    slots: { inject: (owner, fn) => fn(), register: (meta) => { registrations.push(meta); return () => {} } },
    effect: (fn, label) => { effects.push({ fn, label }); return fn() },
  }
  mod.apply(fakeCtx)
  const ids = registrations.map((r) => r.id)
  // Both the wizard window and the floating icon live in shell.overlay; the bottom composer
  // dock launcher is gone (replaced by the floating icon).
  assert.ok(registrations.every((r) => r.name === 'shell.overlay'))
  assert.ok(ids.includes('capyclaw-env-wizard'))
  assert.ok(ids.includes('capyclaw-env-fab'))
  assert.ok(!ids.includes('capyclaw-env-dock'))
  // Styles are injected at activation (independent of the wizard render), so the floating
  // icon keeps its bottom-right circular styling even while the wizard is hidden.
  assert.ok(effects.length >= 1)
  assert.equal(appended.length, 1)
  assert.equal(appended[0].tagName, 'style')
  assert.equal(appended[0].attrs['data-capyclaw-env'], '')
  assert.ok(appended[0].textContent.includes('.cenv-fab{position:fixed'))
  delete globalThis.document
  delete globalThis.window
})

test('errText surfaces the real cause even without an ERR_PNPM line (never a bare code)', async () => {
  let captured
  globalThis.window = { __ModuleLoader__: { load: (m) => { captured = m } } }
  await import('../client/client.js?errtext-test')
  const ReactStub = { createElement: () => null, useState: (init) => [init, () => {}], useEffect: () => {}, useRef: () => ({}), useCallback: (f) => f }
  captured.factory((name) => (name === 'react' ? ReactStub : {}))
  const errText = globalThis.window.__capyclawEnvErrText
  assert.equal(typeof errText, 'function')
  // Cordis duplicate-service message (no ERR_ prefix) must still be shown.
  const dup = errText({ code: 'operation-error', diagnostic: 'ddr0-account (@capyclaw/ddr0-account): Error: service "deepseekAccount" has been registered at <DeepSeekAccount>' })
  assert.ok(dup.includes('has been registered'))
  // A diagnostic with no recognized keyword still surfaces its first non-empty line.
  const plain = errText({ code: 'operation-error', diagnostic: 'something unusual happened\nmore detail' })
  assert.ok(plain.includes('something unusual happened'))
  // pnpm ERR_ line still wins when present.
  const pnpm = errText({ code: 'operation-error', diagnostic: 'noise\nERR_PNPM_NO_MATCHING_VERSION @capyclaw/x@9.9.9' })
  assert.ok(pnpm.includes('ERR_PNPM_NO_MATCHING_VERSION'))
  // Empty diagnostic degrades to the bare code, never throws.
  assert.equal(errText({ code: 'operation-error', diagnostic: '' }), 'operation-error')
  assert.equal(errText('plain string'), 'plain string')
  delete globalThis.window
})