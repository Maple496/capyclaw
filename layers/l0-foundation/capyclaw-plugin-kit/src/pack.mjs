/** 插件打包：按 package.json files 收集文件、自检（含 manifest 语义校验）、写 ZIP。 */
import fs from 'node:fs'
import path from 'node:path'
import { writeZipFromDir, listZipEntries } from './zip.mjs'

/**
 * suite/domain manifest 的语义校验器由外部注入。
 *
 * 为什么不在本模块静态 import：`@capyclaw/plugin-kit` 是**可独立发布**的插件 SDK，
 * 而语义校验规则住在 `@capyclaw/suite-kit`（编排层）。硬 import 会让本包在 npm 上
 * 必须连带发布 suite-kit，并把它内部的相对路径问题一起暴露给消费者。
 *
 * 用法（打包工具侧）：
 *   import { setManifestValidators } from '@capyclaw/plugin-kit/packaging/pack'
 *   setManifestValidators({ validateSuiteManifest, validateDomainManifest })
 * 未注入时只做结构校验，并在 warnings 里明确说明语义校验被跳过。
 */
let injectedValidators = null

export function setManifestValidators(validators) {
  injectedValidators = validators && typeof validators === 'object' ? validators : null
}

export function getManifestValidators() {
  return injectedValidators
}

const ALWAYS_INCLUDE = ['package.json', 'README.md', 'LICENSE', 'LICENSE.md', 'THIRD_PARTY_NOTICES.md']
const DEFAULT_EXCLUDES = [
  'node_modules', '.git', '.DS_Store', 'dist', 'build', 'coverage', '.temp-pack',
  /* 运行时状态绝不可进发布包：`.host` 里是 discovery.json / .relay-instance.lock，
   * 打进去等于把"上一台机器上跑过的实例"带走——新机器首次启动会以为端口被占、
   * 单实例锁被持有，服务起不来。日志同理。 */
  '.host', '*.log',
]

function normalize(value) {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function globToRegExp(glob) {
  let out = '^'
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]
    if (char === '*') {
      if (glob[i + 1] === '*') {
        out += '.*'
        i++
        if (glob[i + 1] === '/') i++
      } else {
        out += '[^/]*'
      }
    } else if (char === '?') out += '[^/]'
    else out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(out + '$')
}

function matches(rel, pattern) {
  const p = normalize(pattern)
  if (!p.includes('*') && !p.includes('?')) return rel === p || rel.startsWith(p + '/')
  return globToRegExp(p).test(rel)
}

function exists(dir, rel) {
  return fs.existsSync(path.join(dir, rel))
}

function walk(dir, base = dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, base))
    else if (entry.isFile()) out.push(path.relative(base, full).replace(/\\/g, '/'))
  }
  return out.sort()
}

function expandEntry(srcDir, entry) {
  const rel = normalize(entry)
  if (rel.includes('*') || rel.includes('?')) {
    return walk(srcDir).filter((file) => matches(file, rel))
  }
  if (!exists(srcDir, rel)) return []
  const full = path.join(srcDir, rel)
  if (fs.statSync(full).isDirectory()) return walk(full).map((file) => `${rel}/${file}`)
  return [rel]
}

export function collectPluginFiles(srcDir, pkg, { keepNodeModules = false } = {}) {
  const includes = []
  const excludes = [
    ...DEFAULT_EXCLUDES.filter((item) => !(keepNodeModules && item === 'node_modules')),
    ...(pkg.files || []).filter((item) => String(item).startsWith('!')).map((item) => normalize(String(item).slice(1))),
  ]
  const declared = (pkg.files || []).filter((item) => !String(item).startsWith('!')).map(String)

  for (const item of ALWAYS_INCLUDE) if (exists(srcDir, item) && !includes.includes(item)) includes.push(item)
  if (!declared.length || keepNodeModules) {
    /* keepNodeModules：整目录收集（拼装产物 node_modules 里的成员必须随包走）。 */
    for (const item of fs.readdirSync(srcDir)) {
      const rel = normalize(item)
      if (excludes.some((ex) => matches(rel, ex))) continue
      for (const file of expandEntry(srcDir, rel)) if (!includes.includes(file)) includes.push(file)
    }
  } else {
    for (const item of declared) {
      const expanded = expandEntry(srcDir, item)
      if (!expanded.length) throw new Error(`package.json files 条目不存在: ${item}`)
      for (const file of expanded) if (!includes.includes(file)) includes.push(file)
    }
  }

  const files = includes
    .filter((rel) => !excludes.some((ex) => matches(rel, ex)))
    .sort()
  if (!files.includes('package.json')) throw new Error('打包结果缺少 package.json')
  return files
}

function copyFile(srcDir, destDir, rel) {
  const src = path.join(srcDir, rel)
  const dest = path.join(destDir, rel)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(src, dest)
}

