/**
 * DSH 插件发布工具（生产中心侧）。
 *
 * 职责：把 layers/l4-shell（独立插件）与 layers/l3-suites（套件）里的包变成可分发的 zip，并把一批 zip 组织成一个
 * 「源」（index.json + plugins/*.zip）。源本身可以整体再打成一个 zip，
 * 便于一次性传播——消费方只需要知道源的地址，不需要知道生产中心存在。
 *
 * 三步：
 *   releasePlugin(plugin)  → dist/plugins/<name>-<version>.zip
 *   buildIndex(dist)       → dist/index.json
 *   packSource(dist)       → dist/source/dsh-plugin-source-<stamp>.zip（单一文件）
 *
 * 发布闸 = 插件验证器（tools/capyclaw-plugin-validator）+ 分发必需项：
 *   - engines.dsh 声明兼容运行时（消费方据此判断能不能装）
 *   - dsh.bundle.patch 指向的文件真实存在（否则 dsh 启动会静默跳过）
 *   - 依赖里不许有 link:/file:（分发件不能依赖源码树位置）
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { validatePlugin } from '../../capyclaw-plugin-validator/lib/index.mjs'
import { packPlugin, setManifestValidators } from '@capyclaw/plugin-kit/packaging/pack'
import { makeSelfContained } from '@capyclaw/plugin-kit/packaging/self-contained'
import { writeZipFromDir } from '@capyclaw/plugin-kit/packaging/zip'
import { validateSuiteManifest } from '../../../../layers/l2-libraries/capyclaw-suite-kit/src/manifest.mjs'
import { validateDomainManifest } from '../../../../layers/l2-libraries/capyclaw-suite-kit/src/domain.mjs'
import { CLASS_IDS, classDir, suitesRoot } from './classes.mjs'

// 打包时的 suite/domain 语义校验由发布工具注入（plugin-kit 自身不依赖 suite-kit，
// 以保证它作为独立 npm 包可安装）。
setManifestValidators({ validateSuiteManifest, validateDomainManifest })

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(HERE, '../../../..')
/** 源根 = 仓库根：index.json 在这里，产物在 <类>/dist/。 */
export const DEFAULT_OUT = REPO_ROOT

/** 发布闸：验证器不管、但分发必需的项。返回错误串数组。 */
export function publishGateErrors(pkg, srcDir) {
  const errors = []
  if (pkg.private === true) {
    errors.push('package.json 标记了 private: true——不能发布到 npm；确认它是否属于对外分发件')
  }
  if (!pkg.publishConfig?.access) {
    errors.push('缺少 publishConfig.access（作用域包默认 restricted，需显式 public）')
  }
  const enginesDsh = pkg.engines?.dsh
  if (typeof enginesDsh !== 'string' || !enginesDsh.trim()) {
    errors.push('缺少 engines.dsh（消费方无法判断兼容的 dsh 运行时版本）')
  }
  const patch = pkg.dsh?.bundle?.patch
  const patches = Array.isArray(patch) ? patch : patch ? [patch] : []
  /* dsh.member: true —— 只随套件分发的成员包（如各 workbench）。
   * 它们不向 profile 插入任何行，所以没有 bundle.patch 是**正确状态**；反过来，
   * 成员包若声明了补丁就会和套件重复声明同一行，把卸载守卫焊死。 */
  if (pkg.dsh?.member === true) {
    if (patches.length) {
      errors.push('dsh.member: true 的成员包不应声明 dsh.bundle.patch（会与套件重复声明同一行）')
    }
  } else if (!patches.length) {
    errors.push('缺少 dsh.bundle.patch（dsh 不会把这个包当作 profile 层加载）')
  }
  for (const rel of patches) {
    if (!fs.existsSync(path.join(srcDir, rel))) errors.push(`dsh.bundle.patch 指向的文件不存在: ${rel}`)
  }
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg[field]
    if (!deps || typeof deps !== 'object') continue
    for (const [name, range] of Object.entries(deps)) {
      if (/^(link|file):/.test(String(range))) {
        errors.push(`${field}.${name} 是源码树本地路径（${range}）——分发件必须走版本范围`)
      }
    }
  }
  return errors
}

