#!/usr/bin/env node
/**
 * 自包含闸（E 段）：每个分发件都必须「装完即用」，不得回任何外部源拉运行时依赖。
 *
 * 为什么需要这一闸：`npm pack` / `npm publish` 会**静默剥离 node_modules**，只有
 * package.json 里 `bundledDependencies` 列出的依赖才进 tarball。此前两条通道语义
 * 不一致——zip 是自包含的，npm 装出来却是瘦包，用户侧表现为「包里明明带了 skill，
 * 换台机器 npm 装完还要联网拉一堆东西」（2.4.x 的真实故障）。
 *
 * 本闸用**真实 npm pack** 验证，而不是只看目录里有没有 node_modules：
 *   1. 对每个分发件跑 `npm pack --dry-run --json`；
 *   2. 断言根 `dependencies` 全部出现在 tarball 的 node_modules 里；
 *   3. 断言依赖闭包（传递）也都在——少一个就意味着安装后要联网；
 *   4. 断言 tarball 里没有「列了但没实体」的悬空项。
 *
 * 覆盖两种输入：
 *   - `artifacts/suites/<bridge>/package`（拼装产物，套件类，直接校验）
 *   - `A|B|artifacts/publish-c/*.zip`（已打好的 zip，解压后校验）——--zips
 *
 * 用法：
 *   node scripts/checks/check-self-contained.mjs             # 校验 artifacts/suites + artifacts/framework + 各类 dist 最新版
 *   node scripts/checks/check-self-contained.mjs --suites    # 只校验 suite 拼装产物（一并查框架包）
 *   node scripts/checks/check-self-contained.mjs --framework # 只校验框架包 artifacts/framework/package
 *   node scripts/checks/check-self-contained.mjs --zips      # 只校验 zip
 *   node scripts/checks/check-self-contained.mjs --json
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { computeDependencyClosure, createWorkspaceResolver } from '@capyclaw/plugin-kit/packaging/self-contained'

import { CLASS_IDS, classDir, suitesRoot } from '../../tooling/tools/capyclaw-plugin-release/lib/classes.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * 定位 npm CLI，跨平台。
 * Windows 官方安装器把 npm 放在 node.exe 同级的 node_modules；Linux（GitHub runner、
 * nvm、apt 等）放在 `<prefix>/lib/node_modules/npm`。两处都找不到时补一个 PATH 上的
 * `npm` 作为兜底（npm.cmd 在 Windows 上需要 shell）。
 */
