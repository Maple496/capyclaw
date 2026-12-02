#!/usr/bin/env node
/**
 * App 标准闸 —— 强制规则，唯一实现。
 *
 * 每个 app（= 一个可安装套件）必须满足下面八条。规则不是建议：任何一条不过，
 * `npm run check` 就红。检查全部是确定性的（读文件、比数值），不需要启动宿主。
 *
 *   R1 注册一致   APPS 里每个 app 的目录、清单、产物目录必须存在且唯一
 *   R2 身份唯一   清单 name/version 若写了必须等于 package.json；否则从包继承
 *   R3 单一职责   恰有一个 app 自有 runtime 成员（= 表面），rows[0] 就是它
 *   R4 依赖倒置   底座只能写进 base，不得在 packages 里复述；带 path 的成员必须落在 app 目录内
 *   R5 能力闭包   每个 requires.capabilities 必须被同 app 内某条目（含展开后的底座）满足
 *   R6 面唯一     工具前缀（如 rsp_*）与 skill 名跨 app 不得重复
 *   R7 版本一致   清单里 app 成员的版本 range 必须被该成员的真实版本满足
 *   R8 导入内聚   app 源码的相对 import 不得越出 app 目录
 *
 * 用法：
 *   npm run check:apps        → 全量
 *   node tooling/build/check-app-standard.mjs <app-id>…
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadSuiteManifest, validateSuiteManifest, versionSatisfies } from '@capyclaw/suite-kit'

import { APPS, appProjectDir, resolveSuiteDir } from './apps.mjs'
import { isBasePackage, isInsideBaseLayers } from './base.mjs'
import { expandBasePackages } from './lib/manifest-base.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const rel = (target) => path.relative(REPO_ROOT, target).replace(/\\/g, '/')

const SKIP_DIRS = new Set(['node_modules', 'dist', 'artifacts', 'test', 'coverage', '.host', '.git', 'build'])

function walk(dir, visit) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, visit)
    else visit(full)
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** 读 app 的清单（已展开 base 与 components）+ 套件 package.json。 */
function loadApp(app) {
  const projectDir = appProjectDir(app)
  const suiteDir = resolveSuiteDir(app)
  const files = {
    projectDir,
    suiteDir,
    manifestFile: path.join(suiteDir, 'dsh-suite.json'),
    packageFile: path.join(suiteDir, 'package.json'),
  }
  if (!fs.existsSync(files.manifestFile)) return { ...files, missing: 'suite manifest' }
  if (!fs.existsSync(files.packageFile)) return { ...files, missing: 'suite package.json' }
  const loaded = loadSuiteManifest(suiteDir)
  const manifest = loaded.manifest
  const baseReport = expandBasePackages(manifest)
  const pkg = readJson(files.packageFile)
  return { ...files, manifest, pkg, baseErrors: baseReport.errors, baseNames: new Set(baseReport.names) }
}

/** R1 + R2：身份与注册一致。 */
function checkIdentity(app, state, issues) {
  const { manifest, pkg, manifestFile } = state
  if (!pkg.name || !pkg.version) issues.push(`${app.id}: package.json 必须有 name/version（${rel(state.packageFile)}）`)
  const raw = readJson(manifestFile)
  if (raw.name && raw.name !== manifest.name) {
    issues.push(`${app.id}: 清单写的 name=${raw.name} 与包继承的 ${manifest.name} 不一致（身份只能有一个来源）`)
  }
  if (raw.version && raw.version !== pkg.version) {
    issues.push(`${app.id}: 清单写的 version=${raw.version} 与 package.json ${pkg.version} 不一致（身份只能有一个来源）`)
  }
  const validation = validateSuiteManifest(manifest)
  for (const error of validation.errors) issues.push(`${app.id}: 清单不合 schema → ${error}`)
}

