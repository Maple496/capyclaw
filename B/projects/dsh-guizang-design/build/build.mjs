#!/usr/bin/env node
/**
 * 歸藏设计（dsh-guizang-design）第三方源码工程的构建器。
 *
 * 输入  B/projects/dsh-guizang-design/src/   插件源码（npm 发布物的原样拷贝）
 * 输出  B/official/dsh-guizang-design/       可安装成品（纯生成，勿手改）
 *       B/dist/dsh-guizang-design-<ver>.zip  薄包（插件本体，不含 node_modules）
 *
 * 与 CapyClaw 自研插件的区别：
 *   - 源码是第三方的原样拷贝，因此这里不重跑 CapyClaw 的源码级闸（lint / 出口清单）；
 *   - 但**分发口径与自研插件一致**：先过插件规范必需字段（meta / dsh.category /
 *     dsh.platform / foundation 依赖），再由 plugin-kit 的 makeSelfContained 把依赖闭包
 *     实体化进成品 node_modules 并写 bundledDependencies，最后才打 zip。
 *     依据 docs/PLUGIN_DISTRIBUTION.md「所有分发件都必须自包含」。
 *
 * `--check`：成品与源码逐文件比对，并校验 dist zip 里的版本号。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse as parseYaml } from 'yaml'
import { readZipEntryBuffer, writeZipFromDir } from '@capyclaw/plugin-kit/packaging/zip'
import { makeSelfContained } from '@capyclaw/plugin-kit/packaging/self-contained'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '..')
const SRC = path.join(PROJECT_ROOT, 'src')
const REPO_ROOT = path.resolve(PROJECT_ROOT, '..', '..', '..')
const OUT = path.join(REPO_ROOT, 'B', 'official', 'dsh-guizang-design')
const CHECK_ONLY = process.argv.includes('--check')

const pkg = JSON.parse(fs.readFileSync(path.join(SRC, 'package.json'), 'utf8'))
const VERSION = pkg.version
const ZIP = path.join(REPO_ROOT, 'B', 'dist', `dsh-guizang-design-${VERSION}.zip`)

function fail(message) {
  const error = new Error(message)
  error.isBuildFailure = true
  throw error
}

function walk(dir, prefix = '') {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel))
    else out.push(rel)
  }
  return out.sort()
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) copyTree(source, target)
    else fs.copyFileSync(source, target)
  }
}

function fileExists(rel) {
  if (!rel.includes('*')) return fs.existsSync(path.join(SRC, rel))
  const dir = path.join(SRC, path.dirname(rel))
  const suffix = path.extname(rel)
  return fs.existsSync(dir) && fs.readdirSync(dir).some((name) => name.endsWith(suffix))
}

function validateSource() {
  if (pkg.name !== 'dsh-guizang-design') fail(`包名不符：${pkg.name}`)
  if (pkg.license !== 'AGPL-3.0-only') fail(`许可证应为 AGPL-3.0-only：${pkg.license}`)
  if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') fail('dsh.bundle.patch 指向错误')
  /* 插件管理器必需清单字段：缺了插件页无法分组展示，validate-all 也会红。 */
  if (!pkg.meta?.title) fail('package.json 缺少 meta.title')
  if (!pkg.meta?.description) fail('package.json 缺少 meta.description')
  if (!pkg.dsh?.category) fail('package.json 缺少 dsh.category')
  if (!pkg.dsh?.platform) fail('package.json 缺少 dsh.platform')
  /* ABI 契约：分发件必须依赖 foundation（docs/FOUNDATION.md 第三方准入）。 */
  if (!pkg.dependencies?.['@capyclaw/foundation']) fail('dependencies 缺少 @capyclaw/foundation')
  for (const required of ['package.json', 'README.md', 'cordis.patch.yml', 'icon.png', 'LICENSE', 'lib/index.js']) {
    if (!fs.existsSync(path.join(SRC, required))) fail(`源码缺少 ${required}`)
  }
  for (const rel of pkg.files ?? []) {
    if (!fileExists(rel)) fail(`package.json files 中的路径不存在：${rel}`)
  }
  if (fs.existsSync(path.join(SRC, 'node_modules'))) fail('src 中不应包含 node_modules')
  if (fs.existsSync(path.join(SRC, '.git'))) fail('src 中不应包含 .git')

  const patch = parseYaml(fs.readFileSync(path.join(SRC, 'cordis.patch.yml'), 'utf8'))
  const rows = Array.isArray(patch) ? patch.flatMap((entry) => entry?.insert ?? []) : []
  if (!rows.some((row) => row.id === 'guizang-design' && row.name === 'dsh-guizang-design')) {
    fail('cordis.patch.yml 缺少 id: guizang-design 的 insert 行')
  }
}

/** 成品 = 源码拷贝 + vendor 出来的 node_modules + 被写回的 bundledDependencies。
 *  因此比对时排除 node_modules，并把 package.json 的差异限定在这两个字段上。 */
