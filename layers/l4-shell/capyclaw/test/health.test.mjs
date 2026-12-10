import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inspectHealth, executeEnable, executeActivate, dispatchWizard } from '../index.js'
import { createJobEngine } from '../lib/jobs.mjs'
import { MANIFEST } from '../manifest.js'
import { FRAMEWORK_MEMBERS } from '../lib/framework-members.mjs'

const delay = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, tries = 400) {
  for (let i = 0; i < tries; i += 1) { if (fn()) return; await delay(5) }
  throw new Error('waitFor timed out')
}

// ---- disk-profile helpers (the manifest-driven health reads reality from disk) ----
function tmpProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cenv-health-'))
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
const OPTIONAL = WIN.filter((p) => p.optional === true)
const MANAGED = WIN.filter((p) => p.optional !== true)
const PICK = WIN.filter((p) => p.platforms.includes('macos') && p.platforms.includes('linux')).slice(0, 4)
// Managed packages the framework does NOT carry. Tests that need a plain "installed standalone"
// row must use these: a framework member installed alone is now a MIGRATION (framework installs
// and takes the member over), so it no longer reports as disabled/pending.
const FRAMEWORK_SET = new Set(FRAMEWORK_MEMBERS['@capyclaw/framework'] || [])
const PLAIN = MANAGED.filter((p) => !FRAMEWORK_SET.has(p.name))

// A manager that records enable calls; inventory is configurable (disk is authoritative).
function healthManager(rows = [], { failEnable = null } = {}) {
  const calls = []
  return {
    calls,
    async listBundles() { return rows },
    async setBundleEnabled(name, on) {
      calls.push([name, on])
      if (failEnable && failEnable(name)) return { application: 'failed', error: { code: 'management-required', diagnostic: 'protected' } }
      return { application: 'applied' }
    },
  }
}

function engineFor(ctx) {
  return createJobEngine({
    runScan: async () => ({ ready: true, actions: [], manifest: { bundles: [] }, blockers: [] }),
    runApply: async () => [],
    runEnable: (names, opts) => executeEnable(ctx, names, opts),
    runActivate: (names, opts) => executeActivate(ctx, names, opts),
    // Stub repair runner: exercises the engine's repair job mechanics (dynamic total,
    // combined install+enable progress). Real install/enable repair is covered by E2E.
    runRepair: async ({ onProgress = () => {}, setTotal = () => {} } = {}) => {
      setTotal(2)
      await delay(30) // keep the job "running" long enough to test the concurrency guard
      onProgress({ name: 'x', action: 'install', state: 'running' })
      onProgress({ name: 'x', action: 'install', state: 'done' })
      onProgress({ name: 'y', action: 'enable', state: 'done' })
      return [{ name: 'x', action: 'install', ok: true, application: 'applied' }, { name: 'y', action: 'enable', ok: true, application: 'applied' }]
    },
    cancelInstall: async () => ({ status: 'not-running' }),
  })
}
const q = (obj) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(obj || {})) { if (Array.isArray(v)) v.forEach((x) => p.append(k, String(x))); else p.set(k, String(v)) } return p }

// ---------- manifest-driven classification ----------
test('inspectHealth reconciles the manifest: running / disabled / mismatch / missing', async () => {
  const [A, B, C, D] = PLAIN
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    const deps = { [A.name]: A.spec, [B.name]: B.spec, [C.name]: C.spec }
    installPkg(dir, A.name, verOf(A))
    installPkg(dir, B.name, verOf(B))
    installPkg(dir, C.name, '0.0.1') // wrong version -> mismatch
    setProfile(dir, deps, [A.name, C.name]) // A and C enabled; B disabled; D absent
    const h = await inspectHealth({ pluginManager: healthManager([]) })
    assert.equal(h.ok, true)
    assert.equal(h.source, 'manifest')
    // None of these packages is carried by the framework, so this is the plain per-row path: no
    // adoption, no duplicates, and the framework itself is simply a row that is not installed yet.
    // `total` counts every row the plan manages, which includes members the framework carries
    // even when the manifest marks them optional (the framework brings them all up).
    assert.equal(h.total, h.items.length)
    assert.deepEqual(h.providerAdoption, [])
    assert.deepEqual(h.superseded, [])
    assert.ok(h.missing.includes('@capyclaw/framework'))
    // An optional row the framework carries is not "opted out": it arrives with the framework.
    assert.deepEqual([...h.optionalNotInstalled].sort(), OPTIONAL.filter((p) => !FRAMEWORK_SET.has(p.name)).map((p) => p.name).sort())
    assert.ok(h.running.includes(A.name))
    assert.ok(h.disabled.includes(B.name))
    assert.ok(h.mismatch.includes(C.name))
    assert.ok(h.missing.includes(D.name))
    assert.equal(h.needsRepair, true)
    const cItem = h.items.find((i) => i.name === C.name)
    assert.equal(cItem.state, 'mismatch')
    assert.equal(cItem.expected, C.spec)
    assert.equal(cItem.direction, 'upgrade')
  })
})

