import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createQuarantine,
  isLockFailure,
  lockedPathOf,
  packageNameFromPath,
  readQuarantineMarker,
  resolveOwners,
  restoreQuarantine,
} from '../lib/quarantine.mjs'

// The real failure this whole module exists for, copied from
// plugin-data/capyclaw/operation-log.json (self-update 0.14.9 -> 0.14.10, 2026-11-25).
const REAL_EPERM = [
  '[WARN] Moving dsh-mobile-tailcat-win32-x64_tmp_38412_3 to "node_modules\\.ignored\\dsh-mobile-tailcat-win32-x64_tmp_38412_3". It is not in the dependency tree and pnpm has no record of installing it.',
  '[ERR_PNPM_EPERM] [importPackage C:\\Users\\tester\\.dsh\\profiles\\desktop\\node_modules\\dsh-mobile-tailcat-win32-x64] EPERM, Permission denied: \\\\?\\C:\\Users\\tester\\.dsh\\profiles\\desktop\\node_modules\\dsh-mobile-tailcat-win32-x64_tmp_39368_11\\dsh-tailcat-host.exe \'\\\\?\\C:\\Users\\tester\\.dsh\\profiles\\desktop\\node_modules\\dsh-mobile-tailcat-win32-x64_tmp_39368_11\\dsh-tailcat-host.exe\'',
].join('\n')
const PROFILE = 'C:\\Users\\tester\\.dsh\\profiles\\desktop'

function tmpDir(prefix = 'capyclaw-quarantine-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

// A profile dir with one installed bundle that depends on the tailcat helper package.
function profileWithTailcatOwner() {
  const dir = tmpDir()
  writeJson(path.join(dir, 'node_modules', 'dsh-mobile-plugin', 'package.json'), {
    name: 'dsh-mobile-plugin',
    version: '0.5.119',
    dependencies: { 'dsh-mobile-tailcat-win32-x64': '1.1.7' },
  })
  writeJson(path.join(dir, 'node_modules', 'dsh-mobile-tailcat-win32-x64', 'package.json'), {
    name: 'dsh-mobile-tailcat-win32-x64',
    version: '1.1.7',
  })
  return dir
}

function tailcatProc(dir) {
  return {
    pid: 10264,
    name: 'dsh-tailcat-host.exe',
    path: path.join(dir, 'node_modules', 'dsh-mobile-tailcat-win32-x64', 'dsh-tailcat-host.exe'),
  }
}

// Deterministic fake manager: records every call and reports the CURRENT enabled state, which is
// what the real manager does after a selection change.
function fakeManager(rows) {
  const state = new Map(rows.map((row) => [row.name, row.enabled !== false]))
  const calls = []
  return {
    calls,
    enabled: (name) => state.get(name),
    async listBundles() {
      return [...state.entries()].map(([name, enabled]) => ({ name, enabled }))
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ name, enabled })
      if (!state.has(name)) return { application: 'failed', error: { code: 'not-bundle' } }
      state.set(name, Boolean(enabled))
      return { application: 'applied' }
    },
  }
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

test('isLockFailure recognizes the real pnpm EPERM diagnostic and ignores unrelated failures', () => {
  assert.equal(isLockFailure(REAL_EPERM), true)
  assert.equal(isLockFailure({ error: { diagnostic: REAL_EPERM } }), true, 'result objects are understood')
  assert.equal(isLockFailure('EPERM, Permission denied'), true)
  assert.equal(isLockFailure('另一个程序正在使用此文件'), true)
  assert.equal(isLockFailure('EBUSY: resource busy or locked'), true)
  // Not locks: a registry hiccup or a bad version must never trigger process killing.
  assert.equal(isLockFailure('ERR_PNPM_NO_MATCHING_VERSION  No matching version found for x@1.0.0'), false)
  assert.equal(isLockFailure('unexpected-package: pnpm touched another dependency'), false)
  assert.equal(isLockFailure(''), false)
  assert.equal(isLockFailure(null), false)
})

test('lockedPathOf names the package that pnpm could not replace', () => {
  const found = lockedPathOf(REAL_EPERM)
  assert.ok(found && found.includes('node_modules'), `expected a node_modules path, got ${found}`)
  assert.equal(packageNameFromPath(found), 'dsh-mobile-tailcat-win32-x64')
  assert.equal(lockedPathOf('no path here'), null)
})

test('packageNameFromPath resolves scoped, plain and internal node_modules paths', () => {
  const base = 'C:\\p\\node_modules\\'
  assert.equal(packageNameFromPath(base + 'dsh-mobile-tailcat-win32-x64\\x.exe'), 'dsh-mobile-tailcat-win32-x64')
  assert.equal(packageNameFromPath(base + '@capyclaw\\capyclaw\\index.js'), '@capyclaw/capyclaw')
  assert.equal(packageNameFromPath(base + '@capyclaw\\capyclaw\\node_modules\\left-pad\\a.js'), 'left-pad', 'the LAST node_modules segment wins')
  assert.equal(packageNameFromPath(base + '.pnpm\\foo@1.0.0\\node_modules\\bar\\a.js'), 'bar')
  assert.equal(packageNameFromPath(base + '.ignored\\x_tmp_1_2\\a.js'), null)
  assert.equal(packageNameFromPath(base + '.bin\\x.cmd'), null)
  assert.equal(packageNameFromPath('C:\\tmp\\not-node-modules\\a.js'), null)
  assert.equal(packageNameFromPath(''), null)
})