function drift() {
  const problems = []
  const skipVendored = (rel) => rel === 'node_modules' || rel.startsWith('node_modules/')
  const sourceFiles = walk(SRC).filter((rel) => !skipVendored(rel))
  const outFiles = (fs.existsSync(OUT) ? walk(OUT) : []).filter((rel) => !skipVendored(rel))
  const outSet = new Set(outFiles)
  const sourceSet = new Set(sourceFiles)
  for (const rel of sourceFiles) {
    if (!outSet.has(rel)) { problems.push(`缺少文件  ${rel}`); continue }
    if (rel === 'package.json') { problems.push(...packageJsonDrift()); continue }
    if (sha256(path.join(SRC, rel)) !== sha256(path.join(OUT, rel))) problems.push(`内容不同  ${rel}`)
  }
  for (const rel of outFiles) if (!sourceSet.has(rel)) problems.push(`多余文件  ${rel}`)
  const vendored = fs.existsSync(path.join(OUT, 'node_modules'))
  if (!vendored) problems.push('缺少 node_modules（分发件必须自包含）')
  return { problems, count: sourceFiles.length }
}

function packageJsonDrift() {
  const out = JSON.parse(fs.readFileSync(path.join(OUT, 'package.json'), 'utf8'))
  const problems = []
  const bundled = out.bundledDependencies ?? out.bundleDependencies
  if (!Array.isArray(bundled) || !bundled.length) problems.push('package.json 缺少 bundledDependencies（自包含声明）')
  const { bundledDependencies, bundleDependencies, ...rest } = out
  if (JSON.stringify(rest, null, 2) !== JSON.stringify(pkg, null, 2)) problems.push('内容不同  package.json')
  return problems
}

function checkZip() {
  if (!fs.existsSync(ZIP)) fail(`缺少分发 zip：${path.relative(REPO_ROOT, ZIP)}`)
  const raw = readZipEntryBuffer(ZIP, 'package.json', path.basename(ZIP))
  if (!raw) fail('zip 中读不到 package.json')
  const zipped = JSON.parse(raw.toString('utf8'))
  if (zipped.name !== pkg.name || zipped.version !== VERSION) {
    fail(`zip 内版本不符：${zipped.name}@${zipped.version}，期望 ${pkg.name}@${VERSION}`)
  }
  const bundled = zipped.bundledDependencies ?? zipped.bundleDependencies
  if (!Array.isArray(bundled) || !bundled.length) fail('zip 内 package.json 缺少 bundledDependencies')
  /* 自包含的直接证据：zip 里真的有成员实体，而不是只写了个声明。 */
  const missing = bundled.filter((name) => !readZipEntryBuffer(ZIP, `node_modules/${name}/package.json`, path.basename(ZIP)))
  if (missing.length) fail(`zip 内缺少依赖实体：${missing.slice(0, 3).join(', ')}（共 ${missing.length} 个）`)
}

function main() {
  validateSource()

  if (CHECK_ONLY) {
    const { problems, count } = drift()
    if (problems.length) {
      console.error(`[guizang] 成品与源码不同步（${problems.length} 处）：`)
      for (const line of problems) console.error(`  - ${line}`)
      console.error('运行 npm run build 重新生成。')
      process.exit(1)
    }
    checkZip()
    console.log(`[guizang] 成品与源码一致（${count} 个文件），zip 版本 ${VERSION}`)
    return
  }

  fs.rmSync(OUT, { recursive: true, force: true })
  copyTree(SRC, OUT)
  /* 自包含：把依赖闭包实体化进 OUT/node_modules 并回写 bundledDependencies。
   * 必须在打 zip 之前——否则分发件装完还要回 registry 拉依赖。 */
  const selfContained = makeSelfContained({ stagingDir: OUT, root: REPO_ROOT })
  if (selfContained.missing.length) {
    fail(`依赖无法解析到实体（先在工作区安装）：${selfContained.missing.join(', ')}`)
  }
  if (!fs.existsSync(path.dirname(ZIP))) fs.mkdirSync(path.dirname(ZIP), { recursive: true })
  fs.rmSync(ZIP, { force: true })
  const entries = writeZipFromDir(OUT, ZIP)
  const bytes = fs.statSync(ZIP).size
  console.log(`[guizang] ${pkg.name}@${VERSION}`)
  console.log(`  成品  ${path.relative(REPO_ROOT, OUT)}（${walk(OUT).length} 个文件，vendor ${selfContained.bundled.length} 个依赖）`)
  console.log(`  zip   ${path.relative(REPO_ROOT, ZIP)}（${entries.length} 条目 / ${(bytes / 1024 / 1024).toFixed(1)} MiB）`)
}

try {
  main()
} catch (error) {
  if (!error.isBuildFailure) throw error
  console.error(`[guizang] 构建失败：${error.message}`)
  process.exit(1)
}
