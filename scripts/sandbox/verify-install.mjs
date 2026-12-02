#!/usr/bin/env node
/**
 * 沙箱安装形态验证（模拟 dsh 用户视角）：
 *
 *   1. 空沙箱 npm profile（不启动或修改真实 dsh profile）
 *   2. 当前源码 registry 全量包及支撑包全部 npm pack，一次安装完整 tarball 集。
 *      不以 npm 同版本替代当前源码，不声称已发布包等价。
 *   3. 依赖树完整性 + registry 名称/版本完整性 + 逐插件 import/导出契约（非激活）
 *   4. canvas-workbench 真浏览器全链路 + ppt-workbench 对称冒烟（--skip-browser 跳过）
 *
 * 用法：node scripts/sandbox/verify-install.mjs [--keep] [--skip-browser]
 * 沙箱默认建在系统临时目录，--keep 保留供排查。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { ROOT, Recorder } from '../e2e/harness.mjs'
import { SUPPORT_LIBS } from '../lib/publish-set.mjs'
import { canvasLive, pptLive } from './live.mjs'

/** A failed command (including spawn errors/signals) must never be a clean tree. */
export function dependencyTreeOk(result) {
  return result.status === 0 && !result.error && !result.signal
    && !/UNMET(?! OPTIONAL DEPENDENCY)|\binvalid\b|\bmissing\b/i.test(`${result.stdout || ''}\n${result.stderr || ''}`)
}

/** Validate the expected set before network/install work or plugin enumeration. */
export function expectedPlugins(registry) {
  if (!Array.isArray(registry?.plugins) || registry.plugins.length === 0) {
    throw new Error('registry.plugins must be a nonempty array')
  }
  const names = new Set()
  for (const plugin of registry.plugins) {
    if (typeof plugin.name !== 'string' || !/^(@[^/]+\/)?[^/@\\\\]+$/.test(plugin.name)
      || plugin.name.split('/').some((part) => part === '.' || part === '..')
      || typeof plugin.version !== 'string' || !plugin.version.trim()
      || typeof plugin.directory !== 'string' || !plugin.directory.trim()) {
      throw new Error(`Invalid registry plugin: ${JSON.stringify(plugin)}`)
    }
    if (names.has(plugin.name)) throw new Error(`Duplicate registry plugin: ${plugin.name}`)
    names.add(plugin.name)
  }
  return registry.plugins
}

/** Check every expected package, not just the subset found under @capyclaw. */
export async function inspectInstalledPlugins(profile, plugins) {
  expectedPlugins({ plugins })
  const problems = []
  let installed = 0
  let imported = 0
  for (const expected of plugins) {
    const dir = path.join(profile, 'node_modules', ...expected.name.split('/'))
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      if (pkg.name !== expected.name || pkg.version !== expected.version) {
        throw new Error(`expected ${expected.name}@${expected.version}, found ${pkg.name}@${pkg.version}`)
      }
      installed++
      if (!pkg.dsh?.bundle || typeof pkg.dsh.bundle !== 'object') throw new Error('missing dsh.bundle metadata')
      const patch = pkg.dsh.bundle.patch
      if (patch && !fs.existsSync(path.resolve(dir, patch))) throw new Error(`missing ${patch}`)
      const mod = await import(pathToFileURL(path.resolve(dir, pkg.main || 'lib/index.mjs')).href)
      if (typeof mod.apply !== 'function') throw new Error('missing apply() export')
      if (typeof mod.name !== 'string' || !mod.name.trim()) throw new Error('missing nonempty name export')
      imported++
    } catch (error) {
      problems.push(`${expected.name}@${expected.version}: ${error.message}`)
    }
  }
  return { expected: plugins.length, installed, imported, problems,
    ok: installed === plugins.length && imported === plugins.length && problems.length === 0 }
}

/** Always pack every current source directory; never query npm for a same-version substitute. */
export function installCurrentArtifacts(packDirs, tarballDir, profile, npmRun) {
  const tarballs = []
  const failures = []
  for (const dir of packDirs) {
    const result = npmRun(['pack', '--ignore-scripts', '--pack-destination', tarballDir], { cwd: dir, stdio: 'pipe' })
    if (result.status !== 0 || result.error || result.signal) {
      failures.push(`${dir}: ${result.error || result.stderr || `status=${result.status}`}`)
      continue
    }
    tarballs.push(path.join(tarballDir, String(result.stdout).trim().split(/\r?\n/).pop()))
  }
  const complete = tarballs.length > 0 && tarballs.length === packDirs.length
  const install = complete
    ? npmRun(['install', '--ignore-scripts', '--no-audit', '--no-fund', ...tarballs], { cwd: profile })
    : null
  return { tarballs, failures, complete, install }
}