export function validateStaged(stagedDir, pkg) {
  const errors = []
  if (!fs.existsSync(path.join(stagedDir, 'package.json'))) errors.push('缺少 package.json')
  if (pkg.main && !fs.existsSync(path.join(stagedDir, pkg.main))) errors.push(`缺少入口文件: ${pkg.main}`)
  const patch = pkg.dsh?.bundle?.patch
  /* 成员包（dsh.member: true）随套件分发，本就不该带补丁；带了会和套件重复声明同一行，
   * 那个行归属冲突会直接卡死卸载（bundle-in-use）。 */
  if (pkg.dsh?.member === true) {
    if (patch) errors.push('成员包（dsh.member: true）不应声明 dsh.bundle.patch')
  } else if (pkg.dsh && !patch) {
    errors.push('缺少 dsh.bundle.patch 配置')
  } else if (patch && !fs.existsSync(path.join(stagedDir, patch))) {
    errors.push(`缺少 cordis patch: ${patch}`)
  }
  if (pkg.dsh?.suite && !fs.existsSync(path.join(stagedDir, pkg.dsh.suite))) {
    errors.push(`缺少 suite manifest: ${pkg.dsh.suite}`)
  }
  if (errors.length) throw new Error(`打包自检失败:\n- ${errors.join('\n- ')}`)
  return true
}

/** manifest 语义校验：若已注入 @capyclaw/suite-kit 的校验器则用同一套规则（与安装侧一致），
 *  否则只做结构校验并在 warnings 里说明。返回 { errors, warnings }；不传 baseDir——
 *  ZIP 内引用的兄弟包路径在包外，存在性检查留给安装侧。 */
export function validateManifests(stagedDir, pkg) {
  const errors = []
  const warnings = []
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(stagedDir, rel), 'utf8'))
  const suiteRel = pkg.dsh?.suite
  if (suiteRel) {
    if (!injectedValidators?.validateSuiteManifest) {
      warnings.push(`未注入 suite 语义校验器，已跳过 ${suiteRel} 的语义检查（仅校验存在性）`)
    } else {
      try {
        const result = injectedValidators.validateSuiteManifest(readJson(suiteRel))
        errors.push(...result.errors)
        warnings.push(...result.warnings)
      } catch (error) {
        errors.push(`suite manifest 解析失败 (${suiteRel}): ${error.message}`)
      }
    }
  }
  const domainRel = pkg.dsh?.domain || (fs.existsSync(path.join(stagedDir, 'dsh-domain.json')) ? 'dsh-domain.json' : null)
  if (domainRel) {
    if (!injectedValidators?.validateDomainManifest) {
      warnings.push(`未注入 domain 语义校验器，已跳过 ${domainRel} 的语义检查（仅校验存在性）`)
    } else {
      try {
        const result = injectedValidators.validateDomainManifest(readJson(domainRel))
        errors.push(...result.errors)
        warnings.push(...result.warnings)
      } catch (error) {
        errors.push(`domain manifest 解析失败 (${domainRel}): ${error.message}`)
      }
    }
  }
  return { errors, warnings }
}

/**
 * 把插件复制到 staging 目录。
 *
 * keepNodeModules：拼装产物（dist/suites/<bridge>/package）的成员就装在包内
 * node_modules 里，打包时必须整目录带走，否则 zip 解压后成员全丢。
 *
 * @param {{srcDir:string,destDir:string,keepNodeModules?:boolean}} options
 */
export function stagePlugin({ srcDir, destDir, keepNodeModules = false }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'))
  const files = collectPluginFiles(srcDir, pkg, { keepNodeModules })
  fs.rmSync(destDir, { recursive: true, force: true })
  for (const file of files) copyFile(srcDir, destDir, file)
  validateStaged(destDir, pkg)
  const { errors, warnings } = validateManifests(destDir, pkg)
  if (errors.length) throw new Error(`打包自检失败（manifest 语义校验）:\n- ${errors.join('\n- ')}`)
  return { pkg, files, warnings }
}

/**
 * 生成插件 ZIP —— 本仓唯一的「插件 → zip」实现。
 *
 * 命名约定与源索引一致：`<包名去 scope>-<version>.zip`（如
 * `@capyclaw/ppt-suite@2.5.0` → `capyclaw-ppt-suite-2.5.0.zip`）。
 * `releasePlugin`（发布闸 + vendor）与 `pack-plugin` CLI 都走这里，不再各写一份。
 *
 * @param {{srcDir:string,outDir:string,name?:string,version?:string,keepNodeModules?:boolean,
 *          beforeZip?:(stagingDir:string)=>void}} options
 */
export function packPlugin({ srcDir, outDir, name, version, keepNodeModules = false, beforeZip }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'))
  const safeName = String(name || pkg.name).replace(/^@/, '').replace(/[\\/]/g, '-')
  const outFile = path.join(outDir, `${safeName}-${version || pkg.version}.zip`)
  const staging = path.join(outDir, `.stage-${safeName}-${process.pid}`)
  fs.mkdirSync(outDir, { recursive: true })
  try {
    const staged = stagePlugin({ srcDir, destDir: staging, keepNodeModules })
    if (beforeZip) beforeZip(staging)
    writeZipFromDir(staging, outFile)
    return { outFile, files: staged.files, entries: listZipEntries(outFile), pkg: staged.pkg, warnings: staged.warnings }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}
