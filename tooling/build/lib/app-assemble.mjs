/**
 * 套件拼装 —— 全仓唯一实现。
 *
 * 历史上这里是两份几乎逐行重复的代码：tooling/build/assemble-suite.mjs（桥套件）与
 * tooling/build/assemble-direct-suite.mjs（直接源码套件）。两者都做「拷外壳 → 拷成员进
 * node_modules → 算依赖闭包 → 写 assemble.json」，却在细节上悄悄分叉（一个补
 * staging 依赖、一个不补；一个有清空目录的踩坑注释、一个没有；一个强制成员进
 * bundledDependencies、一个只对 direct 生效）。同一件事两份实现，迟早变成两种行为。
 *
 * 现在只有这一份。两种 app 形态的差别被收敛到「清单从哪来」，拼装步骤完全相同：
 *
 *   1. 读清单（loadSuiteManifest 已把 components 展开成 packages、路径解析成相对 suite 目录）
 *   2. 拷套件外壳（不含成员目录、运行时状态、测试、缓存）
 *   3. 按清单把每个包分成两类：
 *        - app 成员：路径落在 app 项目目录内 → 拷进 <产物>/node_modules/<包名>
 *        - 底座成员：路径落在 layers 内（或没有 path，按包名依赖） → 不拷贝，
 *          由依赖闭包从底座解析（版本由底座拥有，见 tooling/build/base.mjs）
 *      路径越界（既不在 app 目录也不在底座）直接失败——这是「依赖倒置」的闸。
 *   4. staging package.json 补齐成员/底座依赖（只补缺的，不覆盖已声明的 range）
 *   5. makeSelfContained：把依赖闭包实体拷进包内 node_modules、写 bundledDependencies
 *   6. 硬闸：清单里的每个包都必须真的在包内、且进得了 tarball（bundledDependencies）
 *   7. 改写清单路径为 ./node_modules/<包名>（成员与底座一视同仁，不再把 layers
 *      的相对路径焊进产物）
 *   8. 写 assemble.json（新鲜度指纹 + 成员 + 依赖）
 *
 * 「清空目录内容但不删目录本身」的注意事项保留在本文件（原两份实现各写了一次）：
 * 产物目录被删除重建后，DSH 下一次 toggle 会回 `restart-required / package-moved`。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { buildTimestamp } from './repro.mjs'

import { loadSuiteManifest, versionSatisfies } from '@capyclaw/suite-kit'
import { makeSelfContained, selfContainedErrors } from '@capyclaw/plugin-kit/packaging/self-contained'

import { APP_MANIFEST_FILE, buildRuntimeManifest, validateRuntimeManifest } from '../../../layers/l0-foundation/capyclaw-foundation/abi/app-manifest.mjs'
import { assembledSuiteDir } from '../../../tooling/tools/capyclaw-plugin-release/lib/classes.mjs'
import { BASE_ROOT_ABS, REPO_ROOT, isBasePackage, basePackageDir, isInsideBaseLayers } from '../base.mjs'
import { fingerprintSuite } from '../suite-fingerprint.mjs'
import { expandBasePackages } from './manifest-base.mjs'

/** 一律不进拼装产物：运行时状态、VCS、测试、缓存、包内依赖。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'test', 'coverage', 'dist', '.host',
  '__pycache__', '.cache', '.temp-pack', 'data',
])

/**
 * 工作区声明 `capyclaw.app.json` 本身不进产物（它是作者/构建侧的文件），但拼装时会用它
 * **生成**一份随包清单写进 `<产物>/capyclaw.app.json`：安装侧（市场/宿主）只读产物，
 * 不能回仓库目录找元数据。生成内容见 capyclaw-foundation/abi/app-manifest.mjs。
 */
const SKIP_FILES = new Set(['capyclaw.app.json'])

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function readJsonSafe(file) {
  try {
    return readJson(file)
  } catch {
    return null
  }
}

/** 读 app 的工作区声明（没有就返回 null —— 拼装器也能用于不含 app 元数据的 fixture 套件）。 */
function readDeclaration(projectRoot) {
  const file = path.join(projectRoot, APP_MANIFEST_FILE)
  if (!fs.existsSync(file)) return null
  try {
    /* 容忍 BOM：Windows 手工新建的 JSON 很常见（apps.mjs 同一条理由）。 */
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`app 声明不是合法 JSON（${rel(file)}）：${error.message}`)
  }
}

