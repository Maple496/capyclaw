#!/usr/bin/env node
/**
 * 跨仓消费者契约验证（框架开发的一键回归入口）。
 *
 * 背景：app 套件已迁到独立仓，依赖方向只有一个方向——套件仓 → 已拼装的框架产物。
 * 框架改了导出面/ABI 之后，本仓 `npm run check` + `npm run test:all` 全绿并不代表
 * 消费者还接得上。这个脚本把「跨仓验证」变成一条命令：
 *
 *   1. 重新拼装框架产物（默认执行；--skip-build 用现有产物）
 *   2. 静态解析消费者源码里所有 `@capyclaw/*` import，逐条对照框架产物 package.json
 *      的 exports 映射检查目标是否存在（改导出路径/删子路径会在这里立刻红）
 *   3. 让消费者把框架链接指向本次产物（调用消费者自己的 `link:framework` 脚本，
 *      CAPYCLAW_FRAMEWORK_PACKAGE 指向本仓 artifacts/framework/package）
 *   4. 运行消费者的 npm 脚本（默认 `test`；可重复 --consumer-script 指定）
 *
 * 本脚本不硬编码任何消费者路径：必须由调用方显式传 --app-repo <dir>（或 --app-repo=<dir>）。
 * 依赖方向仍是单向的：本仓产品代码不引用套件仓；这只是开发期的可选验证工具。
 *
 * 用法（消费者仓路径由调用方显式给出，示例里的 <消费者仓> 换成实际目录）：
 *   npm run verify:consumer -- --app-repo <消费者仓>
 *   npm run verify:consumer -- --app-repo <消费者仓> --skip-build --consumer-script test:scripts
 *   npm run verify:consumer -- --app-repo <消费者仓> --skip-tests   # 只查 ABI 解析+链接
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, '..', '..')
const ARTIFACT = path.join(ROOT, 'artifacts', 'framework', 'package')
const TAG = '[verify:consumer]'

const SKIP_DIRS = new Set(['node_modules', 'artifacts', 'dist', '.git', 'archive', '.dsh-created-plugins', 'reports', 'coverage', '.cache'])
const SOURCE_EXT = new Set(['.mjs', '.cjs', '.js', '.mts', '.cts', '.ts', '.jsx', '.tsx'])
const IMPORT_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])(@capyclaw\/[^'"]+)\1/g

export function parseArgs(argv) {
  const options = { appRepo: '', skipBuild: false, noLink: false, skipTests: false, consumerScripts: [], help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--app-repo') options.appRepo = argv[++i] || ''
    else if (arg.startsWith('--app-repo=')) options.appRepo = arg.slice('--app-repo='.length)
    else if (arg === '--skip-build') options.skipBuild = true
    else if (arg === '--no-link') options.noLink = true
    else if (arg === '--skip-tests') options.skipTests = true
    else if (arg === '--consumer-script') {
      const name = argv[++i]
      if (!name || name.startsWith('--')) throw new Error('--consumer-script 缺脚本名')
      options.consumerScripts.push(name)
    } else if (arg.startsWith('--consumer-script=')) {
      const name = arg.slice('--consumer-script='.length)
      if (!name) throw new Error('--consumer-script 缺脚本名')
      options.consumerScripts.push(name)
    } else throw new Error(`未知参数：${arg}`)
  }
  return options
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function toPosix(value) {
  return value.split(path.sep).join('/')
}

/** 把 exports 目标里的所有字符串收出来（跳过只给类型用的 types 条件）。 */
function collectTargets(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) collectTargets(item, out)
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'types') continue
      collectTargets(item, out)
    }
  }
  return out
}

function firstExistingTarget(pkgDir, targets, star) {
  const base = path.resolve(pkgDir)
  for (let target of targets) {
    if (star !== undefined) target = target.split('*').join(star)
    if (!target.startsWith('./') && !target.startsWith('../') && !path.isAbsolute(target)) continue
    const abs = path.resolve(base, target)
    if (abs !== base && !abs.startsWith(base + path.sep)) continue
    if (fs.existsSync(abs)) return target
  }
  return null
}

