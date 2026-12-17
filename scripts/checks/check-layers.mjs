#!/usr/bin/env node
/**
 * 层间依赖闸：把「五层 + 只允许自上而下」从文档约定变成可执行检查。
 *
 * 单一真源：`meta/architecture.json`
 *   - layers：层定义（id/rank/path）；包按最深匹配路径归层，不另存成员表
 *   - rules：同层规则、L3 跨 app 隔离、工具层 id
 *   - ignoredPaths：未准入占位（例如 .gitignore 里的 ink）
 *   - exceptions：逐条豁免（from → to，reason + until），阶段到期自动变红
 *
 * 判定范围：`layers/**` 与 `tooling/**` 下的包。`test/`、`fixtures/`、`build/`、
 * `scripts/`、`editor/`、`ui/` 等目录不参与（测试夹具、构建期脚本与第三方资产
 * 不是运行时依赖；`check:layers` 只约束运行期源码）。
 *
 * 依赖边来源：源码里的 import / export from / import() / require()，以及
 * package.json 的 dependencies 中指向工作区包的条目。
 *
 * 规则（rank 越大越靠上，依赖只能从 rank 大指向 rank 小）：
 *   - 逆向依赖（下层 import 上层）一律违规；
 *   - 同层默认允许；L3 例外——不同 app 目录之间禁止互相 import（同一 app 的成员包允许）；
 *   - 运行期任何层不得 import tooling/ 或 scripts/（构建工具只能在构建期使用）；
 *   - 任何层不得 import artifacts/、mirror/、archive/（产物与分发镜像不是源码依赖）。
 *
 * 与 check-foundation-only 的分工：那边管「插件属于哪种 ABI 准入类」，这边管
 * 「代码在层之间能不能互相依赖」。一个包要两边都过。
 *
 * 用法：node scripts/checks/check-layers.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, '..', '..')
const PHASES = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'artifacts', 'mirror', 'archive', '.cache', 'coverage'])
const SKIP_PACKAGE_DIRS = new Set([...SKIP_DIRS, 'test', 'tests', '__tests__', 'fixtures', 'editor', 'ui', 'public', 'assets'])
const SKIP_SOURCE_DIRS = new Set([...SKIP_DIRS, 'test', 'tests', '__tests__', 'fixtures', 'ui', 'editor', 'public', 'assets', 'docs', 'skills', 'build', 'scripts'])
const SOURCE_EXT = /\.(?:mjs|cjs|js|mts|ts|jsx|tsx)$/
const MAX_SOURCE_BYTES = 1_500_000
function toPosix(value) {
  return String(value).split(path.sep).join('/')
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function isPosixPrefix(rel, prefix) {
  return rel === prefix || rel.startsWith(`${prefix}/`)
}

function isInside(root, abs) {
  const rel = path.relative(root, abs)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function loadManifest(root = ROOT) {
  const manifest = readJson(path.join(root, 'meta', 'architecture.json'))
  if (!Array.isArray(manifest.layers) || manifest.layers.length === 0) {
    throw new Error('meta/architecture.json 缺少 layers 定义')
  }
  const ranks = new Set()
  for (const layer of manifest.layers) {
    if (!layer.id || typeof layer.rank !== 'number' || !layer.path) {
      throw new Error(`层定义不完整：${JSON.stringify(layer)}`)
    }
    if (ranks.has(layer.rank)) throw new Error(`层 rank 重复：${layer.rank}`)
    ranks.add(layer.rank)
  }
  if (!PHASES.includes(manifest.phase)) throw new Error(`phase 不合法：${manifest.phase}`)
  return manifest
}

/** 按路径归层（最深匹配优先：tooling 与 layers 不重叠，逐条匹配即可）。 */
export function layerOfRelPath(manifest, relPath) {
  const rel = toPosix(relPath).replace(/^\.\//, '')
  for (const layer of manifest.layers) {
    if (isPosixPrefix(rel, toPosix(layer.path))) return layer
  }
  return null
}

/** L3 的 app 归属：`layers/l3-suites/<app>/...` → `<app>`；其它层返回 null。 */
export function appKeyOfRelPath(relPath) {
  const match = /^layers\/l3-suites\/([^/]+)/.exec(toPosix(relPath))
  return match ? match[1] : null
}

/** 从源码里抽依赖说明符（import / export from / import() / require()），去重。 */
export function parseSpecifiers(text) {
  const out = new Set()
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g,
  ]
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(text))) out.add(match[1])
  }
  return [...out]
}

