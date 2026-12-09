#!/usr/bin/env node
/**
 * dsh-suite CLI：
 *   dsh-suite validate <suite...>
 *   dsh-suite compose <suite...> --out <dir>
 *   dsh-suite install <suite...> --profile web [--dsh-home <dir>] [--dry-run] [--no-pnpm]
 *   dsh-suite doctor --profile web [--dsh-home <dir>] [--dsh-bin <path>]
 *
 * 没有 init：本仓库新增 app 的唯一入口是仓库脚手架 tooling/build/app-scaffold.mjs
 * （产出内核标准接口形状，见 docs/APP-STANDARD.md）；这里不再留第二套会过时的模板。
 * direct app 的组合走 tooling/build/compose-suite.mjs（底座展开 + composeSuites）。
 */
import path from 'node:path'
import {
  buildActivationRegistry, composeSuites, composeToDir, doctor, formatReport, installSuites,
  loadSuiteManifest, validateSuiteManifest,
} from '../src/index.mjs'

function parse(argv) {
  const args = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i]
    if (!item.startsWith('--')) { args.push(item); continue }
    const key = item.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) { flags[key] = next; i++ }
    else flags[key] = true
  }
  return { args, flags }
}

function fail(message) {
  console.error(`✗ ${message}`)
  process.exit(1)
}

function printValidation(loaded) {
  const result = validateSuiteManifest(loaded.manifest, { baseDir: loaded.dir })
  console.log(`${result.ok ? '✓' : '✗'} ${loaded.manifest.name || loaded.file}`)
  for (const warning of result.warnings) console.log(`  ! ${warning}`)
  for (const error of result.errors) console.log(`  ✗ ${error}`)
  return result.ok
}

function cmdValidate(suitePaths) {
  if (!suitePaths.length) fail('用法: dsh-suite validate <suite...>')
  let ok = true
  for (const input of suitePaths) {
    try {
      ok = printValidation(loadSuiteManifest(input)) && ok
    } catch (error) {
      console.log(`✗ ${input}: ${error.message}`)
      ok = false
    }
  }
  process.exit(ok ? 0 : 1)
}

function cmdCompose(suitePaths, flags) {
  if (!suitePaths.length || !flags.out) fail('用法: dsh-suite compose <suite...> --out <dir>')
  const suites = suitePaths.map((input) => loadSuiteManifest(input))
  const result = composeToDir(suites, path.resolve(flags.out))
  for (const warning of result.warnings) console.log(`! ${warning}`)
  for (const error of result.errors) console.log(`✗ ${error}`)
  console.log(result.ok
    ? `✓ 组合 ${suites.length} 个 suite，${result.rows.length} 行 → ${path.resolve(flags.out)}`
    : '✗ 组合存在冲突')
  process.exit(result.ok ? 0 : 1)
}

function cmdInstall(suitePaths, flags) {
  if (!suitePaths.length) fail('用法: dsh-suite install <suite...> --profile <name>')
  try {
    const plan = installSuites({
      suiteInputs: suitePaths,
      profile: flags.profile,
      dshHome: flags['dsh-home'],
      dryRun: !!flags['dry-run'],
      runPnpm: !flags['no-pnpm'],
      packageSpecs: flags.package ? String(flags.package).split(',') : [],
      rollbackTo: flags['rollback-to'],
      artifactRoot: flags['artifact-root'],
      /* 内容锁：--strict 强制拒绝、--no-strict 强制降级为告警；都不给 = 发行版默认 strict。 */
      strict: flags['no-strict'] ? false : (flags.strict === undefined ? undefined : flags.strict !== 'false'),
    })
    for (const warning of plan.warnings || []) console.log(`! ${warning}`)
    console.log(`✓ ${plan.dryRun ? 'dry-run ' : ''}suite 安装完成`)
    console.log(JSON.stringify(plan, null, 2))
  } catch (error) {
    fail(error.message)
  }
}

function cmdRegistry(suitePaths) {
  if (!suitePaths.length) fail('用法: dsh-suite registry <suite...>')
  const suites = suitePaths.map((input) => loadSuiteManifest(input))
  const composed = composeSuites(suites)
  if (!composed.ok) fail('suite 组合冲突:\n- ' + composed.errors.join('\n- '))
  const { registry, warnings } = buildActivationRegistry({ suites, composed })
  for (const warning of warnings) console.error(`! ${warning}`)
  console.log(JSON.stringify(registry, null, 2))
}

async function cmdDoctor(flags) {
  const report = await doctor({
    profile: flags.profile,
    dshHome: flags['dsh-home'],
    dshBin: flags['dsh-bin'],
  })
  console.log(formatReport(report))
  process.exitCode = report.ok ? 0 : 1
}

const INIT_RETIRED = 'dsh-suite init 已移除：新增 app 统一用仓库脚手架 node tooling/build/app-scaffold.mjs（规范见 docs/APP-STANDARD.md）'

const { args, flags } = parse(process.argv.slice(2))
const [command] = args
if (!command || command === '--help' || command === 'help') {
  console.log(`dsh-suite — DSH 组合标准件

  validate <suite...>                         校验 manifest
  compose <suite...> --out <dir>              组合并生成 cordis.patch.yml（不含底座展开；direct app 用 tooling/build/compose-suite.mjs）
  registry <suite...>                         生成 launch-engine 激活注册表（预览）
  install <suite...> --profile web            安装到 profile
  doctor --profile web                        运行健康检查
`)
  process.exit(0)
}

if (command === 'validate') cmdValidate(args.slice(1))
else if (command === 'compose') cmdCompose(args.slice(1), flags)
else if (command === 'registry') cmdRegistry(args.slice(1))
else if (command === 'install') cmdInstall(args.slice(1), flags)
else if (command === 'doctor') await cmdDoctor(flags)
else if (command === 'init') fail(INIT_RETIRED)
else fail(`未知命令: ${command}`)
