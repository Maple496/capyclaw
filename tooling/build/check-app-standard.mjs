#!/usr/bin/env node
/**
 * App 标准闸 —— 强制规则，唯一实现。
 *
 * 每个 app（= 一个可安装套件）必须满足下面十条。规则不是建议：任何一条不过，
 * `npm run check` 就红。检查全部是确定性的（读文件、比数值），不需要启动宿主。
 * 「清单占用了什么 / 表面入口用的什么接口」只认 lib/app-shape.mjs 一个口径，
 * 脚手架（app-scaffold.mjs）生成前用同一口径查冲突，所以「脚手架产物必过闸」是结构保证。
 *
 *   R1 注册一致   有套件形状的目录必须带 capyclaw.app.json（声明即注册）；已声明的 app
 *                 目录、清单、产物目录必须存在且唯一。遗漏声明不得静默漏出构建与发布
 *   R2 身份唯一   清单 name/version 若写了必须等于 package.json；否则从包继承。
 *                 套件根包名必须是 @capyclaw/<id>-suite（app id = 目录名，是唯一真源）
 *   R3 单一职责   恰有一个 app 自有 runtime 成员（= 表面），rows[0] 就是它
 *   R4 依赖倒置   底座只能写进 base，不得在 packages 里复述；带 path 的成员必须落在 app 目录内
 *   R5 能力闭包   每个 requires.capabilities 必须被同 app 内某条目（含展开后的底座）满足
 *   R6 面唯一     工具前缀（如 rsp_*）、skill 名、挂载路径跨 app 不得重复；
 *                 表面入口 workbench({ mountPath }) 的字面量必须就是清单 rows[0].config.mountPath
 *   R7 版本一致   清单里 app 成员的版本 range 必须被该成员的真实版本满足
 *   R8 导入内聚   app 源码的相对 import 不得越出 app 目录
 *   R9 标准表面   表面入口必须走内核标准接口：从 @capyclaw/foundation/abi 引入，
 *                 workbench(（嵌入宿主工作台）或 own-server(（自带独立服务）二选一，对应端口
 *                 写进 requires；workbench( 的 domain 字面量必须等于 app id；controlMode 必须
 *                 显式写出且只能是 interface | browser（词表单一真源 foundation abi/control-mode.mjs）。
 *                 app 表面没有 raw 豁免：rawPlugin( 直连 ctx 一律不过
 *   R10 依赖自足  direct app 的自有成员源码里 import 的每个 @capyclaw/* 包，必须写在该成员
 *                 package.json 的 dependencies 里（拼装按它收包，漏写只会在装好的产品里炸）
 *
 * 用法：
 *   npm run check:apps        → 全量
 *   node tooling/build/check-app-standard.mjs <app-id>…
 *
 * 编程用法（脚手架契约测试用）：
 *   const { ok, issues } = checkApps({ apps: [...APPS, probeApp] })
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadSuiteManifest, validateSuiteManifest, versionSatisfies } from '@capyclaw/suite-kit'

import { APP_DECLARATION, APPS, appProjectDir, resolveSuiteDir } from './apps.mjs'
import { isBasePackage, isInsideBaseLayers } from './base.mjs'
import { readSurfaceEntry, suiteClaims, SURFACE_ABIS, workbenchLiteralIssues } from './lib/app-shape.mjs'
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
  /* app id（目录名）是唯一真源：套件根包名由它派生，不另起名字。 */
  const expectedName = `@capyclaw/${app.id}-suite`
  if (pkg.name && pkg.name !== expectedName) {
    issues.push(`${app.id}: 套件根包名必须是 ${expectedName}（由 app id 派生），实际是 ${pkg.name}`)
  }
  const validation = validateSuiteManifest(manifest)
  for (const error of validation.errors) issues.push(`${app.id}: 清单不合 schema → ${error}`)
}

/** app 自有成员（带 path、落在 app 目录内、不是底座）；不合规的条目已记进 issues。 */
function ownMembers(app, state, issues) {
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
  return own
}

