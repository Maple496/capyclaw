#!/usr/bin/env node
/**
 * 可复现构建闸（P0）。
 *
 * A 段 工具链钉死（默认执行，秒级）：
 *   node 版本必须与 .nvmrc 完全一致（不是 >=，是完全一致）；
 *   - package.json 的 packageManager 必须与当前 npm 完全一致；
 *   - package-lock.json 必须是 lockfileVersion 3，且每个 workspace 包都在锁里登记为 link；
 *   - 每个 package.json 声明的依赖都必须能在锁里找到条目（锁过期 ⇒ npm ci 失败）。
 *   任何一条不满足 ⇒ 报错退出（否则「同一条命令两台机器装出不同目录树」无从判定）。
 *
 * B 段 产物确定性（默认执行，可用 --no-build 跳过）：
 *   固定 SOURCE_DATE_EPOCH，完整跑两遍构建链（四桥 → assemble --all → assemble:framework），
 *   每遍开始前先删掉产物目录（artifacts/suites/<id>/package、artifacts/framework/package），
 *   即两遍都是「从空目录开始」的干净构建；两遍都对产物目录树取指纹
 *   （相对路径 + sha256 + 大小），指纹必须完全一致。
 *   SOURCE_DATE_EPOCH 缺省 '0'。
 *
 * 用法：
 *   node scripts/checks/check-repro.mjs                 # A + B（两遍构建）
 *   node scripts/checks/check-repro.mjs --no-build      # 只查工具链
 *   node scripts/checks/check-repro.mjs --once          # 只构建一次并打印指纹
 *   node scripts/checks/check-repro.mjs --epoch 1700000000
 *   node scripts/checks/check-repro.mjs --fingerprint-out repro/fingerprint.json
 *       把两遍构建的指纹（含逐文件 sha256）写成 JSON，供跨机对拍
 *       （scripts/checks/repro-compare.mjs；CI 的 repro 作业三套 OS 各产一份）。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { diffManifests, manifestDigest, resolveBuildEpoch, treeManifest } from '../../tooling/build/lib/repro.mjs'
import { BRIDGES, bridgeDir } from '../../tooling/build/bridges.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const args = process.argv.slice(2)
const noBuild = args.includes('--no-build')
const once = args.includes('--once')
const skipBridges = args.includes('--skip-bridges')
const fingerprintOutIndex = args.indexOf('--fingerprint-out')
const fingerprintOut = fingerprintOutIndex >= 0 && args[fingerprintOutIndex + 1]
  ? path.resolve(process.cwd(), args[fingerprintOutIndex + 1])
  : null
const epochArgIndex = args.indexOf('--epoch')
const epoch = resolveBuildEpoch(epochArgIndex >= 0 ? args[epochArgIndex + 1] : (process.env.SOURCE_DATE_EPOCH ?? '0'))

const errors = []
const notes = []

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function toPosix(value) {
  return value.split(path.sep).join('/')
}

/* ---------------------------------------------------------------- A 段 */

function checkNodePin() {
  const nvmrcPath = path.join(ROOT, '.nvmrc')
  if (!fs.existsSync(nvmrcPath)) {
    errors.push('.nvmrc 缺失：node 版本无钉死入口')
    return
  }
  const pinned = fs.readFileSync(nvmrcPath, 'utf8').trim().replace(/^v/, '')
  const actual = process.versions.node
  if (pinned !== actual) {
    errors.push(`node 版本不符：.nvmrc 钉死 ${pinned}，实际 ${actual}（请用对应版本重装依赖并重建）`)
    return
  }
  notes.push(`node 版本 = ${actual}（与 .nvmrc 一致）`)
}

function detectNpmVersion() {
  /* 不依赖 spawn：沙箱下 node→cmd/npm 会被 EPERM 挡住，且 shell:true 在 Windows 上不被推荐。
   * 三处来源都与「真正会执行安装的 npm」一致，按可靠性排序。 */
  const userAgent = process.env.npm_config_user_agent || ''
  const fromAgent = /(?:^|\s)npm\/(\S+)/.exec(userAgent)
  if (fromAgent) return fromAgent[1]

  const candidates = [
    /* node 发行版自带 npm。 */
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'package.json'),
    /* PATH 里的全局 npm（npm.cmd/npm 同级的 node_modules/npm）。 */
    ...String(process.env.PATH || '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, 'node_modules', 'npm', 'package.json')),
  ]
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue
    try {
      const version = readJson(file).version
      if (typeof version === 'string' && version.trim()) return version.trim()
    } catch {
      /* 继续找下一个候选 */
    }
  }
  return ''
}

