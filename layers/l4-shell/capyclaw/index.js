import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { MANIFEST } from './manifest.js'
import { compareVersions, createEnvironmentManifest, detectPlatform, normalizeEnvironmentManifest, planEnvironment, providedMembers } from './lib/environment.mjs'
import { FRAMEWORK_MEMBERS } from './lib/framework-members.mjs'
import { createJobEngine } from './lib/jobs.mjs'
import { createOpLog } from './lib/oplog.mjs'
import { createQuarantine, isLockFailure, lockedPathOf, packageNameFromPath, readQuarantineMarker, resolveOwners, restoreQuarantine } from './lib/quarantine.mjs'
import { appendLedger, readLedger, summarizeLedger, aggregateLedger, ledgerFileFor } from '@capyclaw/plugin-kit/ledger'
import { findInstalledApp as findAppRecord, planUninstall, purgePlannedDataDirs, readInstalledApps as readInstalledAppManifests } from './lib/app-manifest.mjs'

export const name = 'capyclaw'

// Own package version, surfaced in state/health so a screenshot of the panel tells
// exactly which build is deployed on a device (no more guessing after an update).
// Read lazily: the module stays cached by the ESM loader across a self-update, so a value
// captured at import time kept reporting the OLD version after a successful upgrade — the panel
// said "updated" while still showing 0.14.19 and self-check kept offering the same version
// again. Re-reading the file makes the fiber that is actually running report what is on disk.
const LOADED_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || null } catch { return null }
})()
function selfVersion() {
  try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || LOADED_VERSION } catch { return LOADED_VERSION }
}

// Suites compose their skill packages as member rows (same module names). If a
// standalone skill bundle is ALSO installed+enabled, its patch inserts duplicate
// rows/services and the suite install fails with a registration conflict. Repair
// disables these superseded standalone bundles first (logged, reversible).
//
// 2026-12-09：这份映射不再是唯一真源——新发布的套件在随包 capyclaw.app.json 里用
// `supersedes` 自己声明（见 foundation/abi/app-manifest.mjs），detectConflicts 优先读声明。
// 下表只对「装着旧版本、随包清单还没有该字段」的机器兜底；等发布版本都带字段后删除。
const LEGACY_SUPERSEDED_BY_SUITE = {
  '@capyclaw/browser-suite': ['@capyclaw/browser-skill-api', '@capyclaw/browser-skill-browser', '@capyclaw/browser-skill-ops'],
  '@capyclaw/canvas-suite': ['@capyclaw/canvas-skill-api', '@capyclaw/canvas-skill-authoring', '@capyclaw/canvas-skill-canvas', '@capyclaw/canvas-skill-editing'],
  '@capyclaw/ppt-suite': ['@capyclaw/ppt-skill-api', '@capyclaw/ppt-skill-proposal'],
}
// Only `tools` is a hard activation dependency. pluginManager / profileContext are
// resolved lazily and defensively (see findService) so that a fault or late start of
// those services can NEVER keep this plugin — the user's only dependency-management
// tool — from activating. CapyClaw always loads and degrades gracefully instead.
export const inject = ['tools']

const outputSchema = { type: 'object', additionalProperties: true }
const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return undefined }
}

// Desktop host crash-report directory (per OS convention). The wizard is the single
// query entry for ALL capyclaw log faces: unified ledger, its own operation ring, and
// the host crash reports — so a human or agent never has to guess paths again.
function crashLogDirectory() {
  const home = process.env.HOME || process.env.USERPROFILE || ''
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), '@deepseek-ai', 'dsh-desktop', 'logs')
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop', 'logs')
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), '@deepseek-ai', 'dsh-desktop', 'logs')
}

// Resolve a service by name without requiring it in `inject`. The desktop host can place
// a service in a different Cordis isolation branch, so a plain ctx.get / property access
// can miss it (or throw for an undeclared service). Try, in order: ctx.get, a root-store
// scan by service name (same approach as @capyclaw/foundation), then direct property
// access — each guarded so a missing/odd service yields null, never an activation crash.
function findService(ctx, name) {
  try { if (typeof ctx?.get === 'function') { const s = ctx.get(name); if (s) return s } } catch { /* not in this branch */ }
  try {
    const store = ctx?.root?.store
    if (store && typeof store === 'object') {
      for (const key of Reflect.ownKeys(store)) {
        const impl = store[key]
        if (impl?.name === name && impl.value) return impl.value
      }
    }
  } catch { /* store shape differs */ }
  try { const s = ctx?.[name]; if (s) return s } catch { /* undeclared service guard */ }
  return null
}
function getManager(ctx) { return findService(ctx, 'pluginManager') }
function getProfileContext(ctx) { return findService(ctx, 'profileContext') }

function profileDirectory(ctx) {
  return getProfileContext(ctx)?.dir || process.env.DSH_PROFILE_DIR || null
}

function dshVersion(ctx) {
  const installDir = process.env.DSH_INSTALL_DIR
  const manifest = installDir ? readJson(path.join(installDir, 'package.json')) : null
  if (manifest?.name === '@deepseek-ai/dsh') return manifest.version || null
  const anchor = getProfileContext(ctx)?.installAnchor
  const anchored = anchor ? readJson(anchor) : null
  return anchored?.version || null
}

// Only registry specs are portable. link:/file:/workspace:/git/protocol/path
// dependencies are machine-local and must never be reported as registry installs.
// Scoped registry specs (@scope/name@version) legitimately contain a single '/'
// inside the scope, so they are accepted; any other slash (a path) is rejected.
function isRegistrySpec(spec) {
  if (typeof spec !== 'string' || spec.length === 0) return false
  if (spec.includes(':') || spec.startsWith('.') || spec.includes('\\')) return false
  if (spec.includes('/')) return /^@[^/]+\/[^/]+(@|$)/.test(spec)
  return true
}

async function readInstalled(ctx) {
  const dir = profileDirectory(ctx)
  const profile = dir ? readJson(path.join(dir, 'package.json')) : null
  const deps = profile?.dependencies || {}
  const installed = {}
  const local = {}
  for (const [packageName, spec] of Object.entries(deps)) {
    if (!isRegistrySpec(spec)) { installed[packageName] = null; local[packageName] = String(spec); continue }
    const pkgPath = dir ? path.join(dir, 'node_modules', packageName, 'package.json') : null
    const pkg = pkgPath ? readJson(pkgPath) : null
    installed[packageName] = pkg?.version ? `${packageName}@${pkg.version}` : null
  }
  let bundles = []
  try { const manager = getManager(ctx); if (manager) bundles = await manager.listBundles() } catch { /* report bundle inventory unavailable below */ }
  return { installed, bundles, local }
}

function readImport(file) {
  if (!file || typeof file !== 'string') throw new TypeError('manifestPath must be a file path')
  const absolute = path.resolve(file)
  return { absolute, manifest: normalizeEnvironmentManifest(JSON.parse(fs.readFileSync(absolute, 'utf8'))) }
}

// Members an installed provider bundle already carries. The member list comes from the installed
// package's own declaration (dsh.framework.members) — never from a second list in the manifest, so
// the manager cannot drift from what the framework actually ships. A provider that is declared
// but not on disk contributes nothing: a fresh profile still installs the members normally.
function readProvided(ctx, packages, installed) {
  const dir = profileDirectory(ctx)
  if (!dir) return new Map()
  return providedMembers({
    packages,
    installed,
    readPackage: (name) => readJson(path.join(dir, 'node_modules', name, 'package.json')),
  })
}

// Members a provider is ABOUT TO bring in when this plan installs it (a fresh profile has no
// framework on disk yet, so readProvided cannot see them). The list is a build-generated mirror
// of the framework's own dsh.framework.members — `npm run check:framework-members` fails on drift,
// so it can never silently disagree with what the framework actually ships.
const PROVIDER_MEMBERS = new Map(Object.entries(FRAMEWORK_MEMBERS))

// ---------------------------------------------------------------------------
// Ownership scope. This plugin is responsible for its own namespace and nothing else: a package
// whose name does not start with `@capyclaw/` belongs to the user (or to DSH), so it is never
// removed, disabled, version-changed, or even reported as a problem — it simply is not ours.
// Inside the namespace it is the opposite: the shipped manifest is the whole truth, so an
// `@capyclaw/*` dependency that is installed but no longer listed in the manifest is a leftover
// from an older manifest and gets removed. That is what "managing your own domain" means, and it
// keeps the deletion sweep from ever touching someone else's plugins.
//
// Four things are deliberately exempt from that sweep, and each is reported instead of silently
// skipped, because a silent skip looks exactly like "nothing to do":
//   self                 the installer itself is not in its own manifest (it is already running);
//   machine-local        a `link:`/`file:` dev checkout is a working tree, not an installed
//                        package — deleting the declaration would break the developer's setup;
//   required-by-kept     something we are NOT removing depends on it (a user plugin, or a
//                        manifest package whose own dependency graph needs it), so removing it
//                        would break a plugin the user keeps;
//   not-installed        declared but absent on disk — there is nothing to delete.
export const MANAGED_SCOPE = '@capyclaw/'

export function isManagedPackage(name) {
  return typeof name === 'string' && name.startsWith(MANAGED_SCOPE)
}

// Which kept packages depend on which candidates. Bounded scan: the profile's own declarations
// first (that is where user plugins live), then top-level node_modules entries up to a cap so a
// huge profile cannot turn a health check into a filesystem crawl.
const DEPENDENT_SCAN_LIMIT = 300

function collectDependents(profileDir, candidates, deps) {
  const dependents = new Map()
  if (!profileDir || !candidates.size) return dependents
  const consider = (owner, names) => {
    for (const dep of names) {
      if (!candidates.has(dep) || dep === owner) continue
      if (!dependents.has(dep)) dependents.set(dep, new Set())
      dependents.get(dep).add(owner)
    }
  }
  const readDepsOf = (name) => {
    const pkg = readJson(path.join(profileDir, 'node_modules', name, 'package.json'))
    return pkg ? [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.optionalDependencies || {}), ...Object.keys(pkg.peerDependencies || {})] : []
  }
  const seen = new Set()
  for (const name of Object.keys(deps || {})) {
    if (candidates.has(name)) continue
    seen.add(name)
    consider(name, readDepsOf(name))
  }
  // A plugin can be present in node_modules without being a direct dependency (installed by a
  // suite, copied in by hand, or left behind by an older pnpm layout). Look at the top level so
  // such an owner still protects what it needs.
  let entries = []
  try {
    entries = fs.readdirSync(path.join(profileDir, 'node_modules'), { withFileTypes: true })
  } catch { entries = [] }
  let budget = DEPENDENT_SCAN_LIMIT
  for (const entry of entries) {
    if (budget <= 0) break
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const name = entry.name
    if (name.startsWith('.')) continue
    if (name.startsWith('@')) {
      let scoped = []
      try { scoped = fs.readdirSync(path.join(profileDir, 'node_modules', name), { withFileTypes: true }) } catch { scoped = [] }
      for (const inner of scoped) {
        if (budget-- <= 0) break
        if (!inner.isDirectory() && !inner.isSymbolicLink()) continue
        const full = `${name}/${inner.name}`
        if (candidates.has(full) || seen.has(full)) continue
        seen.add(full)
        consider(full, readDepsOf(full))
      }
      continue
    }
    budget -= 1
    if (candidates.has(name) || seen.has(name)) continue
    seen.add(name)
    consider(name, readDepsOf(name))
  }
  return dependents
}

/**
 * Pure ownership decision. `deps` is the profile's declared dependency map, `installed` the
 * resolved registry versions, `local` the machine-local (link/file) specs.
 * Returns `{ remove: [{name, current}], kept: [{name, reason, ...}] }`.
 */
export function planOutOfScope({ manifestNames, deps = {}, installed = {}, local = {}, dependents = new Map(), selfName = SELF_NAME }) {
  const remove = []
  const kept = []
  const candidates = new Set()
  for (const [name, spec] of Object.entries(deps)) {
    if (manifestNames.has(name)) continue
    if (name === selfName) { kept.push({ name, reason: 'self', spec }); continue }
    if (!isManagedPackage(name)) { kept.push({ name, reason: 'out-of-scope', spec }); continue }
    if (Object.prototype.hasOwnProperty.call(local, name)) { kept.push({ name, reason: 'machine-local', spec: local[name] }); continue }
    if (!installed[name]) { kept.push({ name, reason: 'not-installed', spec }); continue }
    candidates.add(name)
  }
  for (const name of candidates) {
    const users = [...(dependents.get(name) || [])].filter((owner) => owner !== name && !candidates.has(owner)).sort()
    if (users.length) kept.push({ name, reason: 'required-by-kept', because: users, current: installed[name] })
    else remove.push({ name, current: installed[name] })
  }
  return { remove, kept: kept.sort((a, b) => a.name.localeCompare(b.name)) }
}

// Turn the decision into planner actions so repair/apply execute them exactly like an explicit
// manifest removal (removeBundle + autoStop when the bundle is still running).
function withOutOfScope(plan, scope) {
  if (!scope?.remove?.length) return { ...plan, outOfScope: scope?.kept || [] }
  const actions = [...plan.actions, ...scope.remove.map((entry) => ({
    name: entry.name, spec: null, current: entry.current, action: 'remove', destructive: true,
    required: false, outOfScope: true,
  }))]
  return { ...plan, actions, outOfScope: scope.kept || [] }
}

async function scopeFor(ctx, { manifestNames, installed, local, deps }) {
  const profileDir = profileDirectory(ctx)
  const declared = deps || {}
  // Only packages that could actually be removed take part in the dependent scan.
  const candidates = new Set(Object.keys(declared).filter((name) => (
    !manifestNames.has(name) && name !== SELF_NAME && isManagedPackage(name)
    && !Object.prototype.hasOwnProperty.call(local, name) && Boolean(installed[name])
  )))
  const dependents = collectDependents(profileDir, candidates, declared)
  return planOutOfScope({ manifestNames, deps: declared, installed, local, dependents, selfName: SELF_NAME })
}

async function inspect(ctx, manifest = MANIFEST, options = {}) {
  const { installed, bundles, local } = await readInstalled(ctx)
  const normalized = normalizeEnvironmentManifest(manifest)
  const provided = readProvided(ctx, normalized.packages, installed)
  let plan = planEnvironment({
    manifest: normalized,
    platform: options.platform || detectPlatform(),
    installed,
    local,
    provided,
    providerMembers: PROVIDER_MEMBERS,
    dshVersion: dshVersion(ctx),
    allowUpgrade: options.allowUpgrade === true,
  })
  // Ownership sweep: @capyclaw leftovers that the manifest no longer lists become removals.
  // Anything outside the namespace is reported and left exactly as the user installed it.
  try {
    const manifestNames = new Set(plan.manifest.packages.map((p) => p.name))
    const scope = await scopeFor(ctx, { manifestNames, installed, local, deps: installed })
    plan = withOutOfScope(plan, scope)
  } catch { /* a scan failure never blocks the manifest plan */ }
  return { ...plan, provided: [...provided].map(([name, by]) => ({ name, providedBy: by })), installedBundles: bundles.map(({ name, enabled }) => ({ name, enabled })) }
}

const API_PREFIX = '/capyclaw/environment/api/'

// Read the set of enabled bundle names robustly. The profile's on-disk selection
// (dsh.profile.bundles) is the source of truth and works even when the plugin manager is
// unavailable or faults; live manager rows are merged in when present so freshly-enabled
// bundles show up immediately. This is what makes the dependency panel reflect reality
// instead of a false all-clear.
async function readEnabledSet(ctx) {
  const set = new Set()
  const dir = profileDirectory(ctx)
  const profile = dir ? readJson(path.join(dir, 'package.json')) : null
  const list = Array.isArray(profile?.dsh?.profile?.bundles) ? profile.dsh.profile.bundles : []
  for (const n of list) if (typeof n === 'string') set.add(n)
  const manager = getManager(ctx)
  if (manager && typeof manager.listBundles === 'function') {
    try {
      const rows = await manager.listBundles()
      for (const r of Array.isArray(rows) ? rows : []) if (r?.enabled && typeof r.name === 'string') set.add(r.name)
    } catch { /* disk selection is authoritative; the manager inventory is best-effort */ }
  }
  return set
}

// Real runtime liveness, distinct from the persisted "enabled" selection. The plugin manager
// exposes listPlugins() with a per-entry fiberPhase ('active' means the plugin is actually
// running) and listBundles() rows carrying the live entryId for each contributed row. Joining
// the two tells us, per bundle, whether it is truly live, merely enabled-but-inactive (failed /
// pending / loading / no live entry), and any startup diagnostic. When the manager or either
// inventory is unavailable we report verified:false rather than guessing — the caller then
// discloses that liveness could not be confirmed instead of claiming a false all-clear.
async function readLiveness(ctx) {
  const map = new Map()
  const manager = getManager(ctx)
  if (!manager || typeof manager.listBundles !== 'function' || typeof manager.listPlugins !== 'function') return { map, verified: false }
  let bundles = []; let plugins = []
  try { bundles = await manager.listBundles() } catch { return { map, verified: false } }
  try { plugins = await manager.listPlugins() } catch { return { map, verified: false } }
  const byEntry = new Map()
  for (const p of Array.isArray(plugins) ? plugins : []) {
    if (p && typeof p.entryId === 'string') byEntry.set(p.entryId, { phase: p.fiberPhase ?? null, diagnostic: p.diagnostic || null })
  }
  for (const b of Array.isArray(bundles) ? bundles : []) {
    if (!b || typeof b.name !== 'string') continue
    const entryIds = (Array.isArray(b.rows) ? b.rows : []).map((r) => r?.entryId).filter((x) => typeof x === 'string')
    let live = false; let phase = null; let diagnostic = null
    for (const id of entryIds) {
      const info = byEntry.get(id)
      if (!info) continue
      if (info.phase === 'active') live = true
      if (info.phase === 'failed') { phase = 'failed'; diagnostic = info.diagnostic }
      else if (phase === null) phase = info.phase
    }
    // Suite-composed members: a suite brings its member plugins up inside its OWN fiber, so a
    // member can be fully live while its standalone bundle row carries no entryId. Fall back to
    // matching live plugin entries by module name (the bundle name or a contributed row's
    // moduleName) so "already running" is detected for suite-composed instances too — otherwise
    // health misreads them as disabled/pending and repair collides with the live instance.
    if (!live) {
      const names = new Set([b.name])
      for (const r of Array.isArray(b.rows) ? b.rows : []) if (typeof r?.moduleName === 'string') names.add(r.moduleName)
      for (const p of Array.isArray(plugins) ? plugins : []) {
        if (p && p.fiberPhase === 'active' && typeof p.moduleName === 'string' && names.has(p.moduleName)) { live = true; break }
      }
    }
    map.set(b.name, {
      entryIds, live, diagnostic, verified: true,
      phase: live ? 'active' : (phase || (entryIds.length ? 'unknown' : 'no-entry')),
    })
  }
  return { map, verified: true }
}