/** R3 + R4：单一职责与依赖倒置。 */
function checkResponsibilities(app, state, issues) {
  const packages = state.manifest.packages || {}
  const own = ownMembers(app, state, issues)

  const runtimes = own.filter((item) => item.entry.role === 'runtime')
  if (runtimes.length !== 1) {
    issues.push(`${app.id}: 必须恰有 1 个自有 runtime 成员（表面），实际 ${runtimes.length} 个：${runtimes.map((x) => x.name).join(', ') || '无'}`)
  } else {
    const rows = state.manifest.rows || []
    if (!rows.length || rows[0].name !== runtimes[0].name) {
      issues.push(`${app.id}: rows[0] 必须是表面成员 ${runtimes[0].name}`)
    }
    /* 声明的 surface 是产品身份的一部分；它必须就是这个 app 唯一的 runtime 成员。 */
    if (app.surface && app.surface !== runtimes[0].name) {
      issues.push(`${app.id}: ${APP_DECLARATION} 的 surface=${app.surface} 与清单里的 runtime 成员 ${runtimes[0].name} 不一致`)
    }
  }

  for (const row of state.manifest.rows || []) {
    if (!packages[row.name]) issues.push(`${app.id}: row ${row.id} 引用的包 ${row.name} 不在清单里`)
  }
  return own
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

/** R6：工具前缀、skill 名、挂载路径跨 app 唯一；挂载路径字面量与清单一致。 */
function checkSurfaceUniqueness(loadedApps, issues) {
  const owners = { tools: new Map(), skills: new Map(), mountPaths: new Map() }
  for (const { app, state, own } of loadedApps) {
    const claims = suiteClaims(state.manifest, own.map((item) => item.name))
    for (const kind of ['tools', 'skills', 'mountPaths']) {
      for (const claim of claims[kind]) {
        if (owners[kind].has(claim)) {
          const label = kind === 'tools' ? '工具面' : kind === 'skills' ? 'skill' : '挂载路径'
          issues.push(`${label} ${claim} 同时出现在 ${owners[kind].get(claim)} 与 ${app.id}`)
        }
        owners[kind].set(claim, app.id)
      }
    }
  }
}

/** R6（单 app 部分）+ R9：表面入口必须走内核标准接口，且字面量与清单身份一致。 */
function checkSurfaceAbi(app, state, issues) {
  const entry = state.manifest.packages?.[app.surface]
  if (!entry?.path) return /* R3 已经报过 */
  const packageDir = path.resolve(state.suiteDir, entry.path)
  let surface
  try {
    surface = readSurfaceEntry({ packageDir })
  } catch (error) {
    issues.push(`${app.id}: 表面入口不可读（${rel(packageDir)}）：${error.message}`)
    return
  }
  const file = rel(surface.file)
  if (surface.usesRaw) {
    issues.push(`${app.id}: 表面入口 ${file} 用了 rawPlugin( 直连 ctx——app 表面没有 raw 豁免，必须走内核标准接口（workbench@1 / own-server@1）`)
  }
  if (!surface.importsAbi) {
    issues.push(`${app.id}: 表面入口 ${file} 未从 @capyclaw/foundation/abi 引入内核标准接口`)
  }
  if (surface.abis.length !== 1) {
    issues.push(`${app.id}: 表面入口 ${file} 必须且只能使用一种内核标准表面接口（workbench( 或 ownServer(），实际：${surface.abis.length ? surface.abis.join(' + ') : '无'}`)
    return
  }
  const [abi] = surface.abis
  const spec = SURFACE_ABIS[abi]
  if (!surface.requires.some((port) => port.startsWith(spec.port))) {
    issues.push(`${app.id}: 表面入口用了 ${spec.factory}，requires 里却没声明 ${portRange(spec.port)}（适配器按 requires 解析内核端口，缺了要到装配期才报 E_CAP_MISSING）`)
  }
  if (abi !== 'workbench') return
  /* domain / mountPath / controlMode 三个字面量的核对都在 app-shape.workbenchLiteralIssues（可单测）。
   * controlMode 必须显式写出且在词表内：2026-12-08 canvas/ppt 入口被模板写成 controlMode:'canvas'/'ppt'，
   * 54 条能力描述符在宿主上被注册表拒收、只 warn——这里缺了这道检查。 */
  for (const issue of workbenchLiteralIssues(surface.text, {
    appId: app.id,
    declaredMountPaths: (state.manifest.rows || []).map((row) => row?.config?.mountPath),
  })) {
    issues.push(`${app.id}: ${issue}`)
  }
}

const portRange = (port) => `${port}^1`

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

/** R10：direct app 自有成员源码 import 的 @capyclaw/* 必须写在该成员的 dependencies 里。 */
function checkDeclaredDependencies(app, state, own, issues) {
  /* bridge app 的依赖由 bridge-build 按源码生成进产物清单，不扫手写目录。 */
  if (app.kind === 'bridge') return
  const specifier = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](@capyclaw\/[^'"/\s]+(?:\/[^'"\s]*)?)['"]/g
  for (const member of own) {
    const pkgFile = path.join(member.dir, 'package.json')
    if (!fs.existsSync(pkgFile)) continue /* R7 已经报过 */
    const pkg = readJson(pkgFile)
    const declared = new Set(Object.keys({ ...(pkg.peerDependencies || {}), ...(pkg.dependencies || {}) }))
    const seen = new Set()
    walk(member.dir, (file) => {
      if (!/\.(mjs|cjs|js|ts)$/.test(file)) return
      const text = fs.readFileSync(file, 'utf8')
      for (const match of text.matchAll(specifier)) {
        const dep = match[1].split('/').slice(0, 2).join('/')
        if (declared.has(dep) || seen.has(dep)) continue
        seen.add(dep)
        issues.push(`${app.id}: 成员 ${member.name} 的 ${rel(file)} import 了 ${dep}，但 ${rel(pkgFile)} 的 dependencies 没声明它（拼装按 dependencies 收包）`)
      }
    })
  }
}

/**
 * R1 补全：声明即注册。
 *
 * 目录里有套件形状（手写 dsh-suite.json 或 build/build-plugin.mjs）却没有
 * capyclaw.app.json ⇒ 这个套件不会被 build / assemble / release 发现。这类遗漏
 * 以前是静默的（注册表是手写清单，漏登记就等于不存在）；现在必须让 `npm run check`
 * 红，并指出该在哪个目录补哪份文件。
 *
 * 判据刻意只看套件形状，不看 package.json：`rsp-agent-win` 是 bundle 形态的扩展、
 * `ink` 是本地占位目录，两者都不该被要求声明成 app。
 */
function checkDiscovery(issues, apps) {
  const suitesDir = path.join(REPO_ROOT, 'layers', 'l3-suites')
  if (!fs.existsSync(suitesDir)) return
  const declared = new Set(apps.map((app) => app.id))
  for (const entry of fs.readdirSync(suitesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || declared.has(entry.name)) continue
    const dir = path.join(suitesDir, entry.name)
    const suiteLike = fs.existsSync(path.join(dir, 'dsh-suite.json'))
      || fs.existsSync(path.join(dir, 'build', 'build-plugin.mjs'))
    if (!suiteLike) continue
    issues.push(`layers/l3-suites/${entry.name}: 看起来是一个套件（有 dsh-suite.json 或 build/build-plugin.mjs）但没有 ${APP_DECLARATION}——新增 app 必须在自己的目录里放这份声明，否则不会被构建/拼装/发布`)
  }
}

/**
 * 跑整套规则。纯函数式：不读 process.argv、不 process.exit，返回问题清单。
 * @param {{ apps?: object[], discovery?: boolean }} [options]
 *   apps       要查的 app（默认注册表 APPS；脚手架契约测试会传入「APPS + 探针 app」）
 *   discovery  是否做 R1 完备性扫描（全仓不变量；只点名某几个 app 时可关）
 */
export function checkApps({ apps = APPS, discovery = true } = {}) {
  const issues = []
  const loadedApps = []
  if (discovery) checkDiscovery(issues, apps)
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
    const own = checkResponsibilities(app, state, issues)
    checkCapabilities(app, state, issues)
    checkMemberVersions(app, state, issues)
    checkImportContainment(app, state, issues)
    checkDeclaredDependencies(app, state, own, issues)
    checkSurfaceAbi(app, state, issues)
    loadedApps.push({ app, state, own })
  }
  /* R6 的跨 app 部分必须在所有 app 都读完之后再比。 */
  checkSurfaceUniqueness(loadedApps, issues)
  return { ok: issues.length === 0, issues, count: loadedApps.length }
}

/** 命令行入口：返回退出码（0 通过 / 1 有问题 / 2 用法错误），不直接 exit，便于测试。 */
export function runCli(argv, { stdout = console.log, stderr = console.error } = {}) {
  const wanted = argv.filter((arg) => !arg.startsWith('-'))
  for (const id of wanted) {
    if (!APPS.some((app) => app.id === id)) {
      stderr(`未知 app: ${id}（可用：${APPS.map((app) => app.id).join(', ')}）`)
      return 2
    }
  }
  const apps = wanted.length ? APPS.filter((app) => wanted.includes(app.id)) : APPS
  /* 只查被点名的那几个 app 时不做完备性扫描：那是全仓不变量，留给 npm run check。 */
  const { ok, issues, count } = checkApps({ apps, discovery: !wanted.length })
  if (!ok) {
    stderr(`✗ app 标准闸：${issues.length} 个问题\n`)
    for (const issue of issues) stderr(`  - ${issue}`)
    stderr('\n规则见 tooling/build/check-app-standard.mjs 文件头与 docs/APP-STANDARD.md')
    return 1
  }
  stdout(`✓ app 标准闸通过（${count} 个 app）`)
  return 0
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = runCli(process.argv.slice(2))