/** 工作台挂载前缀：清单 rows[].config.mountPath（第一个以 / 开头的）。 */
function mountPathOf(manifest) {
  for (const row of Array.isArray(manifest?.rows) ? manifest.rows : []) {
    const value = row?.config?.mountPath
    if (typeof value === 'string' && value.startsWith('/')) return value.replace(/\/+$/, '')
  }
  return undefined
}

/**
 * 按当前声明与套件事实算「应该写进产物的 app 清单」。
 * 返回 null 表示这个套件不是 app（没有工作区声明），拼装器照常工作。
 */
function expectedAppManifest({ projectRoot, id, kind, version, suiteName, suiteManifest }) {
  const declaration = readDeclaration(projectRoot)
  if (!declaration) return null
  return buildRuntimeManifest({
    declaration,
    id,
    kind,
    version,
    suiteName,
    mountPath: mountPathOf(suiteManifest),
    hasTools: declaration.hasTools,
    description: suiteManifest?.description,
  })
}

function isInside(child, parent) {
  const rel = path.relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function rel(from) {
  return path.relative(REPO_ROOT, from).split('\\').join('/')
}

/**
 * 拷目录，按目录名剪枝（node_modules 等整棵跳过，而不是先枚举再过滤）。
 * skipTop：套件根下要整体跳过的子目录名（直接源码套件的成员目录）。
 */
function copyTree(src, dst, { skipTop = new Set() } = {}) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      /* 只放行 .npmignore/.gitignore 之类无副作用的小文件；隐藏目录一律跳过。 */
      if (entry.isDirectory()) continue
    }
    if (SKIP_DIRS.has(entry.name) || skipTop.has(entry.name) || SKIP_FILES.has(entry.name)) continue
    const from = path.join(src, entry.name)
    const to = path.join(dst, entry.name)
    if (entry.isDirectory()) copyTree(from, to)
    else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.copyFileSync(from, to)
    }
  }
}

/**
 * 把清单里的包分成「app 成员」与「底座成员」。
 *
 * 底座成员判据：清单没写 path（按包名依赖），或 path 落在 layers 内。
 * 其余必须落在 app 项目目录内，否则视为把实现路径焊进了产品——直接失败。
 */
function classifyPackages(manifest, { suiteDir, projectRoot }) {
  const members = []
  const base = []
  for (const [name, entry] of Object.entries(manifest.packages || {})) {
    const src = entry.path ? path.resolve(suiteDir, entry.path) : null
    if (!src) {
      if (!isBasePackage(name)) {
        throw new Error(`包 ${name} 没有 path 且不在底座登记表里（tooling/build/base.mjs）——要么补 path，要么先登记底座`)
      }
      base.push({ name, entry, dir: basePackageDir(name) })
      continue
    }
    if (!fs.existsSync(path.join(src, 'package.json'))) {
      throw new Error(`包 ${name} 的路径不可解析: ${entry.path}`)
    }
    if (isInsideBaseLayers(src)) {
      if (!isBasePackage(name)) {
        throw new Error(`包 ${name} 指向底座目录但未在 tooling/build/base.mjs 登记`)
      }
      base.push({ name, entry, dir: src })
      continue
    }
    if (!isInside(src, projectRoot)) {
      throw new Error(`包 ${name} 的路径越界（必须指向 app 目录或底座 layers）: ${entry.path}`)
    }
    members.push({ name, entry, dir: src })
  }
  return { members, base }
}

/** 底座版本必须满足清单声明的 range：版本由底座拥有，套件只是消费者。 */
function assertBaseVersions(manifest, base) {
  for (const { name, entry, dir } of base) {
    const pkgFile = path.join(dir, 'package.json')
    if (!fs.existsSync(pkgFile)) throw new Error(`底座包 ${name} 缺少 ${rel(pkgFile)}`)
    const actual = readJson(pkgFile).version
    if (entry.version && !versionSatisfies(entry.version, actual)) {
      throw new Error(
        `底座版本冲突：套件 ${manifest.name} 声明 ${name}@${entry.version}，底座实际是 ${actual}。`
        + `改清单里的 range（或先升底座），不要在套件里锁死实现版本。`,
      )
    }
  }
}

/**
 * 拼装一个 app 的套件。
 *
 * @param {{suiteDir:string, id:string, projectRoot:string, kind?:'direct'|'bridge',
 *          out?:string, quiet?:boolean}} options
 */
