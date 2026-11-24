import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOpLog } from '../lib/oplog.mjs'
import { createJobEngine } from '../lib/jobs.mjs'
import { dispatchWizard, manualActionFor, executeRepair, inspectHealth, detectConflicts } from '../index.js'
import { MANIFEST } from '../manifest.js'

// 0.11.0: complete operation log, conflict classification, superseded-suite cleanup,
// repair-respects-disables, and jobId threading. These are the features that let a user
// copy a FULL diagnostic instead of a truncated error, and stop repair from starting
// plugins they deliberately disabled.

const delay = (ms) => new Promise((r) => setTimeout(r, ms))
function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }
async function withDir(prefix, fn) {
  const dir = tmpDir(prefix)
  try { return await fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

// ---------- oplog module ----------
test('oplog records timestamped entries and filters by jobId/name with a limit', () => {
  const log = createOpLog({})
  log.add({ jobId: 'j1', name: 'a', action: 'install', ok: true })
  log.add({ jobId: 'j1', name: 'b', action: 'install', ok: false, error: { code: 'operation-error', diagnostic: 'boom' } })
  log.add({ jobId: 'j2', name: 'a', action: 'enable', ok: true })
  assert.equal(log.list({}).length, 3)
  assert.equal(log.list({ jobId: 'j1' }).length, 2)
  assert.equal(log.list({ name: 'a' }).length, 2)
  assert.equal(log.list({ jobId: 'j1', name: 'b' }).length, 1)
  assert.equal(log.list({ limit: 1 }).length, 1)
  const e = log.list({ name: 'b' })[0]
  assert.ok(typeof e.at === 'number')
  assert.equal(e.code, 'operation-error')
  assert.equal(e.diagnostic, 'boom')
  assert.equal(e.error, undefined) // normalized away
})

test('oplog ring-caps entries and caps oversized diagnostics', () => {
  const log = createOpLog({ max: 3 })
  for (let i = 0; i < 10; i++) log.add({ name: 'n' + i, ok: true })
  assert.equal(log.list({}).length, 3)
  assert.equal(log.list({})[0].name, 'n7') // oldest dropped
  const big = createOpLog({})
  big.add({ name: 'x', ok: false, error: { code: 'c', diagnostic: 'y'.repeat(20000) } })
  const capped = big.list({})[0].diagnostic
  assert.ok(capped.length < 7000) // 6000 chars + a short truncation marker
  assert.ok(capped.includes('truncated at 6000'))
})

test('oplog persists to disk and reloads on restart', () => withDir('cenv-oplog-', async (dir) => {
  const file = path.join(dir, 'plugin-data', 'capyclaw', 'operation-log.json')
  const a = createOpLog({ file })
  a.add({ jobId: 'j', name: 'pkg', action: 'install', ok: false, error: { code: 'operation-error', diagnostic: 'full detail here' } })
  assert.ok(fs.existsSync(file))
  const b = createOpLog({ file }) // simulate host restart
  const entries = b.list({})
  assert.equal(entries.length, 1)
  assert.equal(entries[0].diagnostic, 'full detail here')
}))

// ---------- log route + version visibility ----------
test('dispatchWizard log route returns filtered entries; state carries the plugin version', async () => {
  const log = createOpLog({})
  log.add({ jobId: 'j1', name: 'a', action: 'install', ok: true })
  log.add({ jobId: 'j2', name: 'b', action: 'enable', ok: true })
  const engine = { list: () => [], isRunning: () => false }
  const r = await dispatchWizard({ ctx: {}, engine, diag: {}, oplog: log }, 'log', new URLSearchParams('jobId=j1'))
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.entries.length, 1)
  assert.equal(r.body.entries[0].name, 'a')
  const state = await dispatchWizard({ ctx: {}, engine, diag: {}, oplog: log }, 'state', new URLSearchParams())
  assert.ok(state.body.version) // SELF_VERSION read from package.json
})

// ---------- conflict classification ----------
test('manualActionFor classifies a service-registration collision as conflict with the service name', () => {
  const m = manualActionFor({ name: 'x', ok: false, error: { code: 'operation-error', diagnostic: 'Error: service "deepseekAccount" has been registered at <DeepSeekAccount>' } })
  assert.equal(m.kind, 'conflict')
  assert.equal(m.service, 'deepseekAccount')
  const generic = manualActionFor({ name: 'y', ok: false, error: { code: 'operation-error', diagnostic: 'service "foo" has been registered' } })
  assert.equal(generic.kind, 'conflict')
  assert.equal(generic.service, 'foo')
  // A registry/network failure is still a retry, not a conflict.
  const reg = manualActionFor({ name: 'z', ok: false, error: { code: 'operation-error', diagnostic: 'ERR_PNPM_NO_MATCHING_VERSION' } })
  assert.equal(reg.kind, 'registry')
})

// ---------- disk-profile helpers (mirror repair.test.mjs) ----------
function tmpProfile() {
  const dir = tmpDir('cenv-oplog-profile-')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'test-profile', dependencies: {}, dsh: { profile: { bundles: [] } } }), 'utf8')
  return dir
}
function setProfile(dir, deps, bundles) {
  const file = path.join(dir, 'package.json')
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  j.dependencies = deps; j.dsh = { profile: { bundles } }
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
function mgrWith(rows) {
  const calls = []
  const enabled = new Set(rows.filter((r) => r.enabled).map((r) => r.name))
  return {
    calls,
    async listBundles() { return rows.map((r) => ({ ...r, enabled: enabled.has(r.name) })) },
    async installBundle(spec) { calls.push(['install', spec]); return { application: 'applied' } },
    async updateBundle(name, v) { calls.push(['update', name, v]); return { result: { application: 'applied' } } },
    async removeBundle(name) { calls.push(['remove', name]); return { application: 'applied' } },
    async setBundleEnabled(name, on) { calls.push(['enable', name, on]); if (on) enabled.add(name); else enabled.delete(name); return { application: 'applied' } },
    async setPluginEnabled(id, on) { calls.push(['plugin', id, on]); return { application: 'applied' } },
  }
}

// ---------- superseded-suite conflict: consent-gated disable ----------
test('repair disables a confirmed superseded skill bundle BEFORE installing the suite, and logs it', () => withProfile(tmpProfile(), async () => {
  const dir = process.env.DSH_PROFILE_DIR
  const suite = MANIFEST.packages.find((p) => p.name === '@capyclaw/browser-suite')
  const skill = '@capyclaw/browser-skill-api'
  // Everything installed+enabled at pin EXCEPT the suite (missing); the standalone skill is
  // installed+enabled (the leftover that collides with the suite's composed member).
  const deps = {}; const bundles = []
  for (const p of WIN) {
    if (p.name === suite.name) continue
    installPkg(dir, p.name, verOf(p)); deps[p.name] = p.spec; bundles.push(p.name)
  }
  installPkg(dir, skill, '0.2.4'); deps[skill] = skill + '@0.2.4'; bundles.push(skill)
  setProfile(dir, deps, bundles)
  const rows = WIN.filter((p) => p.name !== suite.name).map((p) => ({ name: p.name, enabled: true, installed: verOf(p), availability: 'profile', rows: [] }))
  rows.push({ name: skill, enabled: true, installed: '0.2.4', availability: 'profile', rows: [] })
  const mgr = mgrWith(rows)
  const entries = []
  const results = await executeRepair({ pluginManager: mgr, profileContext: { dir } }, { log: (e) => entries.push(e), jobId: 'job-x', confirmDisable: [skill] })
  // The user-confirmed superseded skill was disabled BEFORE the suite install, and logged.
  assert.ok(mgr.calls.some((c) => c[0] === 'enable' && c[1] === skill && c[2] === false))
  assert.ok(mgr.calls.some((c) => c[0] === 'install' && c[1] === suite.spec))
  const disableIdx = mgr.calls.findIndex((c) => c[0] === 'enable' && c[1] === skill && c[2] === false)
  const installIdx = mgr.calls.findIndex((c) => c[0] === 'install' && c[1] === suite.spec)
  assert.ok(disableIdx >= 0 && installIdx > disableIdx)
  assert.ok(entries.some((e) => e.action === 'disable-conflict' && e.name === skill && e.jobId === 'job-x'))
  assert.ok(results.some((r) => r.name === suite.name && r.ok))
}))

test('without user confirmation repair does NOT disable the superseded skill; detectConflicts lists it', () => withProfile(tmpProfile(), async () => {
  const dir = process.env.DSH_PROFILE_DIR
  const suite = MANIFEST.packages.find((p) => p.name === '@capyclaw/browser-suite')
  const skill = '@capyclaw/browser-skill-api'
  const deps = {}; const bundles = []
  for (const p of WIN) {
    if (p.name === suite.name) continue
    installPkg(dir, p.name, verOf(p)); deps[p.name] = p.spec; bundles.push(p.name)
  }
  installPkg(dir, skill, '0.2.4'); deps[skill] = skill + '@0.2.4'; bundles.push(skill)
  setProfile(dir, deps, bundles)
  const rows = WIN.filter((p) => p.name !== suite.name).map((p) => ({ name: p.name, enabled: true, installed: verOf(p), availability: 'profile', rows: [] }))
  rows.push({ name: skill, enabled: true, installed: '0.2.4', availability: 'profile', rows: [] })
  const mgr = mgrWith(rows)
  const conflicts = await detectConflicts({ pluginManager: mgr, profileContext: { dir } })
  assert.ok(conflicts.some((c) => c.name === skill && c.kind === 'superseded' && c.suite === suite.name))
  await executeRepair({ pluginManager: mgr, profileContext: { dir } }, {})
  assert.ok(!mgr.calls.some((c) => c[0] === 'enable' && c[1] === skill && c[2] === false))
}))

test('out-of-scope account plugin is not flagged; explicit confirmDisable still toggles a non-bundle entry', () => withProfile(tmpProfile(), async () => {
  const dir = process.env.DSH_PROFILE_DIR
  setProfile(dir, {}, [])
  const builtin = '@deepseek-ai/dsh-deepseek-account-platform'
  const calls = []
  const mgr = {
    async listBundles() { return [] },
    async listPlugins() { return [{ entryId: 'e-builtin', moduleName: builtin, enabled: true, fiberPhase: 'active' }] },
    async setBundleEnabled(name, on) { calls.push(['bundle', name, on]); return { application: 'failed', error: { code: 'unknown-plugin' } } },
    async setPluginEnabled(id, on) { calls.push(['plugin', id, on]); return { application: 'applied' } },
    async installBundle(spec) { calls.push(['install', spec]); return { application: 'applied' } },
  }
  // ddr0-account is OUT of the authoritative manifest scope, so capyclaw never proposes taking
  // over the account service: the built-in account plugin is NOT flagged as a conflict.
  const conflicts = await detectConflicts({ pluginManager: mgr, profileContext: { dir } })
  assert.equal(conflicts.find((x) => x.name === builtin), undefined, 'out-of-scope account plugin must not be flagged')
  // The confirmDisable entry-toggle fallback still works for an explicitly confirmed non-bundle
  // name (bundle toggle fails -> fall back to the live plugin entry), logged as disable-conflict.
  const entries = []
  await executeRepair({ pluginManager: mgr, profileContext: { dir } }, { confirmDisable: [builtin], log: (e) => entries.push(e), jobId: 'j2' })
  assert.ok(calls.some((x) => x[0] === 'plugin' && x[1] === 'e-builtin' && x[2] === false))
  assert.ok(entries.some((e) => e.action === 'disable-conflict' && e.name === builtin))
}))

// ---------- repair = sync all versions + enable all ----------
test('needsRepair is true for a disabled manifest dep and repair enables it (全部启用)', () => withProfile(tmpProfile(), async () => {
  const dir = process.env.DSH_PROFILE_DIR
  const B = WIN.find((p) => p.platforms.includes('macos') && p.platforms.includes('linux'))
  const deps = {}; const bundles = []
  for (const p of WIN) {
    installPkg(dir, p.name, verOf(p)); deps[p.name] = p.spec
    if (p.name !== B.name) bundles.push(p.name) // B deliberately disabled
  }
  setProfile(dir, deps, bundles)
  const rows = WIN.map((p) => ({ name: p.name, enabled: p.name !== B.name, installed: verOf(p), availability: 'profile', rows: [] }))
  const mgr = mgrWith(rows)
  const h = await inspectHealth({ pluginManager: mgr, profileContext: { dir } })
  assert.equal(h.needsRepair, true)
  assert.ok(h.disabled.includes(B.name))
  // 一键修复 = 全部同步版本 + 全部启用: the disabled manifest dep IS enabled.
  await executeRepair({ pluginManager: mgr, profileContext: { dir } }, {})
  assert.ok(mgr.calls.some((c) => c[0] === 'enable' && c[1] === B.name && c[2] === true))
}))

// ---------- jobId threading ----------
test('job engine threads jobId into the repair runner', async () => {
  let seen = null
  const engine = createJobEngine({ runRepair: async (opts) => { seen = opts.jobId; return [{ name: 'x', ok: true }] } })
  const job = engine.startRepair({})
  for (let i = 0; i < 50 && engine.get(job.id).status === 'running'; i++) await delay(5)
  assert.equal(engine.get(job.id).status, 'done')
  assert.equal(seen, job.id)
})

test('job engine threads jobId into the enable runner', async () => {
  let seen = null
  const engine = createJobEngine({ runEnable: async (names, opts) => { seen = opts.jobId; return names.map((n) => ({ name: n, ok: true })) } })
  const job = engine.startEnable({ names: ['a'] })
  for (let i = 0; i < 50 && engine.get(job.id).status === 'running'; i++) await delay(5)
  assert.equal(engine.get(job.id).status, 'done')
  assert.equal(seen, job.id)
})