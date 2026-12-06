import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { dependencyTreeOk, expectedPlugins, inspectInstalledPlugins, installCurrentArtifacts } from '../sandbox/verify-install.mjs'
import { DEFAULT_KEEP_EVIDENCE, failureTail, deliveryStages, parseOptions, printFailedStages, runDelivery } from '../verify/verify-delivery.mjs'
import { discoverDshCli, cliCommand, verifyDsh, probeHoldMs, probeUiHtml, assertCleanStartupDiagnostics } from '../sandbox/verify-dsh.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const plugin = (name = '@capyclaw/example', version = '1.2.3') => ({ name, version, directory: 'fixture' })
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verification tests '))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function install(profile, expected, overrides = {}, source = 'export const name = "example"; export function apply() { throw new Error("must not activate") }') {
  const dir = path.join(profile, 'node_modules', ...expected.name.split('/'))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: expected.name, version: expected.version, main: './plugin.mjs',
    dsh: { bundle: { patch: './cordis.patch.yml' } }, ...overrides,
  }))
  fs.writeFileSync(path.join(dir, 'plugin.mjs'), source)
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), 'plugins: {}\n')
  return dir
}

test('npm ls requires successful exit, no error/signal, and clean diagnostics', () => {
  assert.equal(dependencyTreeOk({ status: 0, stdout: 'valid tree', stderr: '' }), true)
  assert.equal(dependencyTreeOk({ status: 0, stdout: 'UNMET OPTIONAL DEPENDENCY @deepseek-ai/dsh@^0.2.0-rc.2' }), true)
  for (const result of [
    { status: 1, stdout: '', stderr: '' },
    { status: null, error: new Error('spawn failed') },
    { status: 0, error: new Error('buffer exhausted') },
    { status: 0, signal: 'SIGTERM' },
    ...['UNMET DEPENDENCY', 'invalid', 'missing'].map((stderr) => ({ status: 0, stderr })),
  ]) assert.equal(dependencyTreeOk(result), false)
})

test('current-source artifacts are all packed and installed once, never replaced by published same-version packages', () => {
  const calls = []
  const npm = (args, options) => {
    calls.push({ args, options })
    if (args[0] === 'pack') return { status: 0, stdout: `${path.basename(options.cwd)}.tgz\n` }
    return { status: 0 }
  }
  const dirs = [path.resolve('source/foundation'), path.resolve('source/plugin-kit')]
  const tarballDir = path.resolve('tarballs')
  const profile = path.resolve('profile')
  const result = installCurrentArtifacts(dirs, tarballDir, profile, npm)
  assert.equal(result.complete, true)
  assert.deepEqual(calls.map((call) => call.args[0]), ['pack', 'pack', 'install'])
  assert.deepEqual(calls.at(-1).args.slice(-2), [path.join(tarballDir, 'foundation.tgz'), path.join(tarballDir, 'plugin-kit.tgz')])
  assert.equal(calls.at(-1).options.cwd, profile)
  assert.equal(calls.some((call) => call.args[0] === 'view'), false)
  calls.length = 0
  const incomplete = installCurrentArtifacts(dirs, tarballDir, profile, (args, options) => {
    calls.push(args)
    return options.cwd === dirs[0] ? { status: 1, stderr: 'pack broken' } : { status: 0, stdout: 'plugin-kit.tgz' }
  })
  assert.equal(incomplete.complete, false)
  assert.equal(incomplete.install, null)
  assert.equal(calls.some((args) => args[0] === 'install'), false)
  assert.equal(installCurrentArtifacts([], tarballDir, profile, npm).complete, false)
})

test('registry must be nonempty, valid and unique before installation', () => {
  for (const registry of [{}, { plugins: [] }, { plugins: [plugin(), plugin()] },
    { plugins: [plugin('../escape')] }, { plugins: [plugin('@scope/..')] },
    { plugins: [{ ...plugin(), version: '' }] }]) {
    assert.throws(() => expectedPlugins(registry))
  }
  assert.equal(expectedPlugins({ plugins: [plugin()] }).length, 1)
})

