import os from 'node:os'

export function detectPlatform(platform = process.platform) {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'macos'
  if (platform === 'linux') return 'linux'
  return 'unsupported'
}

export function normalizeEnvironmentManifest(raw) {
  if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.packages)) {
    throw new TypeError('Environment manifest must use schemaVersion 1 and include packages')
  }
  const names = new Set()
  const packages = raw.packages.map((item) => {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) {
      throw new TypeError('Every environment package must have a name')
    }
    if (names.has(item.name)) throw new TypeError(`Duplicate environment package: ${item.name}`)
    names.add(item.name)
    if (typeof item.spec !== 'string' || !item.spec.trim()) {
      throw new TypeError(`Environment package ${item.name} must have an install spec`)
    }
    const platforms = item.platforms ?? ['windows', 'macos', 'linux']
    if (!Array.isArray(platforms) || platforms.some((p) => !['windows', 'macos', 'linux'].includes(p))) {
      throw new TypeError(`Invalid platform list for ${item.name}`)
    }
    // `required` is display-only (nothing is ever skipped because of it). `optional` is the real
    // opt-in switch: a package absent from a profile is skipped, not downloaded. See manifest.js.
    // `provider` marks a bundle that carries other listed packages INSIDE itself (the environment
    // framework). Its member list is never repeated here: it is read from the installed provider
    // (dsh.framework.members), so there is exactly one declaration of what the framework ships.
    return {
      name: item.name,
      spec: item.spec,
      platforms: [...new Set(platforms)],
      required: item.required !== false,
      optional: item.optional === true,
      provider: item.provider === true,
    }
  })
  const removeRaw = raw.remove === undefined ? [] : raw.remove
  if (!Array.isArray(removeRaw) || removeRaw.some((n) => typeof n !== 'string' || !n.trim())) {
    throw new TypeError('remove must be an array of package names')
  }
  const remove = [...new Set(removeRaw.map((n) => n.trim()))]
  return {
    schemaVersion: 1,
    name: String(raw.name || 'Imported environment'),
    dsh: raw.dsh && typeof raw.dsh === 'object' ? { ...raw.dsh } : {},
    packages,
    bundles: Array.isArray(raw.bundles) ? raw.bundles.filter((x) => typeof x === 'string') : [],
    remove,
  }
}

function exactVersion(version) {
  const match = typeof version === 'string' && version.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/)
  if (!match) return false
  const prerelease = match[4]
  return !prerelease || prerelease.split('.').every((part) => !/^\d+$/.test(part) || part === '0' || !part.startsWith('0'))
}

function requestedVersion(spec, name) {
  if (typeof spec !== 'string') return null
  const prefix = `${name}@`
  if (!spec.startsWith(prefix)) return null
  const version = spec.slice(prefix.length)
  return exactVersion(version) ? version : null
}

function installedPackageVersion(spec) {
  if (typeof spec !== 'string') return null
  const separator = spec.startsWith('@') ? spec.lastIndexOf('@') : spec.indexOf('@')
  if (separator <= 0 || separator === spec.length - 1) return null
  const version = spec.slice(separator + 1)
  return exactVersion(version) ? version : null
}

function isInstalled(spec, desiredSpec, name) {
  if (typeof spec !== 'string') return false
  const version = installedPackageVersion(spec)
  const desired = requestedVersion(desiredSpec, name)
  if (version && desired) return version === desired
  return spec === desiredSpec
}

function parseVersion(version) {
  const dash = version.indexOf('-')
  const core = (dash === -1 ? version : version.slice(0, dash)).split('.').map(Number)
  const pre = dash === -1 ? null : version.slice(dash + 1).split('.')
  return { core, pre }
}