/**
 * 按框架包的 package.json exports 解析 `@capyclaw/<pkg>/<subpath>`。
 * 只校验目标文件存在于产物里，不执行导入（零副作用）。
 * @returns {{ok: boolean, target?: string, reason?: string}}
 */
export function resolvePackageSubpath(pkgDir, manifest, subpath) {
  const key = subpath ? `./${subpath}` : '.'
  const exp = manifest.exports
  if (exp !== undefined) {
    if (typeof exp === 'string' || Array.isArray(exp)) {
      if (key !== '.') return { ok: false, reason: 'exports 只声明了包根 .' }
      const target = firstExistingTarget(pkgDir, collectTargets(exp))
      return target ? { ok: true, target } : { ok: false, reason: 'exports 目标文件不存在' }
    }
    if (exp && typeof exp === 'object') {
      const keys = Object.keys(exp)
      const subpathMap = keys.some((name) => name.startsWith('.'))
      if (!subpathMap) {
        if (key !== '.') return { ok: false, reason: 'exports 只声明了包根 .' }
        const target = firstExistingTarget(pkgDir, collectTargets(exp))
        return target ? { ok: true, target } : { ok: false, reason: 'exports 目标文件不存在' }
      }
      if (Object.prototype.hasOwnProperty.call(exp, key)) {
        const target = firstExistingTarget(pkgDir, collectTargets(exp[key]))
        return target ? { ok: true, target } : { ok: false, reason: `exports ${key} 的目标文件不存在` }
      }
      for (const pattern of keys) {
        const star = pattern.indexOf('*')
        if (star < 0) continue
        const prefix = pattern.slice(0, star)
        const suffix = pattern.slice(star + 1)
        if (!key.startsWith(prefix) || !key.endsWith(suffix) || key.length < prefix.length + suffix.length) continue
        const matched = key.slice(prefix.length, suffix.length ? key.length - suffix.length : undefined)
        const target = firstExistingTarget(pkgDir, collectTargets(exp[pattern]), matched)
        if (target) return { ok: true, target }
      }
      return { ok: false, reason: `exports 没有声明 ${key}` }
    }
    return { ok: false, reason: 'exports 字段形状不可识别' }
  }
  /* 无 exports：按 CommonJS/ESM 常规路径探测。 */
  const candidates = key === '.'
    ? [manifest.main || './index.js', './index.js', './index.mjs']
    : [`./${subpath}`, `./${subpath}.js`, `./${subpath}.mjs`, `./${subpath}/index.js`, `./${subpath}/index.mjs`]
  const target = firstExistingTarget(pkgDir, candidates)
  return target ? { ok: true, target } : { ok: false, reason: '没有 exports 且目标文件不存在' }
}

/** 列出框架产物里自带的 @capyclaw 包（含 @capyclaw/framework 自身）。 */
export function listFrameworkPackages(artifactRoot = ARTIFACT) {
  const packages = new Map()
  const rootManifestFile = path.join(artifactRoot, 'package.json')
  if (!fs.existsSync(rootManifestFile)) return packages
  try {
    const manifest = readJson(rootManifestFile)
    if (manifest.name) packages.set(manifest.name, { dir: artifactRoot, manifest })
  } catch { /* 交主流程报产物无效 */ }
  const scopeDir = path.join(artifactRoot, 'node_modules', '@capyclaw')
  let entries = []
  try { entries = fs.readdirSync(scopeDir, { withFileTypes: true }) } catch { return packages }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(scopeDir, entry.name)
    const file = path.join(dir, 'package.json')
    if (!fs.existsSync(file)) continue
    try {
      const manifest = readJson(file)
      if (manifest.name) packages.set(manifest.name, { dir, manifest })
    } catch { /* 损坏的包由发布的其它闸拦；这里跳过 */ }
  }
  return packages
}