test('resolveOwners maps a locked package to the enabled bundle that depends on it', () => {
  const dir = profileWithTailcatOwner()
  const bundles = [{ name: 'dsh-mobile-plugin', enabled: true }, { name: 'unrelated', enabled: true }]
  const owners = resolveOwners({ packages: ['dsh-mobile-tailcat-win32-x64'], bundles, profileDir: dir })
  assert.deepEqual(owners.get('dsh-mobile-tailcat-win32-x64'), ['dsh-mobile-plugin'])
  // A disabled bundle is never an owner: nothing to disable, and its helper should not be running.
  const off = resolveOwners({ packages: ['dsh-mobile-tailcat-win32-x64'], bundles: [{ name: 'dsh-mobile-plugin', enabled: false }], profileDir: dir })
  assert.equal(off.size, 0)
  // A bundle that IS the package owns itself.
  const self = resolveOwners({ packages: ['dsh-mobile-tailcat-win32-x64'], bundles: ['dsh-mobile-tailcat-win32-x64'], profileDir: dir })
  assert.deepEqual(self.get('dsh-mobile-tailcat-win32-x64'), ['dsh-mobile-tailcat-win32-x64'])
})

// ---------------------------------------------------------------------------
// The shield
// ---------------------------------------------------------------------------

test('a clean environment is never touched: arm() is inert and starts no sweep', async () => {
  const dir = profileWithTailcatOwner()
  const markerFile = path.join(dir, 'plugin-data', 'capyclaw', 'quarantine.json')
  const manager = fakeManager([{ name: 'dsh-mobile-plugin', enabled: true }])
  let kills = 0
  const shield = createQuarantine({
    profileDir: dir, manager, markerFile,
    listProcesses: async () => [],
    killProcess: async () => { kills += 1 },
  })
  const armed = await shield.arm()
  assert.equal(armed.armed, false)
  assert.equal(armed.reason, 'clean')
  assert.equal(kills, 0, 'nothing running ⇒ nothing killed')
  assert.equal(manager.calls.length, 0, 'nothing running ⇒ nothing disabled')
  assert.equal(fs.existsSync(markerFile), false, 'a clean install leaves no marker behind')
  assert.equal(shield.stats().sweeps, 0)
  const released = await shield.release()
  assert.deepEqual(released.restored, [])
})

test('a locked environment is quarantined: owner disabled, holder killed, then handed back', async () => {
  const dir = profileWithTailcatOwner()
  const markerFile = path.join(dir, 'plugin-data', 'capyclaw', 'quarantine.json')
  const manager = fakeManager([{ name: 'dsh-mobile-plugin', enabled: true }, { name: 'other', enabled: true }])
  let alive = true
  const killed = []
  const log = []
  const shield = createQuarantine({
    profileDir: dir, manager, markerFile, log: (entry) => log.push(entry),
    listProcesses: async () => (alive ? [tailcatProc(dir)] : []),
    killProcess: async (proc) => { killed.push(proc.pid); alive = false },
  })
  const armed = await shield.arm()
  assert.equal(armed.armed, true)
  assert.deepEqual(armed.owners, ['dsh-mobile-plugin'])
  // Owner disabled FIRST (otherwise its supervisor respawns the helper), then the holder killed.
  assert.deepEqual(manager.calls, [{ name: 'dsh-mobile-plugin', enabled: false }])
  assert.equal(manager.enabled('dsh-mobile-plugin'), false)
  assert.equal(manager.enabled('other'), true, 'unrelated bundles are never touched')
  assert.deepEqual(killed, [10264])
  assert.equal(alive, false)
  // The marker records what we disabled, so a crash can be recovered.
  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
  assert.deepEqual(marker.disabledOwners, ['dsh-mobile-plugin'])
  assert.equal(marker.locksAtStart[0].package, 'dsh-mobile-tailcat-win32-x64')
  assert.ok(log.some((e) => e.action === 'quarantine-begin'))
  assert.ok(log.some((e) => e.action === 'quarantine-disable'))

  const released = await shield.release()
  assert.deepEqual(released.restored, ['dsh-mobile-plugin'])
  assert.deepEqual(released.failed, [])
  assert.equal(manager.enabled('dsh-mobile-plugin'), true)
  assert.equal(fs.existsSync(markerFile), false, 'a finished transaction leaves no marker')
})