/** 插件扫码根目录（仓库内真实存在的插件位置）。
 *  packages/ 里只有基建级插件能过发布闸（纯库无 dsh.bundle/suite/client，private 的被闸拦下），
 *  所以整个目录加进来不会误收 @capyclaw/plugin-kit / @capyclaw/suite-kit 这类库。
 *  项目的生成包（workbench/suite/skill）落位在 projects/<项目>/artifacts/plugin 下。 */
/* 包名 → 目录的查找根。A 类是「项目目录 / artifacts/plugin / 包」三层结构，
 * 必须显式列到 artifacts 一层；只写 layers/l3-suites 的话按名字解析全都会落空
 * （discoverPlugins 是递归扫描，所以打包链一直没暴露这个问题）。
 * mirror/ 不进这里：它有自己的 index/发布脚本，混进来会让根索引多出一个 core。 */
const PLUGIN_BASES = ['layers', 'layers/l4-shell', 'layers/l3-suites', 'layers/l3-suites/*/artifacts/plugin']

/** 可发布的包名形态：dsh-<name> / @org/dsh-<name> / 已发布作用域 @capyclaw/<name>。
 *  裸名 `capyclaw` 是唯一例外：环境管理器刻意用无 scope 包名作为单一真源
 *  （2026-11-26 起 `@capyclaw/capyclaw` 并入 `capyclaw` 后删除），
 *  不适用 dsh-* 约定，但仍是本仓对外分发的插件，必须能被发现/打包/发布。 */
const PUBLISHABLE_NAME = /^((@[\w.-]+\/)?dsh-[\w.-]+|@capyclaw\/[\w.-]+|capyclaw)$/

/** 包名 → 可能的目录名候选。命名约定：目录名 = 包名去 scope（@capyclaw/x → capyclaw-x）。 */
function dirNameCandidates(name) {
  const out = new Set([name])
  if (name.startsWith('@') && name.includes('/')) {
    const [scope, base] = name.slice(1).split('/')
    out.add(`${scope}-${base}`)  // @capyclaw/x → capyclaw-x
  }
  return [...out]
}

/** 展开查找 base 里的 `*` 段（一层通配，如 projects/<项目>/artifacts/plugin）。 */
function expandBase(base, root) {
  if (!base.includes('*')) return [path.join(root, base)]
  const parts = base.split('/')
  const out = [root]
  for (const part of parts) {
    const next = []
    for (const dir of out) {
      if (part === '*') {
        let entries = []
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
        for (const entry of entries) {
          if (entry.isDirectory()) next.push(path.join(dir, entry.name))
        }
      } else {
        next.push(path.join(dir, part))
      }
    }
    out.length = 0
    out.push(...next)
  }
  return out
}

/** 目录名/包名 → 插件目录。支持直接给路径，也支持给包名（含 @scope/name）。 */
export function resolvePluginDir(nameOrPath, { root = REPO_ROOT } = {}) {
  // `@scope/name` 里的斜杠属于包名，不是路径分隔符
  const isScopedPkg = /^@[\w.-]+\/[\w.-]+$/.test(nameOrPath)
  const looksLikePath = !isScopedPkg && (/[\\/]/.test(nameOrPath) || nameOrPath.startsWith('.'))
  if (looksLikePath) {
    const abs = path.resolve(root, nameOrPath)
    if (!fs.existsSync(path.join(abs, 'package.json'))) {
      throw new Error(`不是插件目录（缺 package.json）: ${abs}`)
    }
    return abs
  }
  const candidates = dirNameCandidates(nameOrPath)
  for (const base of PLUGIN_BASES) {
    for (const dir of expandBase(base, root)) {
      for (const candidate of candidates) {
        const target = path.join(dir, candidate)
        if (fs.existsSync(path.join(target, 'package.json'))) return target
      }
    }
  }
  /* 兜底：目录名不合命名约定时（如 layers/l3-suites/capyclaw/workbench），按 package.json
   * 的 name 递归找——与 discoverPlugins 同一套遍历规则，保证「能发现即能解析」。
   * 只在候选名落空时触发，不影响常规路径的性能。 */
  const byName = findDirByPackageName(nameOrPath, root)
  if (byName) return byName
  throw new Error(`找不到插件: ${nameOrPath}（已查找 ${PLUGIN_BASES.join(' / ')}，候选目录名 ${candidates.join(' / ')}）`)
}

