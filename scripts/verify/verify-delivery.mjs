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
  const keep = args.filter((arg) => arg.startsWith('--keep-evidence='))
  const unknown = args.filter((arg) => !['--with-install', '--with-browser', '--with-dsh'].includes(arg) && !arg.startsWith('--keep-evidence='))
  if (unknown.length) throw new Error(`Unsupported arguments: ${unknown.join(' ')}. Select the real dsh CLI with DSH_CLI.`)
  if (keep.length > 1) throw new Error('Pass --keep-evidence=N at most once.')
  const keepEvidence = keep.length ? Number(keep[0].slice('--keep-evidence='.length)) : DEFAULT_KEEP_EVIDENCE
  if (!Number.isInteger(keepEvidence) || keepEvidence < 1) throw new Error('--keep-evidence must be a positive integer.')
  return { withInstall: args.includes('--with-install'), withBrowser: args.includes('--with-browser'), withDsh: args.includes('--with-dsh'), keepEvidence }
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
  /* A stage that never executed has no verdict: `not-requested`, not `failed`. */
  summary.scope.realDshActivation = dshStage ? (dshStage.ok ? 'passed' : 'failed') : 'not-requested'
  /* A red checkout is exactly when someone wants these logs, and neither the console output nor
   * the job annotation names the failing stage. Failures outrank greens; the run in flight is
   * never pruned by itself. */
  pruneEvidence(logBase, options.keepEvidence ?? DEFAULT_KEEP_EVIDENCE)
  persist()
  /* The replay above is the only place each failing stage's output appeared, and it runs in the
   * middle of the stream, where group folding and the job length cap can swallow it. A red gate
   * must end with the answer: every failed stage and the tail of what it printed. */
  printFailedStages(summary)
  console.log(`\nDelivery gate: ${summary.passed}/${summary.stages.length} passed. Real dsh activation: ${summary.scope.realDshActivation}. Full browser UI is not implied by activation.`)
  console.log(`JSON summary: ${summaryPath}`)
  return { ...summary, summaryPath, exitCode: summary.ok ? 0 : 1 }
}

const FAILURE_TAIL_LINES = 40

export function failureTail(file, lines = FAILURE_TAIL_LINES) {
  if (!fs.existsSync(file)) return []
  const text = fs.readFileSync(file, 'utf8').trimEnd()
  return text ? text.split(/\r?\n/).slice(-lines) : []
}

export function printFailedStages(summary, write = (line) => console.log(line)) {
  const failed = (summary.stages || []).filter((stage) => stage && stage.ok === false)
  if (!failed.length) return []
  write(`\n失败 stage 摘要（${failed.length}/${summary.stages.length}）:`)
  for (const stage of failed) {
    const how = stage.error ? `runner error: ${stage.error.message}` : `exit ${stage.exitCode}${stage.signal ? ` signal ${stage.signal}` : ''}`
    write(`  ✗ ${stage.id} — ${stage.name || ''} (${how})`)
    const tail = failureTail(stage.stderrLog).concat(failureTail(stage.stdoutLog))
    for (const line of tail.slice(-FAILURE_TAIL_LINES)) write(`    | ${line}`)
  }
  return failed.map((stage) => stage.id)
}

/**
 * Which evidence buckets survive the next run.
 *
 * The bucket is the only place that names WHICH stage failed: the delivery gate exits with a bare
 * `1` and the console prints nothing when a red job is inspected afterwards (log download needs
 * admin rights on this repo). Retention therefore has to be a rule, not "whatever is newest":
 *
 *  - a bucket whose summary still has a failed stage is kept, oldest first, up to `keep` tours;
 *  - anything else (all-green, never finished, unreadable) is pruned, oldest first.
 *
 * Pruning only reaches buckets this runner created: entries that are not those run directories are
 * left alone, so a stray file under dist/verification is never deleted.
 */
export const DEFAULT_KEEP_EVIDENCE = 10

const BUCKET_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}[A-Z]-[A-Za-z0-9_-]{6}$/

export function classifyEvidenceBucket(dir) {
  try {
    const summary = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'))
    return Array.isArray(summary.stages) && summary.stages.some((stage) => stage && stage.ok === false) ? 'failed' : 'green'
  } catch {
    return 'unfinished'
  }
}

export function planEvidencePrune(logBase, keep) {
  const entries = fs.existsSync(logBase) ? fs.readdirSync(logBase, { withFileTypes: true }) : []
  const buckets = entries
    .filter((entry) => entry.isDirectory() && BUCKET_RE.test(entry.name))
    .map((entry) => ({ dir: path.join(logBase, entry.name), name: entry.name }))
    .sort((a, b) => a.name.localeCompare(b.name))
  // The newest `keep` failures are untouchable; the newest green/unfinished one is the run in flight.
  const failures = buckets.filter((bucket) => classifyEvidenceBucket(bucket.dir) === 'failed')
  const keepNames = new Set(failures.slice(-keep).map((bucket) => bucket.name))
  const newest = buckets.at(-1)
  if (newest && !keepNames.has(newest.name) && classifyEvidenceBucket(newest.dir) !== 'failed') keepNames.add(newest.name)
  return buckets.filter((bucket) => !keepNames.has(bucket.name))
}

export function pruneEvidence(logBase, keep) {
  const doomed = planEvidencePrune(logBase, keep)
  for (const bucket of doomed) fs.rmSync(bucket.dir, { recursive: true, force: true })
  return doomed.map((bucket) => bucket.name)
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