/** R3 + R4：单一职责与依赖倒置。 */
function checkResponsibilities(app, state, issues) {
  const { manifest, projectDir, baseNames } = state
  const packages = manifest.packages || {}
  /* 底座由 base 展开而来（path 指向 layers），它们不是 app 的成员，跳过。 */
  const raw = readJson(state.manifestFile)
  const declaredBase = new Set([...(baseNames || []), ...(Array.isArray(raw.base) ? raw.base : [])])
  const own = []
  for (const [name, entry] of Object.entries(packages)) {
    if (isBasePackage(name)) {
      if (!declaredBase.has(name)) {
        issues.push(`${app.id}: 底座 ${name} 不得写进 packages（只能写进 base:[...]，能力与版本由底座拥有）`)
      }
      continue
    }
    if (!entry.path) {
      issues.push(`${app.id}: app 成员 ${name} 必须带 path（指向 app 目录内的实现）`)
      continue
    }
    const dir = path.resolve(state.suiteDir, entry.path)
    if (isInsideBaseLayers(dir)) {
      issues.push(`${app.id}: app 成员 ${name} 的实现路径指向底座目录（${rel(dir)}），应改成 base 声明`)
      continue
    }
    const insideApp = dir === path.resolve(projectDir) || dir.startsWith(path.resolve(projectDir) + path.sep)
    if (!insideApp) {
      issues.push(`${app.id}: 成员 ${name} 的路径越出 app 目录（${rel(dir)}）——依赖倒置禁止把别的根焊进产品`)
      continue
    }
    own.push({ name, entry, dir })
  }

  const runtimes = own.filter((item) => item.entry.role === 'runtime')
  if (runtimes.length !== 1) {
    issues.push(`${app.id}: 必须恰有 1 个自有 runtime 成员（表面），实际 ${runtimes.length} 个：${runtimes.map((x) => x.name).join(', ') || '无'}`)
  } else {
    const rows = manifest.rows || []
    if (!rows.length || rows[0].name !== runtimes[0].name) {
      issues.push(`${app.id}: rows[0] 必须是表面成员 ${runtimes[0].name}`)
    }
  }

  for (const row of manifest.rows || []) {
    if (!packages[row.name]) issues.push(`${app.id}: row ${row.id} 引用的包 ${row.name} 不在清单里`)
  }
}

/** R5：能力闭包——requires 必须有人提供。 */
function checkCapabilities(app, state, issues) {
  const packages = state.manifest.packages || {}
  const baseNames = state.baseNames || new Set()
  const provided = new Map()
  for (const [name, entry] of Object.entries(packages)) {
    /* 底座的能力由底座拥有，重复声明同一能力是正常的（多个底座各提供一个版本）；
     * 这里只检查 app 自有成员之间的冲突。 */
    if (baseNames.has(name)) continue
    for (const [cap, version] of Object.entries(entry.provides?.capabilities || {})) {
      const prior = provided.get(cap)
      if (prior && prior.version !== version) {
        issues.push(`${app.id}: 能力 ${cap} 被 ${prior.name}(${prior.version}) 与 ${name}(${version}) 以不同版本重复提供`)
      } else if (!prior) {
        provided.set(cap, { name, version })
      }
    }
  }
  /* requires 可以被底座满足：先把底座 provides 加进「已提供」集合。 */
  for (const [name, entry] of Object.entries(packages)) {
    if (!baseNames.has(name)) continue
    for (const cap of Object.keys(entry.provides?.capabilities || {})) {
      if (!provided.has(cap)) provided.set(cap, { name, version: '*' })
    }
  }
  for (const [name, entry] of Object.entries(packages)) {
    for (const [cap, range] of Object.entries(entry.requires?.capabilities || {})) {
      if (!provided.has(cap)) {
        issues.push(`${app.id}: ${name} 需要能力 ${cap}@${range}，但本 app 内没有任何条目提供它`)
      }
    }
  }
}

