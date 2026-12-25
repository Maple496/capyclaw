/**
 * 清单加载（host.mjs 与 server.mjs 共用）。
 *
 * - 未显式传 manifest 时，先按 **套件布局** 自动发现（从 broker 包目录向上找最近的
 *   同时含 dsh-suite.json 与 services.json 的目录），找不到才退回本包 services.json；
 * - manifest 里的 `${SUITE_DIR}` 展开为上面发现的套件根——套件 patch 用它把
 *   “服务中间件该拉什么”这件事写死成可移植字符串；
 * - manifest 路径为相对路径时，相对 **broker 包目录**解析；
 * - 清单里的 `${PACKAGE_DIR}` 展开为 **清单文件所在目录**——套件捆绑布局
 *   （zip 产物 / 源内 plugin 目录）下即套件根（services.json 与 node_modules/*
 *   同层），同一份清单在 dev 树与安装态都能解析出正确绝对路径；
 * - dsh 原生安装（pnpm hoisted / npm 提升）会把套件依赖提升到 profile 根
 *   node_modules，套件目录内没有 node_modules/<pkg>：展开后的脚本路径不存在
 *   时，沿清单目录向上逐级定位提升后的真实位置（resolveHoistedScriptPath），
 *   捆绑布局（路径本就存在）行为不变。
 */
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateServiceManifest } from './spec.mjs'

export const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 从 startDir 向上找“套件根”：同时存在 dsh-suite.json 与 services.json 的最近目录。
 *
 * 捆绑/源内布局：`<suite>/node_modules/@capyclaw/service-broker` → `<suite>`。
 * pnpm 提升布局下 broker 可能被提到 profile 根，向上找不到套件根 → 返回 null，
 * 调用方退回本包 services.json（standby），行为与原实现一致。
 */
