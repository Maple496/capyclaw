import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import {
  scanStaleInstallDirs,
  cleanupStaleInstallDirs,
  inspectEnvironment,
  executeEnvironmentPlan,
  executeRepair,
  manualActionFor,
  wizardHandler,
} from '../index.js'

// ---- helpers -------------------------------------------------------------
function tmpProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cenv-preflight-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'test-profile', dependencies: {}, dsh: { profile: { bundles: [] } } }), 'utf8')
  return dir
}

// A pnpm staging dir as its failed import leaves it behind: a real-looking package tree.
function makeStale(dir, rel, name, bytes = 0) {
  const p = path.join(dir, 'node_modules', rel, name)
  fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }), 'utf8')
  if (bytes > 0) fs.writeFileSync(path.join(p, 'blob.bin'), Buffer.alloc(bytes, 7))
  return p
}

function withTemp(fn) {
  const dir = tmpProfile()
  const prev = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = dir
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (prev === undefined) delete process.env.DSH_PROFILE_DIR
      else process.env.DSH_PROFILE_DIR = prev
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

function minimalManager() {
  const calls = []
  return {
    calls,
    async listBundles() { return [] },
    async listPlugins() { return [] },
    async installBundle(spec) { calls.push(['install', spec]); return { application: 'applied' } },
    async updateBundle(name, version) { calls.push(['update', name, version]); return { result: { application: 'applied' } } },
    async removeBundle(name) { calls.push(['remove', name]); return { application: 'applied' } },
    async setBundleEnabled(name, on) { calls.push(['enable', name, on]); return { application: 'applied' } },
    async setPluginEnabled(id, on) { calls.push(['plugin', id, on]); return { application: 'applied' } },
  }
}

// ---- scanner: only pnpm's own staging names are cleanup candidates ----
test('scanStaleInstallDirs finds only _tmp_<digits>_<digits> leftovers', async () => {
  await withTemp(async (dir) => {
    const real = makeStale(dir, '', 'dsh-mobile-tailcat-win32-x64')
    const staleA = makeStale(dir, '', 'dsh-mobile-tailcat-win32-x64_tmp_39368_11')
    const staleB = makeStale(dir, '.ignored', 'dsh-mobile-tailcat-win32-x64_tmp_38412_3')
    // Near misses that must NOT be treated as leftovers.
    makeStale(dir, '', 'pkg_tmp_12_x')
    makeStale(dir, '', 'pkg_tmp_12')
    makeStale(dir, '', 'tmp_1_2')

    const found = scanStaleInstallDirs(dir)
    const names = found.map((f) => f.name).sort()
    assert.deepEqual(names, ['.ignored/dsh-mobile-tailcat-win32-x64_tmp_38412_3', 'dsh-mobile-tailcat-win32-x64_tmp_39368_11'])
    assert.deepEqual(found.map((f) => f.path).sort(), [staleA, staleB].sort())
    assert.ok(!found.some((f) => f.path === real))
  })
})

test('scanStaleInstallDirs is empty when node_modules does not exist yet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cenv-preflight-empty-'))
  try {
    assert.deepEqual(scanStaleInstallDirs(dir), [])
    assert.deepEqual(cleanupStaleInstallDirs(dir), { removed: [], failed: [] })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('cleanupStaleInstallDirs removes leftovers and keeps every real package', async () => {
  await withTemp(async (dir) => {
    const real = makeStale(dir, '', 'dsh-mobile-tailcat-win32-x64')
    const staleA = makeStale(dir, '', 'dsh-mobile-tailcat-win32-x64_tmp_1_2')
    const staleB = makeStale(dir, '.ignored', 'other_tmp_9_9', 4096)

    const r = cleanupStaleInstallDirs(dir)
    assert.deepEqual(r.removed.sort(), ['.ignored/other_tmp_9_9', 'dsh-mobile-tailcat-win32-x64_tmp_1_2'])
    assert.deepEqual(r.failed, [])
    assert.equal(fs.existsSync(staleA), false)
    assert.equal(fs.existsSync(staleB), false)
    assert.equal(fs.existsSync(real), true)
  })
})

test('inspectEnvironment reports leftover count and total bytes, never paths', async () => {
  await withTemp(async (dir) => {
    makeStale(dir, '', 'a_tmp_1_2', 1024)
    makeStale(dir, '.ignored', 'b_tmp_3_4', 2048)
    const env = await inspectEnvironment({ profileContext: { dir } })
    assert.equal(env.ok, true)
    assert.equal(env.stale.length, 2)
    assert.ok(env.bytes >= 3072)
    assert.ok(env.stale.every((s) => s.name && typeof s.bytes === 'number'))
    assert.ok(!JSON.stringify(env.stale).includes(dir), 'absolute paths must not leak to the client')
    assert.ok(Array.isArray(env.processes))
  })
})

// ---- HTTP surface: preflight + consent flags ----
function handlerHarness(dir, engine) {
  const ctx = { profileContext: { dir }, pluginManager: { async listBundles() { return [] }, async listPlugins() { return [] } } }
  const handler = wizardHandler({ ctx, engine })
  function request(method, route) {
    return new Promise((resolve, reject) => {
      const req = new EventEmitter()
      req.method = method
      req.url = '/capyclaw/environment/api/' + route
      const res = {
        writeHead(code) { this.code = code },
        end(payload) { resolve({ code: this.code, body: JSON.parse(payload) }) },
      }
      handler(req, res).catch(reject)
    })
  }
  return { request }
}

test('preflight route returns conflicts, leftovers and holders without touching anything', async () => {
  await withTemp(async (dir) => {
    const stale = makeStale(dir, '', 'pkg_tmp_7_8', 512)
    const seen = []
    const engine = { startRepair: (o) => { seen.push(o); return { id: 'j' } } }
    const h = handlerHarness(dir, engine)
    const res = await h.request('GET', 'preflight')
    assert.equal(res.code, 200)
    assert.equal(res.body.ok, true)
    assert.ok(Array.isArray(res.body.conflicts))
    assert.equal(res.body.stale.length, 1)
    assert.ok(res.body.bytes >= 512)
    assert.ok(Array.isArray(res.body.processes))
    assert.equal(fs.existsSync(stale), true, 'preflight is read-only')
    assert.deepEqual(seen, [], 'preflight must not start a job')
  })
})

test('repair route forwards only booleans for the consent flags', async () => {
  await withTemp(async (dir) => {
    const seen = []
    const engine = { startRepair: (o) => { seen.push(o); return { id: 'j' } } }
    const h = handlerHarness(dir, engine)
    const res = await h.request('GET', 'repair?cleanStale=1&stopProcesses=1')
    assert.equal(res.code, 200)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].cleanStale, true)
    assert.equal(seen[0].stopProcesses, true)
    // Anything other than the literal 1 stays off: the request cannot smuggle a value through.
    await h.request('GET', 'repair?cleanStale=../../etc&stopProcesses=yes')
    assert.equal(seen[1].cleanStale, false)
    assert.equal(seen[1].stopProcesses, false)
  })
})