function resolveNpmCli() {
  const bin = path.dirname(process.execPath)
  const candidates = [
    path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(bin, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  return candidates.find((p) => fs.existsSync(p)) || null
}

const NPM_CLI = resolveNpmCli()

const args = process.argv.slice(2)
const JSON_OUT = args.includes('--json')
const ONLY_SUITES = args.includes('--suites')
const ONLY_ZIPS = args.includes('--zips')
const ONLY_FRAMEWORK = args.includes('--framework')

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** 跑真实 npm pack，返回 tarball 内的文件路径列表。 */
function packFileList(dir) {
  const packArgs = ['pack', '--dry-run', '--json']
  const r = NPM_CLI
    ? spawnSync(process.execPath, [NPM_CLI, ...packArgs], { cwd: dir, encoding: 'utf8' })
    : spawnSync('npm', packArgs, {
        cwd: dir,
        encoding: 'utf8',
        // Windows 上 npm 是 npm.cmd，必须经 shell 才能解析。
        shell: process.platform === 'win32',
      })
  if (r.status !== 0) throw new Error(`npm pack --dry-run 失败: ${String(r.stderr || r.stdout).trim().slice(0, 300)}`)
  const text = String(r.stdout || '')
  const start = text.indexOf('[')
  if (start < 0) throw new Error('npm pack 输出不可解析')
  const parsed = JSON.parse(text.slice(start))
  const entry = Array.isArray(parsed) ? parsed[0] : parsed
  return {
    files: (entry?.files || []).map((f) => f.path),
    size: entry?.size ?? 0,
    unpackedSize: entry?.unpackedSize ?? 0,
  }
}

/** 从 tarball 文件列表里提取 node_modules 顶层包名（含 @scope/name）。 */
function packedDependencyNames(files) {
  const names = new Set()
  for (const file of files) {
    if (!file.startsWith('node_modules/')) continue
    const seg = file.split('/')
    names.add(seg[1].startsWith('@') ? `${seg[1]}/${seg[2]}` : seg[1])
  }
  return names
}

/**
 * 核心断言：一个目录打成 npm tarball 之后，运行时依赖是否全在包里。
 * @returns {{ok:boolean, errors:string[], info:object}}
 */
export function selfContainedTarballErrors(dir, { root = ROOT } = {}) {
  const errors = []
  const pkgFile = path.join(dir, 'package.json')
  if (!fs.existsSync(pkgFile)) return { ok: false, errors: [`缺少 package.json: ${dir}`], info: {} }
  const pkg = readJson(pkgFile)

  // 无运行时依赖的包（纯元数据/组合包）天然自包含。
  const runtimeDeps = Object.keys(pkg.dependencies || {})
  if (!runtimeDeps.length) {
    return { ok: true, errors: [], info: { name: pkg.name, version: pkg.version, runtimeDeps: 0, packed: 0 } }
  }

  let packed
  try {
    packed = packFileList(dir)
  } catch (error) {
    return { ok: false, errors: [error.message], info: { name: pkg.name, version: pkg.version } }
  }
  const inTarball = packedDependencyNames(packed.files)

  /* 1. 直接依赖必须在 tarball 里：缺失 = 安装时要联网。 */
  const missingDirect = runtimeDeps.filter((name) => !inTarball.has(name))
  if (missingDirect.length) {
    errors.push(`直接依赖未随包发布（安装后需回 registry 拉取）: ${missingDirect.join(', ')}`)
  }

  /* 2. 传递闭包也要在：即使直接依赖在，它的子依赖缺失同样要联网。 */
  const resolve = createWorkspaceResolver({ root, stagingDir: dir })
  const closure = computeDependencyClosure(pkg, resolve)
  const missingTransitive = closure.present.filter((name) => !inTarball.has(name))
  if (missingTransitive.length) {
    const extra = missingTransitive.filter((name) => !missingDirect.includes(name))
    if (extra.length) errors.push(`传递依赖未随包发布: ${extra.join(', ')}`)
  }
  if (closure.missing.length) {
    errors.push(`依赖无法解析到实体（打包时即缺失）: ${closure.missing.join(', ')}`)
  }

  /* 3. bundledDependencies 必须声明，否则 npm 会剥离 node_modules。 */
  const bundled = pkg.bundledDependencies || pkg.bundleDependencies
  if (!Array.isArray(bundled) || !bundled.length) {
    errors.push('缺少 bundledDependencies 声明（npm/pnpm 打包会剥离 node_modules）')
  } else {
    const undeclared = closure.present.filter((name) => !bundled.includes(name))
    if (undeclared.length) errors.push(`闭包内依赖未列入 bundledDependencies: ${undeclared.join(', ')}`)
  }

  /* 4. 不该有悬空声明：列了但包里没有，等于骗安装器。 */
  const dangling = [...inTarball].filter((name) => !closure.present.includes(name) && !runtimeDeps.includes(name))
  if (dangling.length) errors.push(`tarball 含依赖图中不存在的包: ${dangling.join(', ')}`)

  return {
    ok: errors.length === 0,
    errors,
    info: {
      name: pkg.name,
      version: pkg.version,
      runtimeDeps: runtimeDeps.length,
      closure: closure.present.length,
      packed: inTarball.size,
      tarballKB: Math.round(packed.size / 1024),
    },
  }
}

/** 列出 artifacts/suites 下各 bridge 的 package 目录。 */
function suiteDirs() {
  const base = suitesRoot(ROOT)
  if (!fs.existsSync(base)) return []
  return fs.readdirSync(base, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(base, e.name, 'package'))
    .filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
    .sort()
}

function unzip(zipFile, dest) {
  fs.mkdirSync(dest, { recursive: true })
  if (process.platform === 'win32') {
    const ps = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipFile.replace(/'/g, "''")}','${dest.replace(/'/g, "''")}')`
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`解压失败: ${r.stderr || r.stdout}`)
    return
  }
  const r = spawnSync('unzip', ['-q', zipFile, '-d', dest], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`解压失败: ${r.stderr || r.stdout}`)
}