export function assembleSuiteDir({ suiteDir, id, projectRoot, kind = 'direct', out = REPO_ROOT, quiet = false }) {
  const manifestFile = path.join(suiteDir, 'dsh-suite.json')
  if (!fs.existsSync(manifestFile)) {
    throw new Error(`suite 缺少 dsh-suite.json（bridge 形态先跑 npm run build）: ${rel(suiteDir)}`)
  }
  const loaded = loadSuiteManifest(suiteDir)
  const manifest = loaded.manifest
  /* 底座按名字声明（base: [...]），内容从底座自己的组件清单展开——见 manifest-base.mjs。
   * 展开必须在分类之前：展开后 base 条目变成普通 packages 条目，路径指向 layers。 */
  const expanded = expandBasePackages(manifest)
  if (!expanded.ok) throw new Error(`底座声明有问题（${rel(suiteDir)}）:\n- ${expanded.errors.join('\n- ')}`)
  const outDir = assembledSuiteDir(out, id)

  /* 清空内容，保留目录节点（见文件头注释）。 */
  fs.mkdirSync(outDir, { recursive: true })
  for (const name of fs.readdirSync(outDir)) {
    fs.rmSync(path.join(outDir, name), { recursive: true, force: true })
  }

  const { members, base } = classifyPackages(manifest, { suiteDir, projectRoot })
  assertBaseVersions(manifest, base)

  /* 1. 套件外壳：直接源码套件的成员目录在根下，随 node_modules 进包，不在根重复一份。 */
  const skipTop = new Set(
    members
      .filter((item) => path.dirname(item.dir) === suiteDir)
      .map((item) => path.basename(item.dir)),
  )
  copyTree(suiteDir, outDir, { skipTop })

  /* 2. app 成员 → node_modules/<包名> */
  const modules = path.join(outDir, 'node_modules')
  for (const { name, dir } of members) {
    copyTree(dir, path.join(modules, name))
    if (!quiet) console.log(`  ✓ 拼装 ${name} ← ${rel(dir)}`)
  }

  /* 3. staging 清单补齐依赖：成员版本取成员自身；底座缺声明时补实际版本。
   *    只补缺的，不覆盖已声明 range（range 漂移由 check-app-standard 报，不在这里偷偷改）。 */
  const stagingPkgFile = path.join(outDir, 'package.json')
  const stagingPkg = readJson(stagingPkgFile)

  /* 硬闸：安装侧只认带 dsh.bundle.patch 的包（与 plugin-release 闸同一条判据）。
   * 缺这一项时 DSH 不会把套件当 profile 层加载——装进 profile 也「看不见」，
   * 而且没有任何报错。套件外壳必须声明，成员包（dsh.member）必须不声明。 */
  const bundlePatch = stagingPkg.dsh?.bundle?.patch
  const patchFiles = Array.isArray(bundlePatch) ? bundlePatch : bundlePatch ? [bundlePatch] : []
  if (!patchFiles.length) {
    throw new Error(
      `套件外壳缺少 dsh.bundle.patch（DSH 不会把它当作 profile 层加载）: ${rel(suiteDir)}/package.json`,
    )
  }
  for (const patchFile of patchFiles) {
    if (!fs.existsSync(path.resolve(outDir, patchFile))) {
      throw new Error(`dsh.bundle.patch 指向的文件不存在: ${patchFile}（${rel(suiteDir)}/package.json）`)
    }
  }
  if (!stagingPkg.dsh?.suite) {
    throw new Error(`套件外壳缺少 dsh.suite（安装侧无法识别套件清单）: ${rel(suiteDir)}/package.json`)
  }
  stagingPkg.dependencies ||= {}
  const derived = []
  for (const { name, dir } of members) {
    if (stagingPkg.dependencies[name]) continue
    const version = readJson(path.join(dir, 'package.json')).version
    stagingPkg.dependencies[name] = `^${version}`
    derived.push(`${name}@^${version}`)
  }
  for (const { name, dir } of base) {
    if (stagingPkg.dependencies[name]) continue
    const version = readJson(path.join(dir, 'package.json')).version
    stagingPkg.dependencies[name] = `^${version}`
    derived.push(`${name}@^${version}`)
  }
  if (derived.length) {
    fs.writeFileSync(stagingPkgFile, `${JSON.stringify(stagingPkg, null, 2)}\n`)
    if (!quiet) console.log(`  ~ 补依赖（清单未声明，已从实体推导）：${derived.join(', ')}`)
  }

  /* 4. 依赖闭包自包含（zip 与 npm 两条通道都要能独立运行） */
  const vendored = makeSelfContained({ stagingDir: outDir, root: out, verbose: !quiet })

  /* 5. 硬闸：每个包都必须真的在包内。漏一个成员 = 装出来缺工作台；漏一个底座
   *    依赖 = 安装侧回 registry 解析。两种都不能放过，且对两种 app 形态一视同仁。 */
  const allNames = [...members, ...base].map((item) => item.name)
  const missing = allNames.filter(
    (name) => !vendored.bundled.includes(name) || !fs.existsSync(path.join(modules, name, 'package.json')),
  )
  if (missing.length) {
    throw new Error(`清单里的包未进入自包含产物（发布后安装侧会缺件）: ${missing.join(', ')}`)
  }

  /* 6. 清单路径统一改成包内 node_modules（含底座——不再把 layers 相对路径焊进产物） */
  const assembledPackages = {}
  for (const [name, entry] of Object.entries(manifest.packages || {})) {
    assembledPackages[name] = { ...entry, path: `./node_modules/${name}` }
  }
  fs.writeFileSync(
    path.join(outDir, 'dsh-suite.json'),
    `${JSON.stringify({ ...manifest, packages: assembledPackages }, null, 2)}\n`,
  )

  /* 6.1 组合锁（产物侧唯一真源）。
   *     必须在 dsh-suite.json 改写成包内路径之后生成：锁里记的 path 是读者（安装侧）
   *     在该包里真实能打开的路径，sha256 也是对产物字节算的。桥构建在源码目录写过一份
   *     布局不同的锁（../成员目录），拷过来会指向包里不存在的文件——这里覆盖掉。
   *     算法与 layers/l2-libraries/capyclaw-suite-kit/src/profile.mjs 的 manifestHash
   *     必须逐字节一致（eol 归一 + package.json + 可选 dsh-suite.json）。 */
  const eolNormalized = (text) => text.replaceAll('\r\n', '\n')
  const lockPackages = {}
  for (const [name, entry] of Object.entries(assembledPackages)) {
    const dir = path.resolve(outDir, entry.path)
    const pkgText = fs.readFileSync(path.join(dir, 'package.json'), 'utf8')
    const pkg = JSON.parse(pkgText)
    const memberSuiteFile = path.join(dir, 'dsh-suite.json')
    const extra = fs.existsSync(memberSuiteFile) ? fs.readFileSync(memberSuiteFile, 'utf8') : ''
    lockPackages[name] = {
      version: pkg.version,
      apiVersion: pkg.dsh?.apiVersion || null,
      path: entry.path,
      sha256: crypto.createHash('sha256').update(eolNormalized(pkgText) + eolNormalized(extra)).digest('hex'),
    }
  }
  fs.writeFileSync(
    path.join(outDir, 'composition.lock.json'),
    `${JSON.stringify({
      /* suite 必须写 dsh-suite.json 的 name（安装侧就是拿它和 manifest.name 比），
       * 不是 npm 包名（stagingPkg.name 可能带 scope）。 */
      suite: manifest.name,
      suiteVersion: manifest.version,
      packages: Object.fromEntries(Object.entries(lockPackages).sort(([a], [b]) => a.localeCompare(b))),
    }, null, 2)}\n`,
  )

  /* 6.5 随包 app 清单：安装侧（市场/宿主）只读产物，元数据必须随包走。 */
  const appManifest = expectedAppManifest({
    projectRoot,
    id,
    kind,
    version: stagingPkg.version,
    suiteName: stagingPkg.name,
    suiteManifest: manifest,
  })
  if (appManifest) {
    if (appManifest.errors.length) {
      throw new Error(`随包 app 清单生成失败（${rel(projectRoot)}）:\n- ${appManifest.errors.join('\n- ')}`)
    }
    fs.writeFileSync(path.join(outDir, APP_MANIFEST_FILE), `${JSON.stringify(appManifest.manifest, null, 2)}\n`)
  }

  /* 7. 拼装元数据 */
  const source = fingerprintSuite(suiteDir)
  const meta = {
    version: 1,
    app: id,
    kind,
    /* 兼容字段：发布工具与去重检查按 bridge 识别套件身份。 */
    bridge: id,
    suite: manifest.name,
    suiteVersion: manifest.version,
    assembledAt: buildTimestamp(),
    sourceHash: source.hash,
    sourceFiles: source.files,
    members: members.map((item) => item.name),
    basePackages: base.map((item) => item.name),
    dependencies: vendored.bundled,
    missingDependencies: vendored.missing,
  }
  fs.writeFileSync(path.join(outDir, 'assemble.json'), `${JSON.stringify(meta, null, 2)}\n`)

  if (!quiet) {
    console.log(`✓ ${manifest.name}@${manifest.version} 拼装完成 → ${rel(outDir)}`)
    console.log(
      `  成员 ${members.length} 个；底座 ${base.length} 个；依赖 ${vendored.bundled.length} 个`
      + `（已写入 bundledDependencies）；源指纹 ${source.hash.slice(0, 12)}…`
      + (vendored.missing.length ? `；未解析 ${vendored.missing.join(', ')}` : ''),
    )
  }
  return { outDir, manifest, meta, members: members.map((item) => item.name), base: base.map((item) => item.name), vendored }
}

