#!/usr/bin/env node
/** Real `dsh web` host + @capyclaw/framework alone: proves the top-bar tab host and the
 * file center answer over HTTP with the framework installed and nothing else.
 *
 * Regression guard for 2026-12-09: `capyclaw-workbench` (the tab host the top bar reads)
 * and `capyclaw-file-center` used to live in the `@capyclaw/capyclaw-suite` app, so any
 * machine that installed only `@capyclaw/framework` showed "宿主标签服务未就绪，请重启宿主".
 * Both are framework members now; this script fails if either HTTP face is missing.
 *
 * `dsh --profile` headless has no webServer, and both workbenches mount through
 * `ownServer` (requires `os.web`), so the real web host is the only honest probe.
 * Read-only towards the user's profile: fresh DSH_HOME in the OS temp dir; evidence goes
 * to dist/verification. Needs a working DSH CLI (DSH_CLI selects it), no network when
 * `--tarball` points at a local build (framework ships its members in bundledDependencies).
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
const BUNDLE = '@capyclaw/framework'

/** The two faces the top bar depends on. `validate` must see a real, usable payload. */
const ENDPOINTS = [
  {
    path: '/capyclaw/session-tabs/state',
    label: 'session-tabs state (top-bar tab host)',
    validate: (body) => Array.isArray(body?.ids) && typeof body?.rev === 'number' && body?.running !== undefined,
    expected: '{ ids: string[], rev: number, running: {...} }',
  },
  {
    path: '/capyclaw/files/stats',
    label: 'file center stats',
    validate: (body) => body?.ok === true && typeof body?.root === 'string',
    expected: '{ ok: true, root: string, ...stats }',
  },
]

const preview = (body) => JSON.stringify(body)?.slice(0, 400) ?? 'null'

function frameworkVersionFromSource(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'layers/l0-foundation/capyclaw-framework/package.json'), 'utf8')).version
  } catch {
    return '0.1.0'
  }
}

