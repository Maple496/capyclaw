#!/usr/bin/env node
/**
 * Refresh the dependency manifest pins from the npm registry.
 *
 * The manifest (layers/l4-shell/capyclaw/manifest.js) pins exact versions, which is what makes a
 * fresh profile reproducible. Hand-maintaining those pins is how they went stale (three of them
 * were behind at the time this script was added), so the release flow runs this and only a
 * same-major bump is applied automatically:
 *
 *   - registry newer, same major   -> pin is moved forward
 *   - registry newer, new major    -> REPORTED ONLY; a major jump is a decision, not a chore
 *   - pin newer than registry      -> left alone; it is usually a version bumped locally in this
 *                                     very release and not published yet (never move a pin back)
 *   - package not on the registry  -> reported and skipped (private / not published yet)
 *
 * Dry run by default: prints the table and changes nothing. `--apply` rewrites manifest.js.
 *
 * Usage:
 *   node scripts/release/refresh-manifest-pins.mjs [--apply] [--manifest <file>]
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import fs from 'node:fs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DEFAULT_MANIFEST = path.join(ROOT, 'layers', 'l4-shell', 'capyclaw', 'manifest.js')

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const manifestIdx = args.indexOf('--manifest')
const manifestFile = manifestIdx >= 0 && args[manifestIdx + 1] ? path.resolve(args[manifestIdx + 1]) : DEFAULT_MANIFEST

function parseVersion(version) {
  const m = typeof version === 'string' && version.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] || null, raw: version }
}

function compare(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

function latestOnRegistry(name) {
  // A single command string with shell: true is the only portable way to run npm on Windows
  // (npm is a .cmd shim); the names come from our own manifest, never from user input.
  const quoted = /^[@a-z0-9/._-]+$/i.test(name) ? name : ''
  if (!quoted) return null
  const r = spawnSync(`npm view ${quoted} version --loglevel=silent`, {
    cwd: ROOT,
    encoding: 'utf8',
    shell: true,
  })
  if (r.status !== 0) return null
  const version = String(r.stdout || '').trim()
  return parseVersion(version) ? version : null
}

async function main() {
  const mod = await import(pathToFileURL(manifestFile).href + '?t=' + Date.now())
  const manifest = mod.MANIFEST
  if (!manifest || !Array.isArray(manifest.packages)) throw new Error(`No MANIFEST.packages in ${manifestFile}`)

  let text = fs.readFileSync(manifestFile, 'utf8')
  const rows = []
  const changes = []
  let checked = 0

  for (const item of manifest.packages) {
    const pinnedRaw = String(item.spec).startsWith(item.name + '@') ? String(item.spec).slice(item.name.length + 1) : null
    const pinned = parseVersion(pinnedRaw)
    if (!pinned) {
      rows.push({ name: item.name, pinned: pinnedRaw || String(item.spec), latest: '-', action: 'skip: not an exact pin' })
      continue
    }
    const latestRaw = latestOnRegistry(item.name)
    if (!latestRaw) {
      rows.push({ name: item.name, pinned: pinned.raw, latest: '-', action: 'skip: not on registry' })
      continue
    }
    checked += 1
    const latest = parseVersion(latestRaw)
    if (latest.prerelease) {
      rows.push({ name: item.name, pinned: pinned.raw, latest: latestRaw, action: 'skip: prerelease' })
      continue
    }
    const cmp = compare(latest, pinned)
    if (cmp === 0) {
      rows.push({ name: item.name, pinned: pinned.raw, latest: latestRaw, action: 'ok' })
      continue
    }
    if (cmp < 0) {
      rows.push({ name: item.name, pinned: pinned.raw, latest: latestRaw, action: 'keep: pin ahead of registry (unpublished bump?)' })
      continue
    }
    if (latest.major !== pinned.major) {
      rows.push({ name: item.name, pinned: pinned.raw, latest: latestRaw, action: `report: major bump ${pinned.major} -> ${latest.major} needs a human` })
      continue
    }
    const from = `spec: '${item.name}@${pinned.raw}'`
    const to = `spec: '${item.name}@${latestRaw}'`
    if (!text.includes(from)) {
      rows.push({ name: item.name, pinned: pinned.raw, latest: latestRaw, action: 'warn: spec literal not found in manifest.js' })
      continue
    }
    text = text.split(from).join(to)
    changes.push({ name: item.name, from: pinned.raw, to: latestRaw })
    rows.push({ name: item.name, pinned: pinned.raw, latest: latestRaw, action: 'bump' })
  }

  const width = rows.reduce((w, r) => Math.max(w, r.name.length), 8)
  console.log(`${apply ? 'APPLY' : 'DRY RUN'}  ${path.relative(ROOT, manifestFile)}  (${checked} checked on registry)`)
  for (const r of rows) console.log(`  ${r.name.padEnd(width)}  ${r.pinned.padEnd(14)} -> ${r.latest.padEnd(14)}  ${r.action}`)

  if (!changes.length) {
    console.log('\nNo pin changes.')
    return
  }
  if (!apply) {
    console.log(`\n${changes.length} pin(s) would move forward. Re-run with --apply to write them.`)
    return
  }
  fs.writeFileSync(manifestFile, text)
  console.log(`\nWrote ${changes.length} pin change(s) to ${path.relative(ROOT, manifestFile)}.`)
}

main().catch((error) => {
  console.error('refresh-manifest-pins failed:', error?.stack || error)
  process.exitCode = 1
})