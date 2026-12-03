import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { executeEnvironmentPlan, executeSelfUpdate } from '../index.js'
import { isLockFailure } from '../lib/quarantine.mjs'

// A real diagnostic shape recorded while a running dsh-tailcat-host.exe held the
// package open. Username sanitised; pnpm's Windows wording kept verbatim.
const EPERM = '[ERR_PNPM_EPERM] [importPackage C:\\Users\\tester\\.dsh\\profiles\\desktop\\node_modules\\dsh-mobile-tailcat-win32-x64] EPERM, Permission denied: \\\\?\\C:\\Users\\tester\\.dsh\\profiles\\desktop\\node_modules\\dsh-mobile-tailcat-win32-x64_tmp_39368_11\\dsh-tailcat-host.exe'
const EBUSY = 'failed to remove existing directory "C:\\p\\node_modules\\.pnpm\\x\\node_modules\\y" prior to swap: 另一个程序正在使用此文件，进程无法访问。 (os error 32)'

function tmpProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cenv-lock-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p', dependencies: {}, dsh: { profile: { bundles: [] } } }), 'utf8')
  return dir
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

// Manager whose install fails with a file lock for the first `lockTimes` calls, then applies.
function lockManager({ lockTimes = 1, message = EPERM, code = 'operation-error' } = {}) {
  const calls = []
  let n = 0
  return {
    calls,
    async listBundles() { return [] },
    async listPlugins() { return { rows: [] } },
    async installBundle(spec) {
      calls.push(['install', spec])
      n += 1
      if (n <= lockTimes) return { application: 'failed', error: { code, diagnostic: message } }
      return { application: 'applied' }
    },
    async updateBundle(name, version) {
      calls.push(['update', name, version])
      n += 1
      if (n <= lockTimes) return { application: 'failed', error: { code, diagnostic: message } }
      return { result: { application: 'applied' } }
    },
    async setBundleEnabled(name, on) { calls.push(['enable', name, on]); return { application: 'applied' } },
  }
}

const plan = (name = 'dsh-mobile-tailcat-win32-x64') => ({
  manifest: { bundles: [] },
  actions: [{ name, action: 'install', spec: `${name}@1.1.7` }],
})

// ---------- the classifier is the hinge: get it wrong and nothing is retried ----------
test('real pnpm Windows lock diagnostics are classified as locks (and plain failures are not)', () => {
  assert.equal(isLockFailure({ error: { code: 'operation-error', diagnostic: EPERM } }), true)
  assert.equal(isLockFailure({ error: { code: 'operation-error', diagnostic: EBUSY } }), true)
  assert.equal(isLockFailure({ application: 'failed', error: { diagnostic: 'ERR_PNPM_NO_MATCHING_VERSION No matching version' } }), false)
  assert.equal(isLockFailure({ application: 'failed', error: { diagnostic: 'network timeout' } }), false)
  assert.equal(isLockFailure(null), false)
})

// ---------- a plain transient failure keeps the old single retry ----------
test('a transient non-lock failure is retried exactly once and does not pretend to unlock', async () => {
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    const log = []
    const mgr = lockManager({ lockTimes: 5, message: 'operation failed: unexpected internal state', code: 'operation-error' })
    const results = await executeEnvironmentPlan({ pluginManager: mgr, profileContext: { dir } }, plan(), { log: (e) => log.push(e) })
    const installs = mgr.calls.filter((c) => c[0] === 'install').length
    assert.equal(installs, 2, 'one attempt plus exactly one retry')
    assert.equal(results.length, 1)
    assert.equal(results[0].application, 'failed')
    assert.equal(results[0].manual?.kind, 'retry')
    assert.ok(!log.some((e) => e.action === 'unlock-retry'), 'no unlock story for a non-lock failure')
  })
})

// ---------- the ladder: lock, retry, success ----------
test('a file lock is retried with an unlock story instead of failing on the first EPERM', async () => {
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    const log = []
    const mgr = lockManager({ lockTimes: 2 })
    const results = await executeEnvironmentPlan({ pluginManager: mgr, profileContext: { dir } }, plan(), { log: (e) => log.push(e) })
    assert.equal(mgr.calls.filter((c) => c[0] === 'install').length, 3, 'first attempt plus two retries')
    assert.equal(results[0].application, 'applied', 'the install ends up succeeding')
    const unlock = log.filter((e) => e.action === 'unlock-retry')
    assert.equal(unlock.length, 2)
    assert.match(unlock[0].note, /file lock released .*retry 1\/3/)
    assert.match(unlock[1].note, /retry 2\/3/)
    assert.match(unlock[0].note, /dsh-mobile-tailcat-win32-x64/, 'the note names the locked package, not an absolute path')
    assert.ok(!unlock[0].note.includes(dir), 'logs never leak the profile path')
  })
})

// ---------- honest give-up: three retries then the real failure + manual step ----------
test('a lock that never clears ends as a lock result naming the package, not a bare failure', async () => {
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    const mgr = lockManager({ lockTimes: 99 })
    const results = await executeEnvironmentPlan({ pluginManager: mgr, profileContext: { dir } }, plan(), {})
    assert.equal(mgr.calls.filter((c) => c[0] === 'install').length, 4, 'first attempt plus the three-wait ladder')
    assert.equal(results[0].application, 'failed')
    assert.equal(results[0].ok, false)
    assert.equal(results[0].manual?.kind, 'lock')
    assert.equal(results[0].manual?.lockedPath, 'dsh-mobile-tailcat-win32-x64')
  })
})

// ---------- opt-out still works (route-level quarantine=0) ----------
test('quarantine=0 keeps the single-retry behaviour and never intervenes', async () => {
  const dir = tmpProfile()
  await withProfile(dir, async () => {
    const mgr = lockManager({ lockTimes: 2 })
    const results = await executeEnvironmentPlan({ pluginManager: mgr, profileContext: { dir } }, plan(), { quarantine: false })
    assert.equal(mgr.calls.filter((c) => c[0] === 'install').length, 3, 'the ladder still waits, it just has no shield to call')
    assert.equal(results[0].application, 'applied')
  })
})

// ---------- self-update path: the shield holds through an update that locks ----------
test('self-update survives a locked update and still reports the version change', async () => {
  const dir = tmpProfile()
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'p',
    dependencies: { 'capyclaw': '0.14.11' },
    dsh: { profile: { bundles: ['capyclaw'] } },
  }), 'utf8')
  fs.mkdirSync(path.join(dir, 'node_modules', 'capyclaw'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'node_modules', 'capyclaw', 'package.json'), JSON.stringify({ name: 'capyclaw', version: '0.14.11' }), 'utf8')
  await withProfile(dir, async () => {
    const log = []
    const mgr = lockManager({ lockTimes: 1 })
    const done = await executeSelfUpdate(
      { pluginManager: mgr, profileContext: { dir } },
      { version: '0.14.99', log: (e) => log.push(e) },
    )
    assert.equal(done.length, 1)
    assert.equal(done[0].ok, true)
    assert.equal(done[0].application, 'applied')
    assert.equal(mgr.calls.filter((c) => c[0] === 'update').length, 2, 'failed once, unlocked, retried once')
    assert.ok(log.some((e) => e.action === 'unlock-retry'))
  })
})