function checkPackageManager() {
  const manifest = readJson(path.join(ROOT, 'package.json'))
  const declared = typeof manifest.packageManager === 'string' ? manifest.packageManager.trim() : ''
  if (!declared) {
    errors.push('package.json 缺少 packageManager（应写 npm@<版本>）：包的安装器无钉死入口')
    return
  }
  const matched = /^npm@(.+)$/.exec(declared)
  if (!matched) {
    errors.push(`packageManager 只支持 npm（当前：${declared}）`)
    return
  }
  const actual = detectNpmVersion()
  if (!actual) {
    errors.push('无法确定当前 npm 版本（npm_config_user_agent 与 PATH 里的 npm 都没读到版本）')
    return
  }
  if (declared !== `npm@${actual}`) {
    errors.push(`npm 版本不符：packageManager 钉死 ${declared}，实际 npm@${actual}`)
    return
  }
  notes.push(`npm 版本 = ${actual}（与 packageManager 一致）`)
}

function checkLockfile() {
  const lockPath = path.join(ROOT, 'package-lock.json')
  if (!fs.existsSync(lockPath)) {
    errors.push('package-lock.json 缺失：安装不可复现')
    return
  }
  const lock = readJson(lockPath)
  if (lock.lockfileVersion !== 3) {
    errors.push(`package-lock.json lockfileVersion=${lock.lockfileVersion}，要求 3`)
  }
  const packages = lock.packages || {}
  const manifest = readJson(path.join(ROOT, 'package.json'))
  const workspaces = manifest.workspaces || []
  let checked = 0
  for (const pattern of workspaces) {
    const base = pattern.replace(/\/\*$/, '')
    const dir = path.join(ROOT, base)
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgFile = path.join(dir, entry.name, 'package.json')
      if (!fs.existsSync(pkgFile)) continue
      const member = readJson(pkgFile)
      const rel = toPosix(path.relative(ROOT, path.join(dir, entry.name)))
      const lockEntry = packages[`node_modules/${member.name}`]
      if (!lockEntry) {
        errors.push(`workspace ${member.name}（${rel}）不在 package-lock.json 里：锁已过期，请 npm install 后提交锁文件`)
      } else if (lockEntry.link !== true || toPosix(String(lockEntry.resolved || '')).replace(/\/$/, '') !== rel) {
        errors.push(`workspace ${member.name} 的锁条目与目录不一致：resolved=${lockEntry.resolved}，应为 ${rel}`)
      }
      checked++
    }
  }
  notes.push(`lockfileVersion 3，workspace 包 ${checked} 个均已登记`)
}

/**
 * 锁文件覆盖所有声明的依赖：任何 package.json 写了依赖、锁里没有对应条目 ⇒ 锁已过期
 * （npm ci 会因 package.json 与 lock 不一致而失败）。不校验版本区间，只查存在性——
 * 离线可判，且能抓住「加了依赖忘提交锁」这类最常见的可复现性破坏。
 */
function checkLockCoverage() {
  const lock = readJson(path.join(ROOT, 'package-lock.json'))
  const packages = lock.packages || {}
  const manifests = [{ label: 'root', file: path.join(ROOT, 'package.json') }]
  const rootManifest = readJson(path.join(ROOT, 'package.json'))
  for (const pattern of rootManifest.workspaces || []) {
    const base = pattern.replace(/\/\*$/, '')
    const dir = path.join(ROOT, base)
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = path.join(dir, entry.name, 'package.json')
      if (!fs.existsSync(file)) continue
      manifests.push({ label: toPosix(path.relative(ROOT, path.join(dir, entry.name))), file })
    }
  }
  let checked = 0
  const missing = []
  for (const { label, file } of manifests) {
    const pkg = readJson(file)
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const name of Object.keys(pkg[field] || {})) {
        checked++
        const present = Boolean(packages[`node_modules/${name}`])
          || Object.keys(packages).some((key) => key.endsWith(`/node_modules/${name}`))
        if (!present) missing.push(`${label}: ${field}.${name}`)
      }
    }
  }
  for (const item of missing) {
    errors.push(`package-lock.json 缺依赖条目 ${item}：锁已过期，npm ci 会失败（请 npm install 后提交锁文件）`)
  }
  if (!missing.length) notes.push(`锁覆盖所有声明依赖（${checked} 条）`)
}

/* ---------------------------------------------------------------- B 段 */

const BUILD_STEPS = (() => {
  const steps = []
  /* 受限环境（DSH 沙箱）里 esbuild 的服务进程用管道 stdio，会被 EPERM 挡住；
   * 此时 --skip-bridges 只验装配段（assemble 是纯进程内拷贝，不 spawn）。CI/无限制环境跑全链。 */
  if (!skipBridges) {
    for (const bridge of BRIDGES) {
      steps.push({
        label: `四桥构建 · ${bridge.id}`,
        cwd: path.join(ROOT, 'layers/l3-suites', bridge.dir),
        args: [path.join(ROOT, bridgeDir(bridge.id), 'build', 'build-plugin.mjs')],
      })
    }
  }
  steps.push({ label: '套件装配', cwd: ROOT, args: [path.join(ROOT, 'tooling/build/assemble-app.mjs'), '--all'] })
  steps.push({ label: '框架装配', cwd: ROOT, args: [path.join(ROOT, 'tooling/build/assemble-framework.mjs')] })
  return steps
})()

