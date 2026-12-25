/**
 * 安装状态：以 profile 为唯一事实（只读，不改 profile）。
 *
 * 事实来源（唯一）= <profileDir>/package.json 的 `dsh.profile.bundles`（启用了哪些 bundle）
 *        + 同文件 dependencies/devDependencies/optionalDependencies + <profileDir>/node_modules/<包>/package.json（装没装）。
 * 商店自己的 state.json（安装记录、排序）**不参与判定**：classifyInstall(app, profileState) / createInstallState.view(app)
 * 都不接收记录；state.json 只是安装/卸载历史与展示顺序（同 profile 下，有没有商店记录结果完全相同）。
 *
 * 状态机（每个 app，六态词汇表保持不变）：
 *   enabled          bundle 在启用列表 且 包存在（不看商店记录、不看时间；**永不返回 pending-restart**）
 *   pending-restart  已删除判定链路，保留为词汇表里的历史名（不产生）。理由：原先仅由「商店安装记录 installedAt
 *                    晚于宿主启动」推出——那是商店记录的事实，不是 profile 的事实；profile 对同一状态只会给出
 *                    enabled/disabled/broken，是否要重启不是 profile 能回答的 → 由操作回执 needsRestart:true 说明。
 *   disabled         包在 node_modules（或 package.json dependencies 里有它）但 bundle 不在启用列表
 *   broken           bundle 在启用列表但包不存在
 *   not-installed    其余
 *   unknown          读不到 profile（不报错；installed=false）
 * installed 仅当 INSTALLED_STATES 命中（enabled / pending-restart / disabled / broken；pending-restart 已不可达）。
 *
 * bundle 名可能是短名（'sculta-suite'），包名是 '@capyclaw/sculta-suite'：匹配规则
 *   bundle === pkg，或 pkg 以 '/' + bundle 结尾，或 bundle === app.install?.suite。
 *
 * 本模块任何导出都不抛错：读不到按 unknown / 空结果处理，原因放在 context.reason。
 * 每次 view / context 都实时读盘（不缓存）：dsh plugin add/remove 一落 profile，下一次读取立刻反映。
 */
import fs from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

export const INSTALL_STATES = ['enabled', 'pending-restart', 'disabled', 'broken', 'not-installed', 'unknown']
/** 会产出的状态：pending-restart 不再由任何事实推导出（保留在 INSTALL_STATES 只为兼容旧消费方）。 */
export const DERIVABLE_INSTALL_STATES = ['enabled', 'disabled', 'broken', 'not-installed', 'unknown']
export const INSTALLED_STATES = new Set(['enabled', 'pending-restart', 'disabled', 'broken'])
/** 商店自身的套件包名：卸载受保护。 */
export const STORE_SELF_PACKAGE = '@capyclaw/app-store-suite'

const unique = (list) => [...new Set((Array.isArray(list) ? list : []).filter((x) => typeof x === 'string' && x))]
export const uniqueNames = unique

/** app 的包名候选（只取目录元数据 install.package / app.package；绝不取商店 record）。 */
export function packageCandidates(app) {
  return unique([app?.install?.package, app?.package])
}

/** 兼容占位：旧版本用它从 process.uptime 反推宿主启动时间做 pending-restart；判定已不再依赖时间，保留导出避免旧导入断裂。 */
export function hostStartedAt(now = Date.now(), uptimeSeconds = process.uptime()) {
  return new Date(now - uptimeSeconds * 1000)
}

/** bundle 名是否指向给定包名候选之一。 */
export function bundleMatches(bundle, candidates, suite = null) {
  if (typeof bundle !== 'string' || !bundle) return false
  if (suite && bundle === suite) return true
  return unique(candidates).some((pkg) => bundle === pkg || pkg.endsWith(`/${bundle}`))
}

/** 读 profile 上下文：package.json（bundles / dependencies）。读不到 → ok:false + reason，不抛错。 */
export async function readProfileContext(profileDir) {
  if (!profileDir || typeof profileDir !== 'string') return { ok: false, reason: 'NO_PROFILE_DIR', profileDir: null, bundles: [], dependencies: {} }
  const file = path.join(profileDir, 'package.json')
  let pkg
  try { pkg = JSON.parse(await fs.readFile(file, 'utf8')) }
  catch (e) { return { ok: false, reason: 'PROFILE_UNREADABLE', profileDir, file, error: e?.message || String(e), bundles: [], dependencies: {} } }
  return makeContext(profileDir, pkg)
}