// A profile that predates the framework: its members are installed one by one and there is no
// tab host at all (top bar: "宿主标签服务未就绪"). Health must report the migration instead of
// hiding the member row or pretending everything is fine.
test('inspectHealth reports an adoption migration for a pre-framework profile', async () => {
  const [A, B, C] = PICK // B is a framework member (@capyclaw/core)
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A))
    installPkg(dir, B.name, verOf(B))
    setProfile(dir, { [A.name]: A.spec, [B.name]: B.spec }, [A.name, B.name])
    const h = await inspectHealth({ pluginManager: healthManager([]) })
    assert.equal(h.ok, true)
    assert.deepEqual(h.providerAdoption, [{ name: '@capyclaw/framework', members: [B.name] }])
    assert.deepEqual(h.superseded, [{ name: B.name, supersededBy: '@capyclaw/framework' }])
    assert.equal(h.items.find((i) => i.name === B.name).state, 'superseded')
    // The member row stays visible: it is installed and running right now.
    assert.equal(h.items.find((i) => i.name === B.name).current, B.spec)
    assert.ok(!h.running.includes(B.name))
    assert.ok(!h.disabled.includes(B.name))
    assert.equal(h.needsRepair, true, 'a pending migration is work to do')
  })
})

// A machine-local checkout of a member is never unlinked nor claimed as provided: the link stays
// exactly as it is (the dev tree belongs to whoever made it). Because the link already brings that
// plugin up, the framework is NOT installed beside it — installing it would insert the same plugin
// a second time — and the row says so instead of pretending the framework is missing.
test('inspectHealth keeps a machine-local member link untouched', async () => {
  const B = PICK[1] // a framework member
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    setProfile(dir, { [B.name]: 'file:../local-core' }, [])
    const h = await inspectHealth({ pluginManager: healthManager([]) })
    assert.equal(h.ok, true)
    const item = h.items.find((i) => i.name === B.name)
    // `local` is a flag on the item (the install spec is protected), not a terminal state: the link
    // is installed but not enabled here, so it is `disabled` and repair may start it — exactly like
    // any other dependency. What must never happen is the planner claiming it as provided/superseded.
    assert.equal(item.state, 'disabled')
    assert.equal(item.local, true)
    assert.equal(item.provided, null)
    assert.equal(item.supersededBy, null)
    assert.deepEqual(h.providerAdoption, [])
    assert.deepEqual(h.superseded, [])
    // The framework is carried by the local checkout: reported, never installed.
    assert.ok(!h.missing.includes('@capyclaw/framework'), 'the framework must not be installed on top of a dev link')
    const framework = h.items.find((i) => i.name === '@capyclaw/framework')
    assert.equal(framework.state, 'local-provider')
    assert.ok(h.localProvider.some((r) => r.name === '@capyclaw/framework' && r.members.includes(B.name)))
  })
})

