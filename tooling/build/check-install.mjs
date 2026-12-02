#!/usr/bin/env node
/**
 * 安装漂移检查：对比「刚构建出来的产物」与「profile 实际加载的 drop」。
 *
 * 背景（2026-11-07）：dist 已经是最新，但 profile 的 canvas-suite 软链指向了一个
 * 更早的 drop，导致用户实际跑的是旧内核/旧工具——肉眼看不出来。这个脚本把那层
 * 看不见的漂移变成一条命令。
 *
 * 检查项（每个套件）：
 *   1. 套件版本        drop 根 package.json vs 构建产物
 *   2. workbench 版本  drop 内 @capyclaw/<workbench> vs 构建产物
 *   3. 内核资产 md5    drop 内 editor/<asset> vs 构建产物
 *   4. 关键符号        drop 内 workbench 是否包含新能力标记
 *
 * 用法：
 *   node tooling/build/check-install.mjs            # 人类可读
 *   node tooling/build/check-install.mjs --json     # 机器可读
 *   DSH_PROFILE=/path/to/profile node tooling/build/check-install.mjs
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..')
const JSON_OUT = process.argv.includes('--json')

/** 每个套件：项目目录、套件包名、工作台包名、内核资产、能力标记。
 *  editorPkg（可选）：内核资产在独立编辑器成员包里（PPT 拆包后），
 *  asset 相对该包根；不声明则仍在 workbench 内（canvas）。 */
const SUITES = [
  {
    id: 'canvas',
    project: 'layers/l3-suites/canvas',
    suite: 'capyclaw-canvas-suite',
    workbench: 'capyclaw-canvas-workbench',
    asset: 'editor/canvas-full-app.js',
    markers: ['rowMargin', 'SELECTION_HINT', 'paper.width'],
  },
  {
    id: 'ppt',
    project: 'layers/l3-suites/ppt',
    suite: 'capyclaw-ppt-suite',
    workbench: 'capyclaw-ppt-workbench',
    editorPkg: 'capyclaw-ppt-editor',
    asset: 'ppt-full-app.js',
    markers: [],
  },
]

/** DSH_PROFILE 通常是「名字」（如 desktop）；也接受绝对路径。 */
function resolveProfile() {
  const raw = process.env.DSH_PROFILE
  if (raw && /[\\/]/.test(raw)) return raw
  const name = raw || 'desktop'
  return join(homedir(), '.dsh', 'profiles', name)
}
const PROFILE = resolveProfile()

const md5 = (file) => createHash('md5').update(readFileSync(file)).digest('hex')
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

function safeMd5(file) {
  return existsSync(file) ? md5(file) : null
}

function builtState(spec) {
  const dir = join(ROOT, spec.project, 'artifacts', 'plugin', spec.suite)
  const wb = join(ROOT, spec.project, 'artifacts', 'plugin', spec.workbench)
  if (!existsSync(dir)) return null
  const assetRoot = spec.editorPkg ? join(ROOT, spec.project, 'artifacts', 'plugin', spec.editorPkg) : wb
  return {
    suiteDir: dir,
    suiteVersion: readJson(join(dir, 'package.json')).version,
    workbenchVersion: readJson(join(wb, 'package.json')).version,
    editorVersion: spec.editorPkg && existsSync(join(assetRoot, 'package.json')) ? readJson(join(assetRoot, 'package.json')).version : null,
    assetMd5: safeMd5(join(assetRoot, spec.asset)),
    workbenchDir: wb,
  }
}