// Manifest-driven dependency health. Reconciles the shipped dependency manifest against what
// is actually installed (on disk) and enabled (profile selection + manager), so the panel is a
// real dependency manager: every expected dependency is classified and gets the right action.
//   missing  -> not installed           -> install
//   mismatch -> installed wrong version  -> repair (version change)
//   disabled -> installed, not enabled   -> enable
//   pending  -> enabled but NOT running  -> activate (bring up / restart the plugin entry)
//   running  -> installed, enabled, live -> nothing to do
// Machine-local dev links (link:/file:/path) are flagged `local` on the item and are NEVER
// version-replaced or removed by the planner, but their RUNNING state is classified exactly
// like any other dependency: a disabled local link is `disabled` (enable it), an enabled one
// that is not live is `pending` (bring it up). A local dev checkout is therefore a full member
// of the environment that repair can start — it is only its install spec that stays protected.
// "running" means the plugin's loader fiber is actually active (verified via listPlugins),
// not merely that its enabled flag is set. Read-only and defensive; an unavailable inventory
// yields a clean error, never a false all-clear.
export async function inspectHealth(ctx) {
  const empty = { ok: false, total: 0, running: [], disabled: [], missing: [], mismatch: [], pending: [], local: [], blocked: [], orphans: [], provided: [], duplicates: [], localProvider: [], items: [], bundles: [], optionalNotInstalled: [], providerAdoption: [], superseded: [] }
  const platform = detectPlatform()
  let installed = {}; let local = {}
  try { ({ installed, local } = await readInstalled(ctx)) } catch (error) { return { ...empty, error: String(error?.message || error), source: 'manifest' } }
  let enabledSet
  try { enabledSet = await readEnabledSet(ctx) } catch { enabledSet = new Set() }
  let liveness
  try { liveness = await readLiveness(ctx) } catch { liveness = { map: new Map(), verified: false } }
  let plan
  try {
    const normalized = normalizeEnvironmentManifest(MANIFEST)
    const provided = readProvided(ctx, normalized.packages, installed)
    plan = planEnvironment({ manifest: normalized, platform, installed, local, provided, providerMembers: PROVIDER_MEMBERS, dshVersion: dshVersion(ctx), allowUpgrade: true })
  } catch (error) { return { ...empty, error: String(error?.message || error), source: 'manifest' } }
  try {
    const manifestNames = new Set(plan.manifest.packages.map((p) => p.name))
    const scope = await scopeFor(ctx, { manifestNames, installed, local, deps: installed })
    plan = withOutOfScope(plan, scope)
  } catch { /* the manifest plan stands on its own */ }
  const running = []; const disabled = []; const missing = []; const mismatch = []; const pending = []; const localList = []; const blocked = []; const orphans = []
  const providedList = []; const duplicates = []; const superseded = []
  const localProviderList = []
  const items = []
  for (const a of plan.actions) {
    if (a.action === 'remove' && !a.outOfScope && !a.supersededBy) continue
    const enabled = enabledSet.has(a.name)
    const info = liveness.map.get(a.name)
    let state
    let live = null; let fiberPhase = null; let diagnostic = null; let entryIds = []
    if (a.local) localList.push(a.name)
    if (a.outOfScope) { state = 'orphan'; orphans.push(a.name) }
    // Adoption (2026-12-10): a member installed standalone that the incoming provider takes over.
    // The row stays visible — the plugin IS installed and running right now — but it is reported
    // as superseded, not as a row to keep, so nobody reads the upcoming removal as data loss.
    else if (a.supersededBy) {
      state = 'superseded'; superseded.push({ name: a.name, supersededBy: a.supersededBy })
      if (info) { live = info.live; fiberPhase = info.phase; entryIds = info.entryIds }
    }
    else if (a.localProvider) {
      // The provider is not installed because this profile keeps its members as machine-local
      // dev checkouts. Reporting it as `provided` (it is carried, but not by a bundle) keeps it out
      // of missing/disabled while saying explicitly why nothing will be installed.
      state = 'local-provider'; localProviderList.push({ name: a.name, members: a.localMembers || [] })
      if (info) { live = info.live; fiberPhase = info.phase; entryIds = info.entryIds }
    }
    // A member carried by a provider bundle is installed — the framework brings it up inside its
    // own fiber, so its standalone bundle row is usually absent and must NOT be read as
    // "disabled" or "pending": that would make "Fix all" install a second copy and fight itself.
    // A top-level copy alongside the provider is reported as a duplicate: two copies are live at
    // the same time and no automatic fix is safe (the user must drop one of them).
    else if (a.duplicate) {
      state = 'duplicate'; duplicates.push(a.name)
      if (info) { live = info.live; fiberPhase = info.phase; entryIds = info.entryIds }
    } else if (a.provided) {
      state = 'provided'; providedList.push(a.name)
      if (info) { live = info.live; fiberPhase = info.phase; entryIds = info.entryIds }
    } else if (a.action === 'install') { state = 'missing'; missing.push(a.name) }
    else if (a.action === 'version-change') { state = 'mismatch'; mismatch.push(a.name) }
    else if (!enabled) { state = 'disabled'; disabled.push(a.name) }
    else if (liveness.verified && info) {
      live = info.live; fiberPhase = info.phase; diagnostic = info.diagnostic; entryIds = info.entryIds
      if (info.live) { state = 'running'; running.push(a.name) }
      else { state = 'pending'; pending.push(a.name) }
    } else {
      // Enabled, but liveness could not be verified (manager/inventory unavailable). Do not
      // fabricate a "pending" verdict; report running with livenessVerified:false disclosed.
      state = 'running'; running.push(a.name)
    }
    items.push({
      name: a.name, spec: a.spec, expected: a.spec, current: a.current ?? null, state, enabled,
      local: Boolean(a.local), direction: a.direction || null, newerThanPin: Boolean(a.newerThanPin), required: a.required !== false,
      optional: Boolean(a.optional),
      provided: a.provided || null, duplicate: Boolean(a.duplicate),
      supersededBy: a.supersededBy || null,
      live, fiberPhase, diagnostic, entryIds,
    })
  }
  // Optional dependencies a profile deliberately does not carry. They are reported so "not
  // installed" is never read as "missing/broken": they are opt-in, and repair never adds them.
  const optionalNotInstalled = (plan.skipped || []).filter((s) => s.reason === 'optional').map((s) => s.name)
  // Adoption (2026-12-10): the provider is absent while members it carries are installed
  // standalone — a profile created before the provider existed. The plan installs the provider
  // and then removes those standalone copies, so this is a migration in progress, not a conflict:
  // it is reported so the wizard can say what the next apply will do.
  const providerAdoption = (plan.actions || [])
    .filter((a) => a.action === 'remove' && a.supersededBy)
    .reduce((acc, a) => {
      const row = acc.find((r) => r.name === a.supersededBy)
      if (row) row.members.push(a.name)
      else acc.push({ name: a.supersededBy, members: [a.name] })
      return acc
    }, [])
  const bundles = items.map((i) => ({
    name: i.name, version: i.current, installed: i.state !== 'missing', enabled: i.enabled,
    availability: 'profile', optional: Boolean(i.optional), providedBy: i.provided || null, readOnlyReason: null,
  }))
  const installedCount = items.filter((i) => i.state !== 'missing').length
  // Honest wording, not just honest numbers. A profile where nothing has been installed yet is
  // a FIRST-RUN state, not a broken one: there is nothing wrong to report, only something to
  // install. `needsRepair` stays true (there is work to do — the repair button must stay live),
  // but the wizard reads `firstRun`/`needsAttention` to say "尚未安装，点安装" instead of
  // "发现问题" before the user ever asked us to install anything.
  const firstRun = installedCount === 0 && blocked.length === 0
  return {
    ok: true, platform, source: 'manifest', version: selfVersion(), total: items.length, livenessVerified: liveness.verified,
    running, disabled, missing, mismatch, pending, local: localList, blocked, orphans, items, bundles,
    optionalNotInstalled, providerAdoption, superseded, provided: providedList, duplicates, localProvider: localProviderList,
    // What the ownership sweep deliberately left alone, with the reason — so "not managed" is
    // never confused with "unknown" or with a silent skip.
    outOfScope: plan.outOfScope || [],
    installed: installedCount, firstRun,
    // A duplicate (standalone copy next to the framework's own) is a real problem but NOT a
    // "repair" one: no automatic action is safe, so it drives attention, not needsRepair.
    needsAttention: mismatch.length + disabled.length + blocked.length + duplicates.length > 0,
    // 一键修复 = 全部同步版本 + 全部启用: missing, wrong versions AND disabled manifest deps
    // all count as needing repair — including disabled machine-local dev links, which are
    // enabled/started exactly like registry deps (only their install spec is never replaced).
    // Only manifest deps are ever touched. Own-namespace leftovers (orphans) are removed, which
    // is part of keeping the environment equal to the manifest.
    needsRepair: missing.length + mismatch.length + disabled.length + orphans.length + superseded.length > 0,
    needsActivate: pending.length > 0,
  }
}

// Detect plugins that block capyclaw suites from working, so the wizard can pop a confirmation
// prompt asking the user whether to disable them BEFORE repair touches anything:
//  - superseded standalone skill bundles left installed+enabled while their suite is pinned
//    (they insert duplicate rows/services and make the suite install fail);
//  - the built-in DeepSeek account plugin holding the deepseekAccount service that
//    @capyclaw/ddr0-account needs to take over.
// Detection is read-only; disabling only happens with explicit user confirmation.
export async function detectConflicts(ctx) {
  const out = []
  try {
    const { installed } = await readInstalled(ctx)
    const enabledSet = await readEnabledSet(ctx)
    const manifestNames = new Set(MANIFEST.packages.map((p) => p.name))
    const superseded = await supersededBySuite(ctx)
    for (const [suite, members] of Object.entries(superseded)) {
      if (!manifestNames.has(suite)) continue
      for (const member of members) {
        if (installed[member] && enabledSet.has(member)) {
          out.push({ name: member, kind: 'superseded', suite, reason: `与组合包 ${suite} 重复注册同名服务，导致套件无法安装/运行` })
        }
      }
    }
    if (manifestNames.has('@capyclaw/ddr0-account')) {
      const manager = getManager(ctx)
      if (manager && typeof manager.listPlugins === 'function') {
        try {
          const entries = await manager.listPlugins()
          const builtin = (entries || []).find((e) => e && e.moduleName === '@deepseek-ai/dsh-deepseek-account-platform' && e.enabled)
          if (builtin) {
            out.push({ name: '@deepseek-ai/dsh-deepseek-account-platform', kind: 'service-takeover', service: 'deepseekAccount', entryId: builtin.entryId ?? null, reason: '内置 DeepSeek 账号插件占用 deepseekAccount 服务，ddr0-account 无法接管' })
          }
        } catch { /* liveness unavailable */ }
      }
    }
  } catch { /* best-effort detection */ }
  return out
}

// 声明驱动的 superseded 关系：新发布的套件在随包 capyclaw.app.json 里用 supersedes 自己声明，
// 这里优先读它；只有「旧版本、随包清单还没有该字段」的机器回落到 LEGACY 表。
async function supersededBySuite(ctx) {
  const merged = {}
  try {
    const manager = getManager(ctx)
    const rows = manager && typeof manager.listBundles === 'function' ? await manager.listBundles() : []
    const { apps } = readInstalledAppManifests({ profileDir: profileDirectory(ctx), rows })
    for (const app of apps) {
      if (!Array.isArray(app.supersedes) || app.supersedes.length === 0) continue
      merged[app.bundle] = [...new Set([...(merged[app.bundle] ?? []), ...app.supersedes])]
    }
  } catch { /* 读不到随包清单就走下面的兜底 */ }
  for (const [suite, members] of Object.entries(LEGACY_SUPERSEDED_BY_SUITE)) {
    if (!merged[suite]) merged[suite] = members
  }
  return merged
}

// 已安装 app 视图。每次调用都重新读磁盘：缓存会在安装/卸载后给出过期清单，而这里读的
// 只是 profile 里几十个 bundle 的 package 目录，代价可以忽略。
async function listApps(ctx) {
  const profileDir = profileDirectory(ctx)
  const manager = getManager(ctx)
  let rows = []
  if (manager && typeof manager.listBundles === 'function') {
    try { rows = await manager.listBundles() } catch { rows = [] }
  }
  const { apps, issues } = readInstalledAppManifests({ profileDir, rows })
  return { profileDir, rows, apps, issues }
}

// ---------------------------------------------------------------------------
// Install pre-flight: the two environment problems that abort an install but are NOT plugin
// conflicts. Installing/updating a bundle runs pnpm over the WHOLE profile, so:
//  1. a native helper started from inside the profile's node_modules keeps its executable
//     open and pnpm cannot replace that file (Windows surfaces this as ERR_PNPM_EPERM, seen
//     on dsh-mobile-tailcat-win32-x64's dsh-tailcat-host.exe);
//  2. every failed attempt leaves pnpm's staging directory behind — `*_tmp_<pid>_<n>` right
//     under node_modules (or moved into node_modules/.ignored). A few retries add up to
//     hundreds of MB of dead weight.
// Detection is read-only. Cleanup only ever touches names matching pnpm's temp pattern inside
// the profile's node_modules, and processes whose executable really lives there. Both lists are
// recomputed on the host when cleanup runs — the client only sends booleans, never paths/pids.
const STALE_INSTALL_RE = /_tmp_\d+_\d+$/
const STALE_SCAN_LIMIT = 200
const SIZE_WALK_LIMIT = 40000

function normalizeForCompare(p) {
  const resolved = path.resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInsideDir(file, dir) {
  if (!file || !dir) return false
  const target = normalizeForCompare(file)
  const base = normalizeForCompare(dir).replace(/[\\/]+$/, '')
  return target === base || target.startsWith(base + path.sep)
}

// Bounded recursive size walk: symlinks are never followed and the walk stops after a budget so
// a pathological directory cannot hang the pre-flight.
function treeSize(dir, budget = { files: SIZE_WALK_LIMIT }) {
  let total = 0
  const stack = [dir]
  while (stack.length && budget.files > 0) {
    const current = stack.pop()
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (budget.files <= 0) break
      budget.files -= 1
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) { try { total += fs.statSync(full).size } catch { /* vanished mid-walk */ } }
    }
  }
  return total
}

// pnpm's failed-import leftovers. Only exact `*_tmp_<digits>_<digits>` directory names count;
// real packages can never match, so the cleanup below cannot delete an installed dependency.
export function scanStaleInstallDirs(profileDir) {
  if (!profileDir) return []
  const found = []
  const roots = [
    { dir: path.join(profileDir, 'node_modules'), prefix: '' },
    { dir: path.join(profileDir, 'node_modules', '.ignored'), prefix: '.ignored/' },
  ]
  for (const root of roots) {
    let entries
    try { entries = fs.readdirSync(root.dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (found.length >= STALE_SCAN_LIMIT) return found
      if (!entry.isDirectory() || !STALE_INSTALL_RE.test(entry.name)) continue
      found.push({ name: root.prefix + entry.name, path: path.join(root.dir, entry.name) })
    }
  }
  return found
}

export function cleanupStaleInstallDirs(profileDir) {
  const removed = []
  const failed = []
  for (const dir of scanStaleInstallDirs(profileDir)) {
    try {
      fs.rmSync(dir.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 })
      removed.push(dir.name)
    } catch (error) {
      failed.push({ name: dir.name, error: String(error?.message || error) })
    }
  }
  return { removed, failed }
}

function runCommand(file, args, timeout = 8000) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout, windowsHide: true, maxBuffer: 8 << 20 }, (error, stdout) => resolve(error ? '' : String(stdout || '')))
    } catch { resolve('') }
  })
}

// Processes whose executable lives under <profile>/node_modules. Those are the ones that can
// lock files pnpm needs to replace; the DSH host itself runs from the app bundle, not here.
export async function listLockingProcesses(profileDir) {
  if (!profileDir) return []
  const nodeModules = path.join(profileDir, 'node_modules')
  // Nothing can be running out of a directory that does not exist: skip the (Windows: ~200ms)
  // CIM query entirely on a fresh profile, which is also the common case for the wizard.
  try { if (!fs.statSync(nodeModules).isDirectory()) return [] } catch { return [] }
  if (process.platform === 'win32') {
    // Encoded command: no shell quoting pitfalls, and no dependency on wmic (removed from
    // recent Windows builds). Get-CimInstance is available on every supported Windows.
    const prefix = path.resolve(nodeModules).replace(/'/g, "''")
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      `$p='${prefix}'`,
      'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($p,[StringComparison]::OrdinalIgnoreCase) } | Select-Object ProcessId,Name,ExecutablePath | ConvertTo-Json -Compress',
    ].join('; ')
    const out = (await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')])).trim()
    if (!out) return []
    try {
      const parsed = JSON.parse(out)
      return (Array.isArray(parsed) ? parsed : [parsed])
        .map((row) => ({ pid: Number(row?.ProcessId) || 0, name: String(row?.Name || ''), path: String(row?.ExecutablePath || '') }))
        .filter((proc) => proc.pid > 0 && isInsideDir(proc.path, nodeModules))
    } catch { return [] }
  }
  const out = await runCommand('ps', ['-axo', 'pid=,comm='])
  const found = []
  for (const line of out.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/)
    if (!match) continue
    const exe = match[2].trim()
    if (isInsideDir(exe, nodeModules)) found.push({ pid: Number(match[1]), name: path.basename(exe), path: exe })
  }
  return found
}

export async function stopLockingProcesses(profileDir) {
  const stopped = []
  const failed = []
  for (const proc of await listLockingProcesses(profileDir)) {
    try {
      process.kill(proc.pid)
      stopped.push(proc)
    } catch (error) {
      failed.push({ ...proc, error: String(error?.message || error) })
    }
  }
  // Give Windows a moment to release the file handles before pnpm starts touching them.
  if (stopped.length) await new Promise((resolve) => setTimeout(resolve, 400))
  return { stopped, failed }
}

// Read-only pre-flight snapshot for the wizard: what would block an install right now.
export async function inspectEnvironment(ctx) {
  const profileDir = profileDirectory(ctx)
  const stale = scanStaleInstallDirs(profileDir).map((dir) => ({ name: dir.name, bytes: treeSize(dir.path) }))
  const processes = await listLockingProcesses(profileDir)
  // Which enabled bundles would have to be paused to release those locks. Read-only: the wizard
  // only displays this, the host recomputes it when it actually quarantines.
  let owners = []
  try {
    const manager = getManager(ctx)
    const rows = manager ? await manager.listBundles() : []
    const packages = [...new Set(processes.map((proc) => packageNameFromPath(proc.path, profileDir)).filter(Boolean))]
    owners = [...new Set([...resolveOwners({ packages, bundles: Array.isArray(rows) ? rows : [], profileDir }).values()].flat())]
  } catch { owners = [] }
  return {
    ok: true,
    stale,
    bytes: stale.reduce((sum, dir) => sum + (dir.bytes || 0), 0),
    processes: processes.map((proc) => ({ pid: proc.pid, name: proc.name, package: packageNameFromPath(proc.path, profileDir) })),
    owners,
  }
}

