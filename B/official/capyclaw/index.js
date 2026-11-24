import fs from 'node:fs'
import path from 'node:path'
import { MANIFEST } from './manifest.js'
import { createEnvironmentManifest, detectPlatform, normalizeEnvironmentManifest, planEnvironment } from './lib/environment.mjs'
import { createJobEngine } from './lib/jobs.mjs'
import { createOpLog } from './lib/oplog.mjs'

export const name = '@capyclaw/capyclaw'

// Own package version, surfaced in state/health so a screenshot of the panel tells
// exactly which build is deployed on a device (no more guessing after an update).
const SELF_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || null } catch { return null }
})()

// Suites compose their skill packages as member rows (same module names). If a
// standalone skill bundle is ALSO installed+enabled, its patch inserts duplicate
// rows/services and the suite install fails with a registration conflict. Repair
// disables these superseded standalone bundles first (logged, reversible).
const SUPERSEDED_BY_SUITE = {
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

async function inspect(ctx, manifest = MANIFEST, options = {}) {
  const { installed, bundles, local } = await readInstalled(ctx)
  const plan = planEnvironment({
    manifest,
    platform: options.platform || detectPlatform(),
    installed,
    local,
    dshVersion: dshVersion(ctx),
    allowUpgrade: options.allowUpgrade === true,
  })
  return { ...plan, installedBundles: bundles.map(({ name, enabled }) => ({ name, enabled })) }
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
//   local    -> machine-local dev link   -> never touched
// "running" means the plugin's loader fiber is actually active (verified via listPlugins),
// not merely that its enabled flag is set. Read-only and defensive; an unavailable inventory
// yields a clean error, never a false all-clear.
export async function inspectHealth(ctx) {
  const empty = { ok: false, total: 0, running: [], disabled: [], missing: [], mismatch: [], pending: [], local: [], blocked: [], items: [], bundles: [] }
  const platform = detectPlatform()
  let installed = {}; let local = {}
  try { ({ installed, local } = await readInstalled(ctx)) } catch (error) { return { ...empty, error: String(error?.message || error), source: 'manifest' } }
  let enabledSet
  try { enabledSet = await readEnabledSet(ctx) } catch { enabledSet = new Set() }
  let liveness
  try { liveness = await readLiveness(ctx) } catch { liveness = { map: new Map(), verified: false } }
  let plan
  try {
    plan = planEnvironment({ manifest: MANIFEST, platform, installed, local, dshVersion: dshVersion(ctx), allowUpgrade: true })
  } catch (error) { return { ...empty, error: String(error?.message || error), source: 'manifest' } }
  const running = []; const disabled = []; const missing = []; const mismatch = []; const pending = []; const localList = []; const blocked = []
  const items = []
  for (const a of plan.actions) {
    if (a.action === 'remove') continue
    const enabled = enabledSet.has(a.name)
    const info = liveness.map.get(a.name)
    let state
    let live = null; let fiberPhase = null; let diagnostic = null; let entryIds = []
    if (a.local) { state = 'local'; localList.push(a.name) }
    else if (a.action === 'install') { state = 'missing'; missing.push(a.name) }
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
      live, fiberPhase, diagnostic, entryIds,
    })
  }
  const bundles = items.map((i) => ({
    name: i.name, version: i.current, installed: i.state !== 'missing', enabled: i.enabled,
    availability: 'profile', optional: !i.required, readOnlyReason: null,
  }))
  return {
    ok: true, platform, source: 'manifest', version: SELF_VERSION, total: items.length, livenessVerified: liveness.verified,
    running, disabled, missing, mismatch, pending, local: localList, blocked, items, bundles,
    // 一键修复 = 全部同步版本 + 全部启用: missing, wrong versions AND disabled manifest deps
    // all count as needing repair. Only manifest deps are ever touched.
    needsRepair: missing.length + mismatch.length + disabled.length > 0,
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
    for (const [suite, members] of Object.entries(SUPERSEDED_BY_SUITE)) {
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

// Pure wizard dispatch: route + URLSearchParams -> {status, body}. Shared by the
// Node handler adapter (wizardHandler) and the Fetch resource adapter (wizardResource).
// All endpoints are GET-able with query params because the desktop dsh-app:// protocol
// bridge only answers GET/HEAD resource routes (readResource); POST is rejected 405 there.
export async function dispatchWizard({ ctx, engine, diag, oplog }, route, q) {
  if (route === 'state') {
    const ob = readOnboarding(ctx)
    return { status: 200, body: {
      ok: true, platform: detectPlatform(), dshVersion: dshVersion(ctx), version: SELF_VERSION,
      onboarded: Boolean(ob.onboarded), running: engine.isRunning(),
      wizard: diag ? { ...diag } : undefined,
      jobs: engine.list().map((j) => ({ id: j.id, kind: j.kind, status: j.status, percent: j.percent })),
    } }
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
  if (route === 'repair') {
    try {
      return { status: 200, body: { ok: true, job: engine.startRepair({ allowVersionChange: q.get('allowVersionChange') !== '0', confirmDisable: q.getAll('confirmDisable') }) } }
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
  if (result.application === 'restart-required') return { kind: 'restart', name: result.name }
  // System-managed / non-removable bundles cannot be changed here at all; say so plainly.
  if (code === 'management-required' || code === 'not-removable') return { kind: 'blocked', name: result.name }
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

export async function executeEnvironmentPlan(ctx, plan, { onProgress = () => {}, requestId, autoStop = false, log = null, jobId = null } = {}) {
  const results = []
  const manager = getManager(ctx)
  const emit = (ev) => { try { onProgress(ev) } catch { /* progress is best-effort */ } }
  const pushResult = (entry) => {
    const manual = manualActionFor(entry)
    const full = manual ? { ...entry, manual } : entry
    results.push(full)
    try { log?.({ jobId, name: entry.name, action: entry.action, application: entry.application ?? null, ok: entry.ok, error: entry.error ?? null, recovered: entry.recovered ?? null, note: entry.note ?? null }) } catch { /* logging is best-effort */ }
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
  // Deliberately do NOT pass `expected` to installBundle. The manager's expected-guard
  // (plugin-manager lib/index.js ~871) rejects the whole install when ANY other direct
  // dependency is "touched" by pnpm. Development profiles are full of file:/link: deps
  // that pnpm re-processes on every `add`, so the guard false-positives with
  // `unexpected-package` even though the target package installed correctly (proven by
  // the manager's own pnpm.log). installBundle's after-read still enforces "exactly one
  // new dependency, and it is a compatible bundle"; combined with the planner's exact
  // `name@version` registry pins + saveExact, that is the meaningful verification.
  const installOptions = () => ({ saveExact: true, requestId })
  // A single automatic retry for install/upgrade absorbs transient pnpm glitches (a momentary
  // registry/network hiccup or a one-off whole-tree re-resolution conflict) so a full assembly
  // is far more likely to finish in one pass. Permanent refusals are never retried. Removals are
  // destructive and are never auto-retried.
  const PERMANENT = new Set(['not-bundle', 'incompatible-version', 'already-installed', 'management-required', 'not-removable', 'stop-profile', 'bundle-in-use'])
  const isFailed = (r) => r && r.application === 'failed'
  const retryable = (r) => isFailed(r) && !PERMANENT.has(r?.error?.code)
  const withRetry = async (fn, item) => {
    let result = await fn()
    if (retryable(result)) {
      emit({ name: item.name, action: item.action, state: 'running', phase: 'retrying' })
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
  const removeBundle = async (name) => {
    let removed = await manager.removeBundle(name)
    const blocked = removed?.application === 'failed' && (removed?.error?.code === 'bundle-in-use' || removed?.error?.code === 'stop-profile')
    if (blocked && autoStop) {
      try {
        emit({ name, action: 'remove', state: 'running', phase: 'stopping' })
        const stop = await manager.setBundleEnabled(name, false)
        try { log?.({ jobId, name, action: 'auto-stop', application: stop?.application ?? null, ok: stop?.application !== 'failed', error: stop?.error ?? null, note: 'disabled running bundle to unblock remove/replace' }) } catch { /* best-effort */ }
        removed = await manager.removeBundle(name)
      } catch { /* keep the refusal; recovery/manual step handles it */ }
    }
    return removed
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
  for (const item of plan.actions) {
    if (item.action === 'keep') continue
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
    emit({ name: item.name, action: item.action, state: 'running', phase })
    try {
      let result
      if (item.action === 'remove') {
        result = await removeBundle(item.name)
      } else if (item.action === 'version-change' && item.direction === 'upgrade') {
        // Native update path: HMR-aware remove+install with automatic rollback.
        result = await withRetry(async () => unwrapUpdate(await manager.updateBundle(item.name, versionOf(item), { requestId })), item)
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
        const removed = await removeBundle(item.name)
        result = removed.application === 'failed'
          ? removed
          : await withRetry(() => manager.installBundle(item.spec, installOptions()), item)
      } else {
        result = await withRetry(() => manager.installBundle(item.spec, installOptions()), item)
      }
      let ok = result.application !== 'failed' && result.application !== 'cancelled'
      if (!ok) {
        const recovered = await tryRecover(item, result)
        if (recovered) { result = recovered; ok = true }
      }
      pushResult({ name: item.name, action: item.action, application: result.application, ok, error: result.error || null, ...(result.recovered ? { recovered: result.recovered } : {}) })
      emit({ name: item.name, action: item.action, state: ok ? 'done' : 'failed', application: result.application, error: result.error || null })
    } catch (error) {
      pushResult({ name: item.name, action: item.action, ok: false, error: String(error?.message || error) })
      emit({ name: item.name, action: item.action, state: 'failed', error: String(error?.message || error) })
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
    emit({ name: bundle, action: 'enable', state: 'running', phase: 'enabling' })
    try {
      const result = await manager.setBundleEnabled(bundle, true)
      let ok = result.application !== 'failed'
      let final = result
      if (!ok) { const recovered = await recoverEnable(ctx, bundle, result); if (recovered) { final = recovered; ok = true } }
      pushResult({ name: bundle, action: 'enable', application: final.application, ok, error: final.error || null, ...(final.recovered ? { recovered: final.recovered } : {}) })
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

// Capability providers must be enabled BEFORE the plugins that consume their services.
// Enabling a suite before tool-host/foundation provides `os`/`os.tools` leaves its member
// entries "pending (waiting for service: os)" and the manager reports "entries did not
// activate" — a transient ordering race, not a real failure. Providers rank first.
const CAPABILITY_PROVIDERS = new Set([
  '@capyclaw/core', '@capyclaw/foundation', '@capyclaw/tool-host', '@capyclaw/service-host', '@capyclaw/service-broker',
  '@capyclaw/gateway', '@capyclaw/asset-service', '@capyclaw/editor-host', '@capyclaw/window-kit', '@capyclaw/work-store',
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
  // Provider-first ordering: capability providers (os/os.tools/services) come up before the
  // suites/skills that consume them, avoiding the "waiting for service" activation race.
  const ordered = [...names].sort((a, b) => providerRank(a) - providerRank(b))
  for (const name of ordered) {
    // Idempotence: a bundle that is already live needs no enable; toggling it again can collide
    // with suite-composed instances ("service has been registered"). Report success directly.
    if (liveness.verified && liveness.map.get(name)?.live) {
      pushResult({ name, action: 'enable', application: 'applied', ok: true, error: null, recovered: 'already-running' })
      emit({ name, action: 'enable', state: 'done', application: 'applied' })
      continue
    }
    emit({ name, action: 'enable', state: 'running', phase: 'enabling' })
    try {
      const result = await manager.setBundleEnabled(name, true)
      let ok = result?.application !== 'failed' && result?.application !== 'cancelled'
      let final = result || {}
      if (!ok) { const recovered = await recoverEnable(ctx, name, result); if (recovered) { final = recovered; ok = true } }
      pushResult({ name, action: 'enable', application: final.application || null, ok, error: final.error || null, ...(final.recovered ? { recovered: final.recovered } : {}) })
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
// touched; unrelated plugins and machine-local dev links are never modified. Combined into one
// progress job. Items that can only come up after a host restart are honestly reported.
export async function executeRepair(ctx, { onProgress = () => {}, requestId, allowVersionChange = true, setTotal = () => {}, log = null, jobId = null, confirmDisable = [] } = {}) {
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
  const installResults = await executeEnvironmentPlan(ctx, effective, { onProgress, requestId, allowVersionChange, autoStop: true, log, jobId })
  // 一键修复 = 全部同步版本 + 全部启用（用户明确定义）。Enable every installed-but-disabled
  // MANIFEST dependency. Only manifest deps are touched; plugins outside the manifest are
  // never enabled or modified. Machine-local dev links stay protected by the planner.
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
  return [...installResults, ...enableResults, ...activateResults]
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
  const oplog = createOpLog({ file: profileDir ? path.join(profileDir, 'plugin-data', 'capyclaw', 'operation-log.json') : null })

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
  const wizardDiag = { routesRegistered: false, webServerFound: false, registerError: null, origin: null, origins: [], servers: 0, attempts: 0 }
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
      } catch (error) {
        const msg = String(error?.message || error)
        if (/duplicate/i.test(msg)) {
          // The router already has our prefix (registered via another wrapper): goal achieved.
          registeredKeys.add(key)
          wizardDiag.routesRegistered = true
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
    async execute() { return inspectHealth(ctx) },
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