/** 在 PLUGIN_BASES 内递归找 package.json name 精确匹配的目录（跳过 node_modules 等）。 */
function findDirByPackageName(name, root) {
  let found = null
  const visit = (dir) => {
    if (found) return
    const pkgPath = path.join(dir, 'package.json')
    if (fs.existsSync(pkgPath)) {
      try {
        if (JSON.parse(fs.readFileSync(pkgPath, 'utf8')).name === name) { found = dir; return }
      } catch { /* 坏 package.json 交给验证器报 */ }
    }
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (['node_modules', '.git', 'dist', 'archive', 'test'].includes(entry.name)) continue
      visit(path.join(dir, entry.name))
      if (found) return
    }
  }
  for (const base of PLUGIN_BASES) {
    for (const dir of expandBase(base, root)) visit(dir)
    if (found) return found
  }
  return null
}

/** 找出本仓所有**可发布**的插件目录（过得了发布闸的才算）。
 *  未就绪的插件（缺 engines.dsh / link: 依赖 / 没 patch）不进清单——
 *  `release --all` 不该被半成品插件永久染红；它们仍可用 `release <路径>`
 *  单独发布并看到具体原因。 */
export function discoverPlugins({ root = REPO_ROOT, includeNotReady = false } = {}) {
  const out = []
  const skipped = []
  const bases = PLUGIN_BASES
  const seen = new Set()
  const visit = (dir) => {
    const pkgPath = path.join(dir, 'package.json')
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        const publishable = PUBLISHABLE_NAME.test(pkg.name || '')
          && (pkg.dsh?.bundle || pkg.dsh?.client || pkg.dsh?.suite || pkg.dsh?.member)
        if (publishable && !seen.has(pkg.name)) {
          seen.add(pkg.name)
          const reasons = publishGateErrors(pkg, dir)
          if (reasons.length) skipped.push({ dir, name: pkg.name, reasons })
          else out.push(dir)
        }
      } catch { /* 坏 package.json 由验证器报，不在这里中断扫描 */ }
    }
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (['node_modules', '.git', 'dist', 'archive', 'test'].includes(entry.name)) continue
      visit(path.join(dir, entry.name))
    }
  }
  for (const base of bases) {
    const dir = path.join(root, base)
    if (fs.existsSync(dir)) visit(dir)
  }
  out.sort()
  discoverPlugins.lastSkipped = skipped.sort((a, b) => a.name.localeCompare(b.name))
  return includeNotReady ? [...out, ...skipped.map((s) => s.dir)].sort() : out
}

function sha256File(file) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let read
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, read))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

/** 发布单个插件 → { outFile, pkg }。先过规范闸，再过发布闸。
 *
 *  产物落 `<out>/<A|B|C>/<name>-<version>.zip`：类别决定目录，由调用方按
 *  distributionSurface 给出（缺省 B 独立类）。打包实现本身与类别无关。
 *
 *  自包含口径统一由 plugin-kit 的 makeSelfContained 负责：
 *  - 拼装产物（C 段输出，带 assemble.json）成员与依赖已在包内，调用是幂等的空操作；
 *  - 薄包（workbench / skill / 公共插件）在这里补齐依赖闭包，并写入 bundledDependencies，
 *    使 zip 与 npm 两条通道的自包含语义一致。
 */