test('inspectHealth never reports a false all-clear on an empty profile', async () => {
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    const h = await inspectHealth({ pluginManager: healthManager([]) })
    assert.equal(h.ok, true)
    assert.equal(h.running.length, 0)
    // Nothing is installed, so nothing runs — but this is not an all-clear: the framework is top
    // level now and would carry some of the rows itself. Count both kinds of "not there yet":
    // rows the plan installs top level (missing) and rows the framework provides (provided,
    // pending until it installs). Together they must cover every managed row.
    assert.equal(h.missing.length, 6)
    // Every managed row is accounted for: either the plan installs it top level (missing) or the
    // framework carries it (provided, pending until the framework installs). Nothing may fall in
    // a silent gap — that gap is exactly how "no tab host on a fresh machine" went unnoticed.
    // (provided may exceed the managed set: an optional row carried by the framework counts too.)
    const unaccounted = MANAGED.filter((p) => !h.missing.includes(p.name) && !h.provided.includes(p.name))
    assert.deepEqual(unaccounted.map((p) => p.name), [])
    assert.ok(h.missing.includes('@capyclaw/framework'), 'the tab host carrier is part of a fresh install')
    // An optional row the framework carries is not "opted out" on a fresh profile: it arrives with
    // the framework, so it must not be listed as deliberately absent.
    const carried = new Set(Object.values(FRAMEWORK_MEMBERS).flat())
    assert.deepEqual([...h.optionalNotInstalled].sort(), OPTIONAL.filter((p) => !carried.has(p.name)).map((p) => p.name).sort())
    assert.equal(h.needsRepair, true)
  })
})

test('inspectHealth reports all-running when every manifest dep is installed and enabled', async () => {
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    const deps = {}
    for (const p of WIN) { deps[p.name] = p.spec; installPkg(dir, p.name, verOf(p)) }
    setProfile(dir, deps, WIN.map((p) => p.name))
    const h = await inspectHealth({ pluginManager: healthManager([]) })
    assert.equal(h.ok, true)
    assert.equal(h.running.length, WIN.length)
    assert.equal(h.missing.length, 0)
    assert.equal(h.mismatch.length, 0)
    assert.equal(h.disabled.length, 0)
    assert.equal(h.needsRepair, false)
  })
})

test('inspectHealth flags machine-local dev links and survives a faulted manager via disk', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, '9.9.9')
    setProfile(dir, { [A.name]: 'link:../my-dev-checkout' }, [A.name])
    const faulted = { async listBundles() { throw new Error('inventory boom') }, async setBundleEnabled() { return { application: 'applied' } } }
    const h = await inspectHealth({ pluginManager: faulted })
    assert.equal(h.ok, true) // disk is authoritative even when the manager faults
    assert.ok(h.local.includes(A.name))
    const item = h.items.find((i) => i.name === A.name)
    // `local` is a flag on the item (install spec protected), not a terminal state: an enabled
    // local link still reports its (unverified) running state like any other dependency.
    assert.equal(item.local, true)
    assert.equal(item.state, 'running')
    // A machine-local spec never becomes a version mismatch, however the disk version looks.
    assert.ok(!h.mismatch.includes(A.name))
  })
})

test('inspectHealth classifies a DISABLED machine-local dev link as disabled, so repair can start it', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, '9.9.9')
    setProfile(dir, { [A.name]: 'link:../my-dev-checkout' }, []) // installed but NOT enabled
    const h = await inspectHealth({ pluginManager: healthManager([]) })
    assert.equal(h.ok, true)
    assert.ok(h.local.includes(A.name))
    assert.ok(h.disabled.includes(A.name), 'a disabled local link belongs in the enable list')
    const item = h.items.find((i) => i.name === A.name)
    assert.equal(item.state, 'disabled')
    assert.equal(item.local, true)
    assert.equal(h.needsRepair, true)
  })
})

test('inspectHealth reports an enabled-but-silent machine-local dev link as pending (bring it up)', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, '9.9.9')
    setProfile(dir, { [A.name]: 'link:../my-dev-checkout' }, [A.name])
    const manager = liveManager({
      bundles: [bundleRow(A.name, ['ea'])],
      plugins: [{ entryId: 'ea', fiberPhase: 'failed', diagnostic: 'boom at startup' }],
    })
    const h = await inspectHealth({ pluginManager: manager })
    assert.equal(h.livenessVerified, true)
    assert.ok(h.pending.includes(A.name))
    const item = h.items.find((i) => i.name === A.name)
    assert.equal(item.state, 'pending')
    assert.equal(item.local, true)
    assert.equal(item.fiberPhase, 'failed')
    assert.equal(h.needsActivate, true)
  })
})