function makeContext(profileDir, pkg) {
  const raw = pkg?.dsh?.profile?.bundles
  const bundles = Array.isArray(raw) ? raw.filter((x) => typeof x === 'string' && x) : []
  const dependencies = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}), ...(pkg?.optionalDependencies || {}) }
  return { ok: true, reason: null, profileDir, file: path.join(profileDir, 'package.json'), pkg, bundles, dependencies }
}

function installedPkgFile(profileDir, name) {
  return path.join(profileDir, 'node_modules', ...String(name).split('/'), 'package.json')
}

/** 包是否在 profile 里：node_modules/<pkg>/package.json 存在，或 package.json dependencies 里有它。 */
export function packagePresent(profileState, name) {
  if (!profileState?.ok || typeof name !== 'string' || !name) return false
  if (Object.prototype.hasOwnProperty.call(profileState.dependencies || {}, name)) return true
  try { return existsSync(installedPkgFile(profileState.profileDir, name)) } catch { return false }
}

/** 读 node_modules/<pkg>/package.json 的 version；读不到 → null。 */
export function readInstalledVersion(profileDir, name) {
  if (!profileDir || !name) return null
  try { return JSON.parse(readFileSync(installedPkgFile(profileDir, name), 'utf8')).version ?? null }
  catch { return null }
}

/**
 * 纯函数：按 profile 事实给一个 app 定状态（唯一判定入口）。profileState 为 readProfileContext 的结果。
 * record 不参与判定；可选第 4 参（旧 {startedAt}）被忽略，仅为兼容旧调用签名。
 */
export function classifyInstall(app, profileState) {
  if (!profileState?.ok) return 'unknown'
  const candidates = packageCandidates(app)
  const suite = app?.install?.suite || null
  const enabled = profileState.bundles.filter((b) => bundleMatches(b, candidates, suite))
  let present = candidates.some((c) => packagePresent(profileState, c))
  if (!present && enabled.length) {
    /* 短名 bundle（'sculta-suite'）可能装在 node_modules/sculta-suite 而不是 scoped 路径 */
    present = enabled.some((b) => {
      try { return existsSync(installedPkgFile(profileState.profileDir, b)) } catch { return false }
    })
  }
  if (enabled.length) return present ? 'enabled' : 'broken'
  return present ? 'disabled' : 'not-installed'
}

/**
 * 安装状态读取器（store 注入用，唯一判定入口）。view(app) 永不抛错，**每次实时读 profile、不缓存**。
 * 只吃 app 的目录元数据（package / install.package / install.suite）+ profile 现状；不接收也不读商店记录。
 * @param {{ profileDir?: string|null, log?: object }} opts
 */
export function createInstallState({ profileDir = null, log = console } = {}) {
  async function context() {
    try {
      return await readProfileContext(profileDir)
    } catch (e) {
      log?.warn?.('[app-store] 读取 profile 失败', e?.message || e)
      return { ok: false, reason: 'PROFILE_UNREADABLE', profileDir: profileDir || null, error: e?.message || String(e), bundles: [], dependencies: {} }
    }
  }
  async function view(app) {
    const profileState = await context()
    const installState = classifyInstall(app, profileState)
    return { installState, installed: INSTALLED_STATES.has(installState) }
  }
  return { profileDir: profileDir || null, context, view }
}

/** 定位某个启用 bundle 的 package.json 目录：node_modules/<bundle> 或 node_modules/<scope>/<bundle>。 */
function locateBundlePackageDir(profileDir, bundle) {
  const direct = path.join(profileDir, 'node_modules', ...bundle.split('/'))
  if (existsSync(path.join(direct, 'package.json'))) return direct
  if (!bundle.startsWith('@')) {
    const scopes = existsSync(path.join(profileDir, 'node_modules')) ? readdirSync(path.join(profileDir, 'node_modules')) : []
    for (const scope of scopes) {
      if (!scope.startsWith('@')) continue
      const scoped = path.join(profileDir, 'node_modules', scope, bundle)
      if (existsSync(path.join(scoped, 'package.json'))) return scoped
    }
  }
  return null
}
function namesDeps(pkg) {
  const names = new Set()
  for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(pkg?.[key] || {})) names.add(name)
  }
  return [...names]
}