// Crash-recoverable record of "these bundles are disabled because an install is holding the
// environment". Lives next to the self-update marker, in plugin-data, so it survives a restart.
export function quarantineMarkerFile(ctx) {
  const dir = profileDirectory(ctx)
  return dir ? path.join(dir, 'plugin-data', 'capyclaw', 'quarantine.json') : null
}

// One shield per transaction. It is inert until arm() finds (or the first lock failure proves)
// a process holding files out of <profile>/node_modules — a clean environment never gets a
// single process killed.
function createProfileShield(ctx, { log = null, jobId = null, onEvent = null, enabled = true } = {}) {
  const profileDir = profileDirectory(ctx)
  if (!profileDir) return null
  return createQuarantine({
    profileDir,
    manager: getManager(ctx),
    listProcesses: () => listLockingProcesses(profileDir),
    markerFile: quarantineMarkerFile(ctx),
    log,
    jobId,
    // A job's item map is keyed by event.name. Quarantine progress is about the environment as a
    // whole, so name it: an unnamed event used to land under the literal key "undefined" and left
    // a phantom "running" row in the panel for the rest of the transaction.
    onEvent: (event) => { try { onEvent?.({ name: '@environment', action: 'quarantine', ...event }) } catch { /* progress is best-effort */ } },
    enabled,
  })
}

// Runs only what the user checked in the pre-flight prompt. Returns human-readable failures;
// an empty array means everything asked for succeeded. Never throws — a failed cleanup must
// not hide the real install result.
async function runPreflightCleanup(ctx, { stopProcesses = false, cleanStale = false } = {}, { log = null, jobId = null } = {}) {
  const profileDir = profileDirectory(ctx)
  if (!profileDir) return []
  const failures = []
  if (stopProcesses) {
    try {
      const result = await stopLockingProcesses(profileDir)
      for (const proc of result.stopped) {
        try { log?.({ jobId, name: proc.name || 'helper-process', action: 'stop-process', ok: true, note: `pid ${proc.pid} · ${proc.path}` }) } catch { /* best-effort */ }
      }
      for (const proc of result.failed) failures.push(`${proc.name || proc.path || 'process'} (pid ${proc.pid}): ${proc.error}`)
    } catch (error) {
      failures.push(`stop locking processes: ${String(error?.message || error)}`)
    }
  }
  if (cleanStale) {
    try {
      const result = cleanupStaleInstallDirs(profileDir)
      try {
        log?.({ jobId, name: '@environment', action: 'clean-stale', ok: result.failed.length === 0, note: `removed ${result.removed.length} stale install dir(s), ${result.failed.length} failed` })
      } catch { /* best-effort */ }
      for (const dir of result.failed) failures.push(`${dir.name}: ${dir.error}`)
    } catch (error) {
      failures.push(`clean stale install dirs: ${String(error?.message || error)}`)
    }
  }
  return failures
}

// Every failed install leaves its half-swapped copy behind under node_modules (pnpm parks those in
// node_modules/.ignored). Nothing references them, but they pile up — one machine had 173 of them,
// 2.7 GB. Reclaim them at the start of every install transaction, before the shield moves anything
// aside: a displaced package directory deliberately uses the same _tmp_<pid>_<n> shape, so this
// must never run after arm().
async function reclaimStaleDirs(profileDir, { log = null, jobId = null } = {}) {
  if (!profileDir) return { removed: 0, failed: 0 }
  try {
    const result = cleanupStaleInstallDirs(profileDir)
    if (result.removed.length || result.failed.length) {
      try {
        log?.({ jobId, name: '@environment', action: 'clean-stale', ok: result.failed.length === 0, note: `reclaimed ${result.removed.length} stale install dir(s) before installing, ${result.failed.length} could not be removed` })
      } catch { /* best-effort */ }
    }
    return { removed: result.removed.length, failed: result.failed.length }
  } catch (error) {
    try { log?.({ jobId, name: '@environment', action: 'clean-stale', ok: false, note: String(error?.message || error) }) } catch { /* best-effort */ }
    return { removed: 0, failed: 1 }
  }
}

function onboardingFile(ctx) {
  const dir = profileDirectory(ctx)
  return dir ? path.join(dir, '.capyclaw-environment.json') : null
}
function readOnboarding(ctx) {
  const file = onboardingFile(ctx)
  return (file && readJson(file)) || {}
}
function writeOnboarding(ctx, patch) {
  const file = onboardingFile(ctx)
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify({ ...readOnboarding(ctx), ...patch }, null, 2)}\n`, 'utf8')
  } catch { /* onboarding marker is best-effort */ }
}

// ---------------------------------------------------------------------------
// Self-update: the manager updates its OWN bundle (capyclaw) from the
// wizard, so the user never has to leave this panel for the DSH plugin page.
//
// The tricky part: updating ourselves removes + re-installs our own bundle, which
// DISPOSES this very fiber mid-`await manager.updateBundle(...)`. The pluginManager
// is a core service and keeps running, and our async closure survives dispose, so
// the update completes — but this fiber's in-memory job engine and routes are gone.
// The NEW fiber (new version) takes over the routes. To let the client detect
// completion across that fiber swap (or even a full restart), we persist a marker
// file in the profile's plugin-data dir BEFORE the update and finalize it AFTER.
// The `state` route (served by whichever fiber is live) exposes that marker, and
// the client polls `state` instead of the (now-dead) job id.
// ---------------------------------------------------------------------------
const SELF_NAME = name

function selfUpdateFile(ctx) {
  const dir = profileDirectory(ctx)
  return dir ? path.join(dir, 'plugin-data', 'capyclaw', 'self-update.json') : null
}
function readSelfUpdateMarker(ctx) {
  const file = selfUpdateFile(ctx)
  return (file && readJson(file)) || null
}
function writeSelfUpdateMarker(ctx, patch) {
  const file = selfUpdateFile(ctx)
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify({ ...(readSelfUpdateMarker(ctx) || {}), ...patch }, null, 2)}\n`, 'utf8')
  } catch { /* marker is best-effort; the job still reports in-memory */ }
}

// Is a freshly installed build still waiting for a restart to start running?
// The comparison is between the build whose code is EXECUTING (LOADED_VERSION, captured when
// this module instance was imported) and the version on disk right now (selfVersion). A
// self-update swaps the files but not the ESM module instance, so immediately after one those
// two disagree and the marker's `restartRequired` is TRUE. After a full restart the module is
// imported again from the new files, both sides agree, and nothing is pending any more —
// that is exactly the moment the stale "restart required" claim must stop being repeated.
// Pure so the branch logic is testable without faking the module loader.
export function selfUpdatePendingOf(marker, running, installed) {
  if (!marker || marker.status !== 'done' || !marker.ok) return null
  if (!running || !installed || running === installed) return null
  return { from: running, to: installed }
}
export function selfUpdatePending(ctx) {
  return selfUpdatePendingOf(readSelfUpdateMarker(ctx), LOADED_VERSION, selfVersion())
}

// Startup reconciliation of the persisted marker. The marker is written by the fiber that is
// about to be disposed, so it necessarily records a half-truth ("installed X, still running Y").
// Whichever fiber boots next is the authority on what is actually running: if it IS the newly
// installed build, the pending flag is cleared here instead of nagging the user forever with a
// restart prompt for a restart that already happened.
function reconcileSelfUpdateMarker(ctx) {
  const pending = selfUpdatePending(ctx)
  if (pending) return pending
  const marker = readSelfUpdateMarker(ctx)
  if (marker && marker.restartRequired) {
    writeSelfUpdateMarker(ctx, {
      restartRequired: false,
      reconciledAt: Date.now(),
      runningVersion: selfVersion() || marker.runningVersion || null,
    })
  }
  return null
}

// Read-only: ask the registry (through the native pluginManager.listVersions, which
// uses the profile's pnpm + registry fallback chain) whether a newer, DSH-compatible
// version of the manager itself is published. Never changes anything.
export async function selfCheck(ctx) {
  const manager = getManager(ctx)
  if (!manager || typeof manager.listVersions !== 'function') {
    return { ok: false, current: selfVersion(), updatable: false, reason: 'pluginManager unavailable' }
  }
  let listing
  try { listing = await manager.listVersions(SELF_NAME) } catch (error) {
    return { ok: false, current: selfVersion(), updatable: false, reason: String(error?.message || error) }
  }
  if (!listing || listing.status !== 'listed') {
    // not-updatable (local link/file/git install) or a registry refusal: report honestly.
    return { ok: true, current: selfVersion(), updatable: false, upToDate: false, notUpdatable: true, reason: listing?.reason || listing?.problem || 'no newer version listing' }
  }
  const versions = Array.isArray(listing.versions) ? listing.versions : []
  // Only versions compatible with the running DSH (no `incompatible`) can be installed.
  // listVersions already sorts newest-first; pick the first compatible, non-prerelease
  // preferred, but fall back to any compatible newer version.
  const compatible = versions.filter((v) => v && !v.incompatible && typeof v.version === 'string')
  const stable = compatible.filter((v) => !v.prerelease)
  const pick = (stable[0] || compatible[0] || null)
  if (!pick) {
    return { ok: true, current: selfVersion(), updatable: false, upToDate: true, latest: null, newerCount: versions.length }
  }
  return {
    ok: true, current: selfVersion(), updatable: true, upToDate: false,
    latest: pick.version, deprecated: pick.deprecated || null, prerelease: Boolean(pick.prerelease),
    newerCount: versions.length,
  }
}

// Execute the self-update as a progress job. Captures everything it needs BEFORE
// calling updateBundle, because that call disposes this fiber. The native update
// path is HMR-aware (remove old -> install new, automatic rollback on failure); we
// do NOT autoStop ourselves (the HMR remove already stops this bundle cleanly).
export async function executeSelfUpdate(ctx, { version, onProgress, requestId, log, jobId, cleanStale = false, stopProcesses = false, quarantine = true } = {}) {
  const emit = (ev) => { try { onProgress?.(ev) } catch { /* progress is best-effort */ } }
  // Capture references up front: after updateBundle disposes this fiber, ctx.get /
  // profileDirectory may no longer resolve, but these closures still work.
  const manager = getManager(ctx)
  const markerCtxDir = profileDirectory(ctx)
  const markerFile = markerCtxDir ? path.join(markerCtxDir, 'plugin-data', 'capyclaw', 'self-update.json') : null
  const writeMarker = (patch) => {
    if (!markerFile) return
    try {
      fs.mkdirSync(path.dirname(markerFile), { recursive: true })
      const prev = readJson(markerFile) || {}
      fs.writeFileSync(markerFile, `${JSON.stringify({ ...prev, ...patch }, null, 2)}\n`, 'utf8')
    } catch { /* best-effort */ }
  }
  const from = selfVersion()
  const results = []
  const push = (r) => { results.push(r); return r }

  if (!manager || typeof manager.updateBundle !== 'function') {
    emit({ name: SELF_NAME, action: 'version-change', state: 'failed', error: 'pluginManager unavailable' })
    return [push({ name: SELF_NAME, action: 'version-change', ok: false, error: 'pluginManager unavailable' })]
  }
  if (!version || (from && compareVersions(version, from) <= 0)) {
    const error = `target version ${version || '(none)'} is not newer than installed ${from}`
    emit({ name: SELF_NAME, action: 'version-change', state: 'failed', error })
    return [push({ name: SELF_NAME, action: 'version-change', ok: false, error })]
  }

  // Same pre-flight as repair: a self-update runs pnpm over the whole profile, so a helper
  // process holding files under node_modules (the ERR_PNPM_EPERM case) or the leftovers of
  // earlier failed attempts break it just the same. User-consented flags only; failures are
  // logged rather than turned into a failed update result (the install result is the truth).
  if (stopProcesses || cleanStale) {
    const cleanupFailures = await runPreflightCleanup(ctx, { stopProcesses, cleanStale }, { log, jobId })
    if (cleanupFailures.length) {
      try { log?.({ jobId, name: '@environment', action: 'cleanup', ok: false, note: cleanupFailures.join(' | ') }) } catch { /* best-effort */ }
    }
  }

  writeMarker({ status: 'running', from, to: version, jobId: jobId || null, startedAt: Date.now() })
  emit({ name: SELF_NAME, action: 'version-change', state: 'running', phase: 'updating' })
  try { log?.({ jobId, name: SELF_NAME, action: 'self-update', state: 'running', note: `updating manager ${from} -> ${version}` }) } catch { /* best-effort */ }

  // Failure-handling parity with the repair path (executeEnvironmentPlan): the native
  // updateBundle removes the old bundle FIRST and refuses a running one (bundle-in-use /
  // stop-profile); its expected-guard rejects the whole install when pnpm touches ANY other
  // direct dependency (unexpected-package — common in file:/link: profiles). Without these
  // fallbacks a self-update fails on exactly the profiles that need it most. Disposing our own
  // fiber never kills this closure: the manager lives in another fiber and the marker file
  // bridges the swap (see executeSelfUpdate header).
  const unwrap = (update) => {
    const r = update?.result || update || {}
    return update?.restore ? { ...r, restored: true } : r
  }
  const inUse = (r) => r?.application === 'failed' && (r?.error?.code === 'bundle-in-use' || r?.error?.code === 'stop-profile')
  const PERMANENT = new Set(['not-bundle', 'incompatible-version', 'already-installed', 'management-required', 'not-removable', 'stop-profile', 'bundle-in-use'])
  const retryable = (r) => r?.application === 'failed' && !PERMANENT.has(r?.error?.code)
  const reenable = async (note) => {
    try {
      const rows = await manager.listBundles()
      const row = (Array.isArray(rows) ? rows : []).find((r) => r?.name === SELF_NAME)
      if (row && !row.enabled) {
        const re = await manager.setBundleEnabled(SELF_NAME, true)
        try { log?.({ jobId, name: SELF_NAME, action: 'auto-restart', application: re?.application ?? null, ok: re?.application !== 'failed', error: re?.error ?? null, note }) } catch { /* best-effort */ }
        return re
      }
    } catch { /* best-effort */ }
    return null
  }

  let update
  let result
  // Self-update runs pnpm over the whole profile, so it hits the exact same file locks as repair
  // (a running dsh-tailcat-host.exe inside node_modules was the real ERR_PNPM_EPERM cause).
  // arm({force:true}) sets the watchdog up even when the current scan looks clean, because the
  // owner can respawn its helper during the install.
  const shield = quarantine ? createProfileShield(ctx, { log, jobId, onEvent: emit }) : null
  try {
    await reclaimStaleDirs(profileDirectory(ctx), { log, jobId })
    try { await shield?.arm({ force: true }) } catch { /* escalated retry below still intervenes */ }
    update = await manager.updateBundle(SELF_NAME, version, { requestId })
    result = unwrap(update)
    // autoStop: the remove leg refused because our own fiber is still running. Disable self,
    // retry the update once, then restore the prior enabled state (mirrors repair autoStop).
    if (inUse(result) && typeof manager.setBundleEnabled === 'function') {
      emit({ name: SELF_NAME, action: 'version-change', state: 'running', phase: 'stopping' })
      const stop = await manager.setBundleEnabled(SELF_NAME, false)
      try { log?.({ jobId, name: SELF_NAME, action: 'auto-stop', application: stop?.application ?? null, ok: stop?.application !== 'failed', error: stop?.error ?? null, note: 'disabled running wizard to unblock self-update' }) } catch { /* best-effort */ }
      if (stop?.application === 'failed') {
        // Could not disable (e.g. management-required): surface THAT actionable reason.
        result = { ...result, error: stop.error || result.error }
      } else {
        update = await manager.updateBundle(SELF_NAME, version, { requestId })
        result = unwrap(update)
        if (result.application !== 'failed' && result.application !== 'cancelled') {
          // updateBundle installs with the enabled state it observed at check time (now false),
          // so re-enable the upgraded wizard. A live re-enable refused on the held prefix /
          // duplicate registration means the new code is on disk and selected: a cold boot
          // mounts it cleanly — report restart-required, not a failure.
          const re = await reenable('re-enabled wizard after auto-stopped self-update')
          if (re?.application === 'failed') {
            const diag = diagOf(re)
            if (/has been registered|already registered|registered at\s*</i.test(diag) || /duplicate/i.test(diag) || isTransientActivation(diag)) {
              result = { application: 'restart-required', error: null, recovered: 'self-restart' }
            }
          }
        } else {
          // The retry failed and native rollback restored the previous version (disabled, since
          // we stopped it). Bring the old wizard back up so the panel is not left dead.
          await reenable('re-enabled previous wizard version after failed self-update retry')
        }
      }
    }
    // Same escalating ladder as repair's withRetry: a plain retry cannot outlast a file lock
    // (the holder is still running), so on EPERM/EBUSY the shield intervenes first, then we wait
    // for Windows to drop the handles. Non-lock transient glitches keep exactly one retry.
    const LOCK_WAITS = [250, 700, 1500]
    for (let attempt = 0; attempt < LOCK_WAITS.length; attempt += 1) {
      const locked = result?.application === 'failed' && isLockFailure(result)
      if (!locked && !retryable(result)) break
      if (!locked && attempt >= 1) break
      emit({ name: SELF_NAME, action: 'version-change', state: 'running', phase: locked ? 'unlocking' : 'retrying' })
      if (locked) {
        try { await shield?.intervene() } catch { /* keep the failure; the ladder below retries */ }
        try { log?.({ jobId, name: SELF_NAME, action: 'unlock-retry', ok: true, note: `self-update file lock released (${lockedPathOf(result) || 'node_modules'}); retry ${attempt + 1}/${LOCK_WAITS.length}` }) } catch { /* best-effort */ }
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_WAITS[attempt]))
      update = await manager.updateBundle(SELF_NAME, version, { requestId })
      result = unwrap(update)
    }
    // expected-guard false positive: the target package installed correctly but pnpm touched
    // another direct dependency, so the native update refused AND rolled back. Redo the swap
    // without the guard (remove + install, exactly the repair downgrade leg). installBundle's
    // after-read still enforces "exactly one new dependency, and it is a compatible bundle".
    if (result?.application === 'failed' && result?.error?.code === 'unexpected-package'
      && typeof manager.removeBundle === 'function' && typeof manager.installBundle === 'function') {
      emit({ name: SELF_NAME, action: 'version-change', state: 'running', phase: 'retrying' })
      try { log?.({ jobId, name: SELF_NAME, action: 'self-update', state: 'running', note: 'expected-guard false positive; retrying remove+install without expected' }) } catch { /* best-effort */ }
      try {
        if (typeof manager.setBundleEnabled === 'function') {
          try { await manager.setBundleEnabled(SELF_NAME, false) } catch { /* remove may still work */ }
        }
        const removed = await manager.removeBundle(SELF_NAME)
        if (removed?.application !== 'failed' && removed?.application !== 'cancelled') {
          const installed = await manager.installBundle(`${SELF_NAME}@${version}`, { saveExact: true, enabled: true, requestId })
          if (installed?.application !== 'failed' && installed?.application !== 'cancelled') {
            result = { application: installed?.application || 'applied', error: null, recovered: 'expected-guard-bypass' }
          } else {
            result = installed || result
            // Never leave the wizard uninstalled: restore the previous version.
            try { await manager.installBundle(`${SELF_NAME}@${from}`, { saveExact: true, enabled: true, requestId }) } catch { /* best-effort */ }
          }
        }
      } catch { /* keep the original unexpected-package failure */ }
    }
  } catch (error) {
    const message = String(error?.message || error)
    writeMarker({ status: 'failed', ok: false, from, to: version, at: Date.now(), error: message })
    try { log?.({ jobId, name: SELF_NAME, action: 'self-update', ok: false, error: message }) } catch { /* best-effort */ }
    emit({ name: SELF_NAME, action: 'version-change', state: 'failed', error: message })
    return [push({ name: SELF_NAME, action: 'version-change', ok: false, error: message })]
  } finally {
    // Always hand the environment back, success or not: the paused owners are released from the
    // marker, so a failed self-update can never leave the mobile host (or anything else) dead.
    try {
      const back = await shield?.release()
      if (back?.failed?.length) {
        try { log?.({ jobId, name: '@environment', action: 'quarantine', ok: false, note: `could not re-enable after self-update: ${back.failed.join(', ')}` }) } catch { /* best-effort */ }
      }
    } catch { /* the marker keeps the restore for next start */ }
  }
  const ok = result.application !== 'failed' && result.application !== 'cancelled'
  // A successful install is not the same as running the new code: the ESM loader keeps the module
  // instance that is already in memory, so the fiber that re-activates after the update is still
  // executing the OLD build. Saying "done" and showing the old version is exactly the kind of
  // half-truth that makes an update look broken — so report the restart requirement honestly.
  const loadedNow = LOADED_VERSION
  const onDisk = selfVersion()
  const codeChanged = Boolean(ok && onDisk && loadedNow && onDisk !== loadedNow)
  const restartRequired = result.application === 'restart-required' || codeChanged
  const error = ok ? null : (result.error || { code: 'operation-error', diagnostic: `update ${result.application || 'unknown'}` })
  const restored = Boolean(result?.restored)
  writeMarker({ status: ok ? 'done' : 'failed', ok, from, to: version, at: Date.now(), error: error || null, restartRequired, installedVersion: onDisk || null, runningVersion: loadedNow || null, restored, ...(result?.recovered ? { recovered: result.recovered } : {}) })
  try { log?.({ jobId, name: SELF_NAME, action: 'self-update', application: result.application ?? null, ok, error, note: restored ? 'install failed; previous version restored' : (codeChanged ? `installed ${onDisk}; running code is still ${loadedNow} until DSH restarts` : (result?.recovered || undefined)) }) } catch { /* best-effort */ }
  emit({ name: SELF_NAME, action: 'version-change', state: ok ? 'done' : 'failed', application: result.application, error })
  push({ name: SELF_NAME, action: 'version-change', application: result.application, ok, error, restored, restartRequired, installedVersion: onDisk || null, runningVersion: loadedNow || null, ...(result?.recovered ? { recovered: result.recovered } : {}) })
  return results
}