function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

/** 扫描消费者源码里对 @capyclaw/* 的 import，返回去重前的全部出现位置。 */
export function scanConsumerImports(consumerRoot) {
  const hits = []
  function walk(dir) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full)
        continue
      }
      if (!entry.isFile() || !SOURCE_EXT.has(path.extname(entry.name))) continue
      let text
      try { text = fs.readFileSync(full, 'utf8') } catch { continue }
      for (const match of text.matchAll(IMPORT_RE)) {
        hits.push({
          file: toPosix(path.relative(consumerRoot, full)),
          line: lineOf(text, match.index),
          specifier: match[2],
        })
      }
    }
  }
  for (const dir of ['layers', 'tooling', 'host-plugins', 'scripts']) walk(path.join(consumerRoot, dir))
  return hits
}

/**
 * 静态 ABI 面审计：消费者 import 的每个 @capyclaw 包若由框架产物提供，
 * 其子路径必须能在该包 exports 里解析到真实文件。消费者自己的 @capyclaw 包
 * （如 document-workbench）不在框架产物里，不归本检查管。
 */
export function auditConsumerAbi({ consumerRoot, artifactRoot = ARTIFACT }) {
  const frameworkPackages = listFrameworkPackages(artifactRoot)
  const hits = scanConsumerImports(consumerRoot)
  const specifiers = new Set()
  const missing = []
  let checked = 0
  for (const hit of hits) {
    const parts = hit.specifier.split('/')
    const pkgName = `${parts[0]}/${parts[1]}`
    const subpath = parts.slice(2).join('/')
    if (!frameworkPackages.has(pkgName)) continue
    checked++
    specifiers.add(hit.specifier)
    const { dir, manifest } = frameworkPackages.get(pkgName)
    const resolved = resolvePackageSubpath(dir, manifest, subpath)
    if (!resolved.ok) {
      missing.push({ ...hit, reason: resolved.reason })
    }
  }
  return { hits, checked, specifiers, missing, packageCount: frameworkPackages.size, frameworkPackages }
}

function npmExec(args, options) {
  const npmCli = process.env.npm_execpath
  if (npmCli && fs.existsSync(npmCli)) {
    return spawnSync(process.execPath, [npmCli, ...args], { ...options, windowsHide: true })
  }
  return spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    ...options, windowsHide: true, shell: process.platform === 'win32',
  })
}

function printUsage() {
  console.error(`${TAG} 用法：npm run verify:consumer -- --app-repo <消费者仓目录> [选项]`)
  console.error('  --skip-build              用现有框架产物，不重新拼装')
  console.error('  --no-link                 不调用消费者的 link:framework')
  console.error('  --skip-tests              只做 ABI 解析（和链接），不跑消费者测试')
  console.error('  --consumer-script <name>  要跑的消费者 npm 脚本（可重复；默认 test）')
}