export function findSuiteRoot(startDir = path.dirname(PKG_DIR)) {
  let dir = path.resolve(startDir)
  for (;;) {
    if (dir !== path.resolve(PKG_DIR) && isSuiteRoot(dir)) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** 读 JSON 并剥 UTF-8 BOM：带 BOM 的清单会让 JSON.parse 抛「Unexpected token」，
 *  表现为 boot 永久失败且极难归因（文件看着完全正常）。统一在此剥掉。 */
function parseJsonFile(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

/** 套件根判据：含 dsh-suite.json + services.json，且不是 broker 自带的 dsh-suite.json。 */
function isSuiteRoot(dir) {
  const suiteFile = path.join(dir, 'dsh-suite.json')
  if (!existsSync(suiteFile) || !existsSync(path.join(dir, 'services.json'))) return false
  try {
    const manifest = parseJsonFile(suiteFile)
    return Boolean(manifest) && typeof manifest === 'object' && manifest.name !== 'dsh-service-broker-suite'
  } catch {
    return false
  }
}

export function resolveManifestPath(manifestPath) {
  if (!manifestPath || manifestPath === 'auto') {
    const suite = findSuiteRoot()
    return suite ? path.join(suite, 'services.json') : path.join(PKG_DIR, 'services.json')
  }
  const expanded = String(manifestPath).replaceAll('${SUITE_DIR}', () => {
    const suite = findSuiteRoot() || process.env.DSH_SUITE_DIR || null
    if (!suite) {
      throw new Error(`manifest 含 \${SUITE_DIR}，但从 ${PKG_DIR} 向上找不到套件根（dsh-suite.json + services.json）；可用 DSH_SUITE_DIR 显式指定`)
    }
    return suite
  })
  /* 统一走 resolve：既拼接相对路径，也把 ${SUITE_DIR}/x 产生的前斜杠归一化。 */
  return path.resolve(path.isAbsolute(expanded) ? expanded : path.join(PKG_DIR, expanded))
}

/**
 * 发现同一个 node_modules 作用域里**所有已安装的套件**。
 *
 * 为什么必须这样：cordis 的 loader 用 `tree.store[id] ??= new Entry()` 建节点，
 * 同 id 的 insert 会被折叠成**一个**实例。三个套件都 insert `service-broker`，
 * 于是同时装多个时只有一个 broker 存活，而它只吃其中一个套件的 services.json —
 * 其余套件的 relay 永远没人拉起，表现为"装了两个，只有一个能用"。
 *
 * 解决：broker 不看"自己属于哪个套件"，而是把当前 profile 下所有
 * `node_modules/@capyclaw/*-suite/services.json` 合并成一份清单。
 */
export function discoverSuites(startDir = process.env.DSH_SUITE_DISCOVERY_ROOT || PKG_DIR) {
  /* 1) pnpm link 安装态：套件真实路径在 drop 目录，**向上走不回 profile**。
   *    改用「谁的 node_modules 里装着本 broker」来定位当前 profile，
   *    这样多 profile 共存也不会串台。 */
  if (!process.env.DSH_SUITE_DISCOVERY_ROOT) {
    const owning = findOwningProfile()
    if (owning) {
      /* 注意：suitesUnder 收的是 **node_modules** 目录，不是 @capyclaw 子目录
       * （传错会拼成 @capyclaw/@capyclaw，永远扫到 0 个套件）。 */
      const suites = suitesUnder(owning.nodeModules)
      if (suites.length) return { root: owning.root, suites, matched: true }
    }
  }
  /* 2) 捆绑布局（zip 内）：沿路径向上找带 @capyclaw/*-suite 的 node_modules。 */
  let dir = path.resolve(startDir)
  for (;;) {
    const suites = suitesUnder(path.join(dir, 'node_modules'))
    if (suites.length) return { root: dir, suites, matched: true }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { root: null, suites: [], matched: false }
}

/**
 * 找出「本 broker 所属的 profile」。
 *
 * broker 可能来自两处，两处都要认：
 *   1. 套件内嵌：`<profile>/node_modules/@capyclaw/<suite>/node_modules/@capyclaw/service-broker`
 *      （旧布局，套件自己带 broker）；
 *   2. profile 作用域直挂：`<profile>/node_modules/@capyclaw/service-broker`
 *      （框架布局——@capyclaw/framework 的 baseRows 声明六行基建并内嵌 broker，
 *      此时套件里那份是各自的副本，realpath 与 self 不同）。
 *
 * 只认 1 会在框架托管时把整份清单扫成 0 个套件，表现为「服务一个都不拉，
 * 但旧进程还在跑」，极难排查。
 */
function findOwningProfile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const profilesDir = path.join(home, 'profiles')
  let profiles = []
  try { profiles = readdirSync(profilesDir) } catch { return null }
  let self
  try { self = realpathSync(PKG_DIR) } catch { return null }
  for (const name of profiles) {
    const nodeModules = path.join(profilesDir, name, 'node_modules')
    const scope = path.join(nodeModules, '@capyclaw')
    let entries = []
    try { entries = readdirSync(scope) } catch { continue }

    /* 2) 作用域直挂（core 托管）：先认这个，最省事也最常见。 */
    try {
      if (realpathSync(path.join(scope, 'service-broker')) === self) {
        return { root: path.join(profilesDir, name), nodeModules }
      }
    } catch { /* 没直挂，继续看套件内嵌 */ }

    /* 1) 内嵌（套件自带 broker，或 core 这类聚合包自带 broker） */
    for (const owner of entries) {
      const embedded = path.join(scope, owner, 'node_modules', '@capyclaw', 'service-broker')
      try {
        if (realpathSync(embedded) === self) return { root: path.join(profilesDir, name), nodeModules }
      } catch { /* 这个包没有独立 broker（提升安装） */ }
    }
  }
  return null
}

function suitesUnder(nodeModules) {
  const scope = path.join(nodeModules, '@capyclaw')
  let names = []
  try { names = readdirSync(scope) } catch { return [] }
  const out = []
  const seen = new Set()
  for (const name of names) {
    if (!name.endsWith('-suite')) continue
    const manifestFile = path.join(scope, name, 'services.json')
    if (!existsSync(manifestFile)) continue
    /* pnpm link 会同时出现在链接名与真实目录下，按真实路径去重，避免重复服务。 */
    let real
    try { real = realpathSync(manifestFile) } catch { real = manifestFile }
    if (seen.has(real)) continue
    seen.add(real)
    out.push({ name, file: manifestFile })
  }
  return out
}

/** 合并多份清单：同 id 且等价 → 去重；同 id 但定义不同 → 报冲突（不静默覆盖）。 */
function mergeManifests(entries) {
  const merged = []
  const seen = new Map()
  for (const { file } of entries) {
    for (const service of loadFile(file)) {
      const previous = seen.get(service.id)
      if (!previous) {
        seen.set(service.id, { service, file })
        merged.push(service)
        continue
      }
      if (JSON.stringify(previous.service) === JSON.stringify(service)) continue
      throw new Error(
        `服务 id 冲突: ${service.id}\n- ${previous.file}\n- ${file}\n` +
        '同一 profile 里两个套件声明了同一个服务 id 且定义不同，拒绝启动（否则会互相覆盖）。',
      )
    }
  }
  return merged
}

export function loadManifest(manifestPath) {
  if (!manifestPath || manifestPath === 'auto') {
    const discovered = discoverSuites()
    if (discovered.suites.length) return mergeManifests(discovered.suites)
    /* 单套件捆绑布局（zip 内）：node_modules 里没有 *-suite，退回套件根发现。 */
    return loadFile(resolveManifestPath(undefined))
  }
  return loadFile(resolveManifestPath(manifestPath))
}

function loadFile(file) {
  if (!existsSync(file)) return []
  const raw = parseJsonFile(file)
  const services = Array.isArray(raw) ? raw : raw.services
  if (!Array.isArray(services)) throw new Error(`manifest 格式非法（缺 services 数组）: ${file}`)
  const specErrors = validateServiceManifest(services, file)
  if (specErrors.length) throw new Error(`manifest 服务 spec 非法:\n- ${specErrors.join('\n- ')}`)
  const base = path.dirname(file)
  return services.map((service) => expandPackageDir(service, base))
}

/**
 * 提升布局回退：`${PACKAGE_DIR}/node_modules/<pkg>/…` 展开后不存在时，沿 base
 * 向上逐级找 node_modules/<pkg>/…（npm/pnpm 提升后的落点）。找不到时原样返回，
 * 由引擎按既有行为报错，不在此处吞掉。
 */
function resolveHoistedScriptPath(expanded, base) {
  if (existsSync(expanded)) return expanded
  const norm = String(expanded).replace(/\\/g, '/')
  const marker = '/node_modules/'
  /* 取最内层 node_modules 段：展开路径可能同时含 profile 根与套件内嵌两级 */
  const idx = norm.lastIndexOf(marker)
  if (idx < 0) return expanded
  const rest = norm.slice(idx + marker.length).split('/')
  let dir = path.resolve(base)
  for (;;) {
    const candidate = path.join(dir, 'node_modules', ...rest)
    if (existsSync(candidate)) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) return expanded
    dir = parent
  }
}

function expandPackageDir(service, base) {
  const out = { ...service, env: { ...service.env } }
  if (Array.isArray(out.cmd)) {
    out.cmd = out.cmd.map((a) => {
      const str = String(a)
      if (!str.includes('${PACKAGE_DIR}')) return str
      return resolveHoistedScriptPath(str.replaceAll('${PACKAGE_DIR}', base), base)
    })
  }
  for (const key of ['url', 'cwd', 'logFile']) {
    if (typeof out[key] === 'string') out[key] = String(out[key]).replaceAll('${PACKAGE_DIR}', base)
  }
  /* env 值同样展开 ${PACKAGE_DIR}：旧实现只展开 url/cwd/logFile，env 里引用
   * ${PACKAGE_DIR} 的变量（如自定义数据目录/脚本路径）原样传给子进程 → 路径错。 */
  for (const [key, value] of Object.entries(out.env)) {
    if (typeof value === 'string' && value.includes('${PACKAGE_DIR}')) {
      out.env[key] = value.replaceAll('${PACKAGE_DIR}', base)
    }
  }
  return out
}