// Pure wizard dispatch: route + URLSearchParams -> {status, body}. Shared by the
// Node handler adapter (wizardHandler) and the Fetch resource adapter (wizardResource).
// All endpoints are GET-able with query params because the desktop dsh-app:// protocol
// bridge only answers GET/HEAD resource routes (readResource); POST is rejected 405 there.
export async function dispatchWizard({ ctx, engine, diag, oplog }, route, q) {
  if (route === 'state') {
    const ob = readOnboarding(ctx)
    return { status: 200, body: {
      ok: true, platform: detectPlatform(), dshVersion: dshVersion(ctx), version: selfVersion(),
      // The build that is actually executing right now. Equals `version` unless a self-update
      // installed new files while the old module instance is still in memory.
      runningVersion: LOADED_VERSION,
      onboarded: Boolean(ob.onboarded), running: engine.isRunning(),
      wizard: diag ? { ...diag } : undefined,
      jobs: engine.list().map((j) => ({ id: j.id, kind: j.kind, status: j.status, percent: j.percent })),
      // Self-update marker survives the fiber swap: the client polls this (not the dead
      // job id) to learn whether its self-update finished, even after a full restart.
      selfUpdate: readSelfUpdateMarker(ctx),
      // Live truth, recomputed per request (never a cached flag): non-null only while the
      // installed files are newer than the code this process is running. Read-only here — the
      // marker itself is reconciled once at activation (see reconcileSelfUpdateMarker).
      pendingRestart: selfUpdatePending(ctx),
      // Leftover quarantine from an install that never finished (host killed / crash). The
      // client shows "these were paused, put them back" instead of leaving them silently off.
      quarantine: readQuarantineMarker(quarantineMarkerFile(ctx)),
    } }
  }
  // Read-only: is a newer manager version published? (native listVersions, registry fallback)
  if (route === 'self-check') {
    return { status: 200, body: await selfCheck(ctx) }
  }
  // Update the manager's OWN bundle. Runs as a progress job; completion is detected via
  // the persisted selfUpdate marker in `state` because this fiber is disposed mid-update.
  if (route === 'self-update') {
    const version = q.get('version')
    if (!version) return { status: 400, body: { ok: false, error: 'version is required' } }
    try {
      return {
        status: 200,
        body: {
          ok: true,
          job: engine.startSelfUpdate({
            version,
            cleanStale: q.get('cleanStale') === '1',
            stopProcesses: q.get('stopProcesses') === '1',
            quarantine: q.get('quarantine') !== '0',
          }),
        },
      }
    } catch (error) {
      return { status: 400, body: { ok: false, error: String(error?.message || error) } }
    }
  }
  // Complete operation log (full diagnostics, persisted across restarts). The wizard's
  // "查看操作日志" button reads this so the user can copy COMPLETE error information.
  if (route === 'log') {
    const entries = oplog ? oplog.list({ jobId: q.get('jobId') || undefined, name: q.get('name') || undefined, limit: Number(q.get('limit')) || 200 }) : []
    return { status: 200, body: { ok: true, entries, file: oplog?.file || null } }
  }
  if (route === 'scan') {
    return { status: 200, body: { ok: true, job: engine.startScan({ manifestPath: q.get('manifestPath') || undefined, platform: q.get('platform') || undefined }) } }
  }
  if (route === 'health') {
    return { status: 200, body: await inspectHealth(ctx) }
  }
  // 已安装 app 注册表（只读）：市场/管理页据此知道装了哪些 app、每个 app 声明清理哪些数据目录。
  // 读的是运行期 profile 里的随包清单，不查工作区源码树。
  if (route === 'apps') {
    try {
      const { apps, issues } = await listApps(ctx)
      const includeManifest = q.get('manifest') === '1'
      return {
        status: 200,
        body: { ok: true, schemaVersion: 1, apps: includeManifest ? apps : apps.map(({ manifest: _manifest, ...rest }) => rest), issues },
      }
    } catch (error) {
      return { status: 200, body: { ok: false, error: String(error?.message || error) } }
    }
  }
  // Enable already-installed bundles that are not running. User-initiated from the wizard:
  // either an explicit list of names, or all=1 to enable every disabled (enable-able) bundle
  // reported by the health check. Runs as a progress job like apply.
  if (route === 'enable') {
    let names = q.getAll('names').filter((n) => typeof n === 'string' && n.length > 0)
    if (q.get('all') === '1') {
      const health = await inspectHealth(ctx)
      if (!health.ok) return { status: 200, body: { ok: false, error: health.error || 'health unavailable' } }
      names = health.disabled
    }
    names = [...new Set(names)]
    if (names.length === 0) return { status: 400, body: { ok: false, error: 'no bundles to enable' } }
    try {
      return { status: 200, body: { ok: true, job: engine.startEnable({ names }) } }
    } catch (error) {
      return { status: 400, body: { ok: false, error: String(error?.message || error) } }
    }
  }
  // Bring up enabled-but-not-running dependencies (the "拉起运行" action). User-initiated:
  // an explicit list of names, or all=1 to activate every "pending" dependency reported by the
  // health check. Restarts each plugin entry via the loader; reports restart-required honestly.
  if (route === 'activate') {
    let names = q.getAll('names').filter((n) => typeof n === 'string' && n.length > 0)
    if (q.get('all') === '1') {
      const health = await inspectHealth(ctx)
      if (!health.ok) return { status: 200, body: { ok: false, error: health.error || 'health unavailable' } }
      names = health.pending
    }
    names = [...new Set(names)]
    if (names.length === 0) return { status: 400, body: { ok: false, error: 'no plugins to activate' } }
    try {
      return { status: 200, body: { ok: true, job: engine.startActivate({ names }) } }
    } catch (error) {
      return { status: 400, body: { ok: false, error: String(error?.message || error) } }
    }
  }
  // One-click dependency repair = 全部同步版本 + 全部启用: install every missing manifest
  // dependency, repair wrong versions, enable every installed-but-disabled manifest dep, and
  // bring up enabled-but-not-live entries. Conflicting plugins (superseded standalone skill
  // bundles, the built-in account plugin blocking ddr0-account) are only disabled when the
  // user explicitly confirmed them in the conflict prompt (confirmDisable). A single progress
  // job; allowVersionChange=0 holds version repairs back but still installs/enables.
  if (route === 'conflicts') {
    return { status: 200, body: { ok: true, conflicts: await detectConflicts(ctx) } }
  }
  // Pre-flight for the one-click repair: conflicting plugins AND the non-plugin blockers
  // (locked helper processes, pnpm's failed-install leftovers). Read-only.
  if (route === 'preflight') {
    return { status: 200, body: { ok: true, conflicts: await detectConflicts(ctx), ...(await inspectEnvironment(ctx)) } }
  }
  if (route === 'repair') {
    try {
      return {
        status: 200,
        body: {
          ok: true,
          job: engine.startRepair({
            allowVersionChange: q.get('allowVersionChange') !== '0',
            confirmDisable: q.getAll('confirmDisable'),
            // Consent flags only: the host recomputes which dirs/processes to touch, so a
            // crafted request cannot point the cleanup at an arbitrary path.
            cleanStale: q.get('cleanStale') === '1',
            stopProcesses: q.get('stopProcesses') === '1',
            // Quarantine is ON by default: it only touches anything when a helper process is
            // actually holding files under node_modules (or pnpm reports a lock). `quarantine=0`
            // exists for diagnosis, not as the normal path.
            quarantine: q.get('quarantine') !== '0',
          }),
        },
      }
    } catch (error) {
      return { status: 400, body: { ok: false, error: String(error?.message || error) } }
    }
  }
  if (route.startsWith('jobs/')) {
    const job = engine.get(route.slice('jobs/'.length))
    return job ? { status: 200, body: { ok: true, job } } : { status: 404, body: { ok: false, error: 'job not found' } }
  }
  if (route === 'apply') {
    const job = engine.startApply({ scanId: q.get('scanId') || undefined, allowVersionChange: q.get('allowVersionChange') !== '0', exclude: q.getAll('exclude') })
    writeOnboarding(ctx, { onboarded: true, at: Date.now() })
    return { status: 200, body: { ok: true, job } }
  }
  if (route === 'cancel') {
    return { status: 200, body: { ok: true, result: await engine.cancel(q.get('jobId') || undefined) } }
  }
  // Manual-intervention escape hatch: a remove/replace was refused because the bundle is
  // running (bundle-in-use / stop-profile). The user can disable it here, then rescan and
  // apply again. User-initiated from the wizard only; the agent tool path is unchanged.
  if (route === 'stop-bundle') {
    const name = q.get('name')
    if (!name) return { status: 400, body: { ok: false, error: 'name is required' } }
    try {
      const manager = getManager(ctx)
      if (!manager) return { status: 200, body: { ok: false, name, error: 'pluginManager unavailable' } }
      const result = await manager.setBundleEnabled(name, false)
      const ok = result?.application !== 'failed'
      return { status: 200, body: { ok, name, application: result?.application || null, error: result?.error || null } }
    } catch (error) {
      return { status: 200, body: { ok: false, name, error: String(error?.message || error) } }
    }
  }
  if (route === 'dismiss') {
    writeOnboarding(ctx, { onboarded: true, dismissed: true, at: Date.now() })
    return { status: 200, body: { ok: true } }
  }
  return { status: 404, body: { ok: false, error: 'unknown route' } }
}

// Node-style adapter (kept for handler-route hosts and unit tests). Accepts GET query
// and POST JSON body (overlayed into the same query params).
export function wizardHandler({ ctx, engine, diag, oplog }) {
  const send = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(obj))
  }
  const readBody = (req) => new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 1e6) { reject(new Error('request body too large')); req.destroy() }
    })
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}) } catch (error) { reject(error) } })
    req.on('error', reject)
  })
  return async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      const route = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : ''
      const q = url.searchParams
      if (req.method === 'POST') {
        const body = await readBody(req)
        for (const [k, v] of Object.entries(body || {})) {
          if (Array.isArray(v)) v.forEach((x) => q.append(k, String(x)))
          else if (typeof v === 'boolean') q.set(k, v ? '1' : '0')
          else if (v !== undefined && v !== null) q.set(k, String(v))
        }
      }
      const { status, body } = await dispatchWizard({ ctx, engine, diag, oplog }, route, q)
      return send(res, status, body)
    } catch (error) {
      return send(res, 400, { ok: false, error: String(error?.message || error) })
    }
  }
}