/** 每个包名只取最新版本（扫 artifacts/dist、artifacts/publish、artifacts/publish-c）。 */
function latestZips() {
  const all = []
  for (const cls of CLASS_IDS) {
    const dir = classDir(ROOT, cls)
    let entries = []
    try { entries = fs.readdirSync(dir) } catch { continue }
    for (const file of entries) if (file.toLowerCase().endsWith('.zip')) all.push(path.join(dir, file))
  }
  const groups = new Map()
  for (const full of all) {
    const file = path.basename(full)
    const m = /^(.*)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.zip$/i.exec(file)
    if (!m) continue
    const [, name, version] = m
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push({ full, file, version })
  }
  const out = []
  for (const [, list] of groups) {
    list.sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }))
    out.push(list.at(-1).full)
  }
  return out.sort()
}

/* ────────────────────────────── 执行 ────────────────────────────── */

const results = []

/** 框架包与套件是同一类分发件：装完同样不许回 registry 拉依赖。 */
const checkFramework = () => {
  const dir = path.join(ROOT, 'artifacts', 'framework', 'package')
  if (!fs.existsSync(path.join(dir, 'package.json'))) {
    results.push({ kind: 'framework', where: 'artifacts/framework/package', ok: false, errors: ['从未拼装 artifacts/framework/package（先跑 npm run assemble:framework）'], info: {} })
    return
  }
  const r = selfContainedTarballErrors(dir, { root: ROOT })
  results.push({ kind: 'framework', where: path.relative(ROOT, dir).replace(/\\/g, '/'), ...r })
}

if (ONLY_FRAMEWORK) checkFramework()

if (!ONLY_ZIPS && !ONLY_FRAMEWORK) {
  for (const dir of suiteDirs()) {
    const r = selfContainedTarballErrors(dir, { root: ROOT })
    results.push({ kind: 'suite', where: path.relative(ROOT, dir).replace(/\\/g, '/'), ...r })
  }
  checkFramework()
}

if (!ONLY_SUITES && !ONLY_FRAMEWORK) {
  for (const zipFile of latestZips()) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-zip-'))
    try {
      unzip(zipFile, temp)
      const r = selfContainedTarballErrors(temp, { root: ROOT })
      results.push({ kind: 'zip', where: path.basename(zipFile), ...r })
    } catch (error) {
      results.push({ kind: 'zip', where: path.basename(zipFile), ok: false, errors: [error.message], info: {} })
    } finally {
      fs.rmSync(temp, { recursive: true, force: true })
    }
  }
}

const failed = results.filter((r) => !r.ok)

if (JSON_OUT) {
  console.log(JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2))
} else {
  console.log(`自包含闸：校验 ${results.length} 个分发件（真实 npm pack 断言）\n`)
  for (const r of results) {
    const mark = r.ok ? '✓' : '✗'
    const detail = r.ok
      ? `${r.info.name}@${r.info.version}  依赖 ${r.info.runtimeDeps}/闭包 ${r.info.closure}/tarball ${r.info.packed}  ${r.info.tarballKB} KB`
      : `${r.where}\n      ${r.errors.join('\n      ')}`
    console.log(`  ${mark} ${detail}`)
  }
  console.log(failed.length
    ? `\n✗ ${failed.length}/${results.length} 个分发件不自包含（安装后会回外部源拉依赖）`
    : `\n✓ 全部 ${results.length} 个分发件自包含：npm/pnpm 装完即用，无需回 registry`)
}

if (failed.length) process.exitCode = 1