test('zero or incomplete installed plugins cannot pass', async (t) => {
  const profile = temporary(t)
  await assert.rejects(inspectInstalledPlugins(profile, []), /nonempty/)
  let result = await inspectInstalledPlugins(profile, [plugin()])
  assert.equal(result.ok, false)
  assert.equal(result.imported, 0)
  install(profile, plugin())
  result = await inspectInstalledPlugins(profile, [plugin(), plugin('@capyclaw/missing')])
  assert.equal(result.ok, false)
  assert.equal(result.installed, 1)
  assert.equal(result.expected, 2)
  assert.match(result.problems.join(), /@capyclaw\/missing@1.2.3/)
})

test('exact registry name/version coverage, independent of scope; apply is not called', async (t) => {
  const profile = temporary(t)
  const plugins = [plugin(), plugin('@another/plugin'), plugin('unscoped-plugin')]
  for (const expected of plugins) install(profile, expected)
  const result = await inspectInstalledPlugins(profile, plugins)
  assert.equal(result.ok, true)
  assert.equal(result.imported, 3)
  assert.equal(result.installed, 3)
})

test('wrong package identity/version and malformed metadata fail independently', async (t) => {
  const profile = temporary(t)
  const cases = [
    [{ name: 'wrong-name' }, /expected.*found wrong-name/],
    [{ version: '9.9.9' }, /found.*9\.9\.9/],
    [{ dsh: {} }, /missing dsh.bundle/],
  ]
  for (const [index, [overrides, pattern]] of cases.entries()) {
    const expected = plugin(`@capyclaw/case-${index}`)
    install(profile, expected, overrides)
    const result = await inspectInstalledPlugins(profile, [expected])
    assert.equal(result.ok, false)
    assert.match(result.problems.join(), pattern)
  }
  const expected = plugin('@capyclaw/bad-json')
  const dir = install(profile, expected)
  fs.writeFileSync(path.join(dir, 'package.json'), '{')
  assert.equal((await inspectInstalledPlugins(profile, [expected])).ok, false)
})

test('missing patch, missing exports and import exceptions fail contracts', async (t) => {
  const profile = temporary(t)
  const missingPatch = plugin('@capyclaw/missing-patch')
  const dir = install(profile, missingPatch)
  fs.unlinkSync(path.join(dir, 'cordis.patch.yml'))
  assert.equal((await inspectInstalledPlugins(profile, [missingPatch])).ok, false)
  const sources = ['export const name = "example"', 'export function apply() {}', 'throw new Error("broken import")']
  for (const [index, source] of sources.entries()) {
    const expected = plugin(`@capyclaw/exports-${index}`)
    install(profile, expected, {}, source)
    assert.equal((await inspectInstalledPlugins(profile, [expected])).ok, false)
  }
})

test('delivery separates layers and never silently ignores real dsh requests', () => {
  assert.equal(parseOptions(['--with-dsh']).withDsh, true)
  assert.throws(() => parseOptions(['--with-dsh=C:\\dsh.exe']), /Unsupported/)
  assert.throws(() => parseOptions(['--typo']), /Unsupported/)
  const stages = deliveryStages(parseOptions(['--with-install', '--with-browser', '--with-dsh']))
  assert.equal(stages.find((stage) => stage.id === 'dsh').layer, 'real-dsh-activation')
  assert.deepEqual(stages.filter((stage) => /^l[1-5]$/.test(stage.id)).map((stage) => stage.id), ['l1', 'l2', 'l3', 'l4', 'l5'])
  assert.match(stages.find((stage) => stage.id === 'install').name, /not activation/)
  assert.equal(stages.at(-1).id, 'l6')
  assert.equal(deliveryStages().some((stage) => stage.id === 'install'), false)
})