export function main(argv = process.argv.slice(2)) {
  let options
  try { options = parseArgs(argv) } catch (error) {
    console.error(`${TAG} ${error.message}`)
    printUsage()
    return 1
  }
  if (options.help) { printUsage(); return 0 }
  if (!options.appRepo) {
    console.error(`${TAG} 必须显式传 --app-repo <消费者仓目录>（本仓不内置任何消费者路径）`)
    printUsage()
    return 1
  }
  const consumerRoot = path.resolve(options.appRepo)
  const consumerManifestFile = path.join(consumerRoot, 'package.json')
  if (!fs.existsSync(consumerManifestFile)) {
    console.error(`${TAG} 消费者目录无效（没有 package.json）：${consumerRoot}`)
    return 1
  }
  let consumerManifest
  try { consumerManifest = readJson(consumerManifestFile) } catch (error) {
    console.error(`${TAG} 消费者 package.json 不合法：${error.message}`)
    return 1
  }
  console.log(`${TAG} 框架仓：${ROOT}`)
  console.log(`${TAG} 消费者仓：${consumerRoot}`)

  /* 1. 框架产物 */
  if (!options.skipBuild) {
    console.log(`${TAG} [1/4] 拼装框架产物（assemble-framework）…`)
    const built = spawnSync(process.execPath, [path.join(ROOT, 'tooling', 'build', 'assemble-framework.mjs')], {
      cwd: ROOT, stdio: 'inherit', windowsHide: true,
    })
    if (built.status !== 0) {
      console.error(`${TAG} 框架产物拼装失败（exit ${built.status ?? built.error?.message}）`)
      return 1
    }
  } else {
    console.log(`${TAG} [1/4] 使用现有框架产物（--skip-build）`)
  }
  if (!fs.existsSync(path.join(ARTIFACT, 'node_modules', '@capyclaw', 'foundation', 'package.json'))) {
    console.error(`${TAG} 框架产物无效或不存在：${ARTIFACT}（先 npm run assemble:framework）`)
    return 1
  }

  /* 2. 静态 ABI 面 */
  console.log(`${TAG} [2/4] 核对消费者 import 与框架产物 exports …`)
  const abi = auditConsumerAbi({ consumerRoot })
  console.log(`${TAG}   框架产物包 ${abi.packageCount} 个；消费者 @capyclaw import ${abi.hits.length} 处（其中框架提供的 ${abi.checked} 处 / ${abi.specifiers.size} 个入口）；缺失 ${abi.missing.length} 处`)
  if (abi.missing.length) {
    console.error(`${TAG} ✗ 消费者引用了框架产物里不存在/未导出的入口：`)
    for (const item of abi.missing) {
      console.error(`- ${item.file}:${item.line}  ${item.specifier}  （${item.reason}）`)
    }
    return 1
  }

  /* 3. 重链消费者 */
  const scripts = consumerManifest.scripts || {}
  if (!options.noLink && typeof scripts['link:framework'] === 'string') {
    console.log(`${TAG} [3/4] 消费者重链框架（npm run link:framework → ${ARTIFACT}）…`)
    const linked = npmExec(['run', 'link:framework'], {
      cwd: consumerRoot, stdio: 'inherit',
      env: { ...process.env, CAPYCLAW_FRAMEWORK_PACKAGE: ARTIFACT },
    })
    if (linked.status !== 0) {
      console.error(`${TAG} ✗ 消费者重链失败（exit ${linked.status ?? linked.error?.message}）`)
      return 1
    }
  } else if (options.noLink) {
    console.log(`${TAG} [3/4] 跳过重链（--no-link）`)
  } else {
    console.log(`${TAG} [3/4] 消费者没有 link:framework 脚本，跳过重链（沿用其现有依赖解析）`)
  }

  /* 4. 消费者测试 */
  if (options.skipTests) {
    console.log(`${TAG} [4/4] 跳过消费者测试（--skip-tests）`)
  } else {
    const wanted = options.consumerScripts.length ? options.consumerScripts : ['test']
    for (const name of wanted) {
      if (typeof scripts[name] !== 'string') {
        console.error(`${TAG} ✗ 消费者 package.json 没有脚本 ${name}`)
        return 1
      }
      console.log(`${TAG} [4/4] 运行消费者脚本：npm run ${name}`)
      const ran = npmExec(['run', name], { cwd: consumerRoot, stdio: 'inherit', env: process.env })
      if (ran.status !== 0) {
        console.error(`${TAG} ✗ 消费者脚本 ${name} 失败（exit ${ran.status ?? ran.error?.message}）`)
        return 1
      }
    }
  }

  console.log(`${TAG} ✓ 通过：框架产物（${path.basename(ARTIFACT)}）与消费者 ${consumerRoot} 的契约一致`)
  return 0
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`${TAG} 异常：${error?.stack || error}`)
    process.exitCode = 1
  }
}
