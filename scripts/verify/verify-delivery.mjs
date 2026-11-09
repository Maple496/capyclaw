#!/usr/bin/env node
/**
 * Delivery gate: offline build/contracts, foundation tests and separate e2e L1–L5.
 * --with-install adds networked npm installation + import/export checks, NOT dsh activation.
 * --with-browser adds L6 browser checks. --with-dsh boots a fresh isolated real
 * bundled dsh profile with current local artifacts (DSH_CLI selects its carrier).
 * Every run keeps full per-stage stdout/stderr and an incremental summary.json
 * under ignored dist/verification/<unique run directory>. Failures do not stop later stages.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')

export function parseOptions(args) {
  const unknown = args.filter((arg) => !['--with-install', '--with-browser', '--with-dsh'].includes(arg))
  if (unknown.length) throw new Error(`Unsupported arguments: ${unknown.join(' ')}. Select the real dsh CLI with DSH_CLI.`)
  return { withInstall: args.includes('--with-install'), withBrowser: args.includes('--with-browser'), withDsh: args.includes('--with-dsh') }
}

export function deliveryStages({ withInstall = false, withBrowser = false, withDsh = false } = {}) {
  const node = (id, layer, name, args) => ({ id, layer, name, command: process.execPath, args })
  const npm = (id, layer, name, args) => fs.existsSync(NPM_CLI)
    ? node(id, layer, name, [NPM_CLI, ...args])
    : { id, layer, name, command: 'npm', args, shell: process.platform === 'win32' }
  const stages = [
    npm('check', 'build-contracts', 'Build / exports / patches / foundation boundaries', ['run', 'check']),
    node('verification-tests', 'verifier-unit', 'Verification / packaging / GC regression tests', ['--test', 'scripts/test/verification.test.mjs', 'scripts/test/pipeline.test.mjs']),
    npm('foundation', 'foundation-unit', 'Foundation unit tests', ['run', 'test:foundation']),
    npm('migration', 'migration-unit', 'Foundation ABI migration entry tests', ['run', 'test:migration']),
  ]
  const names = { l1: 'Static manifests', l2: 'Canvas unit tests', l3: 'Service / MCP smoke', l4: 'Broker integration', l5: 'Release artifacts (network checks excluded)' }
  for (const [id, name] of Object.entries(names)) {
    stages.push(node(id, id, name, ['scripts/e2e-all.mjs', '--layer', id, '--skip-network']))
  }
  /* L5 产出的 zip 必须逐个解压可用：这是「每个二次打包的安装包都能独立运行」的证据。
   * 放在 L5 之后；dist/plugins 不存在时该脚本自己会失败并提示先跑 release。 */
  stages.push(node('standalone', 'release-artifacts', 'Every packaged zip unpacks into a runnable install', ['scripts/verify/verify-standalone.mjs']))
  if (withInstall) stages.push(node('install', 'installation-import-contract', 'Current-source tarball install + import/export contracts (not activation)', ['scripts/sandbox/verify-install.mjs', '--skip-browser']))
  if (withDsh) stages.push(node('dsh', 'real-dsh-activation', 'Real isolated dsh activation / host tool invocation / awaited cleanup', ['scripts/sandbox/verify-dsh.mjs']))
  if (withBrowser) stages.push(node('l6', 'browser', 'L6 browser integration', ['scripts/e2e-all.mjs', '--layer', 'l6']))
  return stages
}