test('browser hold defaults to zero and rejects values outside the ten minute bound', () => {
  assert.equal(probeHoldMs({}), 0)
  assert.equal(probeHoldMs({ DSH_PROBE_HOLD_MS: '' }), 0)
  for (const value of ['0', '90000', '120000', '600000']) assert.equal(probeHoldMs({ DSH_PROBE_HOLD_MS: value }), Number(value))
  for (const value of ['-1', '600001', '1.5', 'NaN', 'Infinity', '90s', ' 90000 ']) {
    assert.throws(() => probeHoldMs({ DSH_PROBE_HOLD_MS: value }), /between 0 and 600000/)
  }
  const html = probeUiHtml()
  assert.match(html, /运行接口探针/)
  assert.match(html, /fetch\('\/delivery-api\/ping'\)/)
  assert.match(html, /role="status"/)
  assert.match(html, /result.textContent = JSON.stringify/)
})

test('startup diagnostics reject singular/plural inactive entries and skipped profile bundles', () => {
  for (const diagnostic of [
    'dsh: warning: 1 entry did not activate',
    'dsh: warning: 3 entries did not activate',
    'dsh: skipping profile bundle @capyclaw/foundation',
    'WARNING: Skipping a profile bundle: missing package',
    'plugin failed to import: ERR_MODULE_NOT_FOUND',
    'dsh: fatal load failure',
  ]) assert.throws(() => assertCleanStartupDiagnostics(diagnostic))
  assert.doesNotThrow(() => assertCleanStartupDiagnostics('[foundation] ready\n[tool-host] ready'))
})

test('foundation HTTP configuration targets its actual bundle id without injecting host services', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts/sandbox/verify-dsh.mjs'), 'utf8')
  const foundationOverlay = source.split('\n').find((line) => line.includes("{ id: 'capyclaw-foundation',"))
  assert.ok(foundationOverlay)
  assert.match(foundationOverlay, /config:.*hostId: profileName/)
  assert.doesNotMatch(foundationOverlay, /inject:/)
  assert.doesNotMatch(source, /\{ id: 'foundation',/)
})

test('real dsh CLI discovery never falls back when explicit carrier is missing', () => {
  assert.throws(() => discoverDshCli({ DSH_CLI: 'C:/missing-dsh.cmd' }, () => false), /DSH_CLI does not exist/)
  assert.throws(() => discoverDshCli({}, () => false), /requires an installed/)
  const explicit = path.resolve('C:/custom/dsh.cmd')
  assert.equal(discoverDshCli({ DSH_CLI: explicit }, (file) => file === explicit), explicit)
  assert.equal(cliCommand('C:/With Space/dsh.cmd', ['--version'], 'win32').command, '"C:/With Space/dsh.cmd"')
  assert.throws(() => cliCommand('C:/%bad%/dsh.cmd', [], 'win32'), /Unsupported/)
})

test('missing requested dsh CLI is reported before any evidence or profile exists', async (t) => {
  const root = temporary(t)
  const missing = path.join(root, 'missing-dsh.cmd')
  // Discovery precedes evidence creation, so a missing carrier is a reported configuration
  // answer — no half-written summary, no profile, no fabricated run.
  await assert.rejects(() => verifyDsh({ root, env: { DSH_CLI: missing } }), /DSH_CLI does not exist/)
  assert.equal(fs.existsSync(path.join(root, 'dist')), false, 'a missing carrier must not create evidence')
})

