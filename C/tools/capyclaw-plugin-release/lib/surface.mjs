/**
 * 分发面（distribution surface）：把可发布插件分到 A / B / C 三类。
 *
 * 为什么需要分类：三类分发物的**消费方式**根本不同——
 *   - A（套件）必须走打包流水线（成员与依赖要拼进包内），装错顺序就断；
 *   - B（独立插件）解压即装；
 *   - C（组件）根本不是给人装的，它只作为 A 类拼装的输入。
 * 平铺在一个目录里，用户看不出该装哪个、哪些只是半成品零件。
 *
 * 判据（唯一，全部来自仓库实际数据）：
 *   1. 自己带 suite 清单、且清单里有非自条目成员 → **A**（它组合了别人）；
 *   2. 被任一 suite 清单列为成员 → **C**（它是别人的零件）；
 *   3. 其余 → **B**。
 * A 优先于 C：一个包即使被别的套件引用，只要自己也是套件，仍按套件分发。
 *
 * 成员清单来源（取并集，避免漏判）：
 *   1. C 段拼装产物 `dist/suites/<bridge>/package/dsh-suite.json`——最完整，
 *      含 build 期注入的 requiredPublicPackages（service-host / tool-host / …）；
 *   2. 源码树里每个 suite 插件自己的 `dsh-suite.json`——assemble 还没跑时兜底。
 */
import fs from 'node:fs'
import path from 'node:path'

import { readZipEntryBuffer } from '@capyclaw/plugin-kit/packaging/zip'

import { CLASS_DEFS, CLASS_IDS, LEGACY_ROOT, LEGACY_V1_DIR, classDir, suitesRoot } from './classes.mjs'
import { DEFAULT_OUT, REPO_ROOT, discoverPlugins } from './index.mjs'

/** suite 清单里「自条目」的 path 写法：公共插件把自己的 dsh-suite.json 当元数据。 */
const SELF_PATHS = new Set(['.', './'])

const ZIP_NAME = /^(.+)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.zip$/i

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 一个 suite 清单里被内嵌的成员包名（排除 suite 自己与 `path: "."` 自条目）。
 * @param {object} manifest - dsh-suite.json 的内容
 * @param {{suiteName?: string}} [options] - suite 包名（缺省取 manifest.name）
 * @returns {string[]}
 */
export function suiteMembers(manifest, { suiteName } = {}) {
  const packages = manifest?.packages
  if (!packages || typeof packages !== 'object') return []
  const self = suiteName || manifest?.name
  const out = []
  for (const [name, entry] of Object.entries(packages)) {
    const rel = typeof entry === 'string' ? entry : entry?.path
    if (rel !== undefined && SELF_PATHS.has(String(rel))) continue
    if (name === self) continue
    out.push(name)
  }
  return out
}

/**
 * 汇总「成员包 → 内嵌它的 suite 名」。
 * @param {Array<{suite: string, manifest: object}>} items
 * @returns {Map<string, Set<string>>}
 */
export function embeddedFromManifests(items) {
  const out = new Map()
  for (const { suite, manifest } of items) {
    for (const member of suiteMembers(manifest, { suiteName: suite })) {
      if (!out.has(member)) out.set(member, new Set())
      out.get(member).add(suite)
    }
  }
  return out
}

/**
 * 收集本仓所有 suite 的成员清单：C 段产物优先，源码清单兜底，两者取并集。
 * @param {{root?: string, out?: string, plugins?: string[]}} [options]
 * @returns {Array<{suite: string, manifest: object, source: string}>}
 */
export function collectSuiteManifests({ root = REPO_ROOT, out = DEFAULT_OUT, plugins } = {}) {
  const items = []
  const suitesDir = suitesRoot(out)
  let built = []
  try { built = fs.readdirSync(suitesDir, { withFileTypes: true }) } catch { /* 没跑过 assemble */ }
  for (const entry of built) {
    if (!entry.isDirectory()) continue
    const manifest = readJson(path.join(suitesDir, entry.name, 'package', 'dsh-suite.json'))
    if (!manifest) continue
    /* 拼装产物的 package.json 用带 scope 的包名（@capyclaw/x-suite）；清单里可能是
     * 短名，统一取 package.json，避免同一个 suite 在输出里出现两种写法。 */
    const pkg = readJson(path.join(suitesDir, entry.name, 'package', 'package.json'))
    items.push({ suite: pkg?.name || manifest.name || entry.name, manifest, source: 'dist/suites' })
  }

  const dirs = plugins ?? discoverPlugins({ root })
  for (const dir of dirs) {
    const pkg = readJson(path.join(dir, 'package.json'))
    if (!pkg?.dsh?.suite) continue
    const manifest = readJson(path.join(dir, pkg.dsh.suite))
    if (!manifest) continue
    items.push({ suite: pkg.name, manifest, source: 'source' })
  }
  return items
}

/**
 * 计算分发面：每个可发布包分到 A / B / C。
 * @param {{root?: string, out?: string, plugins?: string[]}} [options]
 * @returns {{plugins: Array<{name:string,version:string,dir:string,cls:string,classDef:object,members:string[],embeddedIn:string[]}>,
 *            byClass: Record<string, object[]>, embedded: Map<string,string[]>}}
 */