/** File-backed child stdio avoids spawnSync maxBuffer truncation and survives interruption. */
export async function runDelivery({ options = {}, root = ROOT, logBase = path.join(root, 'dist', 'verification'), stages = deliveryStages(options), timeout = 900000 } = {}) {
  fs.mkdirSync(logBase, { recursive: true })
  const runDir = fs.mkdtempSync(path.join(logBase, `${new Date().toISOString().replace(/[:.]/g, '-')}-`))
  const summaryPath = path.join(runDir, 'summary.json')
  const summary = {
    schemaVersion: 1, root, runDir, startedAt: new Date().toISOString(),
    status: 'running', ok: false, options,
    scope: {
      realDshActivation: options.withDsh ? 'requested' : 'not-requested',
      install: options.withInstall ? 'requested (current-source tarball install + import/export only)' : 'not-requested',
      browser: options.withBrowser ? 'requested' : 'not-requested',
      networkReleaseChecks: 'excluded',
    },
    stages: [],
  }
  const persist = () => {
    fs.writeFileSync(`${summaryPath}.tmp`, `${JSON.stringify(summary, null, 2)}\n`)
    fs.renameSync(`${summaryPath}.tmp`, summaryPath)
  }
  persist()
  console.log(`Verification evidence: ${runDir}`)
  for (const [index, stage] of stages.entries()) {
    const prefix = `${String(index + 1).padStart(2, '0')}-${stage.id.replace(/[^a-z0-9_-]/gi, '_')}`
    const item = {
      id: stage.id, layer: stage.layer, name: stage.name,
      command: stage.command, args: stage.args, cwd: root,
      startedAt: new Date().toISOString(), status: 'running', ok: false,
      stdoutLog: path.join(runDir, `${prefix}.stdout.log`),
      stderrLog: path.join(runDir, `${prefix}.stderr.log`),
    }
    summary.stages.push(item)
    persist()
    console.log(`\n== ${stage.id}: ${stage.name} ==`)
    const started = Date.now()
    let stdoutFd, stderrFd, result
    try {
      stdoutFd = fs.openSync(item.stdoutLog, 'w')
      stderrFd = fs.openSync(item.stderrLog, 'w')
      result = spawnSync(stage.command, stage.args, {
        cwd: root, shell: stage.shell || false, timeout,
        stdio: ['ignore', stdoutFd, stderrFd],
      })
    } catch (error) {
      result = { status: null, signal: null, error }
    } finally {
      if (stdoutFd !== undefined) fs.closeSync(stdoutFd)
      if (stderrFd !== undefined) fs.closeSync(stderrFd)
    }
    item.durationMs = Date.now() - started
    item.finishedAt = new Date().toISOString()
    item.exitCode = result.status ?? null
    item.signal = result.signal || null
    item.error = result.error ? { message: result.error.message, code: result.error.code || null, stack: result.error.stack } : null
    item.ok = result.status === 0 && !result.error && !result.signal
    item.status = item.ok ? 'passed' : 'failed'
    if (item.error) fs.appendFileSync(item.stderrLog, `\n[verification runner] ${item.error.stack || item.error.message}\n`)
    persist()
    // Replay complete output on its original channel; original bytes remain in separate logs.
    for (const [file, output] of [[item.stdoutLog, process.stdout], [item.stderrLog, process.stderr]]) {
      if (fs.existsSync(file)) {
        for await (const chunk of fs.createReadStream(file)) {
          await new Promise((resolve, reject) => output.write(chunk, (error) => error ? reject(error) : resolve()))
        }
      }
    }
    console.log(`${item.ok ? 'PASS' : 'FAIL'} ${stage.id} (${item.durationMs}ms); logs: ${item.stdoutLog}, ${item.stderrLog}`)
  }
  summary.finishedAt = new Date().toISOString()
  summary.passed = summary.stages.filter((stage) => stage.ok).length
  summary.failed = summary.stages.length - summary.passed
  summary.ok = summary.stages.length > 0 && summary.failed === 0
  summary.status = summary.ok ? 'passed' : 'failed'
  const dshStage = summary.stages.find((stage) => stage.id === 'dsh')
  summary.scope.realDshActivation = dshStage ? (dshStage.ok ? 'passed' : 'failed') : 'not-requested'
  persist()
  console.log(`\nDelivery gate: ${summary.passed}/${summary.stages.length} passed. Real dsh activation: ${summary.scope.realDshActivation}. Full browser UI is not implied by activation.`)
  console.log(`JSON summary: ${summaryPath}`)
  return { ...summary, summaryPath, exitCode: summary.ok ? 0 : 1 }
}

export async function main(args = process.argv.slice(2)) {
  const options = parseOptions(args)
  return (await runDelivery({ options })).exitCode
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => { process.exitCode = code }).catch((error) => {
    console.error(error.stack || error)
    process.exitCode = 1
  })
}
