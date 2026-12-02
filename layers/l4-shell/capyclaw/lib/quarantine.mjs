// Install quarantine: take the environment's file locks away from whoever holds them, for exactly
// as long as an install/update transaction runs, then hand it back.
//
// Why this exists
// ---------------
// Installing or updating a bundle runs pnpm over the WHOLE profile. On Windows, pnpm cannot
// replace a package whose files are open by a running process — it aborts the entire install with
// `[ERR_PNPM_EPERM] [importPackage ...]`. This is not a plugin conflict and not a registry problem:
// the blocker is a helper executable that lives inside `<profile>/node_modules`, typically
// `dsh-mobile-tailcat-win32-x64/dsh-tailcat-host.exe`. Killing it once is not enough either,
// because its owner plugin (`dsh-mobile-plugin`) restarts it on `exit` within milliseconds.
//
// A one-shot "stop processes" button therefore loses the race, and every retry fails the same
// way. What actually works is a *transactional shield*:
//   1. find the packages whose executables are running out of node_modules;
//   2. find the enabled bundles that depend on those packages (the "owners") and DISABLE them, so
//      nothing restarts the helper;
//   3. kill what is still running, and keep a watchdog sweeping for the whole transaction (a
//      respawn from a still-live owner is killed too);
//   4. persist the disabled owners to a marker file, so a crash / fiber dispose mid-transaction
//      can still be restored on the next boot;
//   5. on release, re-enable exactly the owners we disabled (never anything else).
//
// Everything here is deliberately narrow: it only ever looks at processes whose executable is
// inside `<profile>/node_modules`, and it only ever disables bundles that provably depend on such
// a package. The host itself, the DSH app, and unrelated plugins are never touched.
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

// Windows file-lock failures as pnpm/Node surface them. Kept as one source of truth so the retry
// logic, the manual-step classification and the tests all agree on what "locked" means.
const LOCK_PATTERNS = [
  /ERR_PNPM_EPERM/,
  /ERR_PNPM_EBUSY/,
  /ERR_PNPM_EACCES/,
  /\bEPERM\b/,
  /\bEBUSY\b/,
  /\bEACCES\b/,
  /resource busy/i,
  /being used by another process/i,
  /another process is using/i,
  /used by another process/i,
  /operation not permitted/i,
  /access is denied/i,
  /permission denied/i,
  /另一个程序正在使用/,
  /文件正被另一进程使用/,
  /拒绝访问/,
]

export function textOf(value) {
  if (!value) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object') {
    const diag = value.error && typeof value.error === 'object' ? value.error.diagnostic : value.error
    return [diag, value.diagnostic, value.message, value.stack].filter((x) => typeof x === 'string').join('\n')
  }
  return String(value)
}

// True when a manager result / Error / raw diagnostic is a file-lock failure. Deliberately
// generous on the message side (localized Windows text) and strict on nothing else.
export function isLockFailure(value) {
  const text = textOf(value)
  if (!text) return false
  return LOCK_PATTERNS.some((re) => re.test(text))
}

// The failing path pnpm names in its diagnostic, when present. Used to tell WHICH package is
// locked so the shield can prove it removed that particular lock.
export function lockedPathOf(value) {
  const text = textOf(value)
  const match = text.match(/\[importPackage\s+([^\]]+)\]/i)
    || text.match(/\\?\\([A-Za-z]:\\[^'"\r\n]*?node_modules[^'"\r\n]*)/)
    || text.match(/([A-Za-z]:\\[^'"\r\n]*?node_modules[^'"\r\n]*)/)
  return match ? match[1].trim() : null
}

// ---------------------------------------------------------------------------
// Package / owner resolution
// ---------------------------------------------------------------------------

function splitSegments(file) {
  return String(file || '').split(/[\\/]+/).filter(Boolean)
}

// The package name a file inside node_modules belongs to (`@scope/name` or `name`). Returns null
// for anything that is not inside a `node_modules` tree (pnpm's `.pnpm` store, `.bin`, `.ignored`).
export function packageNameFromPath(file, profileDir = null) {
  if (!file) return null
  const raw = String(file)
  let segments = splitSegments(raw)
  let index = -1
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i].toLowerCase() === 'node_modules') { index = i; break }
  }
  if (index < 0) return null
  const rest = segments.slice(index + 1)
  if (!rest.length) return null
  const first = rest[0]
  if (first.startsWith('.')) return null // .pnpm, .bin, .ignored — internal staging, not a package
  if (first.startsWith('@')) {
    if (rest.length < 2) return null
    return `${first}/${rest[1]}`
  }
  if (first.toLowerCase() === 'node_modules') return null
  return first
}

// Read a package's declared dependencies (a bundle's package.json is what wires a helper package
// to its owner plugin). Never throws.
export function readDependencyNames(packageJsonFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(packageJsonFile, 'utf8'))
    const names = new Set()
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      const deps = parsed && parsed[field]
      if (deps && typeof deps === 'object') for (const name of Object.keys(deps)) names.add(name)
    }
    return [...names]
  } catch {
    return []
  }
}

