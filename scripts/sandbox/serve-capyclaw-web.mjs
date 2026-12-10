#!/usr/bin/env node
/** Serve an ISOLATED dsh web GUI with the capyclaw manager installed, for visual
 * verification of the setup wizard. No probe (the real web host provides webServer
 * natively), no user-profile mutation, no publishing. Everything lives under a fresh
 * DSH_HOME in dist/verification. Boots `dsh --profile X web` on loopback, writes the
 * reachable URL to serve.json, and stays alive until a `request-stop` file appears.
 * Select the installed CLI with DSH_CLI. Drive the printed URL with a browser, then
 * create dist/verification/<runDir>/request-stop to shut it down cleanly.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { discoverDshCli, cliCommand } from './verify-dsh.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')

async function main() {
  const env = process.env
  const base = path.join(ROOT, 'dist', 'verification')
  fs.mkdirSync(base, { recursive: true })
  const runDir = fs.mkdtempSync(path.join(base, 'capyclaw-web-'))
  const home = path.join(runDir, 'isolated home')
  const profileName = `capyclaw-web-${randomUUID()}`
  const profile = path.join(home, 'profiles', profileName)
  const tarballsDir = path.join(runDir, 'tarballs')
  const tmp = path.join(runDir, 'tmp')
  const stopFile = path.join(runDir, 'request-stop')
  const serveInfo = path.join(runDir, 'serve.json')
  for (const dir of [home, tarballsDir, tmp]) fs.mkdirSync(dir, { recursive: true })
  const childEnv = { ...env, DSH_HOME: home, DSH_DISCOVERY_FILE: path.join(home, 'services.json'), DSH_TELEMETRY_DISABLED: '1', TEMP: tmp, TMP: tmp, TMPDIR: tmp }
  const info = { runDir, home, profile, profileName, status: 'setting-up', url: null }
  const persist = () => fs.writeFileSync(serveInfo, `${JSON.stringify(info, null, 2)}\n`)
  persist()
  console.log(`CapyClaw web serve evidence: ${runDir}`)

  const cli = discoverDshCli(env)
  const run = (label, command, args, cwd = ROOT, shell = false) => {
    const r = spawnSync(command, args, { cwd, env: childEnv, shell, timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] })
    if (r.status !== 0) throw new Error(`${label} failed (${r.status}): ${String(r.stderr).slice(-2000)}`)
    console.log(`PASS ${label}`)
    return String(r.stdout)
  }
  const cliRun = (label, args) => { const c = cliCommand(cli, args); return run(label, c.command, c.args, runDir, c.shell) }

  let boot = null, outFd, errFd
  const stdoutLog = path.join(runDir, 'web.stdout.log')
  const stderrLog = path.join(runDir, 'web.stderr.log')
  try {
    cliRun('cli-version', ['--version'])
    cliRun('initialize-shipped-web-template', ['--profile', profileName, '--from-default-profile', 'web', '--dump-default-config'])
    if (!fs.existsSync(NPM_CLI)) throw new Error(`npm CLI not found: ${NPM_CLI}`)

    const packageDirs = [
      path.join(ROOT, 'layers/l0-foundation/capyclaw-plugin-kit'),
      path.join(ROOT, 'layers/l0-foundation/capyclaw-foundation'),
      path.join(ROOT, 'artifacts/framework/package'), // 框架（先 npm run assemble:framework）：2026-12-09 起顶栏标签宿主/文件中心是它的成员
    ]
    const tarballs = []
    for (const [i, dir] of packageDirs.entries()) {
      const out = run(`pack-${i + 1}`, process.execPath, [NPM_CLI, 'pack', '--ignore-scripts', '--json', '--pack-destination', tarballsDir], dir)
      const packed = JSON.parse(out)[0]
      tarballs.push(path.join(tarballsDir, packed.filename))
    }
    // No probe: the real web host supplies webServer. Base rows mirror the QA profile.
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: `dsh-profile-${profileName}`, private: true, dsh: { profile: { bundles: ['@capyclaw/framework'] } }, dependencies: {} }, null, 2))
    fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), JSON.stringify([{ insert: [
      { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', config: { includeRuntimeContext: false } },
      { id: 'tools', name: '@deepseek-ai/dsh-tools' },
      { id: 'skill', name: '@deepseek-ai/dsh-skill' },
      { id: 'plugin-manager', name: '@deepseek-ai/dsh-plugin-manager' },
    ] }], null, 2))
    run('install-all-local-artifacts', process.execPath, [NPM_CLI, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', ...tarballs], profile)

    // Boot the web GUI on loopback; let the OS pick a free port, then parse the URL.
    const c = cliCommand(cli, ['--profile', profileName, 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'])
    outFd = fs.openSync(stdoutLog, 'w'); errFd = fs.openSync(stderrLog, 'w')
    boot = spawn(c.command, c.args, { cwd: runDir, env: childEnv, shell: c.shell, windowsHide: true, stdio: ['ignore', outFd, errFd] })
    info.status = 'booting'; persist()

    // Wait for the printed URL, then confirm it answers HTTP.
    let url = null
    const deadline = Date.now() + 120000
    while (Date.now() < deadline && !url) {
      if (boot.exitCode !== null) throw new Error(`web host exited early (${boot.exitCode}): ${fs.readFileSync(stderrLog, 'utf8').slice(-2000)}`)
      const text = fs.readFileSync(stdoutLog, 'utf8')
      const m = text.match(/http:\/\/127\.0\.0\.1:\d+/)
      if (m) {
        try { const res = await fetch(m[0], { signal: AbortSignal.timeout(3000) }); if (res.ok || res.status < 500) url = m[0] } catch { /* not up yet */ }
      }
      if (!url) await delay(300)
    }
    if (!url) throw new Error(`web host did not advertise a reachable URL: ${fs.readFileSync(stdoutLog, 'utf8').slice(-2000)}`)
    info.url = url; info.status = 'serving'; persist()
    console.log(`SERVING ${url}`)
    console.log(`Stop by creating: ${stopFile}`)

    // Stay alive until asked to stop (or the child dies).
    while (!fs.existsSync(stopFile)) {
      if (boot.exitCode !== null) { info.status = 'child-exited'; info.exitCode = boot.exitCode; persist(); break }
      await delay(500)
    }
    info.status = fs.existsSync(stopFile) ? 'stopped' : info.status
  } catch (error) {
    info.status = 'failed'; info.error = error.stack || String(error)
    console.error(info.error)
  } finally {
    if (boot && boot.exitCode === null && boot.signalCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(boot.pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 })
      else boot.kill('SIGTERM')
    }
    if (outFd !== undefined) fs.closeSync(outFd)
    if (errFd !== undefined) fs.closeSync(errFd)
    persist()
    console.log(`CapyClaw web serve: ${info.status}. Info: ${serveInfo}`)
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error.stack || error); process.exitCode = 1 })
}