export async function verifyFrameworkWeb({ root = ROOT, env = process.env, frameworkVersion = env.CAPYCLAW_FRAMEWORK_VERSION || frameworkVersionFromSource(root), frameworkTarball = env.CAPYCLAW_FRAMEWORK_TARBALL || null } = {}) {
  const stepTimeout = 600000
  const base = path.join(root, 'dist', 'verification')
  fs.mkdirSync(base, { recursive: true })
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-framework-web-'))
  const summaryPath = path.join(base, `${path.basename(runDir)}.json`)
  const home = path.join(runDir, 'isolated home')
  const profileName = `framework-web-${randomUUID()}`
  const profile = path.join(home, 'profiles', profileName)
  const tmp = path.join(runDir, 'tmp')
  for (const dir of [home, tmp]) fs.mkdirSync(dir, { recursive: true })
  const childEnv = { ...env, DSH_HOME: home, DSH_DISCOVERY_FILE: path.join(home, 'services.json'), DSH_TELEMETRY_DISABLED: '1', TEMP: tmp, TMP: tmp, TMPDIR: tmp, NODE_OPTIONS: '--no-warnings' }
  // Nothing may leak in from the host session running this script.
  for (const key of Object.keys(childEnv)) if (/^DSH_(PROFILE|WEB_URL|SESSION_ID|SHELL)/.test(key)) delete childEnv[key]
  const tarball = frameworkTarball ? path.resolve(root, frameworkTarball) : null
  if (tarball && !fs.existsSync(tarball)) throw new Error(`framework tarball not found: ${tarball}`)
  const frameworkSpec = tarball ? `file:${tarball}` : `${BUNDLE}@${frameworkVersion}`
  const summary = {
    schemaVersion: 1, status: 'running', ok: false, startedAt: new Date().toISOString(),
    runDir, home, profile, profileName,
    framework: tarball ? `${BUNDLE} (local tarball ${path.basename(tarball)})` : `${BUNDLE}@${frameworkVersion}`,
    artifactMode: tarball ? 'local-tarball' : 'published-registry-packages',
    endpoints: [], failures: [], steps: [],
  }
  const persist = () => fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
  persist()
  console.log(`framework real-web evidence: ${runDir}`)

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
    Object.assign(item, { exitCode: result.status, error: result.error?.message || null, ok: result.status === 0 && !result.error })
    persist()
    console.log(`${item.ok ? 'PASS' : 'FAIL'} ${label}`)
    if (!item.ok) throw new Error(`${label} failed: ${item.error || item.exitCode}; ${fs.readFileSync(item.stderrLog, 'utf8').slice(-3000)}`)
    return fs.readFileSync(item.stdoutLog, 'utf8')
  }

  const manifestPath = path.join(profile, 'package.json')
  const setBundles = () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const baseBundles = manifest.dsh?.profile?.bundles || []
    if (!baseBundles.length) throw new Error(`dsh initialised profile ${profileName} without base bundles`)
    manifest.dsh = { ...manifest.dsh, profile: { ...(manifest.dsh?.profile || {}), bundles: [...baseBundles, BUNDLE] } }
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    return baseBundles
  }

  let child = null
  const log = { stdout: path.join(runDir, 'web.stdout.log'), stderr: path.join(runDir, 'web.stderr.log') }
  try {
    cliStep('cli-version', ['--version'])
    cliStep('initialize-profile', ['--profile', profileName, '--from-default-profile', 'web', '--dump-default-config'])
    if (!fs.existsSync(NPM_CLI)) throw new Error(`npm CLI not found: ${NPM_CLI}`)
    // Exactly what a user installs: the framework package on its own.
    step('npm-install-framework', ['install', '--ignore-scripts', '--no-audit', '--no-fund', frameworkSpec], profile)
    summary.baseBundles = setBundles()

    const cli = discoverDshCli(env)
    summary.cli = cli
    // --no-open: a throwaway host on the user's machine must not pop a browser window.
    // 这个 profile 已经是从 shipped `web` 模板初始化的（见 initialize-profile），
    // 所以启动时不再传 `web` 位置参数——那是 profile 名，不是子命令；后面跟的是
    // web 应用自己的参数（`dsh web --help` 列出的那些）。
    const command = cliCommand(cli, ['--profile', profileName, '--host', '127.0.0.1', '--port', '0', '--no-open'])
    fs.writeFileSync(log.stdout, ''); fs.writeFileSync(log.stderr, '')
    const outFd = fs.openSync(log.stdout, 'a'), errFd = fs.openSync(log.stderr, 'a')
    child = spawn(command.command, command.args, { cwd: runDir, env: childEnv, shell: command.shell, windowsHide: true, stdio: ['ignore', outFd, errFd] })
    fs.closeSync(outFd); fs.closeSync(errFd)

    let url = null
    const deadline = Date.now() + 180000
    while (!url && Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`web host exited before listening (${child.exitCode}):\n${fs.readFileSync(log.stderr, 'utf8').slice(-4000)}`)
      const match = fs.readFileSync(log.stdout, 'utf8').match(/http:\/\/127\.0\.0\.1:\d+/)
      if (match) { try { const res = await fetch(match[0], { signal: AbortSignal.timeout(3000) }); if (res.status < 500) url = match[0] } catch { /* not up yet */ } }
      if (!url) await delay(500)
    }
    if (!url) throw new Error(`web host did not advertise a reachable URL:\n${fs.readFileSync(log.stdout, 'utf8').slice(-4000)}`)
    summary.url = url
    persist()
    console.log(`web host: ${url}`)

    // Plugins activate after the listener is up: poll until both faces answer their real shape.
    for (const endpoint of ENDPOINTS) {
      const record = { ...endpoint, validate: undefined, status: null, ok: false, body: null, attempts: 0, error: null }
      summary.endpoints.push(record)
      const until = Date.now() + 90000
      while (Date.now() < until) {
        record.attempts += 1
        try {
          const res = await fetch(new URL(endpoint.path, url), { signal: AbortSignal.timeout(5000) })
          record.status = res.status
          let body = null
          try { body = await res.json() } catch { /* not JSON */ }
          record.body = body
          if (res.status === 200 && endpoint.validate(body)) { record.ok = true; break }
          record.error = `status ${res.status}, body ${preview(body)}`
        } catch (error) {
          record.error = String(error?.message || error)
        }
        await delay(500)
      }
      persist()
      console.log(`${record.ok ? 'PASS' : 'FAIL'} ${endpoint.label} (${record.path}) status ${record.status ?? '-'}`)
      if (!record.ok) summary.failures.push(`${endpoint.path} not ready with framework alone: ${record.error}`)
    }
    summary.status = summary.failures.length ? 'failed' : 'passed'
    summary.ok = summary.failures.length === 0
    if (!summary.ok) summary.error = summary.failures.join('\n')
  } catch (error) {
    summary.status = 'failed'; summary.error = error.stack || String(error)
    summary.failures.push(summary.error)
    console.error(summary.error)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 })
      else child.kill('SIGTERM')
      await delay(500)
    }
    summary.finishedAt = new Date().toISOString()
    persist()
  }
  console.log(`framework real-web faces: ${summary.ok ? 'PASS' : 'FAIL'}. Summary: ${summaryPath}`)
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
  return (await verifyFrameworkWeb(options)).exitCode
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => { process.exitCode = code }).catch((error) => { console.error(error.stack || error); process.exitCode = 1 })
}