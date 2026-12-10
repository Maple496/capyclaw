#!/usr/bin/env node
/** Real bundled dsh/Cordis activation of @capyclaw/framework, in a fresh DSH_HOME.
 * Installs from the npm registry — or from a local tarball (`--tarball <path>` / CAPYCLAW_FRAMEWORK_TARBALL,
 * used by scripts/release/release-framework.mjs to verify an unpublished build) — into a disposable
 * profile and boots the real CLI three times:
 *   A) framework alone            — every declared row activates, member tools answer;
 *   (every phase sits on the dsh "web" default profile — dsh-base + dsh-web-app — like a real install)
 *   B) framework + app suites     — domain tool faces + routing cards appear, base services stay single;
 *   C) one suite removed          — the framework is untouched by an app's uninstall.
 * Read-only towards the user's profile: the disposable home lives in the OS temp dir, its summary copy
 * under dist/verification. Needs network. Evidence: dist/verification/<run>.json. Select the CLI with DSH_CLI.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { discoverDshCli, cliCommand } from './verify-dsh.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
const PROBE_NAME = '@capyclaw/capyclaw-framework-probe'

// Published app suites (exact pins) and the entry tool + routing domain each must contribute.
// `@capyclaw/capyclaw-suite` is retired (2026-12-09): its two workbenches — the top-bar tab host
// and the file center — are framework members now, so file_put belongs to phase A, not to a suite.
const SUITES = [
  { name: '@capyclaw/ppt-suite', version: '2.5.82', tool: 'ppt_capabilities', domain: 'ppt' },
  { name: '@capyclaw/browser-suite', version: '0.2.51', tool: 'browser_capabilities', domain: 'browser' },
  { name: '@capyclaw/canvas-suite', version: '0.3.54', tool: 'canvas_capabilities', domain: 'canvas' },
  { name: '@capyclaw/rsp-suite', version: '0.1.8', tool: 'rsp_capabilities', domain: 'rsp' },
  { name: '@capyclaw/mail-suite', version: '0.1.1', tool: 'mail_status', domain: 'mail' },
  { name: '@capyclaw/wall-suite', version: '0.1.6', tool: null, domain: null },
]
const BASE_SERVICES = ['@capyclaw/foundation', '@capyclaw/tool-host', '@capyclaw/service-host', '@capyclaw/asset-service', '@capyclaw/service-broker', '@capyclaw/editor-host']
const REMOVED_SUITE = '@capyclaw/wall-suite'
// `capyclaw_status` answers with the manager's platform vocabulary (windows/macos/linux), not
// `process.platform` (win32/darwin/linux). Hardcoding 'windows' made this phase fail on macOS —
// the very platform where the tab host used to go missing, so it looked like a product defect.
const HOST_PLATFORM = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'

async function waitFor(check, timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(100)
  }
  throw new Error(`Timed out after ${timeout}ms`)
}

/** 源码里框架的版本：不传 --version 时跟随 package.json，避免写死版本与升版漂移。 */
function frameworkVersionFromSource(root) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'layers', 'l0-foundation', 'capyclaw-framework', 'package.json'), 'utf8'))
    return pkg.version
  } catch {
    return '0.1.0'
  }
}