// Fetch resource adapter: answers GET/HEAD over HTTP (serveResource) AND in-process
// dsh-app:// reads (readResource). This is the route shape the desktop GUI bridge serves.
export function wizardResource({ ctx, engine, diag, oplog }) {
  return async (request) => {
    try {
      const url = new URL(request.url)
      const route = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : ''
      const { status, body } = await dispatchWizard({ ctx, engine, diag, oplog }, route, url.searchParams)
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
    } catch (error) {
      return new Response(JSON.stringify({ ok: false, error: String(error?.message || error) }), { status: 400, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
    }
  }
}

// A self-update that landed on disk but not in the running module is a HARD barrier for every
// bundle mutation. DSH's recompose stops the rows first and then refuses to publish a
// generation it cannot apply live — `restartReason: 'package-moved'` is exactly this state —
// and its `finally` re-creates and resumes the rows it just stopped. So any install/upgrade/
// disable issued in that window is rolled back AFTER the profile has been touched, and the
// wizard reports a wall of `cold-stop-refused` items while the client sits half-composed
// (2026-11-30 macOS: repair refused both suites and the session list went empty). Refuse once,
// before anything is mutated, with the only instruction that unblocks it.
export function restartBarrierResult(pending) {
  const from = pending?.from ? `v${pending.from}` : 'the previous build'
  const to = pending?.to ? `v${pending.to}` : 'a newer build'
  return {
    name: '@environment',
    action: 'preflight',
    application: 'restart-required',
    ok: false,
    error: {
      code: 'restart-required',
      from: pending?.from ?? null,
      to: pending?.to ?? null,
      diagnostic: `capyclaw ${to} is already installed on disk but this process is still running ${from}, so DSH refuses to publish any bundle recomposition right now (installs, upgrades and live disables are all rolled back). Nothing was changed here. Fully quit DSH — a window reload is not enough — then reopen it and run this again.`,
    },
  }
}

function restartBarrier(ctx) {
  try { return selfUpdatePending(ctx) } catch { return null }
}

// Classify a result into the manual step that unblocks it, so the wizard can present an
// actionable control (with a clear reason) instead of a raw error blob. `kind` drives the
// client UI: 'stop-bundle' offers a disable button; 'restart' is an instruction; 'registry'
// and 'retry' offer a rescan/retry. Returns null for results that need no manual step.
export function manualActionFor(result) {
  if (!result) return null
  const code = result.error && typeof result.error === 'object' ? result.error.code : undefined
  // Another live session/profile in the shared loader still uses this bundle, so DSH refuses
  // to remove/replace it. The user can disable it in this profile and/or close the other
  // sessions that hold it, then retry. This is an actionable conflict, not a dead end.
  if (code === 'bundle-in-use') return { kind: 'stop-bundle', name: result.name }
  // This host has no HMR: stopping a running profile bundle needs a full DSH restart.
  if (code === 'stop-profile') return { kind: 'restart', name: result.name }
  // The host refused to unload a running bundle live, so the remove/replace never started and
  // nothing was changed. Retrying cannot help; only a cold start unloads it.
  if (code === 'cold-stop-refused') return { kind: 'restart', name: result.name }
  if (result.application === 'restart-required') return { kind: 'restart', name: result.name }
  // System-managed / non-removable bundles cannot be changed here at all; say so plainly.
  if (code === 'management-required' || code === 'not-removable') return { kind: 'blocked', name: result.name }
  // Pre-flight cleanup could not finish (a leftover dir is still locked, or the process could
  // not be stopped). Actionable: close the plugin using it / restart DSH, then retry.
  if (code === 'cleanup-failed') return { kind: 'cleanup', name: result.name }
  // A file lock is not a network hiccup and not a dead end: a helper process is holding a file
  // under node_modules, so pnpm cannot replace it. Retrying blindly reproduces the same EPERM.
  // Name it as its own kind so the wizard can offer the one action that actually works
  // (quarantine + retry) instead of telling the user to "try again" forever.
  if (isLockFailure(result)) {
    const locked = lockedPathOf(result)
    return { kind: 'lock', name: result.name, ...(locked ? { lockedPath: packageNameFromPath(locked) || locked } : {}) }
  }
  if (result.ok === false) {
    const diag = String((result.error && typeof result.error === 'object' ? result.error.diagnostic : result.error) || '')
    // Duplicate service/row registration: another live plugin already provides the same
    // service (e.g. a standalone skill bundle superseded by its suite, or the built-in
    // account plugin vs ddr0-account). Actionable: disable the conflicting plugin or fully
    // restart DSH so takeover patches apply, then retry. The operation log has the full cause.
    if (/has been registered|already registered/i.test(diag)) {
      const m = diag.match(/service\s+["']?([\w.-]+)/i)
      return { kind: 'conflict', name: result.name, service: m ? m[1] : null }
    }
    // Registry / network / fetch failures: a rescan (often after the mirror catches up or a
    // fallback registry answers) is the right move. Cover pnpm's unbracketed ERR_PNPM_* codes
    // and common network errors, not just the handful of npm codes.
    if (/NO_MATCHING_VERSION|ETARGET|E404|ERR_PNPM_FETCH|ERR_PNPM_NO_MATCHING|ERR_PNPM_REGISTRY|npmmirror|registry|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|socket hang up|404|not found|No matching version/i.test(diag)) return { kind: 'registry', name: result.name }
    return { kind: 'retry', name: result.name }
  }
  return null
}

// Core service/suite bundles mount global webserver prefix routes and register public
// services. Re-applying their OLD code live is fatal: the previous fiber's async close may
// not have released the prefix yet, so the re-applied instance's listen rejects with
// "duplicate prefix route", and pre-guard suite code lets that rejection escape as a cordis
// fatal load failure that kills the whole host (2026-11-25 desktop crash during a sync flip).
// The manager's updateBundle rolls back by re-installing AND re-enabling the old version, so
// a failed live upgrade re-applies old code too. Cold semantics for these names: disable the
// live bundle BEFORE the mutation (the manager then observes enabled=false and never enables
// or rolls back into old code live), and re-enable only AFTER the mutation succeeded, when
// only guarded new code is on disk. If that live re-enable cannot mount because the disposed
// old fiber still holds the prefix, report restart-required (a cold boot mounts cleanly)
// instead of retrying live. The wizard itself (capyclaw) is excluded: self-update
// swaps its fiber through its own marker mechanism.
function isColdMutation(name) {
  // The app-carrying suite is @capyclaw/framework since 2026-12-09 (the old @capyclaw/capyclaw-suite
  // was retired and its workbenches moved inside the framework). It mounts the same global
  // webserver prefixes, so it must be cold-stopped before a mutation exactly like the old suite:
  // `/-suite$/` no longer matches it, and missing it re-applies old code live (the 2026-11-25 crash).
  return typeof name === 'string' && (CAPABILITY_PROVIDERS.has(name) || name === '@capyclaw/framework' || name === '@capyclaw/capyclaw-workbench' || /-suite$/.test(name))
}

export async function executeEnvironmentPlan(ctx, plan, { onProgress = () => {}, requestId, autoStop = false, log = null, jobId = null, quarantine = true } = {}) {
  const results = []
  const manager = getManager(ctx)
  const emit = (ev) => { try { onProgress(ev) } catch { /* progress is best-effort */ } }
  const pushResult = (entry) => {
    const manual = manualActionFor(entry)
    const full = manual ? { ...entry, manual } : entry
    results.push(full)
    try { log?.({ jobId, name: entry.name, action: entry.action, application: entry.application ?? null, ok: entry.ok, error: entry.error ?? null, recovered: entry.recovered ?? null, note: entry.note ?? null }) } catch { /* logging is best-effort */ }
  }
  // Same barrier as executeRepair (see restartBarrierResult): while our own files on disk are
  // newer than the running module every recomposition is unpublishable, so the plan runs as one
  // honest restart step instead of a sequence of mutations the host rolls back after touching
  // the profile.
  const restartPending = restartBarrier(ctx)
  if (restartPending) {
    pushResult(restartBarrierResult(restartPending))
    return results
  }
  // If the plugin manager is unavailable (fault / not yet started), report a clean,
  // actionable failure for the whole plan instead of throwing — the plugin stays alive.
  if (!manager) {
    pushResult({ name: '*', action: 'install', ok: false, error: { code: 'manager-unavailable', diagnostic: 'pluginManager is unavailable; cannot install or enable bundles right now' } })
    return results
  }
  const versionOf = (item) => (item.spec && item.spec.startsWith(`${item.name}@`) ? item.spec.slice(item.name.length + 1) : undefined)
  // Pre-read liveness once so the install loop can skip dependencies that are already installed
  // at the exact pin AND actually running. Re-installing a live plugin collides with its running
  // instance ("service has been registered"); skipping it is the correct idempotent behavior.
  let planLiveness
  try { planLiveness = await readLiveness(ctx) } catch { planLiveness = { map: new Map(), verified: false } }
  // Machine-local development dependencies (link:/file:/path). planEnvironment already refuses to
  // version-change or remove them, but a scan can be replayed after the profile changed (see
  // lib/jobs.mjs startApply: it runs the plan captured at scan time), so the executor re-checks.
  // Overwriting a dev checkout with a registry version is never a recoverable accident.
  let planLocal = {}
  try { ({ local: planLocal } = await readInstalled(ctx)) } catch { planLocal = {} }
  // Deliberately do NOT pass `expected` to installBundle. The manager's expected-guard
  // (plugin-manager lib/index.js ~871) rejects the whole install when ANY other direct
  // dependency is "touched" by pnpm. Development profiles are full of file:/link: deps
  // that pnpm re-processes on every `add`, so the guard false-positives with
  // `unexpected-package` even though the target package installed correctly (proven by
  // the manager's own pnpm.log). installBundle's after-read still enforces "exactly one
  // new dependency, and it is a compatible bundle"; combined with the planner's exact
  // `name@version` registry pins + saveExact, that is the meaningful verification.
  const installOptions = () => ({ saveExact: true, requestId })
  // Permanent refusals are never retried. Removals are destructive and are never auto-retried.
  const PERMANENT = new Set(['not-bundle', 'incompatible-version', 'already-installed', 'management-required', 'not-removable', 'stop-profile', 'bundle-in-use', 'cold-stop-refused'])
  const isFailed = (r) => r && r.application === 'failed'
  const retryable = (r) => isFailed(r) && !PERMANENT.has(r?.error?.code)
  // The install quarantine (see lib/quarantine.mjs). A clean environment leaves it inert: it only
  // acts when something is actually running out of <profile>/node_modules or when pnpm reports a
  // file lock. This is the difference between "retry and fail again" and "remove the blocker, then
  // install" — pnpm cannot replace a package whose executable is open, no matter how often we ask.
  const shield = quarantine ? createProfileShield(ctx, { log, jobId, onEvent: emit }) : null
  // A single automatic retry used to be all that was on offer, and it could never help a lock: the
  // holder is still there, so pnpm fails identically. Locks get the shield plus an escalating wait
  // ladder (Windows needs a beat to drop the handles after the holder dies); plain transient
  // failures keep exactly one retry, as before.
  const LOCK_RETRY_WAITS = [250, 700, 1500]
  const withRetry = async (fn, item) => {
    let result = await fn()
    for (let attempt = 0; attempt < LOCK_RETRY_WAITS.length; attempt += 1) {
      const locked = result && result.application === 'failed' && isLockFailure(result)
      const transient = retryable(result)
      if (!locked && !transient) break
      if (!locked && attempt >= 1) break
      emit({ name: item.name, action: item.action, state: 'running', phase: locked ? 'unlocking' : 'retrying' })
      if (locked && shield) {
        // Kill whatever holds node_modules (again, if an owner respawned it), then let Windows
        // release the handles before pnpm touches the tree.
        await shield.intervene()
        try { log?.({ jobId, name: item.name, action: 'unlock-retry', ok: true, note: `file lock released (${lockedPathOf(result) || 'node_modules'}); retry ${attempt + 1}/${LOCK_RETRY_WAITS.length}` }) } catch { /* best-effort */ }
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_WAITS[attempt]))
      result = await fn()
    }
    return result
  }
  // Verify-after-failure recovery. On a live desktop (HMR) two failure modes are common and
  // both are really "the goal is already met", not true failures:
  //   * already-installed — a previous half-finished run left the dependency declared (or the
  //     suite already materialized it) so installBundle refuses, yet the exact pin is present;
  //   * operation-error "service X has been registered" — the suite already brought the member
  //     plugin up, so installBundle's enable step collides with the live instance even though
  //     pnpm installed the package correctly.
  // We re-read the real state and, when the package is installed at the exact desired version
  // (or the service is already live), report success instead of a spurious failure. A genuinely
  // wrong/broken install is repaired once via remove+install; if that is refused (running), we
  // fall back to the honest manual step. Recovery never throws and never masks a real failure.
  const diskVersion = async (name) => {
    try { const { installed } = await readInstalled(ctx); const spec = installed[name]; return typeof spec === 'string' && spec.startsWith(`${name}@`) ? spec.slice(name.length + 1) : null } catch { return null }
  }
  // Production repair (autoStop) is a user-consented full reconciliation: when a remove/replace
  // is refused because the old bundle is still running (bundle-in-use / stop-profile), disable
  // that specific bundle and retry once, instead of stopping at a manual step. Only the bundle
  // being removed/replaced is touched — never an unrelated plugin. The agent apply path keeps
  // autoStop=false and surfaces the honest manual stop-bundle step.
  const unwrapUpdate = (update) => {
    const r = update?.result || update || {}
    return update?.restore ? { ...r, restored: true } : r
  }
  const inUse = (r) => r?.application === 'failed' && (r?.error?.code === 'bundle-in-use' || r?.error?.code === 'stop-profile')
  // Is the bundle really down? A `setBundleEnabled(name, false)` that reports `restart-required`
  // did NOT unload anything: DSH's recompose stops the rows first, then refuses to publish a
  // generation it cannot apply live (restartReason 'package-moved' / 'module-comparison') and its
  // `finally` re-creates and resumes exactly the rows it stopped (app-boot recompose). The bundle
  // is therefore still running, and the next remove/replace is refused as `bundle-in-use` — the
  // failure users see. Probe liveness so a cold mutation is only attempted on a bundle we can
  // prove is down, and say "restart" instead of walking into an impossible remove.
  const coldProbe = async (name) => {
    try {
      const liveness = await readLiveness(ctx)
      const info = liveness.map.get(name)
      if (!liveness.verified) return { known: false, cold: false }
      return { known: true, cold: !info || info.live !== true, phase: info?.phase ?? null }
    } catch { return { known: false, cold: false } }
  }
  // Nothing was replaced: the bundle could not be unloaded live, so the whole mutation is
  // deferred to the next cold start. Actionable (restart), not a dead end.
  const coldRefused = (name) => ({
    application: 'failed', restartRequired: true, coldRefused: true,
    error: {
      code: 'cold-stop-refused',
      diagnostic: `${name} is still running: the host refused to publish the recomposition without a restart, so it put the plugin back and any remove/replace is refused as bundle-in-use. Nothing was changed. Restart DSH, then sync again.`,
    },
  })
  const removeBundle = async (name) => {
    let removed = await manager.removeBundle(name)
    const blocked = removed?.application === 'failed' && (removed?.error?.code === 'bundle-in-use' || removed?.error?.code === 'stop-profile')
    if (blocked && autoStop) {
      try {
        emit({ name, action: 'remove', state: 'running', phase: 'stopping' })
        const stop = await manager.setBundleEnabled(name, false)
        try { log?.({ jobId, name, action: 'auto-stop', application: stop?.application ?? null, ok: stop?.application !== 'failed', error: stop?.error ?? null, note: 'disabled running bundle to unblock remove/replace' }) } catch { /* best-effort */ }
        // A disable the host could not apply live leaves the bundle running; retrying the remove
        // would just reproduce bundle-in-use. Nothing was removed, so hand over the restart.
        const probe = await coldProbe(name)
        if (probe.known && !probe.cold) return { ...coldRefused(name), action: 'remove' }
        removed = await manager.removeBundle(name)
      } catch { /* keep the refusal; recovery/manual step handles it */ }
    }
    return removed
  }
  // Cold-mutation wrapper (see isColdMutation note above). Tracks two outcomes the enable
  // phase must not undo with a live enable: coldFailed (mutation failed — enabling the old
  // code live is exactly the fatal leg) and coldRestart (new code is on disk and selected,
  // but the live mount bailed on the held prefix; a host restart brings it up).
  const coldFailed = new Set()
  const coldRestart = new Set()
  // The cold stop was accepted on paper but the bundle stayed live: the mutation never ran, so
  // the enable phase must not chase it either — only a restart can reconcile that state.
  const coldStuck = new Set()
  const coldWrap = async (item, fn) => {
    if (!isColdMutation(item.name)) return fn()
    let wasEnabled = false
    try {
      const rows = await manager.listBundles()
      wasEnabled = Boolean((Array.isArray(rows) ? rows : []).find((r) => r?.name === item.name)?.enabled)
    } catch { wasEnabled = false }
    // A previous failed attempt can leave the bundle deselected yet still live (the host restored
    // the rows it had stopped). The selection alone would then skip the stop and walk straight
    // into the same bundle-in-use, so the runtime state decides, not just the flag.
    const before = await coldProbe(item.name)
    const stillRunning = before.known && !before.cold
    if (wasEnabled || stillRunning) {
      emit({ name: item.name, action: item.action, state: 'running', phase: 'cold-stopping' })
      try {
        const stop = wasEnabled ? await manager.setBundleEnabled(item.name, false) : null
        try { log?.({ jobId, name: item.name, action: 'cold-stop', application: stop?.application ?? 'already-disabled', ok: stop ? stop.application !== 'failed' : true, error: stop?.error ?? null, note: 'cold semantics: disabled live core bundle before mutation so old code is never re-applied live' }) } catch { /* best-effort */ }
        const after = await coldProbe(item.name)
        if (after.known && !after.cold) {
          // The host refused to publish the recomposition and re-created the rows it had stopped,
          // so the bundle is still running. Put the selection back when we changed it — a restart
          // must restore the bundle rather than leave it silently off — and defer the mutation.
          if (wasEnabled) { try { await manager.setBundleEnabled(item.name, true) } catch { /* selection restore is best-effort */ } }
          try { log?.({ jobId, name: item.name, action: 'cold-blocked', application: 'restart-required', ok: true, error: null, note: 'host refused the live recomposition; the bundle is still running, so the mutation needs a cold restart' }) } catch { /* best-effort */ }
          return coldRefused(item.name)
        }
      } catch { /* keep going; an in-use refusal surfaces as the honest manual step */ }
    }
    const result = await fn()
    if (!wasEnabled || result?.application === 'failed' || result?.application === 'cancelled') return result
    try {
      const rows = await manager.listBundles()
      const row = (Array.isArray(rows) ? rows : []).find((r) => r?.name === item.name)
      if (row && !row.enabled) {
        const re = await manager.setBundleEnabled(item.name, true)
        try { log?.({ jobId, name: item.name, action: 'cold-restart', application: re?.application ?? null, ok: re?.application !== 'failed', error: re?.error ?? null, note: 're-enabled core bundle after cold mutation' }) } catch { /* best-effort */ }
        if (re?.application === 'failed') {
          const diag = String((re.error && typeof re.error === 'object' ? re.error.diagnostic : re.error) || '')
          if (/failed to import|ENOENT|Cannot find module|ERR_MODULE_NOT_FOUND/i.test(diag)) {
            // Stale boot-time entry URL vs new on-disk layout: refresh via same-spec reinstall.
            if (await recomposeStaleEntries(item)) return { application: 'applied', error: null, recovered: 'cold-recompose' }
            return { application: 'restart-required', error: null, recovered: 'cold-restart', coldRestart: true }
          }
          if (/has been registered|already registered|registered at\s*</i.test(diag) || isTransientActivation(diag)) {
            return { application: 'restart-required', error: null, recovered: 'cold-restart', coldRestart: true }
          }
        }
      }
    } catch { /* the enable phase reconciles leftover disabled state */ }
    return result
  }
  // The core loader caches entry module URLs from the boot composition. After a layout flip
  // (registry inline suite -> composed nested suite) the first live re-enable re-imports the
  // stale URL and fails ENOENT even though the on-disk package is fine. A same-spec
  // remove+install forces the loader to recompose the bundle patch from the CURRENT manifest,
  // refreshing entry URLs; the bundle is already cold-stopped, so this never re-applies old
  // code live. One attempt only; a still-broken import hands over to a cold host restart.
  const recomposeStaleEntries = async (item) => {
    try {
      const { installed, local } = await readInstalled(ctx)
      // link:/file: deps land in `local` (installed[name] is null for them); the recompose MUST
      // reinstall the exact same spec so a local link is never replaced by a registry version.
      const spec = installed?.[item.name] || local?.[item.name]
      if (typeof spec !== 'string' || !spec) return false
      emit({ name: item.name, action: item.action, state: 'running', phase: 'cold-recompose' })
      const removed = await manager.removeBundle(item.name)
      if (removed?.application === 'failed' || removed?.application === 'cancelled') return false
      const again = await manager.installBundle(spec, installOptions())
      if (again?.application === 'failed' || again?.application === 'cancelled') return false
      const rows = await manager.listBundles()
      const row = (Array.isArray(rows) ? rows : []).find((r) => r?.name === item.name)
      if (row && !row.enabled) {
        const re = await manager.setBundleEnabled(item.name, true)
        if (re?.application === 'failed' || re?.application === 'cancelled') return false
      }
      try { log?.({ jobId, name: item.name, action: 'cold-recompose', application: 'applied', ok: true, error: null, note: 'same-spec reinstall refreshed stale loader entry URLs after layout flip' }) } catch { /* best-effort */ }
      return true
    } catch { return false }
  }
  const tryRecover = async (item, result) => {
    if (item.action !== 'install' && item.action !== 'version-change') return null
    const code = result?.error?.code
    const diag = String((result?.error && typeof result.error === 'object' ? result.error.diagnostic : result?.error) || '')
    const duplicate = /has been registered|already registered|registered at\s*</i.test(diag)
    const already = code === 'already-installed'
    if (!already && !duplicate && result?.stage !== 'enable') return null
    const want = versionOf(item)
    let row = null
    try { const rows = await manager.listBundles(); row = (Array.isArray(rows) ? rows : []).find((r) => r?.name === item.name) || null } catch { /* keep original failure */ }
    const installedVer = (await diskVersion(item.name)) || (typeof row?.version === 'string' ? row.version : null)
    if (installedVer && want && installedVer === want) {
      return { application: 'applied', error: null, recovered: duplicate ? 'already-running' : 'already-installed' }
    }
    if (duplicate) {
      try { const lv = await readLiveness(ctx); if (lv.map.get(item.name)?.live) return { application: 'applied', error: null, recovered: 'already-running' } } catch { /* keep original failure */ }
    }
    if (already && installedVer && want && installedVer !== want) {
      try {
        const removed = await removeBundle(item.name)
        if (removed?.application === 'failed') {
          // The reinstall is blocked because the old bundle is still running. Surface that
          // actionable reason (stop-bundle) instead of the generic already-installed code,
          // while keeping the result a failure.
          if (removed.error && (removed.error.code === 'bundle-in-use' || removed.error.code === 'stop-profile')) result.error = removed.error
          return null
        }
        const re = await manager.installBundle(item.spec, installOptions())
        if (re?.application !== 'failed' && re?.application !== 'cancelled') return { ...re, recovered: 'reinstalled' }
      } catch { /* keep original failure */ }
    }
    return null
  }
  try {
    // Reclaim garbage first (never after arm(): a displaced directory uses the same _tmp_ shape).
    await reclaimStaleDirs(profileDirectory(ctx), { log, jobId })
    // Take the locks before the first pnpm run: pnpm replaces the whole tree, so anything running
    // out of node_modules has to be out of the way up front (finding out from ERR_PNPM_EPERM after
    // a two-minute install is exactly what used to make repair look broken).
    try { await shield?.arm() } catch { /* the retry ladder still intervenes on a real lock */ }
    for (const item of plan.actions) {
    if (item.action === 'keep') continue
    // Machine-local dev links are never version-replaced, whatever the plan says. The planner
    // already guarantees this (environment.mjs: any dependency present in `local` is `keep`);
    // enforcing it here means a stale or foreign plan cannot overwrite a checkout with a
    // registry version either. Removal stays allowed: unlinking a local plugin from the
    // profile is a legitimate, non-destructive cleanup.
    if (item.action === 'version-change'
      && Object.prototype.hasOwnProperty.call(planLocal, item.name)) {
      pushResult({ name: item.name, action: 'keep', application: 'applied', ok: true, error: null, recovered: 'machine-local', note: 'machine-local link is never version-replaced' })
      emit({ name: item.name, action: 'keep', state: 'done', application: 'applied' })
      continue
    }
    // Idempotence: a dependency already installed at the exact pin AND actually running needs no
    // (re)install — attempting it would collide with the live instance. Report it as already met.
    if ((item.action === 'install' || item.action === 'version-change') && planLiveness.verified) {
      const want = versionOf(item)
      const info = planLiveness.map.get(item.name)
      const have = await diskVersion(item.name)
      if (info?.live && want && have === want) {
        pushResult({ name: item.name, action: item.action, application: 'applied', ok: true, error: null, recovered: 'already-running' })
        emit({ name: item.name, action: item.action, state: 'done', application: 'applied' })
        continue
      }
    }
    const phase = item.action === 'remove' ? 'removing'
      : item.action === 'version-change' ? (item.direction === 'downgrade' ? 'replacing' : 'updating')
        : 'installing'
    // Adoption removal: this member only exists top-level because the profile predates its carrier.
    // If that carrier failed to install, uninstalling the member would take away the only copy the
    // profile has (no tool host, no tab host) — keep the old layout and report the refusal instead.
    if (item.action === 'remove' && item.supersededBy
      && results.some((r) => r.name === item.supersededBy && r.ok === false)) {
      pushResult({
        name: item.name, action: item.action, application: 'failed', ok: false,
        error: { code: 'carrier-failed', diagnostic: `${item.supersededBy} did not install, so ${item.name} was left in place; the profile keeps its current layout` },
      })
      emit({ name: item.name, action: item.action, state: 'failed' })
      continue
    }
    emit({ name: item.name, action: item.action, state: 'running', phase })
    try {
      let result
      if (item.action === 'remove') {
        result = await removeBundle(item.name)
      } else if (item.action === 'version-change' && item.direction === 'upgrade') {
        // Native update path: HMR-aware remove+install with automatic rollback. Cold-wrapped
        // so the manager observes enabled=false and its rollback can never re-apply old code.
        result = await coldWrap(item, () => withRetry(async () => unwrapUpdate(await manager.updateBundle(item.name, versionOf(item), { requestId })), item))
        // The native update removes the old bundle FIRST; when that bundle is still running
        // (another window/session, or this profile's live fiber) the remove is refused with
        // bundle-in-use and the whole update fails before anything is installed. With
        // user-consented autoStop, disable that one bundle, retry the update once, then restore
        // its prior enabled state. If it is STILL in use afterwards (another profile holds it),
        // keep the honest stop-bundle manual step — we cannot stop other sessions from here.
        if (autoStop && inUse(result)) {
          try {
            let wasEnabled = true
            try {
              const rows = await manager.listBundles()
              const row = (Array.isArray(rows) ? rows : []).find((r) => r?.name === item.name)
              wasEnabled = row ? Boolean(row.enabled) : true
            } catch { /* assume enabled */ }
            emit({ name: item.name, action: item.action, state: 'running', phase: 'stopping' })
            const stop = await manager.setBundleEnabled(item.name, false)
            try { log?.({ jobId, name: item.name, action: 'auto-stop', application: stop?.application ?? null, ok: stop?.application !== 'failed', error: stop?.error ?? null, note: 'disabled running bundle to unblock update' }) } catch { /* best-effort */ }
            if (stop?.application === 'failed') {
              // Could not disable (e.g. management-required): surface THAT actionable reason
              // instead of the generic in-use refusal, and do not pointlessly retry.
              result = { ...result, error: stop.error || result.error }
            } else if (await (async () => { const p = await coldProbe(item.name); return p.known && !p.cold })()) {
              // The disable was reported but the bundle is still live: retrying the update would
              // reproduce bundle-in-use. Restore the selection and defer to a cold restart.
              try { if (wasEnabled) await manager.setBundleEnabled(item.name, true) } catch { /* best-effort */ }
              try { log?.({ jobId, name: item.name, action: 'cold-blocked', application: 'restart-required', ok: true, error: null, note: 'auto-stop could not unload the running bundle; the update needs a cold restart' }) } catch { /* best-effort */ }
              result = coldRefused(item.name)
            } else {
              result = unwrapUpdate(await manager.updateBundle(item.name, versionOf(item), { requestId }))
              if (wasEnabled && result.application !== 'failed' && result.application !== 'cancelled') {
                // updateBundle installs with the enabled state it observed at check time (now
                // false), so re-enable the upgraded bundle to restore its prior running state.
                try {
                  const rows = await manager.listBundles()
                  const row = (Array.isArray(rows) ? rows : []).find((r) => r?.name === item.name)
                  if (row && !row.enabled) {
                    const re = await manager.setBundleEnabled(item.name, true)
                    try { log?.({ jobId, name: item.name, action: 'auto-restart', application: re?.application ?? null, ok: re?.application !== 'failed', error: re?.error ?? null, note: 're-enabled bundle after auto-stopped update' }) } catch { /* best-effort */ }
                  }
                } catch { /* the repair enable phase reconciles any leftover disabled state */ }
              }
            }
          } catch { /* keep the refusal; the manual step handles it */ }
        }
      } else if (item.action === 'version-change' && item.direction === 'downgrade') {
        result = await coldWrap(item, async () => {
          const removed = await removeBundle(item.name)
          return removed.application === 'failed'
            ? removed
            : withRetry(() => manager.installBundle(item.spec, installOptions()), item)
        })
      } else {
        result = await coldWrap(item, () => withRetry(() => manager.installBundle(item.spec, installOptions()), item))
      }
      let ok = result.application !== 'failed' && result.application !== 'cancelled'
      if (!ok) {
        const recovered = await tryRecover(item, result)
        if (recovered) { result = recovered; ok = true }
      }
      if (!ok && isColdMutation(item.name)) { if (result.coldRefused) coldStuck.add(item.name); else coldFailed.add(item.name) }
      if (result.coldRestart) coldRestart.add(item.name)
      pushResult({ name: item.name, action: item.action, application: result.application, ok, error: result.error || null, ...(result.recovered ? { recovered: result.recovered } : {}) })
      emit({ name: item.name, action: item.action, state: ok ? 'done' : 'failed', application: result.application, error: result.error || null })
    } catch (error) {
      pushResult({ name: item.name, action: item.action, ok: false, error: String(error?.message || error) })
      emit({ name: item.name, action: item.action, state: 'failed', error: String(error?.message || error) })
    }
    }
  } finally {
    // Hand node_modules back before the enable phase: every install is finished by now, so the
    // bundles we paused (and the helpers they run) can come straight back up. release() re-enables
    // them from the marker it wrote before disabling, so a crash mid-install is recoverable too.
    const shieldEnd = await shield?.release()
    if (shieldEnd?.failed?.length) {
      pushResult({ name: '@environment', action: 'quarantine', application: 'failed', ok: false, error: { code: 'quarantine-restore-failed', diagnostic: `install finished but these bundles could not be re-enabled: ${shieldEnd.failed.join(', ')}` } })
    }
  }
  let installedBundles
  try { installedBundles = await manager.listBundles() } catch (error) {
    pushResult({ name: '*', action: 'enable', ok: false, error: `Bundle inventory unavailable after install: ${String(error?.message || error)}` })
    return results
  }
  const enabledNames = new Set(installedBundles.filter((item) => item.enabled).map((item) => item.name))
  for (const bundle of plan.manifest.bundles) {
    if (enabledNames.has(bundle)) continue
    if (coldStuck.has(bundle)) {
      // Cold stop was refused live, so nothing was mutated and the bundle still runs. Enabling it
      // here would either collide with the live rows or overwrite them with a half-swapped mount;
      // a restart reconciles the selection with what is actually running.
      pushResult({ name: bundle, action: 'enable', application: 'restart-required', ok: false, error: { code: 'cold-stop-refused', diagnostic: 'The bundle could not be unloaded live, so nothing was replaced; restart DSH to reconcile it.' } })
      emit({ name: bundle, action: 'enable', state: 'failed', application: 'restart-required', error: { code: 'cold-stop-refused' } })
      continue
    }
    if (coldFailed.has(bundle)) {
      // Enabling the previous code live after a failed core mutation is exactly the fatal
      // leg (duplicate prefix rejection escaping as a host-killing load failure). Leave the
      // bundle disabled and hand the user a cold restart instead of retrying live.
      pushResult({ name: bundle, action: 'enable', application: 'restart-required', ok: false, error: { code: 'cold-mutation-failed', diagnostic: 'Core bundle mutation failed; enabling its previous code live could crash the host. Restart DSH to retry cold.' } })
      emit({ name: bundle, action: 'enable', state: 'failed', application: 'restart-required', error: { code: 'cold-mutation-failed' } })
      continue
    }
    if (coldRestart.has(bundle)) {
      // Selection is persisted; the live mount bailed on the prefix held by the disposed old
      // fiber. A cold boot mounts the new code cleanly — report the restart, not a failure.
      pushResult({ name: bundle, action: 'enable', application: 'restart-required', ok: true, error: null, recovered: 'cold-restart' })
      emit({ name: bundle, action: 'enable', state: 'done', application: 'restart-required' })
      continue
    }
    emit({ name: bundle, action: 'enable', state: 'running', phase: 'enabling' })
    try {
      const enableStartedAt = Date.now()
      const result = await manager.setBundleEnabled(bundle, true)
      let ok = result.application !== 'failed'
      let final = result
      if (!ok) { const recovered = await recoverEnable(ctx, bundle, result); if (recovered) { final = recovered; ok = true } }
      /* 降级挂载 → 需要重启（见 readDeferredMount 注释）：manager 说成功，但新代码可能没挂上。 */
      if (ok) final = withDeferredMount(final, readDeferredMount(profileDirectory(ctx), enableStartedAt))
      pushResult({ name: bundle, action: 'enable', application: final.application, ok, error: final.error || null, ...(final.recovered ? { recovered: final.recovered } : {}), ...(final.note ? { note: final.note } : {}) })
      emit({ name: bundle, action: 'enable', state: ok ? 'done' : 'failed', application: final.application, error: final.error || null })
    } catch (error) {
      pushResult({ name: bundle, action: 'enable', ok: false, error: String(error?.message || error) })
      emit({ name: bundle, action: 'enable', state: 'failed', error: String(error?.message || error) })
    }
  }
  return results
}

// A failed enable whose diagnostic is a Cordis duplicate-service registration usually means
// the plugin is ALREADY live (a suite composed it, or a previous enable succeeded). Verify
// liveness and report success instead of a spurious failure. Never throws.
async function recoverEnable(ctx, name, result) {
  const diag = String((result?.error && typeof result.error === 'object' ? result.error.diagnostic : result?.error) || '')
  if (!/has been registered|already registered|registered at\s*</i.test(diag)) return null
  try { const lv = await readLiveness(ctx); if (lv.map.get(name)?.live) return { application: 'applied', error: null, recovered: 'already-running' } } catch { /* keep original failure */ }
  return null
}

/* 降级挂载探测（2026-11-27）：一次 live enable 报「成功」不等于新代码真的挂上了。
 * 旧 fiber 还没放掉 webserver 前缀时，service-host 不再抛（那会把整个宿主 fatal 掉），而是降级挂载：
 * 旧实例继续服务同一前缀，本次注册记一条 mount-deferred 台账、后台补挂。于是 manager 眼里
 * 「启用成功」，面板也显示成功，而用户看到的其实还是旧代码——除非重启。
 *
 * 所以读同一本台账（service-host 与本插件共用 profile 级 JSONL），把窗口内（本次 enable 期间）
 * 的 mount-deferred 如实改写成 restart-required：manualActionFor 会给出「重启」动作，
 * 不装作干净成功、也不谎报失败。窗口按单次 enable 收紧，不会把别的 bundle 的降级算到这一次头上。
 */
function readDeferredMount(profileDir, since) {
  if (!profileDir || !since) return null
  try {
    const rows = readLedger({ file: ledgerFileFor(profileDir), since, source: 'service-host', limit: 200 })
    const hit = rows.find((e) => e && e.action === 'mount-deferred')
    if (!hit) return null
    return { mountPath: hit.mountPath || null, message: hit.message || null, name: hit.name || null }
  } catch { return null }
}

/* 成功回执 + 台账里的降级挂载 → 如实改成 restart-required（保留 ok:true：目标已达成，只差重启）。 */
function withDeferredMount(result, deferred) {
  if (!deferred) return result
  const where = deferred.mountPath ? `前缀 ${deferred.mountPath}` : '工作台前缀'
  const reason = String(deferred.message || 'duplicate prefix route').trim()
  return {
    ...result,
    application: 'restart-required',
    error: null,
    recovered: 'mount-deferred',
    note: `${where} 仍被旧实例占用（${reason}），本次已降级挂载：旧实例继续服务该地址，新代码要重启 DSH 后才会挂上。`,
  }
}

// Capability providers must be enabled BEFORE the plugins that consume their services.
// Enabling a suite before tool-host/foundation provides `os`/`os.tools` leaves its member
// entries "pending (waiting for service: os)" and the manager reports "entries did not
// activate" — a transient ordering race, not a real failure. Providers rank first.
const CAPABILITY_PROVIDERS = new Set([
  '@capyclaw/core', '@capyclaw/foundation', '@capyclaw/tool-host', '@capyclaw/service-host', '@capyclaw/service-broker',
  '@capyclaw/gateway', '@capyclaw/asset-service', '@capyclaw/editor-host', '@capyclaw/window-kit',
])
function providerRank(name) { return CAPABILITY_PROVIDERS.has(name) ? 0 : 1 }
function isTransientActivation(diag) {
  return /waiting for service|did not activate|E_CAP_MISSING|pending \(waiting/i.test(String(diag || ''))
}
function diagOf(result) {
  return String((result?.error && typeof result.error === 'object' ? result.error.diagnostic : result?.error) || '')
}

// Enable already-installed bundles (select them so they run). Like executeEnvironmentPlan
// this degrades to a clean manager-unavailable result instead of throwing, reports per-item
// progress, and attaches manual steps. Enabling is a local operation (no network), so it is
// not auto-retried; failures are typically permanent (management-required / incompatible).
export async function executeEnable(ctx, names, { onProgress = () => {}, log = null, jobId = null } = {}) {
  const results = []
  const manager = getManager(ctx)
  const emit = (ev) => { try { onProgress(ev) } catch { /* progress is best-effort */ } }
  const pushResult = (entry) => {
    const manual = manualActionFor(entry)
    results.push(manual ? { ...entry, manual } : entry)
    try { log?.({ jobId, name: entry.name, action: entry.action, application: entry.application ?? null, ok: entry.ok, error: entry.error ?? null, recovered: entry.recovered ?? null }) } catch { /* best-effort */ }
  }
  if (!manager || typeof manager.setBundleEnabled !== 'function') {
    pushResult({ name: '*', action: 'enable', ok: false, error: { code: 'manager-unavailable', diagnostic: 'pluginManager is unavailable; cannot enable bundles right now' } })
    return results
  }
  let liveness
  try { liveness = await readLiveness(ctx) } catch { liveness = { map: new Map(), verified: false } }
  // The persisted selection — not runtime liveness alone — decides whether an enable is still
  // needed. A live module whose bundle is NOT selected (composed by another bundle, or a fiber
  // left over from an earlier enable) must still have its selection written: otherwise repair
  // reports success while health keeps showing the same dependency as disabled on every reopen.
  let enabledSet
  try { enabledSet = await readEnabledSet(ctx) } catch { enabledSet = new Set() }
  // Provider-first ordering: capability providers (os/os.tools/services) come up before the
  // suites/skills that consume them, avoiding the "waiting for service" activation race.
  const ordered = [...names].sort((a, b) => providerRank(a) - providerRank(b))
  for (const name of ordered) {
    const alreadyLive = liveness.verified && liveness.map.get(name)?.live
    const alreadyEnabled = enabledSet.has(name)
    // Idempotence: only a bundle that is BOTH selected and live needs no enable; toggling that
    // again can collide with suite-composed instances ("service has been registered").
    if (alreadyEnabled && alreadyLive) {
      pushResult({ name, action: 'enable', application: 'applied', ok: true, error: null, recovered: 'already-running' })
      emit({ name, action: 'enable', state: 'done', application: 'applied' })
      continue
    }
    emit({ name, action: 'enable', state: 'running', phase: 'enabling' })
    try {
      const enableStartedAt = Date.now()
      const result = await manager.setBundleEnabled(name, true)
      let ok = result?.application !== 'failed' && result?.application !== 'cancelled'
      let final = result || {}
      if (!ok) { const recovered = await recoverEnable(ctx, name, result); if (recovered) { final = recovered; ok = true } }
      /* 同 executeEnvironmentPlan：降级挂载不装作成功，报 restart-required。 */
      if (ok) final = withDeferredMount(final, readDeferredMount(profileDirectory(ctx), enableStartedAt))
      pushResult({ name, action: 'enable', application: final.application || null, ok, error: final.error || null, ...(final.recovered ? { recovered: final.recovered } : {}), ...(final.note ? { note: final.note } : {}) })
      emit({ name, action: 'enable', state: ok ? 'done' : 'failed', application: final.application || null, error: final.error || null })
    } catch (error) {
      pushResult({ name, action: 'enable', ok: false, error: String(error?.message || error) })
      emit({ name, action: 'enable', state: 'failed', error: String(error?.message || error) })
    }
  }
  // Reconcile transient activation races: an enable that failed only because a dependency's
  // service was not up yet ("waiting for service" / "entries did not activate") may now be
  // live once providers came up later in this same pass. Re-check real liveness and report
  // success when the goal is actually met — never leave a false permanent failure.
  try {
    const after = await readLiveness(ctx)
    if (after.verified) {
      for (const r of results) {
        if (r.ok || r.action !== 'enable' || r.name === '*') continue
        if (!isTransientActivation(diagOf(r))) continue
        if (after.map.get(r.name)?.live) {
          r.ok = true; r.application = 'applied'; r.error = null; r.recovered = 'already-running'
          delete r.manual
          try { log?.({ jobId, name: r.name, action: 'enable', application: 'applied', ok: true, error: null, recovered: 'already-running', note: 'transient activation race resolved after providers came up' }) } catch { /* best-effort */ }
        }
      }
    }
  } catch { /* keep original results */ }
  return results
}

// Bring up dependencies that are enabled but not actually running. The sanctioned way to
// restart a plugin entry is to toggle its loader enablement off then on (setPluginEnabled),
// which forces the Loader to dispose and recreate its fiber. We resolve each bundle's live
// entryIds from the inventory, toggle them, and report the real outcome: 'applied' means the
// entry was restarted live; 'restart-required' means this host has no hot reload and the user
// must restart DSH (reported honestly as a manual step, never as success); a bundle with no
// live entry at all also needs a host restart. Degrades to a clean manager-unavailable result.
export async function executeActivate(ctx, names, { onProgress = () => {}, log = null, jobId = null } = {}) {
  const results = []
  const manager = getManager(ctx)
  const emit = (ev) => { try { onProgress(ev) } catch { /* progress is best-effort */ } }
  const pushResult = (entry) => {
    const manual = manualActionFor(entry)
    results.push(manual ? { ...entry, manual } : entry)
    try { log?.({ jobId, name: entry.name, action: entry.action, application: entry.application ?? null, ok: entry.ok, error: entry.error ?? null }) } catch { /* best-effort */ }
  }
  if (!manager || typeof manager.setPluginEnabled !== 'function') {
    pushResult({ name: '*', action: 'activate', ok: false, error: { code: 'manager-unavailable', diagnostic: 'pluginManager is unavailable; cannot activate plugins right now' } })
    return results
  }
  let liveness
  try { liveness = await readLiveness(ctx) } catch { liveness = { map: new Map(), verified: false } }
  for (const name of names) {
    emit({ name, action: 'activate', state: 'running', phase: 'activating' })
    try {
      const entryIds = liveness.map.get(name)?.entryIds || []
      if (entryIds.length === 0) {
        pushResult({ name, action: 'activate', application: 'restart-required', ok: false, error: { code: 'no-live-entry', diagnostic: 'This dependency has no live plugin entry; restart DSH to bring it up.' } })
        emit({ name, action: 'activate', state: 'failed', application: 'restart-required', error: { code: 'no-live-entry' } })
        continue
      }
      let application = 'applied'; let error = null
      for (const id of entryIds) {
        await manager.setPluginEnabled(id, false)
        const r = await manager.setPluginEnabled(id, true)
        if (r?.application === 'failed' || r?.application === 'cancelled') { application = r.application; error = r.error || null; break }
        if (r?.application === 'restart-required') application = 'restart-required'
      }
      const ok = application === 'applied'
      pushResult({ name, action: 'activate', application, ok, error })
      emit({ name, action: 'activate', state: ok ? 'done' : 'failed', application, error })
    } catch (error) {
      pushResult({ name, action: 'activate', ok: false, error: String(error?.message || error) })
      emit({ name, action: 'activate', state: 'failed', error: String(error?.message || error) })
    }
  }
  return results
}

// The desktop host provides webServer in a different Cordis isolation branch, so a
// plain ctx.get('webServer')/ctx.inject can miss it even while the service is live.
// Scan the root store by service name (same approach as @capyclaw/foundation) to find
// the real instance, falling back to ctx.get and direct access for simpler hosts.
function findWebServers(ctx) {
  const found = []
  const add = (s) => { if (s && typeof s.register === 'function' && !found.includes(s)) found.push(s) }
  try { if (typeof ctx.get === 'function') add(ctx.get('webServer')) } catch { /* not in this branch */ }
  try {
    const store = ctx?.root?.store
    if (store && typeof store === 'object') {
      for (const key of Reflect.ownKeys(store)) {
        const impl = store[key]
        if (impl?.name === 'webServer') add(impl.value)
      }
    }
  } catch { /* store shape differs */ }
  try { add(ctx.webServer) } catch { /* undeclared service */ }
  return found
}


// One-click dependency repair = 全部同步版本 + 全部启用 (the user's definition): a full
// reconciliation of the shipped manifest against the real environment — disable superseded
// standalone skill bundles that conflict with their suite, install missing deps, repair wrong
// versions (upgrade/downgrade), remove what the manifest marks for removal (auto-stopping a
// running bundle that blocks it), enable every installed-but-disabled manifest dep, and bring
// up enabled-but-not-running deps that have a live entry to restart. Only manifest deps are
// touched; unrelated plugins are never modified. Machine-local dev links keep their install
// spec untouched (never version-replaced or removed), but a disabled local link IS enabled and
// an enabled-but-inactive one IS brought up — a local checkout is part of the environment.
// Combined into one progress job. Items that can only come up after a host restart are honestly
// reported.
export async function executeRepair(ctx, { onProgress = () => {}, requestId, allowVersionChange = true, setTotal = () => {}, log = null, jobId = null, confirmDisable = [], cleanStale = false, stopProcesses = false, quarantine = true } = {}) {
  // Refuse the whole repair while a self-update is pending (see restartBarrierResult). The
  // failure this prevents is specific: the plan looks fine, so the job disables a live suite,
  // the host refuses to publish the recomposition and puts the rows back, and the wizard ends
  // with `cold-stop-refused` for every suite plus a half-composed client — while the actual
  // fix is the restart the user has not done yet.
  const restartPending = restartBarrier(ctx)
  if (restartPending) {
    const blocked = restartBarrierResult(restartPending)
    try { log?.({ jobId, name: blocked.name, action: blocked.action, application: blocked.application, ok: false, error: blocked.error, note: 'self-update pending: no recomposition can be published live' }) } catch { /* logging is best-effort */ }
    try { onProgress({ name: blocked.name, action: blocked.action, state: 'failed', application: blocked.application, error: { code: 'restart-required' } }) } catch { /* progress is best-effort */ }
    return [{ ...blocked, manual: manualActionFor(blocked) }]
  }
  // If a previous install died in the middle of the quarantine (host killed, machine rebooted,
  // update crashed) its owners were left disabled. Put them back BEFORE anything else, so the
  // environment never stays silently degraded by a run that never finished.
  let restoreResults = []
  if (quarantine) {
    try {
      const back = await restoreQuarantine({ markerFile: quarantineMarkerFile(ctx), manager: getManager(ctx), log, jobId })
      if (back.found && back.failed?.length) {
        restoreResults = [{ name: '@environment', action: 'quarantine', application: 'failed', ok: false, error: { code: 'quarantine-restore-failed', diagnostic: `could not re-enable after an interrupted install: ${back.failed.join(', ')}` } }]
      }
    } catch { /* the marker is advisory; never block a repair on it */ }
  }
  // Pre-flight cleanup first (only what the user checked in the wizard): stop helper processes
  // holding files under node_modules, then delete pnpm's failed-install staging dirs. Failures
  // are reported as a result item but never abort the repair — the install result is what counts.
  const cleanupFailures = await runPreflightCleanup(ctx, { stopProcesses, cleanStale }, { log, jobId })
  const cleanupResults = cleanupFailures.length
    ? [{ name: '@environment', action: 'cleanup', ok: false, error: { code: 'cleanup-failed', diagnostic: cleanupFailures.join('\n') } }]
    : []
  const plan = await inspect(ctx, MANIFEST, { allowUpgrade: true })
  const health0 = await inspectHealth(ctx)
  // Conflict disabling is CONSENT-GATED: only names the user explicitly confirmed in the
  // conflict prompt (confirmDisable) are disabled — superseded standalone skill bundles or
  // the built-in account plugin blocking ddr0-account. Nothing is disabled silently.
  const manager = getManager(ctx)
  const confirmed = [...new Set((confirmDisable || []).filter((n) => typeof n === 'string' && n))]
  if (manager && confirmed.length) {
    for (const name of confirmed) {
      try {
        let r = null
        if (typeof manager.setBundleEnabled === 'function') {
          try { r = await manager.setBundleEnabled(name, false) } catch { r = null }
        }
        if (!r || r.application === 'failed') {
          // Not a bundle (e.g. the built-in account row): toggle its live plugin entry instead.
          const liveness = await readLiveness(ctx)
          let ids = liveness.map.get(name)?.entryIds || []
          if (!ids.length && typeof manager.listPlugins === 'function') {
            try {
              const entries = await manager.listPlugins()
              ids = (entries || []).filter((e) => e && e.moduleName === name && e.entryId != null).map((e) => e.entryId)
            } catch { /* best-effort */ }
          }
          if (ids.length && typeof manager.setPluginEnabled === 'function') {
            for (const id of ids) { try { r = await manager.setPluginEnabled(id, false) } catch { /* best-effort */ } }
          }
        }
        try { log?.({ jobId, name, action: 'disable-conflict', application: r?.application ?? null, ok: Boolean(r) && r.application !== 'failed', error: r?.error ?? null, note: 'user-confirmed conflict disable' }) } catch { /* best-effort */ }
      } catch (error) {
        try { log?.({ jobId, name, action: 'disable-conflict', ok: false, error: String(error?.message || error), note: 'user-confirmed conflict disable' }) } catch { /* best-effort */ }
      }
    }
  }
  const actionable = plan.actions.filter((a) => a.action !== 'keep').length
  const disabled0 = health0.ok && Array.isArray(health0.disabled) ? health0.disabled.length : 0
  const pending0 = health0.ok && Array.isArray(health0.pending) ? health0.pending.length : 0
  setTotal(actionable + disabled0 + pending0)
  const effective = allowVersionChange ? plan : { ...plan, actions: plan.actions.map((a) => (a.action === 'version-change' ? { ...a, action: 'keep' } : a)) }
  const installResults = await executeEnvironmentPlan(ctx, effective, { onProgress, requestId, allowVersionChange, autoStop: true, log, jobId, quarantine })
  // 一键修复 = 全部同步版本 + 全部启用（用户明确定义）。Enable every installed-but-disabled
  // MANIFEST dependency. Only manifest deps are touched; plugins outside the manifest are
  // never enabled or modified. The planner keeps every machine-local dev link's install spec
  // protected (never replaced/removed), but a disabled local link is enabled here like any
  // other dependency so the local environment can actually be brought up.
  const health1 = await inspectHealth(ctx)
  const enableResults = health1.ok && health1.disabled.length ? await executeEnable(ctx, health1.disabled, { onProgress, log, jobId }) : []
  // Only attempt to restart pending deps that actually have a live plugin entry to toggle.
  // A dep with no live entry can only come up after a host restart; it stays listed as
  // "待拉起" in the health panel rather than being counted as a repair failure.
  const health2 = await inspectHealth(ctx)
  const restartable = health2.ok ? health2.pending.filter((n) => {
    const it = (health2.items || []).find((i) => i.name === n)
    return Array.isArray(it?.entryIds) && it.entryIds.length > 0
  }) : []
  const activateResults = restartable.length ? await executeActivate(ctx, restartable, { onProgress, log, jobId }) : []
  return [...restoreResults, ...cleanupResults, ...installResults, ...enableResults, ...activateResults]
}

export function apply(ctx) {
  const disposers = []
  // Guard every registration: a single failing tool (e.g. a duplicate left by a faulted
  // prior instance) must not abort activation of the whole plugin. CapyClaw always loads.
  const register = (definition) => {
    try {
      const off = ctx.tools.register({ output: { schema: outputSchema, render }, ...definition })
      if (typeof off === 'function') disposers.push(off)
    } catch { /* keep the remaining tools; never throw out of apply */ }
  }

  // Complete operation log: every manager outcome with full diagnostics, persisted in the
  // profile's plugin-data dir so it survives restarts and can be copied from the wizard.
  const profileDir = profileDirectory(ctx)
  // 统一台账（2026-11-25）：wizard 管理操作镜像进 profile 级 JSONL，与 suite-kit/service-host 同库。
  const ledgerFile = ledgerFileFor(profileDir)
  const oplog = createOpLog({
    file: profileDir ? path.join(profileDir, 'plugin-data', 'capyclaw', 'operation-log.json') : null,
    mirror: (e) => appendLedger({
      source: 'wizard',
      name: e.name || null,
      phase: 'manage',
      action: e.action || null,
      ok: !(e.ok === false || e.application === 'failed'),
      degraded: e.application === 'restart-required' || e.recovered != null,
      code: e.code || null,
      message: e.diagnostic || e.note || null,
      jobId: e.jobId || null,
      version: e.version || null,
    }, { file: ledgerFile }),
  })
  appendLedger({ source: 'wizard', name: 'capyclaw', phase: 'activate', action: 'activated', ok: true }, { file: ledgerFile })
  disposers.push(() => appendLedger({ source: 'wizard', name: 'capyclaw', phase: 'dispose', action: 'disposed', ok: true }, { file: ledgerFile }))

  // Reconcile the self-update marker against the code that is ACTUALLY running (2026-11-26).
  // The fiber that performed an update can only record a half-truth — it installed new files
  // while still executing the old module instance, so it sets restartRequired=true. Whichever
  // fiber boots NEXT is the authority on what runs: when it was imported from the freshly
  // installed files the pending flag is cleared here, once, instead of the panel repeating
  // "restart to apply" forever for a restart that already happened.
  try {
    const before = readSelfUpdateMarker(ctx)
    if (!reconcileSelfUpdateMarker(ctx) && before && before.restartRequired) {
      oplog.add({ name: SELF_NAME, action: 'self-update', ok: true, note: `running the installed build ${selfVersion() || '(unknown)'}; pending restart cleared` })
    }
  } catch { /* reconciliation is best-effort; it must never block activation */ }

  const engine = createJobEngine({
    runScan: async (opts) => {
      const imported = opts.manifestPath ? readImport(opts.manifestPath) : null
      // Surface version changes for explicit user consent in the wizard.
      return inspect(ctx, imported?.manifest || MANIFEST, { platform: opts.platform, allowUpgrade: true })
    },
    runApply: (plan, opts) => executeEnvironmentPlan(ctx, plan, { ...opts, log: oplog.add }),
    runEnable: (names, opts) => executeEnable(ctx, names, { ...opts, log: oplog.add }),
    runActivate: (names, opts) => executeActivate(ctx, names, { ...opts, log: oplog.add }),
    runRepair: (opts) => executeRepair(ctx, { ...opts, log: oplog.add }),
    runSelfUpdate: (opts) => executeSelfUpdate(ctx, { ...opts, log: oplog.add }),
    cancelInstall: (requestId) => {
      const manager = getManager(ctx)
      return manager && typeof manager.cancelInstall === 'function'
        ? manager.cancelInstall(requestId)
        : Promise.resolve({ status: 'not-running' })
    },
  })

  // The GUI wizard is optional: profiles without a webServer still get the tools.
  const registeredKeys = new Set()
  // Self-diagnostics: exposed through capyclaw_status / capyclaw_setup so a failing
  // device can be debugged remotely (the agent tool path works even when HTTP does not).
  const wizardDiag = { routesRegistered: false, webServerFound: false, registerError: null, origin: null, origins: [], servers: 0, attempts: 0, duplicateWait: 0 }
  // The desktop can host MORE THAN ONE webServer (e.g. one per window/profile), and the
  // GUI may be served by any of them — registering on only the first found instance can
  // leave the actual GUI server without the wizard routes (HTTP 405). Register on ALL.
  const attachRoutes = (extra) => {
    const servers = findWebServers(ctx)
    if (extra && typeof extra.register === 'function' && !servers.includes(extra)) servers.push(extra)
    if (servers.length) wizardDiag.webServerFound = true
    wizardDiag.servers = servers.length
    for (const webServer of servers) {
      let origin = null
      try { if (typeof webServer.getOrigin === 'function') origin = webServer.getOrigin() || null } catch { /* origin is best-effort */ }
      if (origin && !wizardDiag.origins.includes(origin)) wizardDiag.origins.push(origin)
      // The same underlying server can surface as different wrapper objects (root-store
      // scan vs deferred inject). Dedupe by origin so we never re-register the same router
      // and trip a spurious "duplicate prefix route" error.
      const key = origin || webServer
      if (registeredKeys.has(key)) continue
      try {
        const off = webServer.register({ kind: 'prefix', path: API_PREFIX.replace(/\/+$/, ''), resource: wizardResource({ ctx, engine, diag: wizardDiag, oplog }) })
        registeredKeys.add(key)
        if (typeof off === 'function') disposers.push(() => { try { off() } catch { /* already removed */ } })
        wizardDiag.routesRegistered = true
        wizardDiag.registerError = null
      } catch (error) {
        const msg = String(error?.message || error)
        if (/duplicate/i.test(msg)) {
          // The prefix is held by someone else. Do NOT latch the key: during a self-update the
          // holder is the PREVIOUS fiber whose async close has not released the prefix yet. If
          // we latched here, the re-check timer would skip this key forever (registeredKeys.has)
          // and, once the old disposer removes the route, the wizard would have NO live route
          // until a host restart — the exact "update reports failed until I restart" symptom.
          // Leave the key unlatched so the timer retries and registers OUR resource as soon as
          // the prefix is free. Only report routesRegistered when THIS fiber already holds a
          // successful registration (the benign same-router / different-wrapper case).
          wizardDiag.duplicateWait = (wizardDiag.duplicateWait || 0) + 1
          if (registeredKeys.size > 0) wizardDiag.routesRegistered = true
          else wizardDiag.registerError = msg
        } else {
          wizardDiag.registerError = msg
        }
      }
    }
    wizardDiag.origin = wizardDiag.origins[0] || null
    return wizardDiag.routesRegistered
  }
  const wizardState = () => ({ apiPrefix: API_PREFIX, onboarded: Boolean(readOnboarding(ctx).onboarded), ...wizardDiag })
  // Immediate cross-branch store scan (the desktop host provides webServer in another
  // Cordis branch, where ctx.get / branch-local inject cannot see it). Guarded so a fault
  // here can never abort activation.
  try { attachRoutes() } catch { /* wizard is optional; tools still register */ }
  // Crash recovery for the install quarantine. If a previous repair/update died between
  // "disable the owners of the locked helpers" and "enable them again" (host killed, update
  // crashed, machine rebooted), those bundles are still off. Restore them a few seconds in, so
  // startup never races or slows activation, and record what happened in the operation log.
  {
    const timer = setTimeout(() => {
      ;(async () => {
        try {
          const back = await restoreQuarantine({ markerFile: quarantineMarkerFile(ctx), manager: getManager(ctx), log: oplog.add })
          if (back.found) {
            const note = back.failed?.length
              ? `leftover install quarantine: could not re-enable ${back.failed.join(', ')}`
              : `restored ${back.restored?.length || 0} bundle(s) paused by an interrupted install`
            try { oplog.add({ jobId: null, name: '@environment', action: 'quarantine-restore', ok: !back.failed?.length, note }) } catch { /* best-effort */ }
          }
        } catch { /* startup recovery is best-effort; the marker stays for the next start */ }
      })()
    }, 4000)
    if (typeof timer.unref === 'function') timer.unref()
    disposers.push(() => clearTimeout(timer))
  }
  // webServer instances may start AFTER this plugin activates, and the GUI may be served
  // by an instance other than the first found. Keep re-scanning the root store and
  // registering on every instance for the whole startup window. The callback is fully
  // guarded: an uncaught throw inside a timer would crash the host process.
  {
    let tries = 0
    const timer = setInterval(() => {
      try {
        tries += 1
        wizardDiag.attempts = tries
        attachRoutes()
        if (tries >= 240) clearInterval(timer)
      } catch { /* never let the re-check timer throw */ }
    }, 500)
    if (typeof timer.unref === 'function') timer.unref()
    disposers.push(() => clearInterval(timer))
  }
  // Also cover hosts that deliver webServer through a same-branch inject later.
  if (typeof ctx.inject === 'function') {
    try {
      const fork = ctx.inject(['webServer'], (scoped) => { try { attachRoutes(scoped.webServer) } catch { /* optional */ } return () => {} })
      if (typeof fork === 'function') disposers.push(fork)
      else if (fork && typeof fork.dispose === 'function') disposers.push(() => fork.dispose())
    } catch { /* inject unavailable; the store scan already covered it */ }
  }

  register({
    name: 'capyclaw_setup',
    description: 'Scan this profile against the portable environment manifest and return the setup plan for the user to review. Read-only; the user confirms installs/removals in the CapyClaw wizard GUI. Does not apply changes.',
    parameters: {
      manifestPath: { type: 'string', description: 'Optional imported JSON manifest path.' },
      platform: { type: 'string', description: 'Override platform for planning/tests: windows, macos, or linux.' },
    },
    async execute(args) {
      const imported = args.manifestPath ? readImport(args.manifestPath) : null
      const plan = await inspect(ctx, imported?.manifest || MANIFEST, { platform: args.platform, allowUpgrade: true })
      return { mode: 'scan', ...plan, manifestPath: imported?.absolute || null, wizard: wizardState() }
    },
  })

  register({
    name: 'capyclaw_manifest',
    description: 'Show the portable starter environment manifest. Read-only.',
    parameters: {},
    async execute() { return MANIFEST },
  })

  register({
    name: 'capyclaw_health',
    description: 'Check which installed bundles are running (enabled) in this profile and which are installed but disabled. Read-only. Report the disabled bundles to the user and offer to enable them in the CapyClaw wizard, individually or all at once. Does not change anything.',
    parameters: {},
    async execute() {
      const h = await inspectHealth(ctx)
      try {
        const rows = readLedger({ file: ledgerFile, since: Date.now() - 24 * 3600 * 1000, limit: 2000 })
        h.ledger = summarizeLedger(rows)
      } catch { /* 台账 best-effort，绝不影响 health */ }
      return h
    },
  })

  register({
    name: 'capyclaw_plugin_log',
    description: 'Unified read-only query entry for ALL capyclaw plugin logs, local-only, never uploads. view=summary|entries|aggregate reads the cross-plugin ledger (plugin-data/capyclaw/plugin-log.jsonl: management operations, suite mount/bail/degrade/dispose, service listen/dispatch errors); view=oplog reads the wizard operation ring (plugin-data/capyclaw/operation-log.json); view=crashes lists host crash reports (crash-*.log) or tails one via file=. summary = per-plugin status + top repeated errors; entries = raw filtered rows; aggregate = recurrence groups by fingerprint.',
    parameters: {
      view: { type: 'string', description: 'summary (default) | entries | aggregate | oplog | crashes.' },
      name: { type: 'string', description: 'Filter by plugin/bundle name (ledger matches name or suite; oplog matches name).' },
      source: { type: 'string', description: 'Ledger filter by writer: wizard | suite-kit | service-host.' },
      errorsOnly: { type: 'boolean', description: 'Ledger: only failed entries (ok=false).' },
      degradedOnly: { type: 'boolean', description: 'Ledger: only degraded/recovered entries.' },
      sinceMs: { type: 'number', description: 'Only entries at or after this epoch milliseconds (ledger and oplog).' },
      limit: { type: 'number', description: 'Max entries scanned/returned (default 200, cap 2000).' },
      file: { type: 'string', description: 'crashes view: crash report basename (e.g. crash-2026-11-25T00-23-55-458Z-host.log) to tail; omit to list the index.' },
      tail: { type: 'number', description: 'crashes view with file: lines from the end (default 80, cap 400; output capped at 20000 chars).' },
      logsDir: { type: 'string', description: 'crashes view: override crash-report directory (default: per-OS desktop host logs dir).' },
    },
    async execute(args) {
      const view = args.view || 'summary'
      const dir = profileDirectory(ctx)
      if (view === 'oplog') {
        const file = dir ? path.join(dir, 'plugin-data', 'capyclaw', 'operation-log.json') : null
        let rows = readJson(file)
        if (!Array.isArray(rows)) rows = []
        const name = args.name || null
        const since = Number(args.sinceMs) || 0
        if (name) rows = rows.filter((r) => r && r.name === name)
        if (since) rows = rows.filter((r) => r && Number(r.at) >= since)
        const limit = Math.min(Math.max(Number(args.limit) || 200, 1), 2000)
        const entries = rows.slice(-limit)
        return { ok: true, file, view, count: entries.length, total: rows.length, entries }
      }
      if (view === 'crashes') {
        const logsDir = args.logsDir ? path.resolve(String(args.logsDir)) : crashLogDirectory()
        let names = []
        try { names = fs.readdirSync(logsDir).filter((n) => /^crash-.*\.log$/.test(n)) } catch { names = [] }
        const crashes = names.map((n) => {
          try { const st = fs.statSync(path.join(logsDir, n)); return { name: n, bytes: st.size, modifiedAt: st.mtimeMs } } catch { return null }
        }).filter(Boolean).sort((a, b) => b.modifiedAt - a.modifiedAt)
        if (args.file) {
          const base = path.basename(String(args.file))
          if (!crashes.some((c) => c.name === base)) return { ok: false, view, dir: logsDir, error: `unknown crash report: ${base}`, available: crashes.slice(0, 20).map((c) => c.name) }
          const tailLines = Math.min(Math.max(Number(args.tail) || 80, 1), 400)
          let lines = []
          try { lines = fs.readFileSync(path.join(logsDir, base), 'utf8').split(/\r?\n/) } catch (err) { return { ok: false, view, dir: logsDir, name: base, error: String(err && err.message || err) } }
          const picked = lines.slice(-tailLines)
          let text = picked.join('\n')
          const truncated = text.length > 20000
          if (truncated) text = text.slice(-20000)
          return { ok: true, view, dir: logsDir, name: base, lines: picked.length, truncated, tail: text }
        }
        return { ok: true, view, dir: logsDir, count: crashes.length, crashes: crashes.slice(0, 50) }
      }
      const file = ledgerFileFor(dir)
      const entries = readLedger({
        file,
        since: Number(args.sinceMs) || 0,
        name: args.name || null,
        source: args.source || null,
        errorsOnly: Boolean(args.errorsOnly),
        degradedOnly: Boolean(args.degradedOnly),
        limit: Number(args.limit) || 200,
      })
      if (view === 'entries') return { ok: true, file, view, count: entries.length, entries }
      if (view === 'aggregate') return { ok: true, file, view, groups: aggregateLedger(entries) }
      return { ok: true, file, view, ...summarizeLedger(entries) }
    },
  })

  register({
    name: 'capyclaw_status',
    description: 'Detect this operating system and compare the current DSH profile with a portable environment manifest. Read-only.',
    parameters: {
      manifestPath: { type: 'string', description: 'Optional path to an exported CapyClaw JSON manifest.' },
    },
    async execute(args) {
      const imported = args.manifestPath ? readImport(args.manifestPath) : null
      const plan = await inspect(ctx, imported?.manifest || MANIFEST)
      return { ...plan, manifestPath: imported?.absolute || null, wizard: wizardState() }
    },
  })

  // -------------------------------------------------------------------------
  // App 市场前置接口（2026-12-09）：装/卸一个 app 就是装/卸一个套件包。
  // 三个工具的分工与安全边界：
  //  - capyclaw_apps 只读，列已安装 app 与随包清单（市场/管理页用 HTTP 同名路由）；
  //  - capyclaw_app_install 默认 dry-run，真正安装必须 confirm===spec；
  //  - capyclaw_app_uninstall 默认 dry-run，真正卸载必须 confirm===app id；数据目录只删
  //    随包清单里声明过的（purgeData=true 才删），越界/符号链接一律拒绝。
  // -------------------------------------------------------------------------
  register({
    name: 'capyclaw_apps',
    description: 'List installed CapyClaw apps (read-only). Each app comes from its shipped capyclaw.app.json inside the installed suite bundle: id, title, version, bundle name, enabled flag, mount path, declared data directories and the packages it supersedes. Also served as GET <wizard api>/apps.',
    parameters: { includeManifest: { type: 'boolean', description: 'Include the full shipped manifest for each app. Default false.' } },
    async execute(args) {
      const { apps, issues } = await listApps(ctx)
      const list = args.includeManifest === true ? apps : apps.map(({ manifest: _manifest, ...rest }) => rest)
      return { ok: true, schemaVersion: 1, count: list.length, apps: list, issues }
    },
  })

  register({
    name: 'capyclaw_app_install',
    description: 'Install a CapyClaw app from a registry spec (e.g. @capyclaw/demo-suite@0.1.0). Dry run by default: preview only. To install, pass dryRun=false AND confirm equal to the spec. Installation goes through the profile plugin manager (pnpm), so it can take a while and may report restart-required.',
    parameters: {
      spec: { type: 'string', description: 'Registry spec: name@version (registry only; local paths are not accepted).' },
      dryRun: { type: 'boolean', description: 'Default true: preview and change nothing.' },
      confirm: { type: 'string', description: 'Required when dryRun=false: must equal spec.' },
      requestId: { type: 'string', description: 'Optional progress request id reported by the manager.' },
    },
    async execute(args) {
      const spec = typeof args.spec === 'string' ? args.spec.trim() : ''
      if (!spec) throw new TypeError('spec is required')
      if (args.dryRun !== false) {
        return { ok: true, mode: 'preview', spec, note: 'dry run：未安装。确认后传 dryRun:false 且 confirm 等于 spec。' }
      }
      if (args.confirm !== spec) {
        return { ok: false, mode: 'blocked', spec, error: `确认串不匹配：把 confirm 设为 "${spec}"` }
      }
      if (!isRegistrySpec(spec)) {
        return { ok: false, mode: 'blocked', spec, error: '只接受 registry spec（name@version）；本地路径/链接不可移植，拒绝安装' }
      }
      const manager = getManager(ctx)
      if (!manager || typeof manager.installBundle !== 'function') {
        return { ok: false, mode: 'blocked', spec, error: 'pluginManager service unavailable' }
      }
      let result
      try {
        result = await manager.installBundle(spec, { saveExact: true, enabled: true, requestId: args.requestId || `app-install-${Date.now()}` })
      } catch (error) {
        result = { application: 'failed', error: { code: 'install-threw', message: String(error?.message || error) } }
      }
      const ok = result?.application !== 'failed'
      try {
        oplog.add({ name: spec, action: 'app-install', ok, application: result?.application ?? null, error: result?.error ?? null })
      } catch { /* 记日志失败不能掩盖安装结果 */ }
      return { ok, mode: 'applied', spec, application: result?.application ?? null, error: result?.error ?? null, result }
    },
  })

  register({
    name: 'capyclaw_app_uninstall',
    description: 'Uninstall a CapyClaw app by id (or bundle name). Dry run by default: returns the plan (bundle to remove, declared data dirs, blockers) and changes nothing. To uninstall, pass dryRun=false AND confirm equal to the app id. Data directories declared by the app are deleted only when purgeData=true. Only apps are targets here: the CapyClaw environment itself (the `@capyclaw/framework` bundle and its members) is not an app, so it cannot be uninstalled through this tool.',
    parameters: {
      id: { type: 'string', description: 'App id from capyclaw_apps, or the bundle package name.' },
      dryRun: { type: 'boolean', description: 'Default true: preview the plan only.' },
      purgeData: { type: 'boolean', description: 'Also delete the app data directories declared in its shipped manifest (default false: keep user data).' },
      confirm: { type: 'string', description: 'Required when dryRun=false: must equal the app id.' },
    },
    async execute(args) {
      const { profileDir, rows } = await listApps(ctx)
      const found = findAppRecord({ profileDir, rows, id: args.id })
      if (!found.app) return { ok: false, mode: 'blocked', error: found.error }
      const app = found.app
      const homeBase = process.env.DSH_HOME || process.env.USERPROFILE || process.env.HOME || null
      const home = homeBase ? (process.env.DSH_HOME ? homeBase : path.join(homeBase, '.dsh')) : null
      const purgeData = args.purgeData === true
      const plan = planUninstall({ app, profileDir, home, purgeData })
      if (!plan.ok) return { ok: false, mode: 'blocked', error: plan.blockers.join('; '), plan }
      if (args.dryRun !== false) {
        return { ok: true, mode: 'preview', plan, note: 'dry run：未卸载。确认后传 dryRun:false 且 confirm 等于 app id。' }
      }
      if (args.confirm !== app.id) {
        return { ok: false, mode: 'blocked', error: `确认串不匹配：把 confirm 设为 "${app.id}"`, plan }
      }
      const manager = getManager(ctx)
      if (!manager || typeof manager.removeBundle !== 'function') {
        return { ok: false, mode: 'blocked', error: 'pluginManager service unavailable', plan }
      }
      let removed
      try {
        removed = await manager.removeBundle(app.bundle)
      } catch (error) {
        removed = { application: 'failed', error: { code: 'remove-threw', message: String(error?.message || error) } }
      }
      const code = removed?.error?.code
      if (removed?.application === 'failed' && (code === 'bundle-in-use' || code === 'stop-profile')) {
        // 运行中的包不能直接删。先停用（可逆），再删一次；停用也失败就把第一次的失败原因如实上报。
        try { await manager.setBundleEnabled(app.bundle, false) } catch { /* 保留第一次的失败原因 */ }
        try {
          removed = await manager.removeBundle(app.bundle)
        } catch (error) {
          removed = { application: 'failed', error: { code: 'remove-threw', message: String(error?.message || error) } }
        }
      }
      const ok = removed?.application !== 'failed'
      const purged = ok && purgeData ? purgePlannedDataDirs(plan) : []
      try {
        oplog.add({ name: app.bundle, action: 'app-uninstall', ok, app: app.id, purgeData, application: removed?.application ?? null, error: removed?.error ?? null })
      } catch { /* 记日志失败不能掩盖卸载结果 */ }
      return { ok, mode: 'applied', app: { id: app.id, bundle: app.bundle }, purgeData, purgedData: purged, application: removed?.application ?? null, error: removed?.error ?? null, plan }
    },
  })

  register({
    name: 'capyclaw_export_environment',
    description: 'Export the current profile package and enabled-bundle selection to a portable JSON environment manifest.',
    parameters: { outputPath: { type: 'string', description: 'Destination JSON file path.' } },
    async execute(args) {
      if (!args.outputPath) throw new TypeError('outputPath is required')
      const { installed, bundles } = await readInstalled(ctx)
      const packages = Object.entries(installed).map(([packageName, installedSpec]) => ({
        name: packageName,
        spec: installedSpec,
        platforms: ['windows', 'macos', 'linux'],
      })).filter((item) => item.spec && item.spec.startsWith(`${item.name}@`) && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(item.spec.slice(item.name.length + 1)))
      const manifest = createEnvironmentManifest({
        name: 'Exported CapyClaw environment',
        dshVersion: dshVersion(ctx),
        packages,
        bundles: bundles.filter((b) => b.enabled).map((b) => b.name),
      })
      const destination = path.resolve(args.outputPath)
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.writeFileSync(destination, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
      return { ok: true, path: destination, packageCount: manifest.packages.length, bundleCount: manifest.bundles.length, omittedLocalLinks: Object.keys(installed).length - packages.length }
    },
  })

  register({
    name: 'capyclaw_sync',
    description: 'Preview or apply a cross-platform profile setup from the portable starter manifest or an imported manifest. Preview is read-only. Package version changes (upgrade or downgrade) require allowUpgrade=true; machine-local link/file/path dependencies are never replaced; unrelated packages are never removed.',
    parameters: {
      manifestPath: { type: 'string', description: 'Optional imported JSON manifest path.' },
      apply: { type: 'boolean', description: 'Install packages and enable selected bundles. Default false (preview only).' },
      allowUpgrade: { type: 'boolean', description: 'Permit any installed package version change, including downgrade. Default false.' },
      platform: { type: 'string', description: 'Override platform for planning/tests: windows, macos, or linux.' },
    },
    async execute(args) {
      const imported = args.manifestPath ? readImport(args.manifestPath) : null
      const manifest = imported?.manifest || MANIFEST
      const initial = await inspect(ctx, manifest, args)
      if (!args.apply) return { mode: 'preview', ...initial }
      if (!initial.ready) return { mode: 'blocked', ok: false, ...initial }
      const installingNames = new Set(initial.actions.filter((item) => item.action === 'install').map((item) => item.name))
      const missingBundles = manifest.bundles.filter((bundle) => !initial.installedBundles.some((item) => item.name === bundle) && !installingNames.has(bundle))
      if (missingBundles.length) return { mode: 'blocked', ok: false, ...initial, blockers: [...initial.blockers, ...missingBundles.map((bundle) => `Bundle is not installed: ${bundle}`)] }

      const profileDir = profileDirectory(ctx)
      const profileFile = profileDir ? path.join(profileDir, 'package.json') : null
      // Backup is best-effort: a permission/disk fault must not block the apply itself.
      let backup = null
      if (profileFile && fs.existsSync(profileFile)) {
        const candidate = `${profileFile}.capyclaw-backup-${Date.now()}`
        try { fs.copyFileSync(profileFile, candidate); backup = candidate } catch { /* proceed without backup */ }
      }
      const results = await executeEnvironmentPlan(ctx, initial)
      const final = await inspect(ctx, manifest, args)
      const ok = results.every((item) => item.ok) && final.actions.every((item) => item.action === 'keep')
      if (ok) writeOnboarding(ctx, { onboarded: true, at: Date.now() })
      return { mode: 'applied', ok, results, final, profileBackup: backup, restartRequired: results.some((r) => r.application === 'restart-required') }
    },
  })

  return () => { for (const dispose of disposers) { try { dispose() } catch { /* already disposed */ } } }
}
