/**
 * 直接源码套件的拼装（assemble）——补 A/build/assemble-suite.mjs 覆盖不到的一类。
 *
 * assemble-suite.mjs 只认「先 build 出 A/projects/<bridge>/artifacts/plugin/<suite>」的
 * 四个 bridge（ppt/canvas/browser/wall）。capyclaw suite 是直接源码布局：
 *   A/projects/capyclaw/{package.json,dsh-suite.json,cordis.patch.yml,workbench/}
 * 成员就写在套件目录旁边（dsh-suite.json 的 path: "./workbench"）。
 *
 * publisher 的发布闸要求真 suite 必须有一份自包含拼装产物
 * （A/artifacts/suites/<id>/package，成员进 node_modules、依赖写进
 * bundledDependencies，tarball 才能「解压即用」）；没有产物就拒发——
 * 否则发出去的就是瘦包，安装时回 registry 解析，甚至像 0.1.0 那样因
 * `file:./workbench` 依赖在 npm install 阶段直接 ENOENT 失败。
 *
 * 用法：
 *   node A/build/assemble-direct-suite.mjs                     # 默认 capyclaw
 *   node A/build/assemble-direct-suite.mjs --suite A/projects/capyclaw --bridge capyclaw
 *   node A/build/assemble-direct-suite.mjs --check             # 只报新鲜度，不写盘
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { makeSelfContained } from '@capyclaw/plugin-kit/packaging/self-contained'
import { loadSuiteManifest } from '@capyclaw/suite-kit'

import { assembledSuiteDir } from '../../C/tools/capyclaw-plugin-release/lib/classes.mjs'
import { fingerprintSuite } from './suite-fingerprint.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 不进拼装产物的目录（运行时状态、VCS、测试、缓存）。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'test', 'coverage', 'dist', '.host',
  '__pycache__', '.cache', '.temp-pack', 'data',
])

function walk(from, to, { skipTop = new Set() } = {}) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || skipTop.has(entry.name)) continue
    const s = path.join(from, entry.name)
    const d = path.join(to, entry.name)
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true })
      walk(s, d)
    } else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(d), { recursive: true })
      fs.copyFileSync(s, d)
    }
  }
}

/**
 * 拼装一个直接源码套件。
 *
 * @param {{suiteDir:string, id:string, out?:string, quiet?:boolean}} options
 */
export function assembleDirectSuite({ suiteDir, id, out = REPO_ROOT, quiet = false }) {
  const manifest = loadSuiteManifest(suiteDir).manifest
  const outDir = assembledSuiteDir(out, id)

  /* 成员目录从顶层排除：它们随 node_modules 进包，不在套件根重复一份。 */
  const memberDirs = new Set(
    Object.values(manifest.packages || {})
      .map((entry) => (entry.path ? path.basename(entry.path) : null))
      .filter(Boolean),
  )

  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })

  /* 1. 套件外壳 */
  walk(suiteDir, outDir, { skipTop: memberDirs })

  /* 2. 带 path 的成员 → node_modules/<name>（provider 成员走依赖闭包） */
  const assembledPackages = {}
  const members = []
  for (const [name, entry] of Object.entries(manifest.packages || {})) {
    if (!entry.path) {
      assembledPackages[name] = entry
      continue
    }
    const src = path.resolve(suiteDir, entry.path)
    if (!fs.existsSync(path.join(src, 'package.json'))) {
      throw new Error(`成员 ${name} 路径不可解析: ${entry.path}`)
    }
    walk(src, path.join(outDir, 'node_modules', name))
    assembledPackages[name] = { ...entry, path: './node_modules/' + name }
    members.push(name)
    if (!quiet) console.log(`  ✓ 拼装 ${name} ← ${path.relative(REPO_ROOT, src).split('\\').join('/')}`)
  }

  /* 3. 清单路径改写成包内 node_modules */
  fs.writeFileSync(
    path.join(outDir, 'dsh-suite.json'),
    JSON.stringify({ ...manifest, packages: assembledPackages }, null, 2) + '\n',
  )

  /* 4. 依赖闭包自包含 */
  const vendored = makeSelfContained({ stagingDir: outDir, root: out, verbose: !quiet })

  /* 5. 拼装元数据（新鲜度校验用） */
  const suitePkg = JSON.parse(fs.readFileSync(path.join(suiteDir, 'package.json'), 'utf8'))
  const source = fingerprintSuite(suiteDir)
  fs.writeFileSync(
    path.join(outDir, 'assemble.json'),
    JSON.stringify({
      version: 1,
      bridge: id,
      suite: suitePkg.name,
      suiteVersion: suitePkg.version,
      assembledAt: new Date().toISOString(),
      sourceHash: source.hash,
      members,
      dependencies: vendored.bundled,
      missingDependencies: vendored.missing,
    }, null, 2) + '\n',
  )

  if (!quiet) {
    console.log(`✓ ${suitePkg.name}@${suitePkg.version} 拼装完成 → ${path.relative(REPO_ROOT, outDir).split('\\').join('/')}`)
    console.log(`  成员 ${members.length} 个；依赖 ${vendored.bundled.length} 个${vendored.missing.length ? `；未解析 ${vendored.missing.join(', ')}` : ''}`)
  }
  return { outDir, manifest, members, vendored }
}

/** 新鲜度：拼装产物是否落后于套件源码。 */
export function checkDirectSuite({ suiteDir, id, out = REPO_ROOT }) {
  const outDir = assembledSuiteDir(out, id)
  const metaFile = path.join(outDir, 'assemble.json')
  if (!fs.existsSync(metaFile)) return { id, status: 'missing', outDir }
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
  const current = fingerprintSuite(suiteDir)
  return {
    id,
    status: meta.sourceHash === current.hash ? 'fresh' : 'stale',
    outDir,
    recordedHash: meta.sourceHash || null,
    currentHash: current.hash,
  }
}

function main() {
  const argv = process.argv.slice(2)
  const argValue = (flag, fallback) => {
    const i = argv.indexOf(flag)
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
  }
  const suiteDir = path.resolve(argValue('--suite', path.join(REPO_ROOT, 'A', 'projects', 'capyclaw')))
  const id = argValue('--bridge', path.basename(suiteDir))
  const out = path.resolve(argValue('--out', REPO_ROOT))

  if (argv.includes('--check')) {
    const row = checkDirectSuite({ suiteDir, id, out })
    if (row.status === 'fresh') console.log(`· ${id}: 拼装产物最新（${row.currentHash.slice(0, 12)}…）`)
    else if (row.status === 'missing') console.log(`· ${id}: 还没有拼装产物（发布前先跑 npm run assemble:capyclaw）`)
    else {
      console.error(`✗ ${id}: 拼装产物已落后于套件源码（${String(row.recordedHash).slice(0, 12)}… ≠ ${row.currentHash.slice(0, 12)}…）`)
      process.exitCode = 1
    }
    return
  }

  assembleDirectSuite({ suiteDir, id, out })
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