test('enable all=1 enables a disabled machine-local dev link (it is not untouchable)', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, '9.9.9')
    setProfile(dir, { [A.name]: 'link:../my-dev-checkout' }, [])
    const mgr = healthManager([])
    const ctx = { pluginManager: mgr }
    const engine = engineFor(ctx)
    const start = await dispatchWizard({ ctx, engine }, 'enable', q({ all: '1' }))
    assert.equal(start.status, 200)
    const id = start.body.job.id
    await waitFor(() => engine.get(id)?.status === 'done')
    assert.ok(mgr.calls.some((c) => c[0] === A.name && c[1] === true))
  })
})

test('capyclaw_health tool is registered and read-only', async () => {
  const [A, , C] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A)); installPkg(dir, C.name, verOf(C))
    setProfile(dir, { [A.name]: A.spec, [C.name]: C.spec }, [A.name])
    const tools = new Map()
    const mgr = healthManager([])
    const ctx = { tools: { register(t) { tools.set(t.name, t); return () => tools.delete(t.name) } }, pluginManager: mgr }
    const dispose = apply(ctx)
    const h = await tools.get('capyclaw_health').execute({})
    assert.ok(h.disabled.includes(C.name))
    assert.equal(mgr.calls.length, 0) // read-only: never toggled anything
    dispose()
  })
})

// ---------- enable executor (unchanged behavior) ----------
test('executeEnable selects each named bundle and reports per-item progress', async () => {
  const mgr = healthManager([])
  const events = []
  const results = await executeEnable({ pluginManager: mgr }, ['off-a', 'off-b'], { onProgress: (e) => events.push(e) })
  assert.ok(results.every((r) => r.ok))
  assert.deepEqual(mgr.calls, [['off-a', true], ['off-b', true]])
  assert.ok(events.some((e) => e.name === 'off-a' && e.state === 'done'))
})

test('executeEnable reports a failed enable with a manual step and keeps going', async () => {
  const mgr = healthManager([], { failEnable: (n) => n === 'off-a' })
  const results = await executeEnable({ pluginManager: mgr }, ['off-a', 'off-b'])
  assert.equal(results[0].ok, false)
  assert.equal(results[1].ok, true)
  // management-required is system-managed: honestly classified as not user-actionable.
  assert.equal(results[0].manual.kind, 'blocked')
})

test('executeEnable without a manager returns a clean manager-unavailable result', async () => {
  const results = await executeEnable({}, ['off-a'])
  assert.equal(results.length, 1)
  assert.equal(results[0].ok, false)
  assert.equal(results[0].error.code, 'manager-unavailable')
})

// Regression: capability providers must be enabled BEFORE consumers, or a suite enabled
// before tool-host/foundation provides `os` reports a transient "waiting for service" failure.
test('executeEnable enables capability providers before consumers regardless of input order', async () => {
  const mgr = healthManager([])
  await executeEnable({ pluginManager: mgr }, ['@capyclaw/browser-suite', '@capyclaw/caption-map', '@capyclaw/tool-host', '@capyclaw/foundation'])
  const order = mgr.calls.filter((c) => c[1] === true).map((c) => c[0])
  assert.ok(order.indexOf('@capyclaw/foundation') < order.indexOf('@capyclaw/browser-suite'), 'foundation before browser-suite')
  assert.ok(order.indexOf('@capyclaw/tool-host') < order.indexOf('@capyclaw/browser-suite'), 'tool-host before browser-suite')
  assert.ok(order.indexOf('@capyclaw/tool-host') < order.indexOf('@capyclaw/caption-map'), 'tool-host before caption-map')
})