export async function main(args = process.argv.slice(2)) {
const unknown = args.filter((arg) => !['--keep', '--skip-browser'].includes(arg))
if (unknown.length) throw new Error(`Unsupported arguments: ${unknown.join(' ')}. Real dsh validation is not implemented here.`)
const KEEP = args.includes('--keep')
const SKIP_BROWSER = args.includes('--skip-browser')

const rec = new Recorder('沙箱安装形态验证（非真实 dsh 激活）')
const run = (cmd, cmdArgs, opts = {}) => spawnSync(cmd, cmdArgs, {
  encoding: 'utf8', shell: process.platform === 'win32', ...opts,
})

/** npm 直调（node npm-cli.js，不走 shell）：沙箱路径含空格，shell 拼接会拆词。 */
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
const npmRun = (args, opts = {}) => {
  console.log(`\n[npm] ${args.join(' ')}`)
  const result = fs.existsSync(NPM_CLI)
    ? spawnSync(process.execPath, [NPM_CLI, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts })
    : run('npm', args, { maxBuffer: 64 * 1024 * 1024, ...opts })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error) console.error(result.error)
  return result
}

/* ── 1. 始终验证当前源码产物，而非 npm 上碰巧同版本的旧代码 ── */
const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'meta', 'capyclaw-registry.json'), 'utf8'))
expectedPlugins(registry)
const packDirs = [...new Set([
  ...registry.plugins.map((plugin) => path.join(ROOT, plugin.directory)),
  ...SUPPORT_LIBS.map((rel) => path.join(ROOT, rel)),
  path.join(ROOT, 'tooling/tools', 'capyclaw-plugin-validator'),
])]
rec.section(`当前源码 tarball 模式（registry ${registry.plugins.length} 包 + 支撑包）`)

/* ── 2. 沙箱 profile：完整 pack 集一次安装，不混入同版本已发布代码 ── */
rec.section('沙箱安装（空 profile → 当前源码全量 tarball 安装）')
/* 目录名故意含空格：Windows 用户路径（C:\Users\My Name\...）是经典翻车点，
 * npm 安装、relay 拉起（数组参数不走 shell）、路径拼接必须全程无壳展开。 */
const SB = path.join(os.tmpdir(), `dsh plugin sandbox-${Date.now().toString(36)}`)
const PROFILE = path.join(SB, 'profile')
const TB = path.join(SB, 'tarballs')
fs.mkdirSync(PROFILE, { recursive: true })
fs.mkdirSync(TB, { recursive: true })
fs.writeFileSync(path.join(PROFILE, 'package.json'), `${JSON.stringify({ name: 'dsh-profile-plugin-verify', private: true, version: '1.0.0', dependencies: {} }, null, 2)}\n`)
console.log(`· 沙箱（路径含空格，Windows 真实路径形态）：${PROFILE}`)
rec.check('沙箱路径含空格（场景成立）', /\s/.test(PROFILE))

const artifacts = installCurrentArtifacts(packDirs, TB, PROFILE, npmRun)
rec.check(`当前源码 pack 集完整 ${artifacts.tarballs.length}/${packDirs.length}`, artifacts.complete, artifacts.failures.join(' | '))
if (artifacts.install) {
  const result = artifacts.install
  rec.check(`一次安装当前源码 tarball ${artifacts.tarballs.length} 个（非已发布包验证）`,
    result.status === 0 && !result.error && !result.signal, String(result.error || result.stderr || ''))
} else rec.check('完整 tarball 集安装', false, 'pack 不完整，拒绝部分安装')

/* ── 3. 依赖树 + registry 完整性 + import/导出契约（非激活） ── */
rec.section('依赖树、安装完整性与 import/导出契约（不调用 apply，不启动 cordis/dsh）')
const ls = npmRun(['ls', '--all'], { cwd: PROFILE, stdio: 'pipe' })
rec.check('npm ls 退出成功且无必需依赖 UNMET/invalid/missing（允许缺省 optional peer）', dependencyTreeOk(ls),
  `status=${ls.status}; signal=${ls.signal}; ${ls.error || ''}; ${(ls.stderr || '').trim()}`)

const scope = path.join(PROFILE, 'node_modules', '@capyclaw')
const inspected = await inspectInstalledPlugins(PROFILE, registry.plugins)
rec.check(`registry 名称/版本完整安装 ${inspected.installed}/${inspected.expected}`,
  inspected.installed === inspected.expected, inspected.problems.join(' | '))
rec.check(`import/导出契约 ${inspected.imported}/${inspected.expected} 插件通过（非激活）`,
  inspected.ok, inspected.problems.join(' | '))

/* ── 4. 服务级实测 ── */
if (!SKIP_BROWSER) {
  rec.section('canvas-workbench 真浏览器全链路')
  try {
    await canvasLive(rec, { wbDir: path.join(scope, 'canvas-workbench') })
  } catch (e) { rec.check('canvas 实测流程', false, e.message) }

  rec.section('ppt-workbench 对称冒烟')
  try {
    await pptLive(rec, { wbDir: path.join(scope, 'ppt-workbench') })
  } catch (e) { rec.check('ppt 冒烟流程', false, e.message) }
} else {
  rec.skip('服务级实测', '--skip-browser')
}

/* ── 收尾 ── */
if (!KEEP) fs.rmSync(SB, { recursive: true, force: true })
else console.log(`\n· 沙箱保留：${SB}`)

const summary = rec.summary()
return summary.fail ? 1 : 0
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => { process.exitCode = code }).catch((error) => {
    console.error(error.stack || error)
    process.exitCode = 1
  })
}
