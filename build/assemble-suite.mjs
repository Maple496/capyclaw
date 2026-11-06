#!/usr/bin/env node
/**
 * C 段：拼装。
 *
 * 输入：B 段产物（projects/<id>/artifacts/plugin/ 下的 suite + workbench + skill 包）
 *      与基建包（packages/ 下的 public 插件、kit、foundation、broker…）。
 * 输出：dist/suites/<bridge>/package/ —— 一个**自包含**的 suite 包：
 *   - dsh-suite.json 的 packages[].path 改写为 ./node_modules/<包名>
 *   - 成员包与它们的依赖全部拷进包内 node_modules/
 *   - services.json 的 ${PACKAGE_DIR}/node_modules/... 因此真实可解析
 *
 * 没有这一步，suite 包只是「仓库目录结构的相对路径引用」：解压即断（zip 里没有
 * 兄弟目录），而 services.json 又按 npm 语义寻址——两套约定互相矛盾。
 *
 * 用法：
 *   node build/assemble-suite.mjs [--bridge <id>|--all] [--out <dir>]
 *   node build/assemble-suite.mjs --check     # 只校验已有拼装产物是否落后于 B 段产物
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadSuiteManifest } from '@capyclaw/suite-kit'

import { BRIDGES } from './bridges.mjs'
import { REPO_ROOT, walkFiles, workspacePackageDir } from './bridge-build.mjs'
import { fingerprintSuite } from './suite-fingerprint.mjs'

const DIST = path.join(REPO_ROOT, 'dist')
/** 运行时状态与依赖目录一律不进拼装产物。 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'test', 'coverage', 'dist', '.host', '__pycache__', '.cache', '.temp-pack'])
const SKIP_RELS = [/^data\//]

function copyPackageTree(src, dst) {
  const copied = []
  for (const rel of walkFiles(src)) {
    if (SKIP_RELS.some((pattern) => pattern.test(rel))) continue
    if (rel.split('/').some((part) => SKIP_DIRS.has(part))) continue
    const to = path.join(dst, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(path.join(src, rel), to)
    copied.push(rel)
  }
  return copied
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** 依赖解析：工作区包（packages/、extensions/）与仓库 node_modules 里的外部包都算。 */
function resolveDependencyDir(name) {
  const dir = workspacePackageDir(name)
  if (!dir) return null
  if (!fs.existsSync(path.join(dir, 'package.json'))) return null
  return dir
}

/**
 * 把成员包的依赖（递归）装进 bundle 的 node_modules。
 * 只处理能解析到具体目录的依赖；解析不到的（未安装）由发布闸/安装侧负责报错。
 */
function vendorDependencies(bundleModules, seeds) {
  const installed = new Set()
  const queue = [...seeds]
  const missing = []
  while (queue.length) {
    const name = queue.shift()
    if (installed.has(name)) continue
    const dir = resolveDependencyDir(name)
    if (!dir) { missing.push(name); continue }
    const dst = path.join(bundleModules, name)
    if (!fs.existsSync(dst)) copyPackageTree(dir, dst)
    installed.add(name)
    let pkg = {}
    try { pkg = readJson(path.join(dir, 'package.json')) } catch { /* 坏包由打包闸报 */ }
    for (const dep of Object.keys(pkg.dependencies || {})) queue.push(dep)
  }
  return { installed: [...installed].sort(), missing: [...new Set(missing)].sort() }
}