// Regression: an enable that failed only because a provider's service was not up yet, but whose
// fiber is actually live once providers came up in the same pass, must be reconciled to success
// (never left as a false permanent operation-error).
test('executeEnable reconciles a transient waiting-for-service failure once the provider is up', async () => {
  let osUp = false
  const calls = []
  const mgr = {
    async listBundles() { return [bundleRow('@capyclaw/browser-suite', ['ebs']), bundleRow('@capyclaw/tool-host', ['eth'])] },
    async listPlugins() { return [{ entryId: 'ebs', fiberPhase: osUp ? 'active' : 'pending' }, { entryId: 'eth', fiberPhase: osUp ? 'active' : 'pending' }] },
    async setBundleEnabled(name, on) {
      calls.push([name, on])
      if (name === '@capyclaw/tool-host') { osUp = true; return { application: 'applied' } }
      // The manager's enable call reports a stale "did not activate" warning even though the
      // fiber comes up once os is available; reconciliation must catch the real liveness.
      return { application: 'failed', error: { code: 'operation-error', diagnostic: 'dsh: warning: 2 entries did not activate; pending (waiting for service: os)' } }
    },
  }
  const results = await executeEnable({ pluginManager: mgr }, ['@capyclaw/browser-suite', '@capyclaw/tool-host'])
  const order = calls.filter((c) => c[1] === true).map((c) => c[0])
  assert.ok(order.indexOf('@capyclaw/tool-host') < order.indexOf('@capyclaw/browser-suite'), 'provider first')
  const bs = results.find((r) => r.name === '@capyclaw/browser-suite')
  assert.equal(bs.ok, true, 'transient failure reconciled to success')
  assert.equal(bs.recovered, 'already-running')
  assert.equal(bs.manual, undefined)
})

// Regression (user report: "修复了一次，第二次打开还是一样"): a bundle whose module is already
// live but which is NOT in the profile selection still has to have its enable persisted. The old
// shortcut treated liveness alone as "already-running", never called setBundleEnabled, and health
// kept classifying the same dependency as disabled on every reopen.
test('executeEnable writes the selection for a live bundle that is not enabled yet', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A))
    setProfile(dir, { [A.name]: A.spec }, []) // installed, live, but not selected
    let enabled = false
    const calls = []
    const mgr = {
      async listBundles() { return [{ name: A.name, enabled, installed: true, availability: 'profile', rows: [{ entryId: 'ea' }] }] },
      async listPlugins() { return [{ entryId: 'ea', fiberPhase: 'active' }] },
      async setBundleEnabled(name, on) { calls.push([name, on]); enabled = on; return { application: 'restart-required' } },
    }
    const results = await executeEnable({ pluginManager: mgr }, [A.name])
    assert.deepEqual(calls, [[A.name, true]], 'a live-but-unselected bundle is still enabled')
    assert.equal(results[0].ok, true, 'a persisted restart-required enable is success')
    assert.notEqual(results[0].recovered, 'already-running')
    const h = await inspectHealth({ pluginManager: mgr })
    assert.ok(h.running.includes(A.name), 'health now reports it as running')
    assert.ok(!h.disabled.includes(A.name))
  })
})

test('executeEnable keeps the already-running shortcut when the bundle is selected and live', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A))
    setProfile(dir, { [A.name]: A.spec }, [A.name]) // already selected
    const mgr = liveManager({ bundles: [bundleRow(A.name, ['ea'])], plugins: [{ entryId: 'ea', fiberPhase: 'active' }] })
    const results = await executeEnable({ pluginManager: mgr }, [A.name])
    assert.deepEqual(mgr.calls, [], 'no redundant enable for a selected live bundle')
    assert.equal(results[0].ok, true)
    assert.equal(results[0].recovered, 'already-running')
  })
})

// ---------- wizard routes ----------
test('GET health route returns the manifest classification', async () => {
  const [A, , C] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A)); installPkg(dir, C.name, verOf(C))
    setProfile(dir, { [A.name]: A.spec, [C.name]: C.spec }, [A.name])
    const ctx = { pluginManager: healthManager([]) }
    const res = await dispatchWizard({ ctx, engine: engineFor(ctx) }, 'health', q({}))
    assert.equal(res.status, 200)
    assert.equal(res.body.source, 'manifest')
    assert.ok(res.body.disabled.includes(C.name))
  })
})