test('a helper that respawns during the transaction is killed again', async () => {
  const dir = profileWithTailcatOwner()
  const manager = fakeManager([{ name: 'dsh-mobile-plugin', enabled: true }])
  let kills = 0
  let present = true
  const shield = createQuarantine({
    profileDir: dir, manager,
    listProcesses: async () => (present ? [tailcatProc(dir)] : []),
    killProcess: async () => { kills += 1; present = false },
    intervalMs: 20,
  })
  await shield.arm()
  const afterArm = kills
  assert.ok(afterArm >= 1)
  // The supervisor brought the helper back; the retry ladder calls intervene() and it must die
  // again. (A holder that survives *every* round is covered separately: the shield then frees the
  // package path instead of chasing the process forever — see test/displace.test.mjs.)
  present = true
  await shield.intervene()
  assert.ok(kills > afterArm, 'intervene kills the respawned holder')
  await shield.release()
  const frozen = kills
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(kills, frozen, 'the watchdog stops at release: nothing is killed afterwards')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an owner that was already disabled is never re-enabled by release()', async () => {
  const dir = profileWithTailcatOwner()
  const manager = fakeManager([{ name: 'dsh-mobile-plugin', enabled: false }, { name: 'second', enabled: true }])
  // Give "second" the same dependency so both look like owners.
  writeJson(path.join(dir, 'node_modules', 'second', 'package.json'), {
    name: 'second', dependencies: { 'dsh-mobile-tailcat-win32-x64': '1.1.7' },
  })
  const shield = createQuarantine({
    profileDir: dir, manager,
    listProcesses: (() => { let n = 0; return async () => (n++ < 2 ? [tailcatProc(dir)] : []) })(),
    killProcess: async () => {},
  })
  const armed = await shield.arm()
  assert.deepEqual(armed.owners, ['second'])
  await shield.release()
  assert.deepEqual(manager.calls.filter((c) => c.enabled === false).map((c) => c.name), ['second'])
  assert.equal(manager.enabled('dsh-mobile-plugin'), false, 'was already off: must stay off')
  assert.equal(manager.enabled('second'), true)
})

// ---------------------------------------------------------------------------
// Crash recovery
// ---------------------------------------------------------------------------

test('a quarantine that never released is restored on the next start', async () => {
  const dir = profileWithTailcatOwner()
  const markerFile = path.join(dir, 'plugin-data', 'capyclaw', 'quarantine.json')
  const manager = fakeManager([{ name: 'dsh-mobile-plugin', enabled: true }])
  const shield = createQuarantine({
    profileDir: dir, manager, markerFile,
    listProcesses: async () => [tailcatProc(dir)],
    killProcess: async () => {},
  })
  await shield.arm()
  assert.equal(manager.enabled('dsh-mobile-plugin'), false)
  // Simulate a crash: no release(), the process just disappears.
  const pending = readQuarantineMarker(markerFile)
  assert.deepEqual(pending.pendingRestore, ['dsh-mobile-plugin'])

  const back = await restoreQuarantine({ markerFile, manager })
  assert.equal(back.found, true)
  assert.deepEqual(back.restored, ['dsh-mobile-plugin'])
  assert.equal(manager.enabled('dsh-mobile-plugin'), true)
  assert.equal(fs.existsSync(markerFile), false)
})

test('restore keeps the marker when the manager refuses, so it can retry later', async () => {
  const dir = tmpDir()
  const markerFile = path.join(dir, 'quarantine.json')
  writeJson(markerFile, { disabledOwners: ['dsh-mobile-plugin'], at: Date.now() })
  const manager = {
    async listBundles() { return [{ name: 'dsh-mobile-plugin', enabled: false }] },
    async setBundleEnabled() { return { application: 'failed', error: { code: 'management-required' } } },
  }
  const back = await restoreQuarantine({ markerFile, manager })
  assert.deepEqual(back.failed, ['dsh-mobile-plugin'])
  const kept = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
  assert.equal(kept.restoreFailed, true)
  assert.deepEqual(kept.failed, ['dsh-mobile-plugin'])
})

test('restore skips bundles that are already enabled and drops a corrupt marker', async () => {
  const dir = tmpDir()
  const markerFile = path.join(dir, 'quarantine.json')
  writeJson(markerFile, { disabledOwners: ['a', 'b'] })
  const calls = []
  const manager = {
    async listBundles() { return [{ name: 'a', enabled: true }, { name: 'b', enabled: false }] },
    async setBundleEnabled(name, enabled) { calls.push([name, enabled]); return { application: 'applied' } },
  }
  const back = await restoreQuarantine({ markerFile, manager })
  assert.deepEqual(back.restored, ['b'], 'only the still-disabled one is touched')
  assert.deepEqual(calls, [['b', true]])

  fs.writeFileSync(markerFile, '{not json', 'utf8')
  const broken = await restoreQuarantine({ markerFile, manager })
  assert.equal(broken.found, false)
  assert.equal(fs.existsSync(markerFile), false, 'a corrupt marker can never wedge boot')
})

test('restore without a marker or without a manager is a no-op', async () => {
  const dir = tmpDir()
  const missing = await restoreQuarantine({ markerFile: path.join(dir, 'nope.json'), manager: {} })
  assert.equal(missing.found, false)
  assert.deepEqual(missing.restored, [])
  const noPath = await restoreQuarantine({ markerFile: null })
  assert.equal(noPath.found, false)
})