export function assembleSuite(bridge, { out = DIST, quiet = false } = {}) {
  const suiteDir = path.join(REPO_ROOT, 'projects', bridge.dir, 'artifacts', 'plugin', bridge.suite)
  if (!fs.existsSync(path.join(suiteDir, 'dsh-suite.json'))) {
    throw new Error(`suite 产物缺少 dsh-suite.json（先跑 npm run build）: ${suiteDir}`)
  }
  const loaded = loadSuiteManifest(suiteDir)
  const manifest = loaded.manifest
  const outDir = path.join(out, 'suites', bridge.id, 'package')

  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  /* 1. suite 外壳本身（不含 node_modules / 运行时状态） */
  copyPackageTree(suiteDir, outDir)

  /* 2. 成员包：manifest 的 path 是按 suite 目录解析的（B 段：../capyclaw-xxx） */
  const modules = path.join(outDir, 'node_modules')
  const members = []
  const assembledPackages = {}
  for (const [name, entry] of Object.entries(manifest.packages || {})) {
    const src = entry.path ? path.resolve(suiteDir, entry.path) : null
    if (!src || !fs.existsSync(path.join(src, 'package.json'))) {
      throw new Error(`suite ${manifest.name} 的成员 ${name} 路径不可解析: ${entry.path}`)
    }
    const dst = path.join(modules, name)
    copyPackageTree(src, dst)
    assembledPackages[name] = { ...entry, path: './node_modules/' + name }
    members.push(name)
    if (!quiet) console.log(`  ✓ 拼装 ${name} ← ${path.relative(REPO_ROOT, src).split('\\').join('/')}`)
  }

  /* 3. 改写清单：components 已展开成 packages，路径改为包内 node_modules */
  const assembledManifest = {
    ...manifest,
    packages: assembledPackages,
  }
  delete assembledManifest.components
  fs.writeFileSync(path.join(outDir, 'dsh-suite.json'), JSON.stringify(assembledManifest, null, 2) + '\n')

  /* 4. 依赖（含成员的外部依赖）：包内 node_modules 必须能支撑独立运行 */
  const seeded = []
  for (const name of members) {
    const pkgFile = path.join(modules, name, 'package.json')
    if (!fs.existsSync(pkgFile)) continue
    const pkg = readJson(pkgFile)
    for (const dep of Object.keys(pkg.dependencies || {})) seeded.push(dep)
  }
  const vendored = vendorDependencies(modules, seeded)

  /* 5. 拼装元数据：发布侧据此识别「这个目录已经是自包含包」，
   *    并据此判断拼装产物是否已经落后于 B 段产物（sourceHash）。 */
  const source = fingerprintSuite(suiteDir)
  const meta = {
    version: 1,
    bridge: bridge.id,
    suite: manifest.name,
    suiteVersion: manifest.version,
    assembledAt: new Date().toISOString(),
    sourceHash: source.hash,
    sourceFiles: source.files,
    members,
    dependencies: vendored.installed,
    missingDependencies: vendored.missing,
  }
  fs.writeFileSync(path.join(outDir, 'assemble.json'), JSON.stringify(meta, null, 2) + '\n')

  if (!quiet) {
    console.log(`✓ ${manifest.name}@${manifest.version} 拼装完成 → ${path.relative(REPO_ROOT, outDir).split('\\').join('/')}`)
    console.log(`  成员 ${members.length} 个；依赖 ${vendored.installed.length} 个；源指纹 ${source.hash.slice(0, 12)}…${vendored.missing.length ? `；未解析 ${vendored.missing.join(', ')}` : ''}`)
  }
  return { outDir, manifest, meta, members }
}

/**
 * 新鲜度校验：拼装产物是否落后于 B 段产物。
 *
 * 只检查**已存在**的拼装产物；从未拼装过时返回 missing（由调用方决定是否要求先拼装）。
 */
export function checkSuiteFresh(bridge, { out = DIST } = {}) {
  const suiteDir = path.join(REPO_ROOT, 'projects', bridge.dir, 'artifacts', 'plugin', bridge.suite)
  const bundleDir = path.join(out, 'suites', bridge.id, 'package')
  const metaFile = path.join(bundleDir, 'assemble.json')
  if (!fs.existsSync(metaFile)) return { bridge: bridge.id, status: 'missing', bundleDir }
  if (!fs.existsSync(path.join(suiteDir, 'dsh-suite.json'))) {
    return { bridge: bridge.id, status: 'no-source', bundleDir }
  }
  const meta = readJson(metaFile)
  const current = fingerprintSuite(suiteDir)
  return {
    bridge: bridge.id,
    status: meta.sourceHash === current.hash ? 'fresh' : 'stale',
    bundleDir,
    recordedHash: meta.sourceHash || null,
    currentHash: current.hash,
    assembledAt: meta.assembledAt || null,
  }
}

function checkAll({ out }) {
  let failed = false
  const rows = BRIDGES.map((bridge) => checkSuiteFresh(bridge, { out }))
  for (const row of rows) {
    if (row.status === 'fresh') {
      console.log(`· ${row.bridge}: 拼装产物最新（${row.currentHash.slice(0, 12)}…）`)
    } else if (row.status === 'missing' || row.status === 'no-source') {
      console.log(`· ${row.bridge}: 还没有拼装产物（跳过；发布时先跑 npm run assemble）`)
    } else {
      failed = true
      console.error(`✗ ${row.bridge}: 拼装产物已落后于 B 段产物（${String(row.recordedHash).slice(0, 12)}… ≠ ${row.currentHash.slice(0, 12)}…）——先跑 npm run assemble`)
    }
  }
  if (failed) process.exitCode = 1
  return rows
}

function main() {
  const argv = process.argv.slice(2)
  const argValue = (flag, fallback) => {
    const i = argv.indexOf(flag)
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
  }
  const out = path.resolve(argValue('--out', DIST))
  if (argv.includes('--check')) {
    checkAll({ out })
    return
  }
  const onlyBridge = argValue('--bridge', null)
  const all = argv.includes('--all') || !onlyBridge
  const targets = all ? BRIDGES : BRIDGES.filter((bridge) => bridge.id === onlyBridge)
  if (!targets.length) throw new Error(`未知 bridge: ${onlyBridge}`)
  for (const bridge of targets) assembleSuite(bridge, { out })
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    main()
  } catch (error) {
    console.error(`✗ ${error.message}`)
    process.exit(1)
  }
}