/** 裸说明符的包名：@scope/name 取两段，其余取第一段。 */
export function packageNameOfSpecifier(spec) {
  if (!spec) return null
  if (spec.startsWith('@')) {
    const parts = spec.split('/')
    return parts.length >= 2 ? parts.slice(0, 2).join('/') : null
  }
  return spec.split('/')[0]
}

/**
 * 判断一条包间依赖是否违规。返回违规描述，合法返回 null。
 * src / dst 形如 { name, rel, layer: { id, rank } }。
 */
export function classifyEdge(manifest, src, dst) {
  if (!src || !dst || !src.layer || !dst.layer) return null
  if (src.name === dst.name) return null
  const toolingLayer = manifest.rules?.toolingLayer || 'T'
  const isolatedLayer = manifest.rules?.isolatedLayer || 'L3'
  if (src.layer.id === toolingLayer) return null
  if (dst.layer.id === toolingLayer) return `运行期依赖构建工具（${src.layer.id}→${dst.layer.id}）`
  if (dst.layer.rank > src.layer.rank) return `逆向依赖（${src.layer.id}→${dst.layer.id}）`
  if (dst.layer.rank === src.layer.rank && src.layer.id === isolatedLayer) {
    const fromApp = appKeyOfRelPath(src.rel)
    const toApp = appKeyOfRelPath(dst.rel)
    if (fromApp && toApp && fromApp !== toApp) return `跨 app 依赖（${fromApp}→${toApp}）`
  }
  return null
}

function collectPackages(root, manifest) {
  const packages = []
  const errors = []
  const ignored = (manifest.ignoredPaths || []).map((entry) => toPosix(entry.path))
  const isIgnored = (rel) => ignored.some((prefix) => isPosixPrefix(rel, prefix))

  for (const layer of manifest.layers) {
    const baseRel = toPosix(layer.path)
    const baseAbs = path.join(root, baseRel)
    if (!fs.existsSync(baseAbs)) continue
    const walk = (dir, rel, depth) => {
      if (depth > 7 || isIgnored(rel)) return
      const manifestFile = path.join(dir, 'package.json')
      if (fs.existsSync(manifestFile)) {
        let pkg = null
        try {
          pkg = readJson(manifestFile)
        } catch (error) {
          errors.push(`${rel}/package.json 解析失败：${error.message}`)
        }
        if (pkg) {
          if (!pkg.name) errors.push(`${rel}/package.json 缺少 name`)
          else packages.push({ name: pkg.name, dir, rel, layer, pkg })
        }
      }
      let entries = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || SKIP_PACKAGE_DIRS.has(entry.name)) continue
        walk(path.join(dir, entry.name), `${rel}/${entry.name}`, depth + 1)
      }
    }
    walk(baseAbs, baseRel, 0)
  }
  return { packages, errors }
}

function collectSources(dir) {
  const out = []
  const walk = (current, depth) => {
    if (depth > 8) return
    let entries = []
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_SOURCE_DIRS.has(entry.name)) continue
        walk(path.join(current, entry.name), depth + 1)
      } else if (SOURCE_EXT.test(entry.name) && !/\.(?:bundle|min)\./i.test(entry.name)) {
        const file = path.join(current, entry.name)
        try {
          if (fs.statSync(file).size <= MAX_SOURCE_BYTES) out.push(file)
        } catch {
          /* 读不到的文件由别的闸报 */
        }
      }
    }
  }
  walk(dir, 0)
  return out
}

function packageOfPath(abs, byDir) {
  for (const pkg of byDir) {
    if (abs === pkg.dir || abs.startsWith(`${pkg.dir}${path.sep}`)) return pkg
  }
  return null
}