export async function releasePlugin(nameOrPath, { out = DEFAULT_OUT, root = REPO_ROOT, vendor = true, className = 'B' } = {}) {
  if (!CLASS_IDS.includes(className)) {
    throw new Error(`未知分发类别: ${className}（可选 ${CLASS_IDS.join(' / ')}）`)
  }
  const srcDir = resolvePluginDir(nameOrPath, { root })
  const validation = await validatePlugin(srcDir)
  if (!validation.valid) {
    const detail = validation.errors.map((e) => `- [${e.rule}] ${e.message}`).join('\n')
    throw new Error(`${path.basename(srcDir)} 未通过插件规范验证:\n${detail}`)
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'))
  const gateErrors = publishGateErrors(pkg, srcDir)
  if (gateErrors.length) {
    throw new Error(`${pkg.name}@${pkg.version} 未通过发布闸:\n${gateErrors.map((e) => `- ${e}`).join('\n')}`)
  }

  const assembled = fs.existsSync(path.join(srcDir, 'assemble.json'))
  let selfContained = { bundled: [], missing: [], copied: 0 }
  // 打包实现唯一：命名、staging、自检、写 ZIP 都在 plugin-kit 的 packPlugin 里。
  // 发布侧只追加一件事——把依赖闭包实体化并声明 bundledDependencies。
  const result = packPlugin({
    srcDir,
    outDir: classDir(out, className),
    name: pkg.name,
    version: pkg.version,
    keepNodeModules: assembled,
    beforeZip: (staging) => {
      if (vendor) selfContained = makeSelfContained({ stagingDir: staging, root })
    },
  })
  return {
    outFile: result.outFile,
    pkg,
    files: result.files,
    vendored: selfContained.bundled,
    missingDependencies: selfContained.missing,
    assembled,
  }
}

/** 找某个 suite 的拼装产物（<源根>/artifacts/suites/<bridge>/package）。 */
export function findAssembledSuite(name, { out = DEFAULT_OUT } = {}) {
  const root = suitesRoot(out)
  if (!fs.existsSync(root)) return null
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pkgFile = path.join(root, entry.name, 'package', 'package.json')
    if (!fs.existsSync(pkgFile)) continue
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
      if (pkg.name === name) return path.join(root, entry.name, 'package')
    } catch { /* 坏包跳过 */ }
  }
  return null
}

// ---------------------------------------------------------------------------
// ZIP 读：已收敛到 @capyclaw/plugin-kit/src/zip.mjs 单一真源；此处仅保留原导出签名。
// ---------------------------------------------------------------------------

export { listZipEntryNames, readZipEntryBuffer } from '@capyclaw/plugin-kit/packaging/zip'
import { readZipEntryBuffer as _readZipEntryBuffer } from '@capyclaw/plugin-kit/packaging/zip'

/** 从 ZIP 读单个条目的原始字节（本地文件路径版）。 */
export function readZipEntry(zipFile, entryName) {
  return _readZipEntryBuffer(zipFile, entryName, zipFile)
}


// ---------------------------------------------------------------------------
// 索引
// ---------------------------------------------------------------------------

function parseSemver(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(text || ''))
  if (!m) return null
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] }
}

/** semver 升序比较（预发布 < 正式；预发布按点段数字/字典比较）。 */
export function compareVersions(a, b) {
  const x = parseSemver(a)
  const y = parseSemver(b)
  if (!x || !y) return String(a).localeCompare(String(b))
  for (const key of ['major', 'minor', 'patch']) {
    if (x[key] !== y[key]) return x[key] - y[key]
  }
  if (!x.pre.length && !y.pre.length) return 0
  if (!x.pre.length) return 1
  if (!y.pre.length) return -1
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]
    const q = y.pre[i]
    if (p === undefined) return -1
    if (q === undefined) return 1
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    if (pn && qn) { if (+p !== +q) return +p - +q; continue }
    if (pn) return -1
    if (qn) return 1
    if (p !== q) return p < q ? -1 : 1
  }
  return 0
}

/** 扫 `<dist>/A|B|C/*.zip`，重建 dist/index.json（条目自带 class 与分类后的 file 路径）。 */
export function buildIndex(distDir = DEFAULT_OUT, { channel = 'stable' } = {}) {
  const entries = []
  for (const cls of CLASS_IDS) {
    const dir = classDir(distDir, cls)
    if (!fs.existsSync(dir)) continue
    for (const file of fs.readdirSync(dir).sort()) {
      if (!file.toLowerCase().endsWith('.zip')) continue
      const zipFile = path.join(dir, file)
      const raw = readZipEntry(zipFile, 'package.json')
      if (!raw) continue
      let pkg
      try { pkg = JSON.parse(raw.toString('utf8')) } catch { continue }
      if (!pkg.name || !pkg.version) continue
      entries.push({
        name: pkg.name,
        version: pkg.version,
        title: pkg.meta?.title || pkg.name,
        description: pkg.meta?.description || pkg.description || '',
        category: pkg.dsh?.category || '',
        platform: pkg.dsh?.platform || '',
        bundle: Boolean(pkg.dsh?.bundle),
        client: Boolean(pkg.dsh?.client),
        dsh: pkg.engines?.dsh || '',
        class: cls,
        file: `${path.relative(distDir, dir).split(path.sep).join('/')}/${file}`,
        sha256: sha256File(zipFile),
        size: fs.statSync(zipFile).size,
      })
    }
  }
  entries.sort((a, b) => a.name === b.name ? compareVersions(b.version, a.version) : a.name.localeCompare(b.name))
  const latest = new Map()
  for (const entry of entries) if (!latest.has(entry.name)) latest.set(entry.name, entry.version)
  for (const entry of entries) entry.latest = latest.get(entry.name) === entry.version

  const index = {
    schema: 1,
    channel,
    generatedAt: new Date().toISOString(),
    plugins: entries,
  }
  fs.mkdirSync(distDir, { recursive: true })
  fs.writeFileSync(path.join(distDir, 'index.json'), JSON.stringify(index, null, 2) + '\n')
  return index
}