const stage = (id, source) => ({ id, name: id, layer: 'fixture', command: process.execPath, args: ['-e', source] })
test('delivery persists full stdout/stderr, continues after failures and records spawn errors', async (t) => {
  const root = temporary(t)
  const logBase = path.join(root, 'dist', 'verification')
  const result = await runDelivery({ root, logBase, stages: [
    stage('fail', 'process.stdout.write("out-before-failure\\n"); process.stderr.write("err-before-failure\\n"); process.exitCode = 7'),
    { id: 'spawn-error', name: 'spawn-error', layer: 'fixture', command: path.join(root, 'not-an-executable'), args: [] },
    stage('pass', 'console.log("later stage still ran")'),
  ] })
  assert.equal(result.exitCode, 1)
  const summary = JSON.parse(fs.readFileSync(result.summaryPath, 'utf8'))
  assert.equal(summary.status, 'failed')
  assert.equal(summary.failed, 2)
  assert.equal(summary.stages[0].exitCode, 7)
  assert.equal(fs.readFileSync(summary.stages[0].stdoutLog, 'utf8'), 'out-before-failure\n')
  assert.equal(fs.readFileSync(summary.stages[0].stderrLog, 'utf8'), 'err-before-failure\n')
  assert.ok(summary.stages[1].error.code)
  assert.equal(summary.stages[2].ok, true)
  assert.match(fs.readFileSync(summary.stages[2].stdoutLog, 'utf8'), /later stage still ran/)
  assert.equal(summary.scope.realDshActivation, 'not-requested')
  const rerun = await runDelivery({ root, logBase, stages: [stage('pass', '')] })
  assert.equal(rerun.exitCode, 0)
  assert.notEqual(result.runDir, rerun.runDir)
  assert.equal(JSON.parse(fs.readFileSync(result.summaryPath)).status, 'failed')
})

test('failed delivery runs keep their evidence; green and half-written ones are pruned', async (t) => {
  const root = temporary(t)
  const logBase = path.join(root, 'dist', 'verification')
  const stamp = (n) => `2026-01-01T00-00-${String(n).padStart(2, '0')}-000Z-abcdef`
  // The red run away from the newest one is exactly what a re-run would otherwise overwrite.
  const firstRun = await runDelivery({ root, logBase, stages: [stage('red', 'process.exitCode = 3')] })
  assert.equal(firstRun.exitCode, 1)
  // mkdtemp 的六位后缀是随机生成的，不能按固定字面量筛目录——用 runner 自己回报的 runDir。
  const red = [path.basename(firstRun.runDir)]
  assert.equal(red.length, 1)
  const redDirectory = path.join(logBase, red[0])
  const redSummary = JSON.parse(fs.readFileSync(path.join(redDirectory, 'summary.json'), 'utf8'))
  redSummary.failed = 1
  fs.writeFileSync(path.join(redDirectory, 'summary.json'), JSON.stringify(redSummary))
  const halfWritten = path.join(logBase, stamp(1))
  fs.mkdirSync(halfWritten, { recursive: true })
  fs.writeFileSync(path.join(halfWritten, 'summary.json'), `{"status":"running","stages":[{"ok":false,"status":"running"}]`)
  const stray = path.join(logBase, 'notes.txt')
  fs.writeFileSync(stray, 'not a run directory')
  for (let n = 2; n <= 4; n += 1) {
    const green = path.join(logBase, stamp(n))
    fs.mkdirSync(green)
    fs.writeFileSync(path.join(green, 'summary.json'), JSON.stringify({ status: 'passed', stages: [{ ok: true }] }))
  }
  const greenRun = await runDelivery({ root, logBase, stages: [stage('pass', '')] })
  const names = fs.readdirSync(logBase)
  assert.ok(names.includes(red[0]), 'a failed run keeps its logs for the next debugging round')
  assert.ok(fs.existsSync(path.join(greenRun.runDir, '01-pass.stdout.log')))
  assert.equal(names.includes(stamp(2)), false)
  assert.equal(names.includes(stamp(3)), false)
  assert.ok(fs.existsSync(stray), 'retention only touches run directories this runner created')
})

