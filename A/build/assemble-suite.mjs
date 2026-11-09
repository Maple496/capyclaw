#!/usr/bin/env node
/**
 * C 段：拼装。
 *
 * 输入：B 段产物（A/projects/<id>/artifacts/plugin/ 下的 suite + workbench + skill 包）
 *      与基建包（C/packages/ 下的 public 插件、kit、foundation、broker…）。
 * 输出：A/artifacts/suites/<bridge>/package/ —— 一个**自包含**的 suite 包：
 *   - dsh-suite.json 的 packages[].path 改写为 ./node_modules/<包名>
 *   - 成员包与它们的依赖全部拷进包内 node_modules/
 *   - package.json 的 bundledDependencies 写成完整依赖闭包
 *   - services.json 的 ${PACKAGE_DIR}/node_modules/... 因此真实可解析
 *
 * 「自包含」必须同时覆盖两条分发通道：
 *   - zip：packPlugin 保留 node_modules，解压即用；
 *   - npm/pnpm：只有 bundledDependencies 列出的依赖才不会被剥离。
 * 缺了后者，`dsh plugin add @capyclaw/ppt-suite` 装出来的包没有成员，
 * 只能回过头去 registry 逐个解析——这正是 2.4.x 时代的行为。
 *
 * 没有这一步，suite 包只是「仓库目录结构的相对路径引用」：解压即断（zip 里没有
 * 兄弟目录），而 services.json 又按 npm 语义寻址——两套约定互相矛盾。
 *
 * 用法：
 *   node A/build/assemble-suite.mjs [--bridge <id>|--all] [--out <源根>]
 *   node A/build/assemble-suite.mjs --check     # 只校验已有拼装产物是否落后于 B 段产物
 *   （--out 默认仓库根；拼装产物固定落 <源根>/A/artifacts/suites）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadSuiteManifest } from '@capyclaw/suite-kit'
import { makeSelfContained } from '@capyclaw/plugin-kit/packaging/self-contained'

import { BRIDGES } from './bridges.mjs'
import { REPO_ROOT, walkFiles } from './bridge-build.mjs'
import { fingerprintSuite } from './suite-fingerprint.mjs'
import { assembledSuiteDir } from '../../C/tools/capyclaw-plugin-release/lib/classes.mjs'

/** 源根 = 仓库根（与发布工具一致）：拼装产物落 <源根>/A/artifacts/suites。 */
const SOURCE_ROOT = REPO_ROOT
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

export function assembleSuite(bridge, { out = SOURCE_ROOT, quiet = false } = {}) {
  const suiteDir = path.join(REPO_ROOT, 'A/projects', bridge.dir, 'artifacts', 'plugin', bridge.suite)
  if (!fs.existsSync(path.join(suiteDir, 'dsh-suite.json'))) {
    throw new Error(`suite 产物缺少 dsh-suite.json（先跑 npm run build）: ${suiteDir}`)
  }
  const loaded = loadSuiteManifest(suiteDir)
  const manifest = loaded.manifest
  const outDir = assembledSuiteDir(out, bridge.id)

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

  /* 4. 依赖（含成员的外部依赖）：包内 node_modules 必须能支撑独立运行。
   *    同时写入 bundledDependencies——npm/pnpm 打包时只保留列出的依赖，
   *    否则 tarball 里的 node_modules 会被整体剥离，安装后又回 registry 拉取。 */
  const vendored = makeSelfContained({ stagingDir: outDir, root: REPO_ROOT, verbose: !quiet })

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
    dependencies: vendored.bundled,
    missingDependencies: vendored.missing,
  }
  fs.writeFileSync(path.join(outDir, 'assemble.json'), JSON.stringify(meta, null, 2) + '\n')

  if (!quiet) {
    console.log(`✓ ${manifest.name}@${manifest.version} 拼装完成 → ${path.relative(REPO_ROOT, outDir).split('\\').join('/')}`)
    console.log(`  成员 ${members.length} 个；依赖 ${vendored.bundled.length} 个（已写入 bundledDependencies）；源指纹 ${source.hash.slice(0, 12)}…${vendored.missing.length ? `；未解析 ${vendored.missing.join(', ')}` : ''}`)
  }
  return { outDir, manifest, meta, members }
}

/**
 * 新鲜度校验：拼装产物是否落后于 B 段产物。
 *
 * 只检查**已存在**的拼装产物；从未拼装过时返回 missing（由调用方决定是否要求先拼装）。
 */
export function checkSuiteFresh(bridge, { out = SOURCE_ROOT } = {}) {
  const suiteDir = path.join(REPO_ROOT, 'A/projects', bridge.dir, 'artifacts', 'plugin', bridge.suite)
  const bundleDir = assembledSuiteDir(out, bridge.id)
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
  const out = path.resolve(argValue('--out', SOURCE_ROOT))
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