/** 整源包保留策略：按文件名里的时间戳保留最新 keep 份，其余删除（keep<=0 表示全留）。 */
export function pruneSourceZips(sourceDir, keep) {
  if (!Number.isInteger(keep) || keep <= 0) return []
  let entries = []
  try { entries = fs.readdirSync(sourceDir) } catch { return [] }
  const stale = entries
    .filter((name) => /^dsh-plugin-source-.*\.zip$/.test(name))
    .sort()
    .reverse()
    .slice(keep)
  for (const name of stale) fs.rmSync(path.join(sourceDir, name), { force: true })
  return stale
}

/** 把源根（index.json + 各类 <类>/dist/*.zip）打成一个可传播的单一文件，落在 <源根>/dist/source/。
 *  只打包源内容：<类>/dist 下的 zip 与 index.json；拼装产物（artifacts）、验证证据、
 *  测试运行时不进整源包。
 *  每份整源包约等于全部插件之和，默认只保留最新 1 份，避免无界增长。 */
export function packSource(distDir = DEFAULT_OUT, { outFile, keep = 1 } = {}) {
  if (!fs.existsSync(path.join(distDir, 'index.json'))) buildIndex(distDir)
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
  const target = outFile || path.join(distDir, 'dist', 'source', `dsh-plugin-source-${stamp}.zip`)
  const staging = path.join(distDir, `.stage-source-${process.pid}`)
  try {
    fs.rmSync(staging, { recursive: true, force: true })
    fs.mkdirSync(staging, { recursive: true })
    fs.copyFileSync(path.join(distDir, 'index.json'), path.join(staging, 'index.json'))
    for (const cls of CLASS_IDS) {
      const dir = classDir(distDir, cls)
      if (!fs.existsSync(dir)) continue
      const dest = path.join(staging, ...path.relative(distDir, dir).split(path.sep))
      fs.mkdirSync(dest, { recursive: true })
      for (const file of fs.readdirSync(dir)) {
        if (!file.toLowerCase().endsWith('.zip')) continue
        fs.copyFileSync(path.join(dir, file), path.join(dest, file))
      }
    }
    const files = writeZipFromDir(staging, target)
    const pruned = outFile ? [] : pruneSourceZips(path.dirname(target), keep)
    return { outFile: target, files: files.length, pruned }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 源读取（消费方语义的参考实现；生产中心自测与 CLI 复用）
// ---------------------------------------------------------------------------

export function readIndex(distDir = DEFAULT_OUT) {
  const file = path.join(distDir, 'index.json')
  if (!fs.existsSync(file)) throw new Error(`源缺少 index.json: ${distDir}`)
  const index = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (index.schema !== 1 || !Array.isArray(index.plugins)) {
    throw new Error(`index.json 形状不合法（schema 必须是 1，plugins 必须是数组）: ${file}`)
  }
  return index
}

/** 在索引里选版本：显式版本优先，否则取 latest。 */
export function pickEntry(index, name, version) {
  const candidates = index.plugins.filter((p) => p.name === name)
  if (!candidates.length) throw new Error(`源里没有插件: ${name}`)
  if (version) {
    const hit = candidates.find((p) => p.version === version)
    if (!hit) throw new Error(`源里没有 ${name}@${version}`)
    return hit
  }
  return candidates.find((p) => p.latest) || candidates[0]
}
