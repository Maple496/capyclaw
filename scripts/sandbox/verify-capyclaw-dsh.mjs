#!/usr/bin/env node
/** Real bundled dsh/Cordis activation of capyclaw in a fresh DSH_HOME.
 * Packs the current local CapyClaw source + its foundation/plugin-kit deps + a probe,
 * boots an isolated profile, and asserts CapyClaw activates and its read-only tools
 * detect the host OS and stay preview-only. No publishing, no user-profile mutation.
 * Evidence retained under dist/verification. Select the installed CLI with DSH_CLI.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { discoverDshCli, cliCommand, assertCleanStartupDiagnostics } from './verify-dsh.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')

async function waitFor(check, timeout = 120000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(100)
  }
  throw new Error(`Timed out after ${timeout}ms`)
}

export async function verifyCapyclawDsh({ root = ROOT, env = process.env, timeout = 120000 } = {}) {
  const base = path.join(root, 'dist', 'verification')
  fs.mkdirSync(base, { recursive: true })
  const runDir = fs.mkdtempSync(path.join(base, 'capyclaw-dsh-'))
  const summaryPath = path.join(runDir, 'summary.json')
  const home = path.join(runDir, 'isolated home')
  const profileName = `capyclaw-${randomUUID()}`
  const profile = path.join(home, 'profiles', profileName)
  const tarballsDir = path.join(runDir, 'tarballs')
  const probeDir = path.join(runDir, 'probe-source')
  const stateFile = path.join(runDir, 'probe-state.json')
  const stopFile = path.join(runDir, 'request-stop')
  const tmp = path.join(runDir, 'tmp')
  for (const dir of [home, tarballsDir, probeDir, tmp]) fs.mkdirSync(dir, { recursive: true })
  const childEnv = { ...env, DSH_HOME: home, DSH_DISCOVERY_FILE: path.join(home, 'services.json'), DSH_TELEMETRY_DISABLED: '1', TEMP: tmp, TMP: tmp, TMPDIR: tmp }
  const summary = {
    schemaVersion: 1, status: 'running', ok: false, startedAt: new Date().toISOString(),
    runDir, home, profile, profileName, artifactMode: 'current-local-source-tarballs',
    coverage: { realCordisActivation: false, capyclawToolsRegistered: false, osDetection: false, previewReadOnly: false, crossPlatformPlanning: false, wizardApi: false, healthEnable: false, activate: false, lifecycle: false, liveInstall: false, liveUpgrade: false, liveRemove: false, fullAssembly: false },
    steps: [],
  }
  const persist = () => fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
  persist()
  console.log(`CapyClaw real-dsh evidence: ${runDir}`)
  let boot, bootExit, outFd, errFd
  const step = (label, command, args, cwd = root, shell = false) => {
    const prefix = `${String(summary.steps.length + 1).padStart(2, '0')}-${label}`
    const item = { label, command, args, cwd, stdoutLog: path.join(runDir, `${prefix}.stdout.log`), stderrLog: path.join(runDir, `${prefix}.stderr.log`) }
    summary.steps.push(item)
    persist()
    const stdout = fs.openSync(item.stdoutLog, 'w'), stderr = fs.openSync(item.stderrLog, 'w')
    let result
    try { result = spawnSync(command, args, { cwd, env: childEnv, shell, timeout, stdio: ['ignore', stdout, stderr] }) }
    finally { fs.closeSync(stdout); fs.closeSync(stderr) }
    Object.assign(item, { exitCode: result.status, signal: result.signal, error: result.error?.message || null, ok: result.status === 0 && !result.error && !result.signal })
    persist()
    console.log(`${item.ok ? 'PASS' : 'FAIL'} ${label}`)
    if (!item.ok) throw new Error(`${label} failed: ${item.error || item.exitCode}; ${fs.readFileSync(item.stderrLog, 'utf8').slice(-3000)}`)
    return fs.readFileSync(item.stdoutLog, 'utf8')
  }
  try {
    const cli = discoverDshCli(env)
    summary.cli = cli
    const cliStep = (label, args) => { const command = cliCommand(cli, args); return step(label, command.command, command.args, runDir, command.shell) }
    cliStep('cli-version', ['--version'])
    cliStep('initialize-shipped-web-template', ['--profile', profileName, '--from-default-profile', 'web', '--dump-default-config'])
    if (!fs.existsSync(NPM_CLI)) throw new Error(`npm CLI not found: ${NPM_CLI}`)

    // Pack current CapyClaw source + its declared deps + the probe.
    const probeName = '@capyclaw/capyclaw-local-probe'
    fs.copyFileSync(path.join(root, 'scripts/sandbox/capyclaw-probe.mjs'), path.join(probeDir, 'plugin.mjs'))
    fs.writeFileSync(path.join(probeDir, 'package.json'), JSON.stringify({
      name: probeName, version: '0.0.0', private: true, type: 'module', main: './plugin.mjs',
      files: ['plugin.mjs', 'cordis.patch.yml'], dependencies: {},
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }, null, 2))
    fs.writeFileSync(path.join(probeDir, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'capyclaw-probe', name: probeName, config: { stateFile, stopFile, profileDir: profile, ...(env.CAPYCLAW_STRESS === '1' ? { stress: { iterations: 150, concurrency: 24 } } : {}), ...(env.CAPYCLAW_LIVE === '1' ? { live: { name: 'billion-context', installVersion: '0.1.215', upgradeVersion: '0.1.216' } } : {}), ...(env.CAPYCLAW_FULL === '1' ? { full: true } : {}) } }] }]))
    summary.stressMode = env.CAPYCLAW_STRESS === '1'
    summary.liveMode = env.CAPYCLAW_LIVE === '1'
    summary.fullMode = env.CAPYCLAW_FULL === '1'
    if (summary.liveMode) timeout = Math.max(timeout, 900000)
    if (summary.fullMode) timeout = Math.max(timeout, 3600000)

    const packageDirs = [
      path.join(root, 'layers/l0-foundation/capyclaw-plugin-kit'),
      path.join(root, 'layers/l0-foundation/capyclaw-foundation'),
      path.join(root, 'artifacts/framework/package'), // 框架（先 npm run assemble:framework）：2026-12-09 起顶栏标签宿主/文件中心是它的成员，原 capyclaw app 套件已退役
      probeDir,
    ]
    const tarballs = []
    summary.artifacts = []
    for (const [index, dir] of packageDirs.entries()) {
      const output = step(`pack-${index + 1}`, process.execPath, [NPM_CLI, 'pack', '--ignore-scripts', '--json', '--pack-destination', tarballsDir], dir)
      const packed = JSON.parse(output)[0]
      const tarball = path.join(tarballsDir, packed.filename)
      assert.ok(fs.existsSync(tarball))
      tarballs.push(tarball)
      summary.artifacts.push({ name: packed.name, version: packed.version, integrity: packed.integrity, tarball })
    }

    // Activate the framework (env manager `capyclaw` is one of its members) + probe as bundles;
    // base rows mirror the shipped QA profile.
    const bundles = ['@capyclaw/framework', probeName]
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: `dsh-profile-${profileName}`, private: true, dsh: { profile: { bundles } }, dependencies: {} }, null, 2))
    const patches = [{ insert: [
      { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', config: { includeRuntimeContext: false } },
      { id: 'tools', name: '@deepseek-ai/dsh-tools' },
      { id: 'skill', name: '@deepseek-ai/dsh-skill' },
      { id: 'plugin-manager', name: '@deepseek-ai/dsh-plugin-manager' },
    ] }]
    fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), JSON.stringify(patches, null, 2))
    step('install-all-local-artifacts', process.execPath, [NPM_CLI, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', ...tarballs], profile)
    step('dependency-tree', process.execPath, [NPM_CLI, 'ls', '--all'], profile)
    // Optionally force the wizard's pnpm adds onto a specific registry (e.g. npmmirror,
    // as used by devices in China) to reproduce registry-specific assembly failures.
    if (env.CAPYCLAW_REGISTRY) {
      fs.writeFileSync(path.join(profile, '.npmrc'), `registry=${env.CAPYCLAW_REGISTRY}\n`)
      summary.registryOverride = env.CAPYCLAW_REGISTRY
    }
    for (const artifact of summary.artifacts) {
      const installed = JSON.parse(fs.readFileSync(path.join(profile, 'node_modules', ...artifact.name.split('/'), 'package.json'), 'utf8'))
      assert.equal(installed.name, artifact.name)
      assert.equal(installed.version, artifact.version)
    }
    cliStep('composed-profile', ['--profile', profileName, '--dump-config'])

    const command = cliCommand(cli, ['--profile', profileName])
    const bootStep = { label: 'capyclaw-real-dsh-activation', command: command.command, args: command.args, stdoutLog: path.join(runDir, 'activation.stdout.log'), stderrLog: path.join(runDir, 'activation.stderr.log'), status: 'running' }
    summary.steps.push(bootStep)
    persist()
    outFd = fs.openSync(bootStep.stdoutLog, 'w'); errFd = fs.openSync(bootStep.stderrLog, 'w')
    boot = spawn(command.command, command.args, { cwd: runDir, env: childEnv, shell: command.shell, windowsHide: true, stdio: ['ignore', outFd, errFd] })
    bootExit = new Promise((resolve) => { boot.once('error', (error) => resolve({ code: null, error: error.message })); boot.once('exit', (code, signal) => resolve({ code, signal })) })
    const readState = () => fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null
    const state = await waitFor(() => {
      if (boot.exitCode !== null) throw new Error(`dsh exited before readiness (${boot.exitCode}): ${fs.readFileSync(bootStep.stderrLog, 'utf8').slice(-3000)}`)
      const current = readState()
      if (current?.status === 'failed') throw new Error(current.error || 'probe failed')
      return current?.status === 'ready' ? current : null
    }, timeout)
    const startupDiagnostics = `${fs.readFileSync(bootStep.stdoutLog, 'utf8')}\n${fs.readFileSync(bootStep.stderrLog, 'utf8')}`
    assertCleanStartupDiagnostics(startupDiagnostics)
    Object.assign(summary.coverage, { realCordisActivation: true, capyclawToolsRegistered: true, osDetection: true, previewReadOnly: true, crossPlatformPlanning: true })
    fs.writeFileSync(stopFile, 'parent assertions complete\n')
    const exit = await Promise.race([bootExit, delay(timeout, null, { ref: false }).then(() => { throw new Error('dsh awaited shutdown timed out') })])
    assert.equal(exit.code, 0, `dsh exit: ${JSON.stringify(exit)}`)
    const final = readState()
    assert.equal(final.status, 'cleaned', final.error)
    assert.deepEqual(final.phases, ['start', 'stop'])
    summary.coverage.lifecycle = true
    if (final.stress) summary.coverage.stress = true
    if (final.diagnostics?.wizardApi === true) summary.coverage.wizardApi = true
    if (final.diagnostics?.healthEnable?.ok === true) summary.coverage.healthEnable = true
    if (final.diagnostics?.activate?.ok === true || final.diagnostics?.full?.activate?.ok === true) summary.coverage.activate = true
    if (final.diagnostics?.liveInstall === true) summary.coverage.liveInstall = true
    if (final.diagnostics?.liveUpgrade === true) summary.coverage.liveUpgrade = true
    if (final.diagnostics?.liveRemove === true) summary.coverage.liveRemove = true
    if (final.diagnostics?.fullAssembly === true) summary.coverage.fullAssembly = true
    Object.assign(bootStep, { status: 'passed', ok: true, exitCode: exit.code })
    summary.probe = final
    summary.status = 'passed'; summary.ok = true
  } catch (error) {
    summary.status = 'failed'; summary.error = error.stack || String(error)
    console.error(summary.error)
  } finally {
    if (boot && boot.exitCode === null && boot.signalCode === null) {
      fs.writeFileSync(stopFile, 'failure cleanup requested\n')
      const done = await Promise.race([bootExit, delay(15000, null, { ref: false }).then(() => null)])
      if (!done) {
        summary.forcedCleanup = true
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(boot.pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 })
        else boot.kill('SIGTERM')
        await Promise.race([bootExit, delay(5000)])
      }
    }
    if (outFd !== undefined) fs.closeSync(outFd)
    if (errFd !== undefined) fs.closeSync(errFd)
    const activation = summary.steps.find((item) => item.label === 'capyclaw-real-dsh-activation')
    if (activation && !activation.ok) {
      activation.status = 'failed'; activation.ok = false
      activation.exitCode = boot?.exitCode ?? null
      activation.signal = boot?.signalCode || null
      activation.error = summary.error || 'activation did not complete'
    }
    summary.finishedAt = new Date().toISOString()
    persist()
  }
  console.log(`CapyClaw real-dsh activation: ${summary.ok ? 'PASS' : 'FAIL'}. Summary: ${summaryPath}`)
  return { ...summary, summaryPath, exitCode: summary.ok ? 0 : 1 }
}

export async function main(args = process.argv.slice(2)) {
  if (args.length) throw new Error(`Unsupported arguments: ${args.join(' ')}. Select the installed CLI with DSH_CLI.`)
  return (await verifyCapyclawDsh()).exitCode
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => { process.exitCode = code }).catch((error) => { console.error(error.stack || error); process.exitCode = 1 })
}