test('POST enable with explicit names runs an enable job to 100%', async () => {
  const mgr = healthManager([])
  const ctx = { pluginManager: mgr }
  const engine = engineFor(ctx)
  const start = await dispatchWizard({ ctx, engine }, 'enable', q({ names: ['off-a', 'off-b'] }))
  assert.equal(start.status, 200)
  assert.equal(start.body.job.kind, 'enable')
  const id = start.body.job.id
  await waitFor(() => engine.get(id)?.status === 'done')
  const job = engine.get(id)
  assert.equal(job.ok, true)
  assert.equal(job.percent, 100)
  assert.deepEqual(mgr.calls, [['off-a', true], ['off-b', true]])
})

test('POST enable all=1 enables every disabled manifest dependency', async () => {
  const [A, , C] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A)); installPkg(dir, C.name, verOf(C))
    setProfile(dir, { [A.name]: A.spec, [C.name]: C.spec }, [A.name]) // C disabled
    const mgr = healthManager([])
    const ctx = { pluginManager: mgr }
    const engine = engineFor(ctx)
    const start = await dispatchWizard({ ctx, engine }, 'enable', q({ all: '1' }))
    assert.equal(start.status, 200)
    const id = start.body.job.id
    await waitFor(() => engine.get(id)?.status === 'done')
    assert.ok(mgr.calls.some((c) => c[0] === C.name && c[1] === true))
    assert.ok(!mgr.calls.some((c) => c[0] === A.name)) // already running, not re-enabled
  })
})

test('POST enable with no disabled targets is a 400, and a second mutation while running is refused', async () => {
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    const ctx = { pluginManager: healthManager([]) }
    const engine = engineFor(ctx)
    const empty = await dispatchWizard({ ctx, engine }, 'enable', q({ all: '1' }))
    assert.equal(empty.status, 400) // nothing installed -> nothing disabled
    const first = await dispatchWizard({ ctx, engine }, 'enable', q({ names: ['off-a'] }))
    assert.equal(first.status, 200)
    const second = await dispatchWizard({ ctx, engine }, 'enable', q({ names: ['off-b'] }))
    assert.equal(second.status, 400) // another mutation job is already running
    await waitFor(() => engine.get(first.body.job.id)?.status === 'done')
  })
})

// ---------- one-click repair ----------
test('POST repair runs a single repair job to 100% with combined progress', async () => {
  const ctx = { pluginManager: healthManager([]) }
  const engine = engineFor(ctx)
  const start = await dispatchWizard({ ctx, engine }, 'repair', q({}))
  assert.equal(start.status, 200)
  assert.equal(start.body.job.kind, 'repair')
  const id = start.body.job.id
  await waitFor(() => engine.get(id)?.status === 'done')
  const job = engine.get(id)
  assert.equal(job.ok, true)
  assert.equal(job.percent, 100)
  assert.equal(job.total, 2)
  assert.equal(job.results.length, 2)
  assert.ok(job.items.x && job.items.y)
})

test('POST repair honors allowVersionChange=0 and refuses a concurrent mutation', async () => {
  const ctx = { pluginManager: healthManager([]) }
  const engine = engineFor(ctx)
  const start = await dispatchWizard({ ctx, engine }, 'repair', q({ allowVersionChange: '0' }))
  assert.equal(start.status, 200)
  assert.equal(start.body.job.allowVersionChange, false)
  const second = await dispatchWizard({ ctx, engine }, 'repair', q({}))
  assert.equal(second.status, 400)
  await waitFor(() => engine.get(start.body.job.id)?.status === 'done')
})

test('repair is unavailable cleanly when no runner is wired', async () => {
  const engine = createJobEngine({ runScan: async () => ({}), runApply: async () => [], runEnable: async () => [] })
  assert.throws(() => engine.startRepair({}), /Repair is not available/)
})