/** Semver precedence for exact pins (no build metadata). Returns -1, 0, or 1. */
export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1
  }
  if (left.pre === null && right.pre === null) return 0
  if (left.pre === null) return 1
  if (right.pre === null) return -1
  const len = Math.max(left.pre.length, right.pre.length)
  for (let i = 0; i < len; i += 1) {
    const x = left.pre[i]
    const y = right.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) {
      const diff = Number(x) - Number(y)
      if (diff !== 0) return diff < 0 ? -1 : 1
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

export function planEnvironment({ manifest, platform = detectPlatform(), installed = {}, local = {}, provided = new Map(), providerMembers = new Map(), dshVersion, allowUpgrade = false, allowDowngrade = false }) {
  const normalized = normalizeEnvironmentManifest(manifest)
  const actions = []
  const skipped = []
  // Removals that belong to an adoption (provider takes over standalone members). Collected
  // while walking the manifest so they can be appended AFTER every install/version-change: the
  // carrier must land before the members it replaces are uninstalled.
  const migrationActions = []
  // Three cases the installed-provider map above cannot cover, all decided before a single action
  // is emitted because they change what the members' rows mean:
  //
  //   1. the provider is about to be INSTALLED by this same plan (a fresh profile). Its members
  //      are not on disk yet, but they are about to arrive inside it, so they must be planned as
  //      provided — otherwise the batch installs the framework AND a second top-level copy of
  //      core / session-tabs / the top-bar tab host. `providerMembers` is the build-generated
  //      mirror of the provider's own dsh.framework.members (see lib/framework-members.mjs).
  //   2. ADOPTION (2026-12-10): the provider is absent while members it carries are installed
  //      top-level — a profile created before the framework existed. Installing the provider on
  //      top would insert every member twice (two tool-host / service-host registries), but
  //      leaving the provider out is not an option either: those profiles have no tab host at all
  //      and their top bar is stuck on "宿主标签服务未就绪". The plan therefore MIGRATES: install
  //      the provider, then remove the standalone member bundles it supersedes, in that order, so
  //      a failed install never leaves the profile without its core. Both steps are destructive
  //      and the operator sees them in the preview.
  //
  // A machine-local checkout never blocks or is adopted: the `local` check below runs first and
  // keeps the link exactly as it is (a dev tree is not ours to unlink), so the planner only ever
  // sees registry copies here.
  const plannedProviders = new Map()
  const adoptionRemovals = new Map()
  // Providers this plan leaves to a development checkout (see the machine-local note below).
  const localProviders = new Map()
  // A member only conflicts with the provider when the MANIFEST would install it top-level: the
  // provider also carries packages this manifest never lists (the installer itself, its internal
  // services), and those being present on disk says nothing about a duplicate.
  const managed = new Set(normalized.packages.map((p) => p.name))
  for (const item of normalized.packages) {
    if (item.provider !== true) continue
    if (!item.platforms.includes(platform)) continue
    if (Object.prototype.hasOwnProperty.call(local, item.name)) continue
    if (installed[item.name] != null) continue
    if (item.optional) continue
    const members = providerMembers.get(item.name)
    if (!Array.isArray(members) || !members.length) continue
    // A development profile can hold some (or all) of the provider's members as machine-local
    // checkouts. Those links are never adopted — the `local` branch below keeps them exactly as
    // they are — so the provider could never carry them, and installing it would insert every one
    // of them a second time (two tool-host / service-host registries, a duplicated top bar). The
    // provider is therefore reported as carried by local checkouts and left out of the plan. It
    // becomes a normal install again as soon as those links are gone.
    const localMembers = members.filter((name) => name !== item.name && Object.prototype.hasOwnProperty.call(local, name))
    if (localMembers.length) {
      localProviders.set(item.name, localMembers)
      continue
    }
    const present = members.filter((name) => name !== item.name && managed.has(name) && installed[name] != null)
    if (present.length) {
      // Adoption: the provider joins and takes the standalone members over.
      plannedProviders.set(item.name, members)
      adoptionRemovals.set(item.name, new Set(present))
    } else {
      plannedProviders.set(item.name, members)
    }
  }
  const effectiveProvided = new Map(provided)
  for (const [provider, members] of plannedProviders) {
    for (const member of members) if (!effectiveProvided.has(member)) effectiveProvided.set(member, provider)
  }
  for (const item of normalized.packages) {
    // Machine-local development dependencies (link:/file:/path) are sacred:
    // never replace them with registry versions, even with allowUpgrade=true.
    if (Object.prototype.hasOwnProperty.call(local, item.name)) {
      actions.push({ ...item, current: local[item.name], action: 'keep', local: true, destructive: false })
      continue
    }
    // Carried by machine-local member checkouts (see the provider scan above): nothing to install,
    // and nothing to report as missing — but the row stays visible so "the framework is not
    // installed here" is explained rather than silent.
    if (localProviders.has(item.name)) {
      actions.push({ ...item, current: null, action: 'keep', localProvider: true, localMembers: localProviders.get(item.name), destructive: false })
      continue
    }
    if (!item.platforms.includes(platform)) {
      skipped.push({ name: item.name, reason: 'unsupported-platform', platforms: item.platforms })
      continue
    }
    const current = installed[item.name]
    // A provider bundle (the environment framework) may already carry this member nested inside
    // itself. It IS installed then — installing a second top-level copy would run the same
    // plugins twice (two tool-host / service-host registries), and "repairing" it is just as
    // wrong. So a provided member is kept, never installed, never version-changed, never
    // removed. If a top-level copy also exists the profile has two copies; report that as a
    // duplicate instead of silently picking one (there is no safe automatic fix: the user has
    // to decide whether to drop the standalone install or the framework).
    const provider = effectiveProvided.get(item.name)
    if (provider) {
      // Adoption: this member is installed standalone and the provider is taking it over in the
      // same plan. It has to leave the profile — the provider's patch inserts it, and a second
      // top-level copy would run the same plugin twice. Emitted after the provider's own install
      // (see migrationActions) so the profile never loses the member before its carrier lands.
      if (adoptionRemovals.get(provider)?.has(item.name) && current != null) {
        migrationActions.push({ ...item, current, action: 'remove', destructive: true, supersededBy: provider })
        continue
      }
      // `pending` marks the member as provided only after this plan installs the provider: the
      // profile has nothing on disk yet, so an operator reading the preview must not mistake it
      // for "already installed".
      const pending = plannedProviders.has(provider) && installed[item.name] == null
      actions.push({
        ...item,
        current: current ?? null,
        action: 'keep',
        provided: provider,
        pending,
        duplicate: current != null,
        destructive: false,
      })
      continue
    }
    // Optional dependencies are managed when present and simply not installed when absent: a
    // fresh profile must not download a package the user can live without. An already-installed
    // one keeps flowing through the normal keep / enable / version-sync path below, so an opt-in
    // stays opted in and is never silently dropped.
    if (item.optional && current == null) {
      skipped.push({ name: item.name, reason: 'optional', spec: item.spec, optional: true })
      continue
    }
    let action = current == null ? 'install' : isInstalled(current, item.spec, item.name) ? 'keep' : 'version-change'
    const entry = { ...item, current: current ?? null, action, destructive: action === 'version-change' }
    if (action === 'version-change') {
      const from = installedPackageVersion(current)
      const to = requestedVersion(item.spec, item.name)
      // Only classify a direction when both sides are valid exact versions. An invalid/ranged
      // pin (to=null) stays a version-change and is blocked by invalidPackages — never silently
      // kept. A genuine downgrade (to < from) is refused by default: a stale pin must not fight
      // the ecosystem (self-updating plugins / native update prompts restore the newer version,
      // causing an endless "needs upgrade" loop). Newer-than-pin is kept and flagged honestly.
      // allowDowngrade=true (an imported manifest deliberately pinned lower) opts back in.
      if (from && to) {
        entry.direction = compareVersions(to, from) > 0 ? 'upgrade' : 'downgrade'
        if (entry.direction === 'downgrade' && !allowDowngrade) {
          entry.action = 'keep'
          entry.destructive = false
          entry.newerThanPin = true
          delete entry.direction
        }
      }
    }
    actions.push(entry)
  }
  // Adoption removals go last: every install/version-change above (including the provider's own
  // install) has already been queued, so the carrier is in place before a member it supersedes is
  // uninstalled. `supersededBy` lets the executor skip a removal whose provider failed to install.
  actions.push(...migrationActions)
  // Explicit removals: only installed registry packages, never machine-local dev links,
  // and never anything the manifest did not name.
  const removeBlockers = []
  for (const name of normalized.remove) {
    if (Object.prototype.hasOwnProperty.call(local, name)) {
      removeBlockers.push(`Cannot remove machine-local development package ${name}`)
      continue
    }
    if (normalized.packages.some((p) => p.name === name)) {
      removeBlockers.push(`${name} cannot be both installed and removed`)
      continue
    }
    const current = installed[name]
    if (current == null) {
      skipped.push({ name, reason: 'not-installed', action: 'remove' })
      continue
    }
    actions.push({ name, current, action: 'remove', destructive: true })
  }
  const invalidPackages = normalized.packages.filter((item) => {
    if (!item.spec.startsWith(`${item.name}@`)) return true
    return !requestedVersion(item.spec, item.name)
  }).map((item) => item.name)
  const requiredDsh = normalized.dsh.version || null
  const dshMismatch = Boolean(requiredDsh && dshVersion && requiredDsh !== dshVersion)
  const missingDshVersion = Boolean(requiredDsh && !dshVersion)
  const unsupportedRequired = platform === 'unsupported' && normalized.packages.some((p) => p.required)
  return {
    manifest: normalized,
    platform,
    dsh: { required: requiredDsh, current: dshVersion ?? null, mismatch: dshMismatch },
    actions,
    skipped,
    localPackages: Object.entries(local).map(([name, spec]) => ({ name, spec })),
    ready: !unsupportedRequired && !invalidPackages.length && !dshMismatch && !missingDshVersion && !removeBlockers.length && !actions.some((a) => a.action === 'version-change' && !allowUpgrade),
    blockers: [
      ...(unsupportedRequired ? ['Unsupported operating system'] : []),
      ...invalidPackages.map((name) => `${name} must use an exact package@version registry spec`),
      ...(dshMismatch ? [`DSH ${requiredDsh} required, found ${dshVersion}`] : []),
      ...(missingDshVersion ? [`Cannot verify required DSH version ${requiredDsh}`] : []),
      ...removeBlockers,
      ...actions.filter((a) => a.action === 'version-change' && !allowUpgrade).map((a) => `${a.name} requires an explicit version change confirmation`),
    ],
  }
}

export function createEnvironmentManifest({ name, dshVersion, packages, bundles = [], platform = detectPlatform() }) {
  if (!Array.isArray(packages)) throw new TypeError('packages must be an array')
  return normalizeEnvironmentManifest({
    schemaVersion: 1,
    name: name || 'Exported DSH profile',
    dsh: dshVersion ? { version: dshVersion } : {},
    packages: packages.map((p) => ({
      name: p.name,
      spec: p.spec,
      platforms: p.platforms || ['windows', 'macos', 'linux'],
      required: p.required !== false,
      optional: p.optional === true,
      // Exporting a profile must not turn "the framework already ships this" into "install it
      // again": the provider flag survives the round trip.
      provider: p.provider === true,
    })),
    bundles,
  })
}

/**
 * Which manifest members an installed provider bundle already carries.
 *
 * A provider (the environment framework) declares its own payload in its package.json:
 * `dsh.framework.members`. That declaration — not a second list in this manifest — is the truth
 * about what it ships, so the manager can never drift from the framework and a member added to
 * the framework is automatically understood as provided.
 *
 * `installed` is the profile's declared dependency map (name -> spec, as read from package.json);
 * a provider that is declared but not on disk contributes nothing, and a member whose package is
 * still installed top-level is reported by the planner as a duplicate.
 */
export function providedMembers({ packages = [], installed = {}, readPackage } = {}) {
  const provided = new Map()
  for (const item of packages) {
    if (item.provider !== true) continue
    if (!Object.prototype.hasOwnProperty.call(installed, item.name)) continue
    if (installed[item.name] == null) continue
    let pkg = null
    try {
      pkg = readPackage ? readPackage(item.name) : null
    } catch {
      pkg = null
    }
    const members = pkg?.dsh?.framework?.members
    if (!Array.isArray(members)) continue
    for (const member of members) {
      if (typeof member !== 'string') continue
      const name = member.trim()
      if (name && !provided.has(name)) provided.set(name, item.name)
    }
  }
  return provided
}
