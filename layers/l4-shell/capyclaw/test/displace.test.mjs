import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createQuarantine } from '../lib/quarantine.mjs'

// A helper that refuses to die (fast respawner / protected process). The shield's last resort is
// to free the *path* instead of the process: on Windows a directory holding a running image can be
// renamed, which is exactly the state pnpm needs to rebuild the package.

function tmpProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cenv-displace-'))
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
  return dir
}

function pkgAt(dir, name, version = '1.0.0') {
  const d = path.join(dir, 'node_modules', name)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version }), 'utf8')
  fs.writeFileSync(path.join(d, 'helper.exe'), 'binary', 'utf8')
  return d
}

function fakeManager(rows) {
  const enabled = new Set(rows.filter((r) => r.enabled).map((r) => r.name))
  return {
    calls: [],
    async listBundles() { return rows.map((r) => ({ ...r, enabled: enabled.has(r.name) })) },
    async setBundleEnabled(name, on) { this.calls.push(['enable', name, on]); if (on) enabled.add(name); else enabled.delete(name); return { application: 'applied' } },
  }
}

const ownerRows = [{ name: 'dsh-mobile-plugin', enabled: true }]

test('a helper that survives every kill round gets its package directory moved aside', async () => {
  const dir = tmpProfile()
  pkgAt(dir, 'dsh-mobile-plugin', '0.5.119')
  fs.writeFileSync(path.join(dir, 'node_modules', 'dsh-mobile-plugin', 'package.json'), JSON.stringify({ name: 'dsh-mobile-plugin', version: '0.5.119', dependencies: { 'dsh-mobile-tailcat-win32-x64': '1.1.7' } }), 'utf8')
  const pkgDir = pkgAt(dir, 'dsh-mobile-tailcat-win32-x64', '1.1.7')
  const exe = path.join(pkgDir, 'dsh-tailcat-host.exe')
  const proc = { pid: 4242, name: 'dsh-tailcat-host.exe', path: exe }
  // This helper could never be killed: killProcess just records and throws.
  const killed = []
  const shield = createQuarantine({
    profileDir: dir,
    manager: fakeManager(ownerRows),
    listProcesses: async () => [proc],
    killProcess: async (p) => { killed.push(p.pid); throw new Error('access denied') },
    markerFile: path.join(dir, 'plugin-data', 'capyclaw', 'quarantine.json'),
    intervalMs: 20,
  })
  const armed = await shield.arm()
  assert.equal(armed.armed, true)
  assert.ok(killed.length > 0, 'it did try to kill')
  assert.ok(armed.locks.length >= 1)
  // The real package path is free now, and the old copy lives under a stale-shaped name.
  assert.equal(fs.existsSync(pkgDir), false, 'the locked package path is free for pnpm to rebuild')
  const siblings = fs.readdirSync(path.join(dir, 'node_modules'))
  const displaced = siblings.find((n) => n.startsWith('dsh-mobile-tailcat-win32-x64_tmp_'))
  assert.ok(displaced, 'the directory was renamed, not deleted')
  assert.match(displaced, /_tmp_\d+_\d+$/, 'the name matches the manager\'s stale-install pattern, so cleanup can reclaim it')
  const stats = shield.stats()
  assert.deepEqual(stats.displaced, ['dsh-mobile-tailcat-win32-x64'])
  // The displaced copy is no longer treated as a live lock: the watchdog must not chase it.
  assert.deepEqual(await shield.remaining(), [])
  // pnpm never rebuilt it, so release must put the directory back where the plugin expects it.
  const back = await shield.release()
  assert.deepEqual(back.misplaced, [])
  assert.equal(fs.existsSync(pkgDir), true, 'restored when the install did not rebuild the package')
  assert.equal(fs.readFileSync(path.join(pkgDir, 'helper.exe'), 'utf8'), 'binary')
  assert.equal(fs.readdirSync(path.join(dir, 'node_modules')).some((n) => n.includes('_tmp_')), false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('when pnpm does rebuild the package, the displaced copy is dropped instead of clobbering it', async () => {
  const dir = tmpProfile()
  pkgAt(dir, 'dsh-mobile-plugin', '0.5.119')
  fs.writeFileSync(path.join(dir, 'node_modules', 'dsh-mobile-plugin', 'package.json'), JSON.stringify({ name: 'dsh-mobile-plugin', version: '0.5.119', dependencies: { 'dsh-mobile-tailcat-win32-x64': '1.1.7' } }), 'utf8')
  const pkgDir = pkgAt(dir, 'dsh-mobile-tailcat-win32-x64', '1.1.7')
  const proc = { pid: 4243, name: 'dsh-tailcat-host.exe', path: path.join(pkgDir, 'dsh-tailcat-host.exe') }
  const shield = createQuarantine({
    profileDir: dir,
    manager: fakeManager(ownerRows),
    listProcesses: async () => [proc],
    killProcess: async () => { throw new Error('access denied') },
    markerFile: path.join(dir, 'plugin-data', 'capyclaw', 'quarantine.json'),
    intervalMs: 20,
  })
  await shield.arm()
  assert.equal(fs.existsSync(pkgDir), false)
  // Simulate pnpm re-importing the package at the real path during the transaction.
  pkgAt(dir, 'dsh-mobile-tailcat-win32-x64', '1.1.8')
  const back = await shield.release()
  assert.deepEqual(back.misplaced, [])
  assert.equal(fs.existsSync(pkgDir), true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version, '1.1.8', 'the freshly installed copy wins')
  assert.equal(fs.readdirSync(path.join(dir, 'node_modules')).some((n) => n.includes('_tmp_')), false, 'the displaced copy is gone')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a clean environment never displaces anything', async () => {
  const dir = tmpProfile()
  pkgAt(dir, 'dsh-mobile-tailcat-win32-x64', '1.1.7')
  const shield = createQuarantine({
    profileDir: dir,
    manager: fakeManager(ownerRows),
    listProcesses: async () => [],
    killProcess: async () => { throw new Error('should not be called') },
    markerFile: path.join(dir, 'plugin-data', 'capyclaw', 'quarantine.json'),
  })
  const armed = await shield.arm()
  assert.deepEqual(armed, { armed: false, reason: 'clean', locks: [] })
  assert.deepEqual(shield.stats().displaced, [])
  assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'dsh-mobile-tailcat-win32-x64')), true)
  fs.rmSync(dir, { recursive: true, force: true })
})