/** R6：工具前缀与 skill 名跨 app 唯一。 */
function checkSurfaceUniqueness(loadedApps, issues) {
  const tools = new Map()
  const skills = new Map()
  for (const { app, state } of loadedApps) {
    for (const [name, entry] of Object.entries(state.manifest.packages || {})) {
      for (const pattern of entry.provides?.tools || []) {
        if (tools.has(pattern)) {
          issues.push(`工具面 ${pattern} 同时出现在 ${tools.get(pattern)} 与 ${app.id}（${name}）`)
        }
        tools.set(pattern, app.id)
      }
      for (const skill of entry.provides?.skills || []) {
        if (skills.has(skill)) {
          issues.push(`skill ${skill} 同时出现在 ${skills.get(skill)} 与 ${app.id}（${name}）`)
        }
        skills.set(skill, app.id)
      }
    }
  }
}

/** R7：清单里的成员版本必须被真实版本满足。 */
function checkMemberVersions(app, state, issues) {
  const packages = state.manifest.packages || {}
  for (const [name, entry] of Object.entries(packages)) {
    if (!entry.path) continue
    const dir = path.resolve(state.suiteDir, entry.path)
    const pkgFile = path.join(dir, 'package.json')
    if (!fs.existsSync(pkgFile)) {
      issues.push(`${app.id}: 成员 ${name} 的路径下没有 package.json（${rel(dir)}）`)
      continue
    }
    const actual = readJson(pkgFile)
    if (actual.name !== name) issues.push(`${app.id}: 路径 ${rel(dir)} 的包名是 ${actual.name}，清单写的是 ${name}`)
    if (!versionSatisfies(entry.version, actual.version)) {
      issues.push(`${app.id}: 成员 ${name} 声明 ${entry.version}，实际版本是 ${actual.version}`)
    }
  }
}

/** R8：app 源码不得相对 import 越出 app 目录。 */
function checkImportContainment(app, state, issues) {
  const root = path.resolve(state.projectDir)
  const specifier = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g
  walk(root, (file) => {
    if (!/\.(mjs|cjs|js|ts)$/.test(file)) return
    const text = fs.readFileSync(file, 'utf8')
    for (const match of text.matchAll(specifier)) {
      const target = path.resolve(path.dirname(file), match[1])
      if (target === root || target.startsWith(root + path.sep)) continue
      issues.push(`${app.id}: ${rel(file)} 相对 import 越出 app 目录 → ${rel(target)}`)
    }
  })
}

function main() {
  const wanted = process.argv.slice(2).filter((arg) => !arg.startsWith('-'))
  const apps = wanted.length ? APPS.filter((app) => wanted.includes(app.id)) : APPS
  for (const id of wanted) {
    if (!APPS.some((app) => app.id === id)) {
      console.error(`未知 app: ${id}（可用：${APPS.map((app) => app.id).join(', ')}）`)
      process.exit(2)
    }
  }

  const issues = []
  const loadedApps = []
  for (const app of apps) {
    const projectDir = appProjectDir(app)
    if (!fs.existsSync(projectDir)) {
      issues.push(`${app.id}: 项目目录不存在（${rel(projectDir)}）`)
      continue
    }
    const state = loadApp(app)
    if (state.missing) {
      issues.push(`${app.id}: 缺少 ${state.missing}（${rel(state.suiteDir)}）`)
      continue
    }
    for (const error of state.baseErrors) issues.push(`${app.id}: ${error}`)
    checkIdentity(app, state, issues)
    checkResponsibilities(app, state, issues)
    checkCapabilities(app, state, issues)
    checkMemberVersions(app, state, issues)
    checkImportContainment(app, state, issues)
    loadedApps.push({ app, state })
  }
  checkSurfaceUniqueness(loadedApps, issues)

  if (issues.length) {
    console.error(`✗ app 标准闸：${issues.length} 个问题\n`)
    for (const issue of issues) console.error(`  - ${issue}`)
    console.error('\n规则见 tooling/build/check-app-standard.mjs 文件头与 docs/APP-STANDARD.md')
    process.exit(1)
  }
  console.log(`✓ app 标准闸通过（${loadedApps.length} 个 app）`)
}

main()