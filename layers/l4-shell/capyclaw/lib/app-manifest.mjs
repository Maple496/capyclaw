/**
 * 已安装 app 的运行时视图。
 *
 * 真源是「装到 profile 里的套件包自带的 capyclaw.app.json」——由 assemble 生成、
 * 随包分发（见 capyclaw-foundation/abi/app-manifest.mjs）。本模块只做三件事：
 *   1. 从 profile 的 node_modules 读回每个已安装 bundle 的 app 清单；
 *   2. 把清单投影成市场/列表用的稳定记录（不含仓库路径）；
 *   3. 生成卸载计划（删哪个 bundle、清哪些数据目录、哪些原因不允许清）。
 *
 * 这里不调用 pluginManager，也不删任何东西：计划与执行分开，执行侧在 index.js，
 * 便于测试与「先 dry-run 再确认」。
 */
import fs from 'node:fs'
import path from 'node:path'

/* 只依赖 foundation 的「纯清单语法」子路径。本包是环境自举/修复工具，必须在宿主内核
 * （os.* / ABI 适配器）缺席时仍能加载，所以不引入 ABI 总入口；./app-manifest 是零依赖
 * 的纯函数模块，只做清单校验与路径归一。 */
import { APP_MANIFEST_FILE, dataDirRoot, normalizeDataDirPath, validateRuntimeManifest } from '@capyclaw/foundation/app-manifest'

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function declaredDataDirs(manifest) {
  const list = manifest?.lifecycle?.dataDirs
  if (!Array.isArray(list)) return []
  return list.map((item) => ({ scope: item.scope, path: item.path }))
}

/**
 * 从 profile 的 package.json 依赖里定位一个 bundle 的目录。
 * 直接依赖被安装在 profile 根的 node_modules 下（pnpm 的直链），够用且不需要解析 pnpm store。
 */
function bundleManifestFile(profileDir, bundle) {
  if (!profileDir || !bundle) return null
  return path.join(profileDir, 'node_modules', bundle, APP_MANIFEST_FILE)
}

/**
 * 读取全部已安装 app。
 *
 * @param {{ profileDir: string|null, rows: Array<{name?: string, enabled?: boolean}> }} options
 * @returns {{ apps: object[], issues: object[] }}
 */
export function readInstalledApps({ profileDir, rows = [] }) {
  const apps = []
  const issues = []
  const seen = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    const bundle = typeof row?.name === 'string' ? row.name : null
    if (!bundle) continue
    const file = bundleManifestFile(profileDir, bundle)
    if (!file || !fs.existsSync(file)) continue /* 不是 app 套件（普通插件），跳过 */
    const raw = readJsonSafe(file)
    if (!raw) {
      issues.push({ bundle, error: `${APP_MANIFEST_FILE} 不是合法 JSON` })
      continue
    }
    const validation = validateRuntimeManifest(raw)
    if (validation.errors.length) {
      issues.push({ bundle, errors: validation.errors })
      continue
    }
    const manifest = validation.manifest
    if (seen.has(manifest.id)) {
      issues.push({ bundle, error: `app id ${manifest.id} 与 ${seen.get(manifest.id)} 重复；两个包声明了同一个 app` })
      continue
    }
    seen.set(manifest.id, bundle)
    apps.push({
      id: manifest.id,
      title: manifest.title,
      version: manifest.version,
      bundle,
      enabled: Boolean(row.enabled),
      kind: manifest.kind,
      surface: manifest.surface,
      description: manifest.description ?? null,
      categories: manifest.categories ?? [],
      homepage: manifest.homepage ?? null,
      publisher: manifest.publisher ?? null,
      license: manifest.license ?? null,
      icon: manifest.icon ?? null,
      mountPath: manifest.runtime?.mountPath ?? null,
      dataDirs: declaredDataDirs(manifest),
      supersedes: manifest.supersedes ?? [],
      manifest,
    })
  }
  apps.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
  return { apps, issues }
}

/**
 * 按 id（或 bundle 包名）找一个已安装 app。
 * @returns {{ app?: object, error?: string }}
 */
export function findInstalledApp({ profileDir, rows, id }) {
  if (!id) return { error: 'id is required' }
  const { apps } = readInstalledApps({ profileDir, rows })
  const app = apps.find((item) => item.id === id)
    || apps.find((item) => item.bundle === id)
    || apps.find((item) => item.surface === id)
  return app ? { app } : { error: `未找到已安装的 app：${id}（已安装：${apps.map((item) => item.id).join(', ') || '无'}）` }
}

/**
 * 生成卸载计划。纯函数：不删任何东西，只回答「会删什么、能不能删」。
 *
 * 数据目录的安全边界：
 *   - scope=home 相对 $DSH_HOME，scope=profile 相对当前 profile 目录；
 *   - 必须是相对路径且不含 `..`（ABI 校验已保证，这里再按解析后的真实路径判一次越界）；
 *   - 符号链接一律拒绝自动清理（避免顺着链接删到根目录外）。
 *
 * @param {{ app: object, profileDir: string|null, home: string|null, purgeData?: boolean }} options
 */
export function planUninstall({ app, profileDir, home, purgeData = false }) {
  const blockers = []
  const dataDirs = []
  for (const dir of app?.dataDirs ?? []) {
    const root = dataDirRoot(dir.scope, { home, profile: profileDir })
    if (!root) {
      blockers.push(`无法确定 ${dir.scope} 数据根目录（scope=${dir.scope}），拒绝清理 ${dir.path}`)
      continue
    }
    const normalized = normalizeDataDirPath(dir.path)
    if (!normalized.ok) {
      blockers.push(`数据目录非法：${dir.path}（${normalized.error}）`)
      continue
    }
    const target = path.resolve(root, normalized.path)
    if (!isInside(root, target)) {
      blockers.push(`数据目录越界（解析后不在 ${dir.scope} 根目录内）：${target}`)
      continue
    }
    let exists = false
    let symlink = false
    try {
      const stat = fs.lstatSync(target)
      exists = true
      symlink = stat.isSymbolicLink()
    } catch {
      exists = false
    }
    if (symlink) {
      blockers.push(`数据目录是符号链接，拒绝自动清理：${target}`)
      continue
    }
    dataDirs.push({
      scope: dir.scope,
      path: normalized.path,
      target,
      exists,
      willPurge: Boolean(purgeData && exists),
    })
  }
  const removable = Boolean(app?.bundle)
  if (!removable) blockers.push('缺少可移除的套件包名')
  return {
    app: app ? { id: app.id, bundle: app.bundle, version: app.version, title: app.title } : null,
    purgeData: Boolean(purgeData),
    dataDirs,
    blockers,
    ok: blockers.length === 0,
    actions: [
      ...(removable ? [{ type: 'remove-bundle', name: app.bundle }] : []),
      ...(purgeData ? dataDirs.filter((dir) => dir.willPurge).map((dir) => ({ type: 'purge-data', path: dir.path })) : []),
    ],
  }
}

/**
 * 执行计划里的数据清理（只删计划里标记 willPurge 的目录）。
 * 返回每个目录的结果；单个失败不抛出，交给调用方汇总。
 */
export function purgePlannedDataDirs(plan) {
  const results = []
  for (const dir of plan?.dataDirs ?? []) {
    if (!dir.willPurge) continue
    try {
      fs.rmSync(dir.target, { recursive: true, force: true })
      results.push({ path: dir.path, ok: true })
    } catch (error) {
      results.push({ path: dir.path, ok: false, error: String(error?.message || error) })
    }
  }
  return results
}