test('self-update route forwards the same consent flags', async () => {
  await withTemp(async (dir) => {
    const seen = []
    const engine = { startSelfUpdate: (o) => { seen.push(o); return { id: 'j' } } }
    const h = handlerHarness(dir, engine)
    const res = await h.request('GET', 'self-update?version=9.9.9&cleanStale=1&stopProcesses=1')
    assert.equal(res.code, 200)
    // quarantine defaults ON (the host only acts on a real lock), so the route always forwards it.
    assert.deepEqual(seen[0], { version: '9.9.9', cleanStale: true, stopProcesses: true, quarantine: true })
    await h.request('GET', 'self-update?version=9.9.9&quarantine=0')
    assert.equal(seen[1].quarantine, false)
  })
})

// ---- execution: authorized cleanup happens before the install, once ----
test('executeRepair removes authorized leftovers and keeps everything else', async () => {
  await withTemp(async (dir) => {
    const real = makeStale(dir, '', 'dsh-mobile-tailcat-win32-x64')
    const stale = makeStale(dir, '', 'dsh-mobile-tailcat-win32-x64_tmp_5_6', 256)
    const staleIgnored = makeStale(dir, '.ignored', 'pkg_tmp_1_1', 128)
    const results = await executeRepair({ pluginManager: minimalManager(), profileContext: { dir } }, { cleanStale: true })
    assert.equal(fs.existsSync(stale), false)
    assert.equal(fs.existsSync(staleIgnored), false)
    assert.equal(fs.existsSync(real), true)
    assert.ok(results.every((r) => r.action !== 'cleanup'), 'a clean cleanup adds no result rows')
  })
})

// Stale leftovers are reclaimed by the install transaction itself (they are garbage, not user
// data); what still requires consent is touching *processes* or real packages.
test('executeRepair reclaims leftovers but never touches real packages', async () => {
  await withTemp(async (dir) => {
    const real = makeStale(dir, '', 'pkg')
    const stale = makeStale(dir, '', 'pkg_tmp_5_6', 256)
    await executeRepair({ pluginManager: minimalManager(), profileContext: { dir } }, {})
    assert.equal(fs.existsSync(stale), false, 'leftover reclaimed without a consent flag')
    assert.equal(fs.existsSync(real), true, 'a real package is never touched')
  })
})

// An install transaction reclaims pnpm's half-swapped leftovers on its own: they are garbage by
// definition (nothing references them) and one machine had 173 of them eating 2.7 GB.
test('an install transaction reclaims stale leftovers without being asked', async () => {
  await withTemp(async (dir) => {
    const real = makeStale(dir, '', 'dsh-mobile-tailcat-win32-x64')
    const stale = makeStale(dir, '.ignored', 'dsh-mobile-tailcat-win32-x64_tmp_9_4', 128)
    const manager = minimalManager()
    const log = []
    const plan = { actions: [{ name: '@capyclaw/foundation', spec: '@capyclaw/foundation@0.1.14', action: 'install' }], manifest: { bundles: [] } }
    await executeEnvironmentPlan(
      { pluginManager: manager, profileContext: { dir } },
      plan,
      { log: (entry) => log.push(entry), quarantine: false },
    )
    assert.equal(fs.existsSync(stale), false, 'the leftover is gone')
    assert.equal(fs.existsSync(real), true, 'a real package is never touched')
    const entries = log.filter((e) => e.action === 'clean-stale')
    assert.equal(entries.length, 1)
    assert.equal(entries[0].ok, true)
    assert.match(entries[0].note, /reclaimed 1 stale install dir/)
    assert.deepEqual(manager.calls.filter((c) => c[0] === 'install').map((c) => c[1]), ['@capyclaw/foundation@0.1.14'])
  })
})

test('cleanup-failed maps to an actionable cleanup hint', () => {
  assert.deepEqual(manualActionFor({ name: '@environment', action: 'cleanup', ok: false, error: { code: 'cleanup-failed', diagnostic: 'boom' } }), { kind: 'cleanup', name: '@environment' })
})