// Which enabled bundles depend on the given package names? A bundle that IS the package counts
// as its own owner. Returns Map(packageName -> [bundleNames]).
export function resolveOwners({ packages = [], bundles = [], profileDir } = {}) {
  const owners = new Map()
  const wanted = new Set(packages.filter((p) => typeof p === 'string' && p))
  if (!wanted.size || !profileDir) return owners
  const declared = new Map()
  for (const bundle of bundles) {
    const name = typeof bundle === 'string' ? bundle : bundle && bundle.name
    if (!name) continue
    if (typeof bundle === 'object' && bundle.enabled === false) continue
    if (wanted.has(name)) {
      if (!owners.has(name)) owners.set(name, [])
      owners.get(name).push(name)
      continue
    }
    let deps = declared.get(name)
    if (!deps) {
      deps = readDependencyNames(path.join(profileDir, 'node_modules', name, 'package.json'))
      declared.set(name, deps)
    }
    for (const dep of deps) {
      if (!wanted.has(dep)) continue
      if (!owners.has(dep)) owners.set(dep, [])
      const list = owners.get(dep)
      if (!list.includes(name)) list.push(name)
    }
  }
  return owners
}

// ---------------------------------------------------------------------------
// Quarantine
// ---------------------------------------------------------------------------

const DEFAULT_INTERVAL_MS = 400
const DEFAULT_KILL_ROUNDS = 4
const DEFAULT_KILL_ROUND_WAIT_MS = 250
// Names we give a package directory that had to be moved aside. The shape deliberately matches
// the manager's stale-install pattern (`*_tmp_<pid>_<n>`), so pnpm leaves it alone in
// `.ignored` and the existing pre-flight cleanup can remove it after the helper finally exits.
const DISPLACED_PATH = /(?:^|[\\/])[^\\/]+_tmp_\d+_\d+(?:[\\/]|$)/

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Kill a pid. process.kill is TerminateProcess on Windows; taskkill /T is the fallback because it
// also removes child processes that inherited the handle (the actual file-lock holders).
async function defaultKillProcess(proc, { execFile } = {}) {
  const pid = Number(proc && proc.pid)
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`invalid pid: ${proc && proc.pid}`)
  try {
    process.kill(pid)
    return { pid, via: 'kill' }
  } catch (error) {
    if (process.platform !== 'win32' || !execFile) throw error
    await new Promise((resolve, reject) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 8000, windowsHide: true }, (err) => (err ? reject(err) : resolve()))
    })
    return { pid, via: 'taskkill' }
  }
}

/**
 * Create a transaction-scoped shield over `<profile>/node_modules`.
 *
 * @param {object} options
 * @param {string} options.profileDir            profile root (must contain node_modules)
 * @param {object} [options.manager]             plugin manager (listBundles / setBundleEnabled)
 * @param {Function} [options.listProcesses]     async () => [{pid,name,path}]  (injected by index.js)
 * @param {Function} [options.killProcess]       async (proc) => void
 * @param {string} [options.markerFile]          crash-recovery marker path
 * @param {number} [options.intervalMs]          watchdog period
 * @param {Function} [options.onEvent]           (event) => void  progress/log hook
 * @param {Function} [options.log]               ({action,ok,note,error}) => void  oplog hook
 * @param {string} [options.jobId]
 * @param {boolean} [options.enabled]            false ⇒ a permanently inert shield
 */