/** dsh.requires 的依赖名：数组取元素；对象取键（capabilities:{host.http:'^1'} → 'host.http'）与字符串值。 */
function namesRequires(pkg) {
  const req = pkg?.dsh?.requires
  const names = new Set()
  if (Array.isArray(req)) {
    for (const x of req) if (typeof x === 'string') names.add(x)
  } else if (req && typeof req === 'object') {
    for (const [k, v] of Object.entries(req)) {
      names.add(k)
      if (typeof v === 'string') names.add(v)
      else if (v && typeof v === 'object') for (const [k2, v2] of Object.entries(v)) { names.add(k2); if (typeof v2 === 'string') names.add(v2) }
    }
  }
  return [...names]
}

/** dsh-suite.json 里引用的包名：base + packages 的键与各成员 requires 里的字符串。 */
function namesSuiteJson(suite) {
  const names = new Set()
  const base = suite?.base
  if (Array.isArray(base)) base.forEach((x) => typeof x === 'string' && names.add(x))
  else if (base && typeof base === 'object') Object.keys(base).forEach((k) => names.add(k))
  const packages = suite?.packages
  if (packages && typeof packages === 'object') {
    for (const [name, entry] of Object.entries(packages)) {
      names.add(name)
      const req = entry?.requires
      if (Array.isArray(req)) req.forEach((x) => typeof x === 'string' && names.add(x))
      else if (req && typeof req === 'object') {
        for (const [k, v] of Object.entries(req)) { names.add(k); if (typeof v === 'string') names.add(v); else if (v && typeof v === 'object') for (const [k2, v2] of Object.entries(v)) { names.add(k2); if (typeof v2 === 'string') names.add(v2) } }
      }
    }
  }
  return [...names]
}

function refersTo(name, target, suite) {
  if (typeof name !== 'string' || !name) return false
  if (typeof target === 'string' && target) return name === target || target.endsWith(`/${name}`) || name.endsWith(`/${target}`) || name === suite
  return false
}

/**
 * 依赖者扫描：profile 启用列表里其它每个 bundle，若其 package.json 的
 * dependencies / peerDependencies / optionalDependencies / dsh.requires 含目标包，
 * 或其包内 dsh-suite.json 的 packages 引用目标包 → 记为依赖者。永不抛错。
 * @returns {Promise<Array<{ bundle: string, package: string|null, via: string[], path: string|null }>>}
 */
export async function scanDependents(profileState, { package: target, suite = null, excludeBundles = [] } = {}) {
  const found = []
  if (!profileState?.ok || typeof target !== 'string' || !target) return found
  const excluded = new Set(excludeBundles)
  for (const bundle of profileState.bundles) {
    if (excluded.has(bundle) || bundleMatches(bundle, [target], suite)) continue
    let dir = null
    try { dir = locateBundlePackageDir(profileState.profileDir, bundle) } catch { dir = null }
    let names = []
    let pkgName = null
    let via = []
    try {
      if (dir) {
        const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'))
        pkgName = pkg.name || null
        const deps = namesDeps(pkg)
        const requires = namesRequires(pkg)
        if (deps.some((n) => refersTo(n, target, suite))) via.push('dependencies')
        if (requires.some((n) => refersTo(n, target, suite))) via.push('dsh.requires')
        names = [...deps, ...requires]
      }
    } catch { /* 读不到 package.json 按无依赖处理 */ }
    let suitePath = null
    try {
      if (dir) {
        const candidate = path.join(dir, 'dsh-suite.json')
        const text = await fs.readFile(candidate, 'utf8')
        suitePath = candidate
        const suiteNames = namesSuiteJson(JSON.parse(text))
        if (suiteNames.some((n) => refersTo(n, target, suite))) via.push('dsh-suite.json')
        names = [...names, ...suiteNames]
      }
    } catch { suitePath = null }
    if (via.length) found.push({ bundle, package: pkgName, via: unique(via), path: dir, matches: unique(names.filter((n) => refersTo(n, target, suite))) })
  }
  return found
}

/** 受保护判断：目标就是商店自身 → STORE_SELF。 */
export function storeSelfReason(packageName) {
  return typeof packageName === 'string' && packageName === STORE_SELF_PACKAGE
    ? 'STORE_SELF'
    : null
}
