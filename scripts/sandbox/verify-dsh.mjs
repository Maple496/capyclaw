#!/usr/bin/env node
/** Real bundled dsh/Cordis activation in a fresh DSH_HOME. Local tarballs only.
 * No publishing, user profile copies, credentials, model calls, or desktop/web edits.
 * Evidence and the new disposable profile are retained under dist/verification.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
export function discoverDshCli(env = process.env, exists = fs.existsSync) {
  if (env.DSH_CLI) {
    const cli = path.resolve(env.DSH_CLI)
    if (!exists(cli)) throw new Error(`Requested DSH_CLI does not exist: ${cli}`)
    return cli
  }
  const candidates = [env.LOCALAPPDATA, path.join(os.homedir(), 'AppData', 'Local')]
    .filter(Boolean).map((base) => path.join(base, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'))
  const cli = candidates.find(exists)
  if (!cli) throw new Error('Requested real dsh validation requires an installed bundled dsh CLI. Set DSH_CLI to its absolute path.')
  return cli
}
export function cliCommand(cli, args, platform = process.platform) {
  // CMD requires explicit quoting for the installed carrier path containing spaces.
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(cli)) {
    if (/["\r\n%]/.test(cli)) throw new Error('Unsupported characters in DSH_CLI path')
    return { command: `"${cli}"`, args, shell: true }
  }
  return { command: cli, args, shell: false }
}
export function probeHoldMs(env = process.env) {
  const value = env.DSH_PROBE_HOLD_MS
  if (value === undefined || value === '') return 0
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > 600000) {
    throw new Error('DSH_PROBE_HOLD_MS must be an integer between 0 and 600000 milliseconds')
  }
  return Number(value)
}
export function probeUiHtml() {
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><title>Delivery probe</title>
<h1>Real dsh delivery panel</h1>
<p>隔离配置中的静态探针页面；不是完整 dsh UI。</p>
<button id="run-probe" type="button">运行接口探针</button>
<pre id="probe-result" role="status" aria-live="polite">尚未运行</pre>
<script>
const button = document.getElementById('run-probe');
const result = document.getElementById('probe-result');
button.addEventListener('click', async () => {
  button.disabled = true;
  result.textContent = '运行中';
  try {
    const response = await fetch('/delivery-api/ping');
    if (!response.ok) throw new Error('HTTP ' + response.status);
    result.textContent = JSON.stringify(await response.json(), null, 2);
  } catch (error) { result.textContent = '失败: ' + error.message; }
  finally { button.disabled = false; }
});
</script></html>`
}
export function assertCleanStartupDiagnostics(diagnostics) {
  assert.doesNotMatch(diagnostics, /\bentr(?:y|ies) did not activate\b|\bskipping\s+(?:a\s+)?profile\s+bundle\b|failed to import|fatal load failure/i)
}
async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}
async function waitFor(check, timeout = 90000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(100)
  }
  throw new Error(`Timed out after ${timeout}ms`)
}
export async function verifyDsh({ root = ROOT, env = process.env, timeout = 120000 } = {}) {
  // Discovery runs before any evidence file is written: a missing carrier is a
  // configuration answer, not a run. Keeping it ahead of the `try` below is what
  // lets a caller see the throw instead of silently getting a fabricated failure.
  const cli = discoverDshCli(env)
  const base = path.join(root, 'dist', 'verification')
  fs.mkdirSync(base, { recursive: true })
  const runDir = fs.mkdtempSync(path.join(base, 'real-dsh-'))
  const summaryPath = path.join(runDir, 'summary.json')
  const home = path.join(runDir, 'isolated home')
  const profileName = `delivery-${randomUUID()}`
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
    coverage: { realCordisActivation: false, hostToolInvocation: false, skill: false, lifecycle: false, hostEvent: false, clientPanel: false, serviceProvider: false, raw: false, osPlugins: false, osProc: false, ownServer: false, http: false, uiHttpServing: false, controlledChild: false, awaitedCleanup: false, fullBrowserUI: false, llm: false },
    steps: [],
  }
  const persist = () => fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
  persist()
  console.log(`Real dsh evidence: ${runDir}`)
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
    console.log(`${item.ok ? 'PASS' : 'FAIL'} ${label}; logs: ${item.stdoutLog}, ${item.stderrLog}`)
    if (!item.ok) throw new Error(`${label} failed: ${item.error || item.exitCode}; ${fs.readFileSync(item.stderrLog, 'utf8').slice(-3000)}`)
    return fs.readFileSync(item.stdoutLog, 'utf8')
  }
  try {
    const holdMs = probeHoldMs(env)
    summary.holdMs = holdMs
    summary.cli = cli
    const cliStep = (label, args) => {
      const command = cliCommand(cli, args)
      return step(label, command.command, command.args, runDir, command.shell)
    }
    cliStep('cli-version', ['--version'])
    // Shipped initialization copies bundle declarations only, never another user's state.
    cliStep('initialize-shipped-web-template', ['--profile', profileName, '--from-default-profile', 'web', '--dump-default-config'])
    if (!fs.existsSync(NPM_CLI)) throw new Error(`npm CLI not found: ${NPM_CLI}`)
    const nonce = randomUUID()
    const childId = `delivery-child-${nonce}`
    const childPort = await freePort()
    const ownPort = await freePort()
    const packageDirs = ['plugin-kit', 'foundation', 'tool-host', 'service-host', 'editor-host', 'service-broker']
      .map((name) => ['l0-foundation', 'l1-drivers', 'l2-libraries']
        .map((layer) => path.join(root, 'layers', layer, `capyclaw-${name}`))
        .find((dir) => fs.existsSync(path.join(dir, 'package.json'))))
    const foundation = JSON.parse(fs.readFileSync(path.join(root, 'layers/l0-foundation/capyclaw-foundation/package.json'), 'utf8'))
    fs.copyFileSync(path.join(root, 'scripts/sandbox/dsh-probe.mjs'), path.join(probeDir, 'plugin.mjs'))
    fs.mkdirSync(path.join(probeDir, 'skills/delivery-probe'), { recursive: true })
    fs.mkdirSync(path.join(probeDir, 'ui'))
    fs.writeFileSync(path.join(probeDir, 'skills/delivery-probe/SKILL.md'), '---\nname: delivery-probe\ndescription: Isolated real dsh verification\n---\n\nDeterministic delivery skill\n')
    fs.writeFileSync(path.join(probeDir, 'ui/index.html'), probeUiHtml())
    fs.writeFileSync(path.join(probeDir, 'child.mjs'), `import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
http.createServer((req,res) => { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ok:true,pid:process.pid})); }).listen(port, '127.0.0.1');\n`)
    const probeName = '@capyclaw/delivery-local-probe'
    fs.writeFileSync(path.join(probeDir, 'package.json'), JSON.stringify({ name: probeName, version: '0.0.0', private: true, type: 'module', main: './plugin.mjs', files: ['plugin.mjs', 'child.mjs', 'skills/', 'ui/', 'cordis.patch.yml'], dependencies: { '@capyclaw/foundation': foundation.version }, dsh: { bundle: { patch: './cordis.patch.yml' } } }, null, 2))
    fs.writeFileSync(path.join(probeDir, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'delivery-probe', name: probeName, config: { nonce, stateFile, stopFile, childId, childPort, ownPort, holdMs } }] }]))
    packageDirs.push(probeDir)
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
    // Minimal QA-like profile: only the shipped base's system-prompt/tools/skill rows,
    // actual local host bundles, and the probe. No agent/provider/web app or LLM is booted.
    const bundles = ['@capyclaw/tool-host', '@capyclaw/service-host', '@capyclaw/editor-host', '@capyclaw/service-broker', '@capyclaw/foundation', probeName]
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: `dsh-profile-${profileName}`, private: true, dsh: { profile: { bundles } }, dependencies: {} }, null, 2))
    const patches = [{ insert: [
      { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', config: { includeRuntimeContext: false } },
      { id: 'tools', name: '@deepseek-ai/dsh-tools' },
      { id: 'skill', name: '@deepseek-ai/dsh-skill' },
      { id: 'plugin-manager', name: '@deepseek-ai/dsh-plugin-manager' },
    ] },
    { id: 'tool-host', inject: ['tools'] },
    // Config only: exercise foundation's safe ctx.get probing without an inject override.
    { id: 'capyclaw-foundation', config: { http: { hostId: profileName, port: 0 } } },
    { id: 'service-broker', config: { manifest: path.join(home, 'empty-services.json'), discoveryPath: childEnv.DSH_DISCOVERY_FILE, logDir: path.join(runDir, 'broker-logs'), stopOnUnload: true } }]
    fs.writeFileSync(path.join(home, 'empty-services.json'), '{"services":[]}')
    fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), JSON.stringify(patches, null, 2))
    step('install-all-local-artifacts', process.execPath, [NPM_CLI, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', ...tarballs], profile)
    step('dependency-tree', process.execPath, [NPM_CLI, 'ls', '--all'], profile)
    for (const artifact of summary.artifacts) {
      const installed = JSON.parse(fs.readFileSync(path.join(profile, 'node_modules', ...artifact.name.split('/'), 'package.json'), 'utf8'))
      assert.equal(installed.name, artifact.name)
      assert.equal(installed.version, artifact.version)
    }
    cliStep('composed-profile', ['--profile', profileName, '--dump-config'])
    const command = cliCommand(cli, ['--profile', profileName])
    const bootStep = { label: 'real-dsh-activation', command: command.command, args: command.args, stdoutLog: path.join(runDir, 'activation.stdout.log'), stderrLog: path.join(runDir, 'activation.stderr.log'), status: 'running' }
    summary.steps.push(bootStep)
    persist()
    outFd = fs.openSync(bootStep.stdoutLog, 'w'); errFd = fs.openSync(bootStep.stderrLog, 'w')
    boot = spawn(command.command, command.args, { cwd: runDir, env: childEnv, shell: command.shell, windowsHide: true, stdio: ['ignore', outFd, errFd] })
    bootExit = new Promise((resolve) => { boot.once('error', (error) => resolve({ code: null, error: error.message })); boot.once('exit', (code, signal) => resolve({ code, signal })) })
    const readState = () => fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null
    const state = await waitFor(() => {
      if (boot.exitCode !== null) throw new Error(`dsh exited before readiness (${boot.exitCode}): ${fs.readFileSync(bootStep.stderrLog, 'utf8').slice(-3000)}`)
      const state = readState()
      if (state?.status === 'failed') throw new Error(state.error || state.cleanupError)
      return state?.status === 'ready' ? state : null
    }, timeout)
    const startupDiagnostics = `${fs.readFileSync(bootStep.stdoutLog, 'utf8')}\n${fs.readFileSync(bootStep.stderrLog, 'utf8')}`
    assertCleanStartupDiagnostics(startupDiagnostics)
    assert.equal(state.toolResult.text, `real-dsh:${nonce}`)
    assert.equal(state.toolResult.pid, state.pid)
    Object.assign(summary.coverage, { realCordisActivation: true, hostToolInvocation: true, skill: true, lifecycle: true, hostEvent: true, clientPanel: true, serviceProvider: true, raw: true, osPlugins: true, osProc: true, ownServer: true, controlledChild: true })
    const api = await fetch(`${state.url}/delivery-api/ping`, { signal: AbortSignal.timeout(5000) })
    assert.equal(api.status, 200)
    assert.deepEqual(await api.json(), { nonce, pid: state.pid })
    summary.coverage.http = true
    const ui = await fetch(`${state.url}/delivery-ui/`, { signal: AbortSignal.timeout(5000) })
    assert.equal(ui.status, 200)
    assert.match(await ui.text(), /Real dsh delivery panel/)
    summary.coverage.uiHttpServing = true
    summary.probeUrl = `${state.url}/delivery-ui/`
    if (holdMs > 0) {
      summary.holdUntil = new Date(Date.now() + holdMs).toISOString()
      persist()
      console.log(`Fixture UI ready: ${summary.probeUrl}; holding ${holdMs}ms until ${summary.holdUntil}. Full browser UI remains NOT VALIDATED.`)
      await delay(holdMs)
    }
    fs.writeFileSync(stopFile, 'parent HTTP assertions complete\n')
    const exit = await Promise.race([bootExit, delay(timeout, null, { ref: false }).then(() => { throw new Error('dsh awaited shutdown timed out') })])
    assert.equal(exit.code, 0, `dsh exit: ${JSON.stringify(exit)}`)
    const final = readState()
    assert.equal(final.status, 'cleaned', final.error || final.cleanupError)
    assert.deepEqual(final.phases, ['start', 'stop'])
    await assert.rejects(fetch(`${state.url}/delivery-api/ping`, { signal: AbortSignal.timeout(2000) }))
    await assert.rejects(fetch(`http://127.0.0.1:${childPort}/healthz`, { signal: AbortSignal.timeout(2000) }))
    summary.coverage.awaitedCleanup = true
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
    const activation = summary.steps.find((item) => item.label === 'real-dsh-activation')
    if (activation && !activation.ok) {
      activation.status = 'failed'
      activation.ok = false
      activation.exitCode = boot?.exitCode ?? null
      activation.signal = boot?.signalCode || null
      activation.error = summary.error || 'activation did not complete'
    }
    summary.finishedAt = new Date().toISOString()
    persist()
  }
  console.log(`Real dsh activation: ${summary.ok ? 'PASS' : 'FAIL'}; full browser UI: NOT VALIDATED. Summary: ${summaryPath}`)
  return { ...summary, summaryPath, exitCode: summary.ok ? 0 : 1 }
}
export async function main(args = process.argv.slice(2)) {
  if (args.length) throw new Error(`Unsupported arguments: ${args.join(' ')}. Select the installed CLI with DSH_CLI.`)
  return (await verifyDsh()).exitCode
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => { process.exitCode = code }).catch((error) => { console.error(error.stack || error); process.exitCode = 1 })
}