function resolveSpecifier(spec, file, context) {
  const { root, byDir, byName, forbiddenRoots, runtimeRoots } = context
  if (!spec) return null
  if (/^(?:node|data|file|https?):/.test(spec)) return null
  if (spec.startsWith('#')) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(spec)) return null

  if (spec.startsWith('.')) {
    const abs = path.resolve(path.dirname(file), spec)
    if (!isInside(root, abs)) return null
    const pkg = packageOfPath(abs, byDir)
    if (pkg && pkg.name) return pkg
    const rel = toPosix(path.relative(root, abs))
    for (const banned of forbiddenRoots) {
      if (isPosixPrefix(rel, banned)) return { kind: 'root', root: banned, rel }
    }
    for (const runtime of runtimeRoots) {
      if (isPosixPrefix(rel, runtime)) return { kind: 'root', root: runtime, rel }
    }
    return null
  }

  const name = packageNameOfSpecifier(spec)
  if (!name) return null
  return byName.get(name) || null
}

const SUITE_APP_MANIFEST = 'capyclaw.app.json'

/**
 * 套件层准入：L3 顶层目录必须是 app、ignoredPaths 占位或 sidecars 特殊成员之一。
 * 特殊成员登记在清单 `sidecars`（path + role + reason），必须有真实目录、不得同时是 app。
 */
export function checkSuiteAdmission(manifest, root = ROOT) {
  const errors = []
  const sidecars = manifest.sidecars || []
  const sidecarPaths = new Set()
  for (const entry of sidecars) {
    if (!entry?.path) {
      errors.push(`特殊成员缺 path：${JSON.stringify(entry)}`)
      continue
    }
    if (!entry.role || !String(entry.role).trim()) errors.push(`特殊成员缺 role：${entry.path}`)
    if (!entry.reason || String(entry.reason).trim().length < 10) errors.push(`特殊成员必须写清 reason（≥10 字）：${entry.path}`)
    if (!fs.existsSync(path.join(root, entry.path))) {
      errors.push(`特殊成员指向不存在的目录：${entry.path}`)
      continue
    }
    if (fs.existsSync(path.join(root, entry.path, SUITE_APP_MANIFEST))) {
      errors.push(`特殊成员与 app 重复登记：${entry.path} —— 有 ${SUITE_APP_MANIFEST} 的就是 app，请从 sidecars 移除`)
    }
    sidecarPaths.add(entry.path)
  }

  const isolatedLayer = manifest.rules?.isolatedLayer || 'L3'
  const layer = (manifest.layers || []).find((entry) => entry.id === isolatedLayer)
  if (!layer) {
    /* 套件已迁到独立仓：本仓不再有 L3 层。这是唯一合法形态，必须在清单里显式声明
     * externalApps，且磁盘上不得残留 layers/l3-suites（残留却未登记 = 绕过准入）。 */
    if (fs.existsSync(path.join(root, 'layers', 'l3-suites'))) {
      errors.push('layers/l3-suites 目录存在，但 layers 定义里没有 L3 —— 要么恢复 L3 层定义并过准入，要么把套件移出本仓')
    } else if (manifest.rules?.externalApps !== true) {
      errors.push('layers 未定义 L3 且清单未声明 rules.externalApps=true —— 套件层准入处于未声明状态')
    }
    return { errors, stats: { apps: 0, sidecars: sidecarPaths.size, ignored: 0, external: true } }
  }

  let entries = []
  try {
    entries = fs.readdirSync(path.join(root, layer.path), { withFileTypes: true })
  } catch {
    return { errors, stats: { apps: 0, sidecars: sidecarPaths.size, ignored: 0 } }
  }

  const ignoredPaths = (manifest.ignoredPaths || []).map((entry) => entry.path).filter(Boolean)
  let apps = 0
  let ignored = 0
  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue
    const rel = `${layer.path}/${dirent.name}`
    if (ignoredPaths.some((prefix) => isPosixPrefix(rel, prefix))) {
      ignored++
      continue
    }
    if (sidecarPaths.has(rel)) continue
    if (fs.existsSync(path.join(root, rel, SUITE_APP_MANIFEST))) {
      apps++
      continue
    }
    errors.push(`套件层成员未登记：${rel} —— 顶层目录必须是 app（${SUITE_APP_MANIFEST}）、ignoredPaths 占位或 sidecars 特殊成员`)
  }
  return { errors, stats: { apps, sidecars: sidecarPaths.size, ignored } }
}