// ---------- real runtime liveness + "拉起运行" (activate) ----------
// A manager that exposes the loader liveness surface (listPlugins fiberPhase + per-row entryId)
// and records setPluginEnabled toggles used to restart an inactive plugin entry.
function liveManager({ bundles = [], plugins = [], failToggle = null, toggleResult = null } = {}) {
  const calls = []
  return {
    calls,
    async listBundles() { return bundles },
    async listPlugins() { return plugins },
    async setBundleEnabled(name, on) { calls.push(['bundle', name, on]); return { application: 'applied' } },
    async setPluginEnabled(id, on) {
      calls.push(['plugin', id, on])
      if (failToggle && failToggle(id, on)) return { application: 'failed', error: { code: 'operation-error', diagnostic: 'toggle failed' } }
      if (toggleResult) return toggleResult
      return { application: 'applied' }
    },
  }
}
const bundleRow = (name, entryIds, enabled = true) => ({
  name, enabled, installed: true, availability: 'profile', optional: true, readOnlyReason: null,
  rows: entryIds.map((id) => ({ entryId: id })),
})

test('inspectHealth distinguishes actually-running from enabled-but-not-running via fiberPhase', async () => {
  const [A, B, C, D] = PLAIN
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    const deps = { [A.name]: A.spec, [B.name]: B.spec, [C.name]: C.spec }
    installPkg(dir, A.name, verOf(A)); installPkg(dir, B.name, verOf(B)); installPkg(dir, C.name, verOf(C))
    setProfile(dir, deps, [A.name, B.name, C.name])
    const manager = liveManager({
      bundles: [bundleRow(A.name, ['ea']), bundleRow(B.name, ['eb']), bundleRow(C.name, ['ec'])],
      plugins: [
        { entryId: 'ea', fiberPhase: 'active' },
        { entryId: 'eb', fiberPhase: 'failed', diagnostic: 'boom at startup' },
        { entryId: 'ec', fiberPhase: 'pending' },
      ],
    })
    const h = await inspectHealth({ pluginManager: manager })
    assert.equal(h.ok, true)
    assert.equal(h.livenessVerified, true)
    assert.ok(h.running.includes(A.name))
    assert.ok(h.pending.includes(B.name))
    assert.ok(h.pending.includes(C.name))
    assert.ok(!h.running.includes(B.name))
    assert.equal(h.needsActivate, true)
    const bItem = h.items.find((i) => i.name === B.name)
    assert.equal(bItem.state, 'pending')
    assert.equal(bItem.fiberPhase, 'failed')
    assert.equal(bItem.diagnostic, 'boom at startup')
    assert.ok(h.missing.includes(D.name))
  })
})

test('an enabled bundle with no live entry is pending (needs a host restart), not running', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A))
    setProfile(dir, { [A.name]: A.spec }, [A.name])
    const h = await inspectHealth({ pluginManager: liveManager({ bundles: [bundleRow(A.name, [])], plugins: [] }) })
    assert.equal(h.livenessVerified, true)
    assert.ok(h.pending.includes(A.name))
    const it = h.items.find((i) => i.name === A.name)
    assert.equal(it.fiberPhase, 'no-entry')
    assert.deepEqual(it.entryIds, [])
  })
})

// Suite-composed member: no standalone entryId, but a live plugin entry under its module name.
// Health must classify it running (not pending/disabled) so repair never collides with it.
test('inspectHealth treats a suite-composed member live by module name as running', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A))
    setProfile(dir, { [A.name]: A.spec }, [A.name])
    const suiteBundle = { name: A.name, enabled: true, installed: true, availability: 'profile', optional: true, readOnlyReason: null, rows: [{ moduleName: A.name }] }
    const manager = liveManager({ bundles: [suiteBundle], plugins: [{ entryId: 'suite-fiber', moduleName: A.name, fiberPhase: 'active' }] })
    const h = await inspectHealth({ pluginManager: manager })
    assert.equal(h.livenessVerified, true)
    assert.ok(h.running.includes(A.name))
    assert.ok(!h.pending.includes(A.name))
    const it = h.items.find((i) => i.name === A.name)
    assert.equal(it.state, 'running')
    assert.equal(it.live, true)
  })
})

test('liveness unverified (no listPlugins) falls back to enabled=running and is disclosed', async () => {
  const [A] = PICK
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A))
    setProfile(dir, { [A.name]: A.spec }, [A.name])
    const h = await inspectHealth({ pluginManager: healthManager([bundleRow(A.name, ['ea'])]) })
    assert.equal(h.livenessVerified, false)
    assert.ok(h.running.includes(A.name))
    assert.equal(h.pending.length, 0)
  })
})