function installedState(spec) {
  const link = join(PROFILE, 'node_modules', '@capyclaw', `${spec.id}-suite`)
  if (!existsSync(link)) return { missing: true, link }
  let target
  try {
    target = realpathSync(link)
  } catch {
    return { missing: true, link, error: '软链不可解析' }
  }
  /* drop 根 = 套件包；node_modules/@capyclaw/* = 依赖包（存在两套命名：
   * <name> 与 <prefix>-<name>，安装器会同时铺，任一落后都算漂移）。 */
  const suitePkg = join(target, 'package.json')
  /* 安装器会同时铺两套目录名：<name> 与 capyclaw-<name>；任一存在即可。 */
  const candidates = [
    join(target, 'node_modules', '@capyclaw', spec.workbench.replace(/^capyclaw-/, '')),
    join(target, 'node_modules', '@capyclaw', spec.workbench),
  ]
  const wbDir = candidates.find((dir) => existsSync(join(dir, 'package.json'))) || candidates[0]
  /* 编辑器成员包（可选）：与 workbench 同样的双命名候选。 */
  let editorDir = null
  if (spec.editorPkg) {
    const editorCandidates = [
      join(target, 'node_modules', '@capyclaw', spec.editorPkg.replace(/^capyclaw-/, '')),
      join(target, 'node_modules', '@capyclaw', spec.editorPkg),
    ]
    editorDir = editorCandidates.find((dir) => existsSync(join(dir, 'package.json'))) || null
  }
  const assetRoot = editorDir || wbDir
  const state = {
    link,
    target,
    suiteVersion: existsSync(suitePkg) ? readJson(suitePkg).version : null,
    workbenchVersion: existsSync(wbDir) ? readJson(join(wbDir, 'package.json')).version : null,
    editorVersion: editorDir ? readJson(join(editorDir, 'package.json')).version : null,
    assetMd5: safeMd5(join(assetRoot, spec.asset)),
    workbenchDir: wbDir,
    markers: {},
  }
  for (const marker of spec.markers) {
    state.markers[marker] = false
  }
  return state
}

function installedMarkerHits(spec, state) {
  if (!state.workbenchDir) return state.markers
  const files = {
    rowMargin: ['server/tools/capabilities/style.mjs'],
    SELECTION_HINT: ['server/tools/capabilities/exec.mjs'],
    'paper.width': ['server/tools/capabilities/page.mjs'],
  }
  const hits = {}
  for (const marker of spec.markers) {
    const rels = files[marker] || []
    hits[marker] = rels.some((rel) => {
      const file = join(state.workbenchDir, rel)
      return existsSync(file) && readFileSync(file, 'utf8').includes(marker)
    })
  }
  return hits
}

const report = { profile: PROFILE, suites: [], drift: false }

for (const spec of SUITES) {
  const built = builtState(spec)
  const installed = installedState(spec)
  const entry = { id: spec.id, built, installed: { ...installed } }

  if (!built) {
    entry.error = '构建产物缺失：先跑项目构建'
    report.drift = true
  } else if (installed.missing) {
    entry.error = installed.error || 'profile 未安装该套件'
    report.drift = true
  } else {
    const hits = installedMarkerHits(spec, installed)
    entry.markers = hits
    const problems = []
    if (installed.suiteVersion !== built.suiteVersion) {
      problems.push(`套件版本 drop=${installed.suiteVersion} ≠ 构建=${built.suiteVersion}`)
    }
    if (installed.workbenchVersion !== built.workbenchVersion) {
      problems.push(`workbench 版本 drop=${installed.workbenchVersion} ≠ 构建=${built.workbenchVersion}`)
    }
    if (spec.editorPkg && installed.editorVersion !== built.editorVersion) {
      problems.push(`editor 版本 drop=${installed.editorVersion || 'missing'} ≠ 构建=${built.editorVersion || 'missing'}`)
    }
    if (installed.assetMd5 !== built.assetMd5) {
      problems.push(`内核资产不同：drop=${(installed.assetMd5 || 'missing').slice(0, 8)} ≠ 构建=${(built.assetMd5 || 'missing').slice(0, 8)}`)
    }
    const missingMarkers = Object.entries(hits).filter(([, ok]) => !ok).map(([m]) => m)
    if (missingMarkers.length) problems.push(`缺少能力标记：${missingMarkers.join(', ')}`)
    entry.problems = problems
    if (problems.length) report.drift = true
  }
  report.suites.push(entry)
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`profile: ${PROFILE}`)
  for (const suite of report.suites) {
    const b = suite.built
    const i = suite.installed
    const ok = !suite.problems?.length && !suite.error
    console.log(`\n[${ok ? 'OK  ' : 'DRIFT'}] ${suite.id}`)
    if (suite.error) {
      console.log(`   ${suite.error}`)
      continue
    }
    console.log(`   构建: suite ${b.suiteVersion} / workbench ${b.workbenchVersion} / asset ${(b.assetMd5 || '').slice(0, 8)}`)
    console.log(`   安装: suite ${i.suiteVersion} / workbench ${i.workbenchVersion} / asset ${(i.assetMd5 || '').slice(0, 8)}`)
    console.log(`   软链: ${i.target}`)
    if (Object.keys(suite.markers || {}).length) {
      console.log(`   标记: ${Object.entries(suite.markers).map(([k, v]) => `${k}=${v}`).join(' ')}`)
    }
    for (const problem of suite.problems || []) console.log(`   ✗ ${problem}`)
  }
}

process.exit(report.drift ? 1 : 0)