export function main() {
  const manifest = loadManifest()
  const errors = []
  const { packages, errors: packageErrors } = collectPackages(ROOT, manifest)
  errors.push(...packageErrors)

  const admission = checkSuiteAdmission(manifest, ROOT)
  errors.push(...admission.errors)

  const byName = new Map()
  const byDir = [...packages].sort((a, b) => b.dir.length - a.dir.length)
  for (const pkg of packages) {
    const existing = byName.get(pkg.name)
    if (existing) {
      errors.push(`包名重复：${pkg.name}（${existing.rel} 与 ${pkg.rel}）——包名是 import 解析的唯一键`)
    } else {
      byName.set(pkg.name, pkg)
    }
  }

  const exceptions = new Map()
  for (const entry of manifest.exceptions || []) {
    if (!entry.from || !entry.to) {
      errors.push(`豁免条目缺 from/to：${JSON.stringify(entry)}`)
      continue
    }
    exceptions.set(`${entry.from}->${entry.to}`, entry)
  }

  const observed = new Set()
  const stats = { packages: packages.length, files: 0, edges: 0, violations: 0, exceptionsHit: 0 }
  const context = {
    root: ROOT, byDir, byName,
    forbiddenRoots: (manifest.forbiddenRoots || []).map(toPosix),
    runtimeRoots: (manifest.runtimeForbiddenRoots || []).map(toPosix),
  }
  const toolingLayer = manifest.rules?.toolingLayer || 'T'

  for (const pkg of packages) {
    const report = (where, targetLabel, reason, key) => {
      stats.violations++
      const exception = exceptions.get(key)
      if (exception) {
        observed.add(key)
        stats.exceptionsHit++
        return
      }
      errors.push(`${toPosix(path.relative(ROOT, where))}: ${pkg.name}（${pkg.layer.id}）→ ${targetLabel} 违反依赖方向：${reason}`)
    }

    const checkTarget = (dst, where) => {
      stats.edges++
      const reason = classifyEdge(manifest, pkg, dst)
      if (!reason) return
      report(where, `${dst.name}（${dst.layer.id}）`, reason, `${pkg.name}->${dst.name}`)
    }

    for (const file of collectSources(pkg.dir)) {
      stats.files++
      const text = fs.readFileSync(file, 'utf8')
      for (const spec of parseSpecifiers(text)) {
        const target = resolveSpecifier(spec, file, context)
        if (!target) continue
        if (target.kind === 'root') {
          const isTooling = pkg.layer.id === toolingLayer
          const runtimeViolation = context.runtimeRoots.includes(target.root)
          const rootViolation = context.forbiddenRoots.includes(target.root)
          if ((runtimeViolation && !isTooling) || rootViolation) {
            report(file, `${target.root}/`, runtimeViolation ? '运行期不得依赖构建工具' : '不得依赖产物/镜像/归档', `${pkg.name}->@${target.root}`)
          }
          continue
        }
        checkTarget(target, file)
      }
    }

    for (const dep of Object.keys(pkg.pkg.dependencies || {})) {
      const dst = byName.get(dep)
      if (!dst || dst.name === pkg.name) continue
      checkTarget(dst, path.join(pkg.dir, 'package.json'))
    }
  }

  for (const [key, entry] of exceptions) {
    if (!observed.has(key)) {
      errors.push(`豁免未命中：${key}（依赖已不存在或目标包不存在，请清理 meta/architecture.json）`)
    }
    const untilIndex = PHASES.indexOf(entry.until)
    if (untilIndex < 0) errors.push(`豁免 ${key} 的 until 不合法：${entry.until}`)
    else if (untilIndex < PHASES.indexOf(manifest.phase)) errors.push(`豁免 ${key} 已于 ${entry.until} 到期，必须修复依赖或重新评估`)
    if (!entry.reason) errors.push(`豁免 ${key} 缺少 reason`)
  }

  if (errors.length) {
    console.error(`层间依赖检查失败（${errors.length}）：`)
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
    return { ok: false, errors, stats }
  }

  console.log(`层间依赖通过：${stats.packages} 个包，${stats.files} 个源文件，${stats.edges} 条包间依赖引用，`
    + `${stats.violations} 条越界引用（豁免命中 ${stats.exceptionsHit} 条 / 登记 ${exceptions.size} 条），`
    + `套件准入 ${admission.stats.apps} 个 app / ${admission.stats.sidecars} 个特殊成员 / ${admission.stats.ignored} 个占位，阶段 ${manifest.phase}`)
  return { ok: true, errors, stats }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) main()