test('executeActivate restarts an inactive entry by toggling setPluginEnabled off then on', async () => {
  const [A] = PICK
  const manager = liveManager({ bundles: [bundleRow(A.name, ['ea'])], plugins: [{ entryId: 'ea', fiberPhase: 'failed' }] })
  const results = await executeActivate({ pluginManager: manager }, [A.name])
  assert.deepEqual(manager.calls, [['plugin', 'ea', false], ['plugin', 'ea', true]])
  assert.equal(results.length, 1)
  assert.equal(results[0].ok, true)
  assert.equal(results[0].application, 'applied')
})

test('executeActivate reports restart-required honestly when the host has no hot reload', async () => {
  const [A] = PICK
  const manager = liveManager({ bundles: [bundleRow(A.name, ['ea'])], plugins: [{ entryId: 'ea', fiberPhase: 'pending' }], toggleResult: { application: 'restart-required' } })
  const results = await executeActivate({ pluginManager: manager }, [A.name])
  assert.equal(results[0].ok, false)
  assert.equal(results[0].application, 'restart-required')
  assert.equal(results[0].manual.kind, 'restart')
})

test('executeActivate with no live entry needs a host restart and never toggles', async () => {
  const [A] = PICK
  const manager = liveManager({ bundles: [bundleRow(A.name, [])], plugins: [] })
  const results = await executeActivate({ pluginManager: manager }, [A.name])
  assert.equal(results[0].ok, false)
  assert.equal(results[0].error.code, 'no-live-entry')
  assert.equal(results[0].manual.kind, 'restart')
  assert.equal(manager.calls.length, 0)
})

test('executeActivate surfaces a failed toggle as a retryable manual step and degrades without a manager', async () => {
  const [A] = PICK
  const failing = liveManager({ bundles: [bundleRow(A.name, ['ea'])], plugins: [{ entryId: 'ea', fiberPhase: 'failed' }], failToggle: (id, on) => on === true })
  const r = await executeActivate({ pluginManager: failing }, [A.name])
  assert.equal(r[0].ok, false)
  assert.equal(r[0].manual.kind, 'retry')
  const none = await executeActivate({}, [A.name])
  assert.equal(none[0].ok, false)
  assert.equal(none[0].error.code, 'manager-unavailable')
})

test('activate route runs an activate job; all=1 targets pending; empty is 400; concurrent refused', async () => {
  const [A, B] = PLAIN
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    installPkg(dir, A.name, verOf(A)); installPkg(dir, B.name, verOf(B))
    setProfile(dir, { [A.name]: A.spec, [B.name]: B.spec }, [A.name, B.name])
    const ctx = { pluginManager: liveManager({ bundles: [bundleRow(A.name, ['ea']), bundleRow(B.name, ['eb'])], plugins: [{ entryId: 'ea', fiberPhase: 'failed' }, { entryId: 'eb', fiberPhase: 'pending' }] }) }
    const engine = engineFor(ctx)
    const empty = await dispatchWizard({ ctx, engine }, 'activate', q({}))
    assert.equal(empty.status, 400) // no names and no all=1
    const all = await dispatchWizard({ ctx, engine }, 'activate', q({ all: '1' }))
    assert.equal(all.status, 200)
    assert.equal(all.body.job.kind, 'activate')
    assert.equal(all.body.job.total, 2) // both pending
    const second = await dispatchWizard({ ctx, engine }, 'activate', q({ names: [A.name] }))
    assert.equal(second.status, 400) // a mutation job is already running
    await waitFor(() => engine.get(all.body.job.id)?.status === 'done')
    const job = engine.get(all.body.job.id)
    assert.equal(job.ok, true)
    assert.equal(job.percent, 100)
  })
})

test('activate is unavailable cleanly when no runner is wired', async () => {
  const engine = createJobEngine({ runScan: async () => ({}), runApply: async () => [], runEnable: async () => [] })
  assert.throws(() => engine.startActivate({ names: ['x'] }), /Activate is not available/)
})