export async function verifyFrameworkDsh({ root = ROOT, env = process.env, frameworkVersion = env.CAPYCLAW_FRAMEWORK_VERSION || frameworkVersionFromSource(root), frameworkTarball = env.CAPYCLAW_FRAMEWORK_TARBALL || null } = {}) {
  const stepTimeout = 900000
  const bootTimeout = 240000
  // The disposable home MUST live outside the repository: Node resolves packages by walking
  // parent directories, so a profile inside the repo would silently borrow the repo's own
  // node_modules and never exercise the published package.
  const base = path.join(root, 'dist', 'verification')
  fs.mkdirSync(base, { recursive: true })
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-framework-dsh-'))
  const summaryPath = path.join(base, `${path.basename(runDir)}.json`)
  const home = path.join(runDir, 'isolated home')
  const profileName = `framework-${randomUUID()}`
  const profile = path.join(home, 'profiles', profileName)
  const probeDir = path.join(runDir, 'probe-source')
  const tmp = path.join(runDir, 'tmp')
  for (const dir of [home, probeDir, tmp]) fs.mkdirSync(dir, { recursive: true })
  const childEnv = { ...env, DSH_HOME: home, DSH_DISCOVERY_FILE: path.join(home, 'services.json'), DSH_TELEMETRY_DISABLED: '1', TEMP: tmp, TMP: tmp, TMPDIR: tmp, NODE_OPTIONS: '--no-warnings' }
  // Nothing may leak in from the host session running this script: its profile, its web URL, its session.
  for (const key of Object.keys(childEnv)) if (/^DSH_(PROFILE|WEB_URL|SESSION_ID|SHELL)/.test(key)) delete childEnv[key]
  // `file:` tarball keeps the three boots identical while the build is still local.
  const tarball = frameworkTarball ? path.resolve(root, frameworkTarball) : null
  if (tarball && !fs.existsSync(tarball)) throw new Error(`framework tarball not found: ${tarball}`)
  const frameworkSpec = tarball ? `file:${tarball}` : `@capyclaw/framework@${frameworkVersion}`
  const summary = {
    schemaVersion: 1, status: 'running', ok: false, startedAt: new Date().toISOString(),
    runDir, home, profile, profileName,
    framework: tarball ? `@capyclaw/framework (local tarball ${path.basename(tarball)})` : `@capyclaw/framework@${frameworkVersion}`,
    frameworkTarball: tarball,
    artifactMode: tarball ? 'local-tarball' : 'published-registry-packages', suites: SUITES.map((s) => `${s.name}@${s.version}`),
    phases: {}, failures: [], steps: [],
  }
  const persist = () => fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
  persist()
  console.log(`framework real-dsh evidence: ${runDir}`)

  const step = (label, args, cwd = runDir) => {
    const prefix = `${String(summary.steps.length + 1).padStart(2, '0')}-${label.replace(/[^\w.-]+/g, '-')}`
    const item = { label, cwd, stdoutLog: path.join(runDir, `${prefix}.stdout.log`), stderrLog: path.join(runDir, `${prefix}.stderr.log`) }
    summary.steps.push(item); persist()
    const stdout = fs.openSync(item.stdoutLog, 'w'), stderr = fs.openSync(item.stderrLog, 'w')
    let result
    try { result = spawnSync(process.execPath, [NPM_CLI, ...args], { cwd, env: childEnv, timeout: stepTimeout, stdio: ['ignore', stdout, stderr] }) }
    finally { fs.closeSync(stdout); fs.closeSync(stderr) }
    Object.assign(item, { exitCode: result.status, error: result.error?.message || null, ok: result.status === 0 && !result.error })
    persist()
    console.log(`${item.ok ? 'PASS' : 'FAIL'} ${label}`)
    if (!item.ok) throw new Error(`${label} failed: ${item.error || item.exitCode}; ${fs.readFileSync(item.stderrLog, 'utf8').slice(-3000)}`)
    return fs.readFileSync(item.stdoutLog, 'utf8')
  }
  const cliStep = (label, args) => {
    const cli = discoverDshCli(env)
    summary.cli = cli
    const command = cliCommand(cli, args)
    const prefix = `${String(summary.steps.length + 1).padStart(2, '0')}-${label}`
    const item = { label, command: command.command, args, stdoutLog: path.join(runDir, `${prefix}.stdout.log`), stderrLog: path.join(runDir, `${prefix}.stderr.log`) }
    summary.steps.push(item); persist()
    const stdout = fs.openSync(item.stdoutLog, 'w'), stderr = fs.openSync(item.stderrLog, 'w')
    let result
    try { result = spawnSync(command.command, command.args, { cwd: runDir, env: childEnv, shell: command.shell, timeout: stepTimeout, stdio: ['ignore', stdout, stderr] }) }
    finally { fs.closeSync(stdout); fs.closeSync(stderr) }
    Object.assign(item, { exitCode: result.status, ok: result.status === 0 && !result.error })
    persist()
    console.log(`${item.ok ? 'PASS' : 'FAIL'} ${label}`)
    if (!item.ok) throw new Error(`${label} failed: exit ${result.status}; ${fs.readFileSync(item.stderrLog, 'utf8').slice(-3000)}`)
    return fs.readFileSync(item.stdoutLog, 'utf8')
  }

  const manifestPath = path.join(profile, 'package.json')
  // Only the bundle selection is ours; whatever npm recorded under dependencies stays intact.
  /** Bundle selection = the base `dsh` initialised, then our packages on top (a user never replaces the base). */
  const setBundles = (appBundles) => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dsh = { ...manifest.dsh, profile: { ...(manifest.dsh?.profile || {}), bundles: [...summary.baseBundles, '@capyclaw/framework', ...appBundles] } }
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  }
  const patchPath = path.join(profile, 'cordis.patch.yml')
  const writePatch = (config) => fs.writeFileSync(patchPath, JSON.stringify([{ insert: [
    { id: 'framework-probe', name: PROBE_NAME, config },
  ] }], null, 2))

  // One real boot of the installed profile; returns the probe's inventory.
  const boot = async (phase, extraConfig = {}) => {
    const stateFile = path.join(runDir, `probe-state.${phase}.json`)
    const stopFile = path.join(runDir, `request-stop.${phase}`)
    for (const file of [stateFile, stopFile]) fs.rmSync(file, { force: true })
    // Enable first, then install: this is the order a user experiences (bundle listed, packages fetched).
    setBundles(extraConfig.bundles)
    if (extraConfig.remove?.length) step(`npm-uninstall-${phase}`, ['uninstall', '--ignore-scripts', '--no-audit', '--no-fund', ...extraConfig.remove], profile)
    if (extraConfig.install?.length) step(`npm-install-${phase}`, ['install', '--ignore-scripts', '--no-audit', '--no-fund', ...extraConfig.install], profile)
    summary.phases[`deps-${phase}`] = { profileDependencies: JSON.parse(fs.readFileSync(manifestPath, 'utf8')).dependencies || {} }
    step(`npm-ls-${phase}`, ['ls', '--all', '--depth=0'], profile)
    cliStep(`composed-profile-${phase}`, ['--profile', profileName, '--dump-config'])
    writePatch({ stateFile, stopFile, phase, knownTools: extraConfig.knownTools || [], callTool: extraConfig.callTool || null })

    const cli = discoverDshCli(env)
    // --no-open: this is a throwaway host on the user's machine, it must not pop a browser window.
    const command = cliCommand(cli, ['--profile', profileName, '--no-open'])
    const log = { stdout: path.join(runDir, `boot.${phase}.stdout.log`), stderr: path.join(runDir, `boot.${phase}.stderr.log`) }
    const outFd = fs.openSync(log.stdout, 'w'), errFd = fs.openSync(log.stderr, 'w')
    const child = spawn(command.command, command.args, { cwd: runDir, env: childEnv, shell: command.shell, windowsHide: true, stdio: ['ignore', outFd, errFd] })
    const exited = new Promise((resolve) => { child.once('error', (error) => resolve({ code: null, error: error.message })); child.once('exit', (code, signal) => resolve({ code, signal })) })
    const readState = () => fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null
    try {
      const state = await waitFor(() => {
        if (child.exitCode !== null) throw new Error(`dsh exited before readiness in phase ${phase} (exit ${child.exitCode}):\n${fs.readFileSync(log.stderr, 'utf8').slice(-4000)}`)
        const current = readState()
        if (current?.status === 'failed') throw new Error(`probe failed in phase ${phase}: ${current.error}`)
        return current?.status === 'ready' ? current : null
      }, bootTimeout)
      fs.writeFileSync(stopFile, 'assertions complete\n')
      const exit = await Promise.race([exited, delay(60000, null, { ref: false }).then(() => { throw new Error(`dsh in phase ${phase} did not shut down`) })])
      const output = `${fs.readFileSync(log.stdout, 'utf8')}\n${fs.readFileSync(log.stderr, 'utf8')}`
      return { state, output, exit }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        fs.writeFileSync(stopFile, 'failure cleanup requested\n')
        const done = await Promise.race([exited, delay(15000, null, { ref: false }).then(() => null)])
        if (!done) {
          summary.forcedCleanup = true
          if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 })
          else child.kill('SIGTERM')
        }
      }
      fs.closeSync(outFd); fs.closeSync(errFd)
    }
  }

  const activeEntries = (state) => state.diagnostics.plugins.filter((p) => p.fiberPhase === 'active')
  const isModule = (entry, packageName) => {
    const module = String(entry.moduleName || '')
    return module === packageName || module.endsWith(`/node_modules/${packageName}/`) || module.endsWith(`\\node_modules\\${packageName}\\`)
  }
  const bundleOf = (state, name) => state.diagnostics.bundles.find((b) => b.name === name)
  // Every row a bundle declared must point at an entry that is really running.
  const rowFailures = (state, name) => {
    const bundle = bundleOf(state, name)
    if (!bundle) return [`bundle ${name} not listed by pluginManager`]
    const byEntry = new Map(state.diagnostics.plugins.map((p) => [p.entryId, p]))
    const failed = []
    for (const row of bundle.rows) {
      const entry = row.entryId ? byEntry.get(row.entryId) : null
      if (!entry) failed.push(`row ${row.rowId ?? '?'} (${row.moduleName ?? '?'}) has no live entry`)
      else if (entry.fiberPhase !== 'active') failed.push(`row ${row.rowId} is ${entry.fiberPhase}${entry.diagnostic ? `: ${entry.diagnostic}` : ''}`)
    }
    return failed
  }

  try {
    cliStep('cli-version', ['--version'])
    cliStep('initialize-profile', ['--profile', profileName, '--from-default-profile', 'web', '--dump-default-config'])
    summary.baseBundles = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).dsh?.profile?.bundles
    if (!summary.baseBundles?.length) throw new Error(`dsh initialised profile ${profileName} without base bundles`)
    if (!fs.existsSync(NPM_CLI)) throw new Error(`npm CLI not found: ${NPM_CLI}`)

    // Probe plugin: a private tarball, packed once and installed next to the registry packages.
    fs.copyFileSync(path.join(root, 'scripts/sandbox/framework-probe.mjs'), path.join(probeDir, 'plugin.mjs'))
    fs.writeFileSync(path.join(probeDir, 'package.json'), JSON.stringify({
      name: PROBE_NAME, version: '0.0.0', private: true, type: 'module', main: './plugin.mjs', files: ['plugin.mjs'],
    }, null, 2))
    const packed = JSON.parse(step('pack-probe', ['pack', '--ignore-scripts', '--json', '--pack-destination', runDir], probeDir))[0]
    const probeTarball = path.join(runDir, packed.filename)

    // ---- Phase A: framework alone -------------------------------------------------------------
    const frameworkDir = path.join(profile, 'node_modules', '@capyclaw', 'framework')
    // Exactly what a user types: one package — from the registry, or the tarball under test.
    step('npm-install-framework', ['install', '--ignore-scripts', '--no-audit', '--no-fund', frameworkSpec, `file:${probeTarball}`], profile)
    const expected = JSON.parse(fs.readFileSync(path.join(frameworkDir, 'framework.json'), 'utf8'))
    summary.expectedRows = expected.rows.map((r) => r.id)
    const knownTools = ['capyclaw_status', 'capyclaw_manifest', 'capyclaw_health', 'file_put', ...SUITES.filter((s) => s.tool).map((s) => s.tool)]
    const a = await boot('A-framework-only', { bundles: [], install: [`file:${probeTarball}`], knownTools, callTool: 'capyclaw_status' })
    const A = { failures: a.exit.code === 0 ? [] : [`host exited with code ${a.exit.code}`] }
    summary.phases.A = A
    A.pluginsActive = activeEntries(a.state).length
    A.bundleCount = a.state.diagnostics.bundles.length
    A.failures.push(...rowFailures(a.state, '@capyclaw/framework'))
    const bundleA = bundleOf(a.state, '@capyclaw/framework')
    A.rows = bundleA?.rows.length ?? 0
    if (A.rows !== expected.rows.length) A.failures.push(`framework bundle lists ${A.rows} rows, cordis.patch.yml declares ${expected.rows.length}`)
    A.failedEntries = a.state.diagnostics.plugins.filter((p) => p.fiberPhase === 'failed')
    if (A.failedEntries.length) A.failures.push(`${A.failedEntries.length} plugin entries failed to activate`)
    A.capyclawTools = a.state.diagnostics.knownTools
    if (!a.state.diagnostics.knownTools.capyclaw_status) A.failures.push('framework member `capyclaw` did not register capyclaw_status')
    A.toolCall = a.state.diagnostics.toolCall
    if (a.state.diagnostics.toolCall?.result?.platform !== HOST_PLATFORM) A.failures.push(`capyclaw_status did not answer through the framework: ${JSON.stringify(a.state.diagnostics.toolCall)}`)
    A.routings = a.state.diagnostics.toolHost.routings || null
    A.toolHostPresent = a.state.diagnostics.toolHost.present
    if (!A.toolHostPresent) A.failures.push('toolHost service missing with framework alone')
    A.frameworkTools = Object.keys(a.state.diagnostics.knownTools).filter((name) => a.state.diagnostics.knownTools[name])
    if (!a.state.diagnostics.knownTools.capyclaw_health) A.failures.push('framework member `capyclaw` did not register capyclaw_health')
    // `file_put` is the file-center member's face; its HTTP side is covered by verify-framework-web.mjs.
    if (!a.state.diagnostics.knownTools.file_put) A.failures.push('framework member `capyclaw-file-center` did not register file_put')
    A.suiteToolsLeaked = SUITES.filter((s) => s.tool && a.state.diagnostics.knownTools[s.tool])
    if (A.suiteToolsLeaked.length) A.failures.push(`app tool faces present without any app suite: ${A.suiteToolsLeaked.map((s) => s.tool).join(', ')}`)

    // ---- Phase B: framework + every published app suite -----------------------------------------
    const suiteSpecs = SUITES.map((s) => `${s.name}@${s.version}`)
    const b = await boot('B-with-suites', { bundles: SUITES.map((s) => s.name), install: suiteSpecs, knownTools, callTool: 'capyclaw_status' })
    const B = { failures: b.exit.code === 0 ? [] : [`host exited with code ${b.exit.code}`], suites: {} }
    summary.phases.B = B
    B.pluginsActive = activeEntries(b.state).length
    B.failures.push(...rowFailures(b.state, '@capyclaw/framework'))
    for (const suite of SUITES) {
      const problems = rowFailures(b.state, suite.name)
      const tool = suite.tool ? b.state.diagnostics.knownTools[suite.tool] : null
      if (suite.tool && !tool) problems.push(`entry tool ${suite.tool} not registered`)
      B.suites[suite.name] = { rows: bundleOf(b.state, suite.name)?.rows.length ?? 0, tool, problems }
      B.failures.push(...problems)
    }
    B.routings = (b.state.diagnostics.toolHost.routings || []).map((r) => r.domain)
    for (const suite of SUITES) if (suite.domain && !B.routings.includes(suite.domain)) B.failures.push(`routing card for domain ${suite.domain} (from ${suite.name}) is missing from the live toolHost`)
    // Base services must be single per process even though several packages ship a copy.
    B.baseServiceCopies = {}
    for (const service of BASE_SERVICES) {
      const entries = activeEntries(b.state).filter((p) => isModule(p, service))
      B.baseServiceCopies[service] = entries.length
      if (entries.length > 1) B.failures.push(`${service} runs ${entries.length} times in one process (AGENTS.md requires a single toolHost)`)
    }
    B.failedEntries = b.state.diagnostics.plugins.filter((p) => p.fiberPhase === 'failed')
    if (B.failedEntries.length) B.failures.push(`${B.failedEntries.length} plugin entries failed to activate`)
    B.notableOutput = b.output.split('\n').filter((line) => /error|warn|fail|duplicate|conflict/i.test(line)).slice(0, 40)

    // ---- Phase C: one app suite removed, framework must be untouched ----------------------------
    const remaining = SUITES.filter((s) => s.name !== REMOVED_SUITE)
    const c = await boot('C-after-removal', { bundles: remaining.map((s) => s.name), remove: [REMOVED_SUITE], knownTools, callTool: 'capyclaw_status' })
    const C = { failures: c.exit.code === 0 ? [] : [`host exited with code ${c.exit.code}`], removed: REMOVED_SUITE }
    summary.phases.C = C
    C.failures.push(...rowFailures(c.state, '@capyclaw/framework'))
    const bundleC = bundleOf(c.state, '@capyclaw/framework')
    if ((bundleC?.rows.length ?? 0) !== expected.rows.length) C.failures.push(`framework rows changed after uninstalling ${REMOVED_SUITE}: ${bundleC?.rows.length}`)
    if (bundleOf(c.state, REMOVED_SUITE)) C.failures.push(`${REMOVED_SUITE} still listed as a bundle after uninstall`)
    if (c.state.diagnostics.toolCall?.result?.platform !== HOST_PLATFORM) C.failures.push('framework member stopped answering after an app uninstall')
    C.pluginsActive = activeEntries(c.state).length

    summary.failures = [...A.failures.map((f) => `A: ${f}`), ...B.failures.map((f) => `B: ${f}`), ...C.failures.map((f) => `C: ${f}`)]
    summary.status = summary.failures.length ? 'failed' : 'passed'
    summary.ok = summary.failures.length === 0
    if (!summary.ok) summary.error = summary.failures.join('\n')
  } catch (error) {
    summary.status = 'failed'; summary.error = error.stack || String(error)
    console.error(summary.error)
  } finally {
    summary.finishedAt = new Date().toISOString()
    persist()
  }
  console.log(`framework real-dsh activation: ${summary.ok ? 'PASS' : 'FAIL'}. Summary: ${summaryPath}`)
  return { ...summary, summaryPath, exitCode: summary.ok ? 0 : 1 }
}

export async function main(args = process.argv.slice(2)) {
  const options = {}
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--tarball' || arg === '--framework-tarball') options.frameworkTarball = args[i += 1]
    else if (arg.startsWith('--tarball=')) options.frameworkTarball = arg.slice('--tarball='.length)
    else if (arg === '--version' || arg === '--framework-version') options.frameworkVersion = args[i += 1]
    else if (arg.startsWith('--version=')) options.frameworkVersion = arg.slice('--version='.length)
    else throw new Error(`Unsupported argument: ${arg}（支持 --tarball <path> / --version <v>，或用 DSH_CLI 选择 CLI）`)
  }
  if (options.frameworkTarball === undefined) delete options.frameworkTarball
  if (options.frameworkVersion === undefined) delete options.frameworkVersion
  return (await verifyFrameworkDsh(options)).exitCode
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => { process.exitCode = code }).catch((error) => { console.error(error.stack || error); process.exitCode = 1 })
}
