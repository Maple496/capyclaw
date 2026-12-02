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
    return {
      name: item.name,
      spec: item.spec,
      platforms: [...new Set(platforms)],
      required: item.required !== false,
      optional: item.optional === true,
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

export function planEnvironment({ manifest, platform = detectPlatform(), installed = {}, local = {}, dshVersion, allowUpgrade = false, allowDowngrade = false }) {
  const normalized = normalizeEnvironmentManifest(manifest)
  const actions = []
  const skipped = []
  for (const item of normalized.packages) {
    // Machine-local development dependencies (link:/file:/path) are sacred:
    // never replace them with registry versions, even with allowUpgrade=true.
    if (Object.prototype.hasOwnProperty.call(local, item.name)) {
      actions.push({ ...item, current: local[item.name], action: 'keep', local: true, destructive: false })
      continue
    }
    if (!item.platforms.includes(platform)) {
      skipped.push({ name: item.name, reason: 'unsupported-platform', platforms: item.platforms })
      continue
    }
    const current = installed[item.name]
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
    })),
    bundles,
  })
}