/**
 * 新鲜度 + 自包含校验。
 *
 * status:
 *   missing   从未拼装（发布前必须拼装）
 *   invalid   产物不自包含 / 缺件（按当前源码拼出来是坏的）
 *   stale     产物落后于源码
 *   fresh     可用
 */
export function checkSuiteDir({ suiteDir, id, kind = 'direct', out = REPO_ROOT, projectRoot = null }) {
  const outDir = assembledSuiteDir(out, id)
  const metaFile = path.join(outDir, 'assemble.json')
  if (!fs.existsSync(metaFile)) return { id, kind, status: 'missing', outDir }
  if (!fs.existsSync(path.join(suiteDir, 'dsh-suite.json'))) {
    return { id, kind, status: 'no-source', outDir }
  }
  const meta = readJson(metaFile)
  const current = fingerprintSuite(suiteDir)
  /* 指纹只证明「按当前源码拼过」，不证明「拼出来的包能发」——成员被漏出
   * bundledDependencies 时 tarball 缺件而指纹仍 fresh，故同时跑自包含闸；
   * 以及「装进 profile 是否会被 DSH 当层加载」——缺 dsh.bundle.patch 的包
   * 装进去也是静默不生效，必须在拼装校验时就拦。 */
  const errors = selfContainedErrors({ stagingDir: outDir, root: out })
  const installed = readJsonSafe(path.join(outDir, 'package.json'))
  const patch = installed?.dsh?.bundle?.patch
  const patches = Array.isArray(patch) ? patch : patch ? [patch] : []
  if (!patches.length) errors.push('拼装产物缺少 dsh.bundle.patch（DSH 不会把它当作 profile 层加载）')
  for (const patchFile of patches) {
    if (!fs.existsSync(path.resolve(outDir, patchFile))) {
      errors.push(`dsh.bundle.patch 指向的文件不存在: ${patchFile}`)
    }
  }
  if (!installed?.dsh?.suite) errors.push('拼装产物缺少 dsh.suite（安装侧无法识别套件清单）')

  /* 随包 app 清单：目录里声明存在时必须随包且与声明一致——声明改了没重拼，这里红。 */
  if (projectRoot) {
    const expected = expectedAppManifest({
      projectRoot,
      id,
      kind,
      version: installed?.version,
      suiteName: installed?.name,
      suiteManifest: readJsonSafe(path.join(outDir, 'dsh-suite.json')),
    })
    if (expected) {
      if (expected.errors.length) {
        for (const error of expected.errors) errors.push(`随包 app 清单无法生成：${error}`)
      } else if (!fs.existsSync(path.join(outDir, APP_MANIFEST_FILE))) {
        errors.push(`拼装产物缺少 ${APP_MANIFEST_FILE}（安装侧无法识别 app）`)
      } else {
        const actual = readJsonSafe(path.join(outDir, APP_MANIFEST_FILE))
        for (const error of validateRuntimeManifest(actual).errors) errors.push(`随包 app 清单无效：${error}`)
        if (JSON.stringify(actual) !== JSON.stringify(expected.manifest)) {
          errors.push('随包 app 清单与声明不一致（重新拼装）')
        }
      }
    }
  }
  const fresh = meta.sourceHash === current.hash
  return {
    id,
    kind,
    status: errors.length ? 'invalid' : fresh ? 'fresh' : 'stale',
    outDir,
    recordedHash: meta.sourceHash || null,
    currentHash: current.hash,
    assembledAt: meta.assembledAt || null,
    errors,
  }
}

/** 状态是否可发布（fresh 才算）。 */
export function isPublishable(row) {
  return row.status === 'fresh'
}