test('red gate ends with a failure digest that names each failed stage and its tail', async (t) => {
  const root = temporary(t)
  const logBase = path.join(root, 'dist', 'verification')
  const result = await runDelivery({ root, logBase, stages: [
    stage('verification-tests', 'console.error("not ok 3 - the real assertion"); process.exitCode = 1'),
    stage('pass', 'console.log("green")'),
  ] })
  assert.equal(result.exitCode, 1)
  const lines = []
  assert.deepEqual(printFailedStages(result, (line) => lines.push(line)), ['verification-tests'])
  const text = lines.join('\n')
  assert.match(text, /失败 stage 摘要（1\/2）/)
  assert.match(text, /✗ verification-tests .*exit 1/)
  assert.match(text, /\| not ok 3 - the real assertion/, 'the digest carries the assertion, not just the stage id')
  assert.equal(lines.filter((line) => line.includes('green')).length, 0, 'green stages are not replayed')
  assert.deepEqual(printFailedStages({ stages: [{ id: 'a', ok: true }] }, () => assert.fail('nothing to print')), [])
  const tailFile = path.join(root, 'tail.log')
  fs.writeFileSync(tailFile, Array.from({ length: 60 }, (_, index) => `line-${index}`).join('\n'))
  assert.deepEqual(failureTail(tailFile, 3), ['line-57', 'line-58', 'line-59'])
  assert.deepEqual(failureTail(path.join(root, 'absent.log')), [])
})

test('delivery logs exceed the default spawn buffer without truncation', (t) => {
  const root = temporary(t)
  const moduleUrl = new URL('../verify/verify-delivery.mjs', import.meta.url).href
  const resultFile = path.join(root, 'result.json')
  const source = `
    import fs from 'node:fs';
    import { runDelivery } from ${JSON.stringify(moduleUrl)};
    const result = await runDelivery({ root: ${JSON.stringify(root)}, stages: [{
      id: 'large', name: 'large', layer: 'fixture', command: process.execPath,
      args: ['-e', 'process.stdout.write("x".repeat(2 * 1024 * 1024) + "OUT-END"); process.stderr.write("y".repeat(2 * 1024 * 1024) + "ERR-END")'],
    }] });
    fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(result));
  `
  const processResult = spawnSync(process.execPath, ['--input-type=module', '-e', source], { stdio: 'ignore', timeout: 30000 })
  assert.equal(processResult.status, 0)
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'))
  assert.equal(result.exitCode, 0)
  for (const [file, marker] of [[result.stages[0].stdoutLog, 'OUT-END'], [result.stages[0].stderrLog, 'ERR-END']]) {
    assert.equal(fs.statSync(file).size, 2 * 1024 * 1024 + marker.length)
    assert.ok(fs.readFileSync(file, 'utf8').endsWith(marker))
  }
})

test('running stage summary is persisted before child execution', async (t) => {
  const root = temporary(t)
  const logBase = path.join(root, 'dist', 'verification')
  const source = `const fs = require('node:fs'); const path = require('node:path');
    const base = ${JSON.stringify(logBase)};
    const dir = fs.readdirSync(base)[0];
    const summary = JSON.parse(fs.readFileSync(path.join(base, dir, 'summary.json')));
    if (summary.status !== 'running' || summary.stages[0].status !== 'running') process.exit(9);`
  assert.equal((await runDelivery({ root, logBase, stages: [stage('running', source)] })).exitCode, 0)
})

test('timeouts and an empty stage set cannot pass', async (t) => {
  const root = temporary(t)
  const result = await runDelivery({ root, timeout: 150, stages: [stage('timeout', 'setInterval(() => {}, 1000)')] })
  assert.equal(result.exitCode, 1)
  assert.equal(result.stages[0].error.code, 'ETIMEDOUT')
  assert.equal((await runDelivery({ root, stages: [] })).exitCode, 1)
})

test('keep-evidence accepts only one positive integer switch', () => {
  assert.equal(parseOptions(['--with-dsh']).keepEvidence, DEFAULT_KEEP_EVIDENCE)
  assert.equal(parseOptions(['--keep-evidence=3']).keepEvidence, 3)
  for (const args of [['--keep-evidence=0'], ['--keep-evidence=x'], ['--keep-evidence=1.5'], ['--keep-evidence=2', '--keep-evidence=3']]) {
    assert.throws(() => parseOptions(args), /keep-evidence/)
  }
})