function artifactDirs() {
  const dirs = []
  const framework = path.join(ROOT, 'artifacts/framework/package')
  if (fs.existsSync(framework)) dirs.push(framework)
  const suitesRoot = path.join(ROOT, 'artifacts/suites')
  if (fs.existsSync(suitesRoot)) {
    for (const entry of fs.readdirSync(suitesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const target = path.join(suitesRoot, entry.name, 'package')
      if (fs.existsSync(target)) dirs.push(target)
    }
  }
  return dirs
}

function fingerprint() {
  const rows = []
  for (const dir of artifactDirs()) {
    const rel = toPosix(path.relative(ROOT, dir))
    const manifest = treeManifest(dir)
    for (const row of manifest.rows) rows.push({ ...row, path: `${rel}/${row.path}` })
  }
  rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { rows, digest: manifestDigest(rows) }
}

/** 每遍构建前清空产物：保证比对的是「两次从空目录开始的干净构建」，而不是增量重写。 */
function cleanArtifacts(tag) {
  const dirs = artifactDirs()
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
  if (dirs.length) console.log(`  · 已清空产物目录 ${dirs.length} 个（${tag}）`)
}

/**
 * 指纹落盘，供跨机对拍：三套 OS 各跑一次 --fingerprint-out，compare 作业核对
 * passes[0].digest 与逐文件 rows 是否逐字节一致（平台元数据本身不参与比较）。
 */
function writeFingerprint(passes, equal) {
  if (!fingerprintOut) return
  const payload = {
    schema: 1,
    tool: 'check-repro',
    epoch,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    dirs: artifactDirs().map((dir) => toPosix(path.relative(ROOT, dir))),
    passes: passes.map(({ digest, rows }) => ({
      digest,
      files: rows.length,
      rows: rows.map(({ path: p, kind, size, sha256 }) => ({ path: p, kind, size, sha256 })),
    })),
    equal,
  }
  fs.mkdirSync(path.dirname(fingerprintOut), { recursive: true })
  fs.writeFileSync(fingerprintOut, JSON.stringify(payload, null, 2) + '\n')
  console.log(`  指纹已写入 ${fingerprintOut}`)
}

function build() {
  for (const step of BUILD_STEPS) {
    const started = Date.now()
    const result = spawnSync(process.execPath, step.args, {
      cwd: step.cwd,
      /* 必须 inherit：沙箱/受限环境下 pipe stdio 起子进程会 EPERM（node 侧拿不到退出码）。 */
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, SOURCE_DATE_EPOCH: String(epoch) },
    })
    if (result.error) throw new Error(`${step.label} 启动失败：${result.error.message}`)
    if (result.status !== 0) throw new Error(`${step.label} 失败（exit ${result.status}）`)
    process.stdout.write(`  · ${step.label} 完成（${((Date.now() - started) / 1000).toFixed(1)}s）\n`)
  }
}

/* ---------------------------------------------------------------- main */

function main() {
  checkNodePin()
  checkPackageManager()
  checkLockfile()
  checkLockCoverage()

  if (errors.length) {
    console.error(`可复现闸失败（工具链 ${errors.length} 条）：`)
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
    return
  }
  for (const note of notes) console.log(`- ${note}`)

  if (noBuild) {
    console.log('可复现闸通过（工具链段；B 段构建确定性已按 --no-build 跳过）')
    return
  }

  console.log(`构建链（SOURCE_DATE_EPOCH=${epoch}）：现有产物目录 ${artifactDirs().length} 个，两遍都会先清空`)
  let first
  try {
    console.log('第 1 遍构建：')
    cleanArtifacts('第 1 遍前')
    build()
    first = fingerprint()
    if (!first.rows.length) throw new Error('构建后没有产生任何产物文件')
    console.log(`  指纹 ${first.digest.slice(0, 16)}…（${first.rows.length} 个文件）`)

    if (once) {
      writeFingerprint([first], null)
      console.log('可复现闸：已按 --once 只构建一次并输出指纹（未做两遍比对）')
      return
    }

    console.log('第 2 遍构建：')
    cleanArtifacts('第 2 遍前')
    build()
    const second = fingerprint()
    writeFingerprint([first, second], second.digest === first.digest)

    if (second.digest !== first.digest) {
      const diff = diffManifests(first, second)
      console.error(`可复现闸失败：两次干净构建产物不一致（${diff.total} 处差异）`)
      for (const item of diff.shown) console.error(`- ${item.reason}: ${item.path}`)
      if (diff.total > diff.shown.length) console.error(`  …… 其余 ${diff.total - diff.shown.length} 处省略`)
      process.exitCode = 1
      return
    }
    console.log(`可复现闸通过：两次干净构建指纹一致 ${second.digest.slice(0, 16)}…`
      + `（${artifactDirs().length} 个产物目录 / ${first.rows.length} 个文件，SOURCE_DATE_EPOCH=${epoch}）`)
  } catch (error) {
    console.error(`可复现闸失败：${error.message}`)
    process.exitCode = 1
  }
}

main()