export function distributionSurface({ root = REPO_ROOT, out = DEFAULT_OUT, plugins } = {}) {
  const dirs = plugins ?? discoverPlugins({ root })
  const manifests = collectSuiteManifests({ root, out, plugins: dirs })
  const embedded = embeddedFromManifests(manifests)
  const members = new Map()
  for (const { suite, manifest } of manifests) {
    if (!members.has(suite)) members.set(suite, new Set())
    const set = members.get(suite)
    for (const member of suiteMembers(manifest, { suiteName: suite })) set.add(member)
  }

  const entries = dirs.map((dir) => {
    const pkg = readJson(path.join(dir, 'package.json')) || {}
    const own = members.has(pkg.name) ? [...members.get(pkg.name)].sort() : []
    const embeddedIn = embedded.has(pkg.name) ? [...embedded.get(pkg.name)].sort() : []
    /* A 优先：自己组合别人，就按套件分发；否则被组合的是组件，剩下的才是独立插件。 */
    const cls = own.length ? 'A' : embeddedIn.length ? 'C' : 'B'
    return {
      name: pkg.name,
      version: pkg.version,
      dir,
      cls,
      classDef: CLASS_DEFS[cls],
      members: own,
      embeddedIn,
    }
  })

  const byClass = Object.fromEntries(CLASS_IDS.map((id) => [id, []]))
  for (const entry of entries) byClass[entry.cls].push(entry)
  return {
    plugins: entries,
    byClass,
    embedded: new Map([...embedded].map(([name, suites]) => [name, [...suites].sort()])),
  }
}

/**
 * 按包名查类别；不在可发布集合里返回 null。
 * @param {string} name
 * @param {{root?: string, out?: string}} [options]
 */
export function classForName(name, options = {}) {
  const entry = distributionSurface(options).plugins.find((item) => item.name === name)
  return entry ? entry.cls : null
}

/**
 * 读一个插件 zip 对应的包名：优先读包内 package.json，读不到再按文件名回退。
 * @param {string} zipFile
 * @returns {string|null}
 */
export function zipPackageName(zipFile) {
  try {
    const raw = readZipEntryBuffer(zipFile, 'package.json', path.basename(zipFile))
    if (raw) {
      const pkg = JSON.parse(raw.toString('utf8'))
      if (pkg?.name) return pkg.name
    }
  } catch { /* 坏包走文件名回退 */ }
  const match = ZIP_NAME.exec(path.basename(zipFile))
  if (!match) return null
  const base = match[1]
  return base.startsWith('capyclaw-') ? `@capyclaw/${base.slice('capyclaw-'.length)}` : base
}

/**
 * 把旧布局的 zip 按类别迁到 `<源根>/<类>/dist/`：
 *   v1: `<源根>/dist/plugins/*.zip`（最早）
 *   v2: `<源根>/dist/<类>/*.zip`（上一版）
 * 旧拼装产物 `<源根>/dist/suites` 迁到 `<源根>/A/artifacts/suites`。
 * 只搬不删；无法归类的包留在原地并返回，交给调用方提示。
 * @param {{out?: string, surface?: object, apply?: boolean}} [options]
 * @returns {{moved: Array<{file:string,name:string,cls:string,from:string}>, unknown: string[], suitesMoved: boolean}}
 */
export function migrateLegacyZips({ out = DEFAULT_OUT, surface, apply = false } = {}) {
  const clsByName = new Map((surface?.plugins ?? []).map((entry) => [entry.name, entry.cls]))
  const moved = []
  const unknown = []

  const sources = [path.join(out, LEGACY_ROOT, LEGACY_V1_DIR)]
  for (const cls of CLASS_IDS) sources.push(path.join(out, LEGACY_ROOT, cls))

  for (const dir of sources) {
    let files = []
    try {
      files = fs.readdirSync(dir).filter((file) => file.toLowerCase().endsWith('.zip')).sort()
    } catch { continue }
    for (const file of files) {
      const name = zipPackageName(path.join(dir, file))
      const cls = name ? clsByName.get(name) : null
      if (!cls) { unknown.push(name || file); continue }
      moved.push({ file, name, cls, from: dir })
    }
  }

  /* 分类规则变化后，已落在 <类>/dist 里的包也可能放错：按包名重新归位。 */
  for (const cls of CLASS_IDS) {
    const dir = classDir(out, cls)
    let files = []
    try {
      files = fs.readdirSync(dir).filter((file) => file.toLowerCase().endsWith('.zip')).sort()
    } catch { continue }
    for (const file of files) {
      const name = zipPackageName(path.join(dir, file))
      const target = name ? clsByName.get(name) : null
      if (!target || target === cls) continue
      moved.push({ file, name, cls: target, from: dir })
    }
  }

  const legacySuites = path.join(out, LEGACY_ROOT, 'suites')
  const suitesMoved = fs.existsSync(legacySuites)

  if (apply) {
    for (const item of moved) {
      const dest = classDir(out, item.cls)
      fs.mkdirSync(dest, { recursive: true })
      fs.renameSync(path.join(item.from, item.file), path.join(dest, item.file))
    }
    if (suitesMoved) {
      const dest = suitesRoot(out)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.rmSync(dest, { recursive: true, force: true })
      fs.renameSync(legacySuites, dest)
    }
    /* 清理搬空的旧分类目录（v1 的 plugins、v2 的 dist/A|B|C） */
    for (const dir of sources) {
      try {
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
      } catch { /* 还有无法归类的文件时保留 */ }
    }
  }
  return { moved, unknown, suitesMoved }
}

/** 列出某个源根下所有类别的产物目录（可能不存在）。 */
export function classDirs(out = DEFAULT_OUT) {
  return CLASS_IDS.map((cls) => classDir(out, cls))
}