export function createQuarantine(options = {}) {
  const {
    profileDir,
    manager = null,
    listProcesses = async () => [],
    killProcess = defaultKill,
    markerFile = null,
    intervalMs = DEFAULT_INTERVAL_MS,
    onEvent = () => {},
    log = null,
    jobId = null,
    enabled = true,
  } = options

  const state = {
    armed: false,          // true once we actually took action (or found locks)
    released: false,
    ownerBundles: [],      // bundles WE disabled
    alreadyDisabled: [],   // bundles that were disabled before we looked — never re-enabled
    locksAtStart: [],
    kills: [],             // [{pid,name,at}]
    sweeps: 0,
    failures: [],
    markerWritten: false,
    lastProcesses: [],
    displaced: [],         // [{name,from,to}] package dirs moved aside because a process survived
  }
  let timer = null
  let sweeping = null
  let logged = false

  const emit = (event) => { try { onEvent(event) } catch { /* progress is best-effort */ } }
  const note = (entry) => { try { log?.({ jobId, ...entry }) } catch { /* logging is best-effort */ } }

  function recordFailure(where, error) {
    const message = String((error && error.message) || error)
    if (state.failures.length < 40) state.failures.push(`${where}: ${message}`)
  }

  async function scan() {
    try {
      const list = await listProcesses()
      // A helper we already displaced no longer blocks the install: pnpm is free to rebuild the
      // real package path while the old copy keeps running from its renamed directory. Keep such
      // processes out of the lock set, otherwise the watchdog would chase them forever and the
      // honest report would claim the environment is still locked.
      const displacedRoots = state.displaced.map((entry) => String(entry.from).toLowerCase())
      state.lastProcesses = (Array.isArray(list) ? list : []).filter((proc) => {
        const file = String((proc && proc.path) || '')
        if (!file) return true
        if (DISPLACED_PATH.test(file)) return false
        const lower = file.toLowerCase()
        return !displacedRoots.some((root) => lower === root || lower.startsWith(root + path.sep))
      })
      return state.lastProcesses
    } catch (error) {
      recordFailure('scan processes', error)
      state.lastProcesses = []
      return []
    }
  }

  async function bundles() {
    if (!manager || typeof manager.listBundles !== 'function') return []
    try {
      const rows = await manager.listBundles()
      return (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row.name === 'string')
    } catch (error) {
      recordFailure('list bundles', error)
      return []
    }
  }

  async function disableOwners(names) {
    if (!names.length) return []
    const disabled = []
    for (const name of names) {
      if (!manager || typeof manager.setBundleEnabled !== 'function') {
        recordFailure(`disable ${name}`, 'plugin manager cannot disable bundles')
        continue
      }
      try {
        const result = await manager.setBundleEnabled(name, false)
        const failed = result && result.application === 'failed'
        note({ name, action: 'quarantine-disable', application: (result && result.application) || null, ok: !failed, error: failed ? result.error || null : null, note: 'temporarily disabled the bundle that owns a file-locking helper process' })
        if (failed) recordFailure(`disable ${name}`, textOf(result && result.error) || 'manager refused')
        else disabled.push(name)
      } catch (error) {
        recordFailure(`disable ${name}`, error)
      }
    }
    return disabled
  }

  async function enableOwners(names) {
    const restored = []
    const failed = []
    for (const name of names) {
      if (!manager || typeof manager.setBundleEnabled !== 'function') { failed.push(name); continue }
      try {
        const result = await manager.setBundleEnabled(name, true)
        const bad = result && result.application === 'failed'
        note({ name, action: 'quarantine-restore', application: (result && result.application) || null, ok: !bad, error: bad ? result.error || null : null, note: 're-enabled the bundle disabled for install quarantine' })
        if (bad) failed.push(name)
        else restored.push(name)
      } catch (error) {
        recordFailure(`restore ${name}`, error)
        failed.push(name)
      }
    }
    return { restored, failed }
  }

  function writeMarker(extra = {}) {
    if (!markerFile) return
    try {
      fs.mkdirSync(path.dirname(markerFile), { recursive: true })
      const payload = {
        at: Date.now(),
        pid: process.pid,
        jobId: jobId || null,
        disabledOwners: state.ownerBundles,
        locksAtStart: state.locksAtStart.map((proc) => ({ pid: proc.pid, name: proc.name, package: packageNameFromPath(proc.path, profileDir) })),
        ...extra,
      }
      fs.writeFileSync(markerFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      state.markerWritten = true
    } catch (error) {
      recordFailure('write marker', error)
    }
  }

  function clearMarker() {
    if (!markerFile) return
    try { fs.rmSync(markerFile, { force: true }) } catch { /* best-effort */ }
    state.markerWritten = false
  }

  async function sweepOnce() {
    const procs = await scan()
    state.sweeps += 1
    let killed = 0
    for (const proc of procs) {
      try {
        await killProcess(proc)
        killed += 1
        state.kills.push({ pid: proc.pid, name: proc.name || '', at: Date.now() })
      } catch (error) {
        recordFailure(`kill ${proc && proc.pid}`, error)
      }
    }
    return killed
  }

  // Serialized sweep: the watchdog and an on-demand intervention must never double-kill.
  function sweep() {
    if (state.released) return Promise.resolve(0)
    if (sweeping) return sweeping
    sweeping = sweepOnce().finally(() => { sweeping = null })
    return sweeping
  }

  /**
   * Last resort when a helper cannot be killed (owner refused to stop, respawn is faster than the
   * sweep, or the process belongs to something we may not terminate). Windows lets a directory
   * that contains a running image be renamed, which is all pnpm needs: the package path it wants
   * to rebuild becomes free, and the old copy keeps running from the renamed location.
   */
  async function displace(procs) {
    const done = []
    let counter = 0
    for (const proc of procs) {
      const name = packageNameFromPath(proc && proc.path, profileDir)
      if (!name || !profileDir) continue
      const from = path.join(profileDir, 'node_modules', name)
      let exists = false
      try { exists = fs.statSync(from).isDirectory() } catch { exists = false }
      if (!exists) continue
      if (state.displaced.some((entry) => entry.name === name)) continue
      counter += 1
      const to = `${from}_tmp_${process.pid}_${counter}`
      try {
        fs.renameSync(from, to)
        state.displaced.push({ name, from, to })
        done.push(name)
        note({ name, action: 'quarantine-displace', ok: true, note: `moved the locked package directory aside (${name}) so pnpm can rebuild it; the running helper keeps using the renamed copy` })
        emit({ scope: 'quarantine', state: 'running', phase: 'displaced', name })
      } catch (error) {
        recordFailure(`displace ${name}`, error)
      }
    }
    return done
  }

  // Put the package paths back if pnpm did not rebuild them (nothing installed that package, so
  // the plugin would otherwise be left pointing at a directory that no longer exists).
  async function restoreDisplaced() {
    const failed = []
    for (const entry of state.displaced) {
      let rebuilt = false
      try { rebuilt = fs.statSync(entry.from).isDirectory() } catch { rebuilt = false }
      if (rebuilt) {
        // pnpm re-imported the package: drop the displaced copy, best-effort. It sits under a
        // stale-shaped name, so a file still held open only delays it to the next cleanup.
        try { fs.rmSync(entry.to, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }) } catch { /* left for stale cleanup */ }
        continue
      }
      try {
        fs.renameSync(entry.to, entry.from)
        note({ name: entry.name, action: 'quarantine-restore-dir', ok: true, note: 'restored the package directory that was moved aside (the install did not rebuild it)' })
      } catch (error) {
        recordFailure(`restore dir ${entry.name}`, error)
        failed.push({ name: entry.name, from: entry.from, to: entry.to })
      }
    }
    state.displaced = failed
    return failed
  }

  function startWatchdog() {
    if (timer || state.released) return
    timer = setInterval(() => { sweep().catch(() => {}) }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function stopWatchdog() {
    if (!timer) return
    clearInterval(timer)
    timer = null
  }

  return {
    get active() { return state.armed && !state.released },
    stats() {
      return {
        armed: state.armed,
        released: state.released,
        owners: [...state.ownerBundles],
        alreadyDisabled: [...state.alreadyDisabled],
        locks: state.locksAtStart.map((proc) => ({ pid: proc.pid, name: proc.name, package: packageNameFromPath(proc.path, profileDir) })),
        kills: state.kills.length,
        sweeps: state.sweeps,
        displaced: state.displaced.map((entry) => entry.name),
        failures: [...state.failures],
      }
    },

    /**
     * Take the locks. Only acts when something is actually running out of node_modules; a clean
     * environment makes this a no-op (returns {armed:false} and starts no watchdog).
     */
    async arm({ force = false } = {}) {
      if (!enabled || !profileDir || state.released) return { armed: false, reason: 'disabled' }
      const procs = await scan()
      if (!procs.length && !force) return { armed: false, reason: 'clean', locks: [] }
      state.armed = true
      state.locksAtStart = procs
      if (procs.length && !logged) {
        logged = true
        emit({ scope: 'quarantine', state: 'running', phase: 'quarantining', processes: procs.length })
        note({ name: '@environment', action: 'quarantine-begin', ok: true, note: `holding ${procs.length} helper process(es) that lock node_modules: ${procs.map((p) => p.name || p.pid).join(', ')}` })
      }
      // Resolve owners from the packages those executables belong to.
      const packages = [...new Set(procs.map((proc) => packageNameFromPath(proc.path, profileDir)).filter(Boolean))]
      const rows = await bundles()
      const ownerMap = resolveOwners({ packages, bundles: rows, profileDir })
      const owners = [...new Set([...ownerMap.values()].flat())]
      state.alreadyDisabled = rows.filter((row) => row.enabled === false && owners.includes(row.name)).map((row) => row.name)
      const toDisable = owners.filter((name) => !state.alreadyDisabled.includes(name))
      if (toDisable.length) {
        // Persist BEFORE disabling: if the fiber is disposed mid-transaction, the next boot can
        // still put these back instead of leaving the user with a silently disabled plugin.
        writeMarker({ pendingOwners: toDisable })
        const disabled = await disableOwners(toDisable)
        state.ownerBundles = disabled
        writeMarker()
        if (disabled.length) await sleep(150)
      }
      // Kill in rounds: a still-live owner may respawn its helper while we work.
      for (let round = 0; round < DEFAULT_KILL_ROUNDS; round += 1) {
        const killed = await sweep()
        const left = await scan()
        if (!left.length) break
        if (!killed) await sleep(DEFAULT_KILL_ROUND_WAIT_MS * 2)
      }
      // Something survived every kill round (a fast respawner, or a process we are not allowed to
      // terminate). Move its package out of the way instead: the lock is on the path, not on the
      // transaction, so freeing the path is equivalent to ending the process — and reversible.
      const stubborn = await scan()
      if (stubborn.length) await displace(stubborn)
      startWatchdog()
      return { armed: true, locks: state.locksAtStart, owners: [...state.ownerBundles], remaining: state.lastProcesses }
    },

    /** Kill whatever appeared since the last sweep (used by the retry ladder). */
    intervene: async () => {
      if (!enabled || state.released) return 0
      // Only take the environment over when something is really holding it: a pnpm message can
      // mention a lock that has already gone away (antivirus, a scanner, a just-exited process),
      // and a shield that arms itself on a phantom holder would poll for the whole transaction.
      const procs = await scan()
      if (!procs.length) return 0
      state.armed = true
      startWatchdog()
      const killed = await sweep()
      if (killed) await sleep(DEFAULT_KILL_ROUND_WAIT_MS)
      return killed
    },

    /** True while a process still runs out of node_modules (drives the honest report). */
    async remaining() {
      const procs = await scan()
      return procs
    },

    /** Hand the environment back: stop the watchdog, re-enable exactly what we disabled. */
    async release() {
      if (state.released) return { skipped: true, restored: [], failed: [], misplaced: [] }
      state.released = true
      stopWatchdog()
      // Final sweep only if we ever armed: kill leftovers so nothing keeps a half-written package
      // open after we leave. Never kill anything on an inert shield.
      if (state.armed) await sweep()
      // Package directories moved aside go back before anything is re-enabled: an owner must not
      // start up against a path that no longer exists.
      const misplaced = await restoreDisplaced()
      const { restored, failed } = await enableOwners(state.ownerBundles)
      state.ownerBundles = []
      // Keep an explicit marker entry when restoring failed, so boot/repair can retry it.
      if (failed.length || misplaced.length) writeMarker({ disabledOwners: failed, restoreFailed: failed.length > 0, ...(misplaced.length ? { misplaced: misplaced.map((m) => m.name) } : {}) })
      else clearMarker()
      return { restored, failed, misplaced }
    },
  }
}

// execFile is injected into the default killer so unit tests can run without spawning anything.
function defaultKill(proc) {
  return defaultKillProcess(proc, { execFile })
}

/**
 * Restore bundles left disabled by a quarantine whose transaction never finished (crash, host
 * kill, manager forced a dispose during self-update). Safe to call on every boot: without a
 * marker it does nothing.
 *
 * @returns {Promise<{found:boolean, marker:object|null, restored:string[], failed:string[]}>}
 */
export async function restoreQuarantine({ markerFile, manager, log = null, jobId = null } = {}) {
  const out = { found: false, marker: null, restored: [], failed: [] }
  if (!markerFile) return out
  let marker = null
  try {
    if (!fs.existsSync(markerFile)) return out
    marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
  } catch {
    // A corrupt marker can never be acted on; drop it so it cannot wedge every future boot.
    try { fs.rmSync(markerFile, { force: true }) } catch { /* best-effort */ }
    return out
  }
  out.found = true
  out.marker = marker
  const names = [...new Set([...(Array.isArray(marker.disabledOwners) ? marker.disabledOwners : []), ...(Array.isArray(marker.pendingOwners) ? marker.pendingOwners : [])].filter((n) => typeof n === 'string' && n))]
  if (names.length && manager && typeof manager.setBundleEnabled === 'function') {
    // Only re-enable what is still disabled: an operator may have fixed it manually already.
    let rows = []
    try { rows = await manager.listBundles() } catch { rows = [] }
    for (const name of names) {
      const row = (Array.isArray(rows) ? rows : []).find((r) => r && r.name === name)
      if (row && row.enabled) continue
      try {
        const result = await manager.setBundleEnabled(name, true)
        const bad = result && result.application === 'failed'
        try { log?.({ jobId, name, action: 'quarantine-restore', application: (result && result.application) || null, ok: !bad, error: bad ? result.error || null : null, note: 'restored bundle left disabled by an interrupted install quarantine' }) } catch { /* best-effort */ }
        if (bad) out.failed.push(name)
        else out.restored.push(name)
      } catch {
        out.failed.push(name)
      }
    }
  }
  if (out.failed.length) {
    try { fs.writeFileSync(markerFile, `${JSON.stringify({ ...marker, restoreFailed: true, failed: out.failed, at: Date.now() }, null, 2)}\n`, 'utf8') } catch { /* best-effort */ }
  } else {
    try { fs.rmSync(markerFile, { force: true }) } catch { /* best-effort */ }
  }
  return out
}

/** Read the pending-restore list without acting on it (read-only, for the wizard/health view). */
export function readQuarantineMarker(markerFile) {
  if (!markerFile) return null
  try {
    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
    const disabled = [
      ...(Array.isArray(marker.disabledOwners) ? marker.disabledOwners : []),
      ...(Array.isArray(marker.pendingOwners) ? marker.pendingOwners : []),
    ]
    return { ...marker, pendingRestore: [...new Set(disabled.filter((n) => typeof n === 'string' && n))] }
  } catch {
    return null
  }
}