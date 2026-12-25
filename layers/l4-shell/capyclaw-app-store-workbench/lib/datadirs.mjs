/**
 * 数据目录契约（archive/docs/APP-MARKETPLACE.md lifecycle.dataDirs）复活：
 * 每个 app 在清单里声明运行时产生的数据目录 {scope,path}；商店只信声明——
 * 预览（store.appData）/ 卸载随删（purgeData:true）/ 独立清除（store.purgeData）
 * 都以声明为唯一真源，绝不硬编码任何散落路径。
 *
 * scope → 绝对路径映射：
 * - home:    process.env.DSH_HOME || ~/.dsh
 * - profile: 宿主注入 profileDir（profileContext.dir）|| process.env.DSH_PROFILE_DIR || ~/.dsh
 *   DSH 服务器进程未必设置 DSH_PROFILE_DIR；由 host.mjs 经 profileContext.dir 注入真实 profile 目录。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { collectSuitePermissions } from './permissions.mjs'

const SCOPES = new Set(['home', 'profile'])

/** scope 根目录。profileDir 由宿主注入（profileContext.dir），可缺省。 */
export function defaultDataRoots(profileDir) {
  const dsh = path.join(os.homedir(), '.dsh')
  return {
    home: process.env.DSH_HOME || dsh,
    profile: profileDir || process.env.DSH_PROFILE_DIR || dsh,
  }
}

/**
 * 校验清单 lifecycle.dataDirs：scope∈{home,profile}；path 必须相对、不含 '.'/'..' 段；
 * 按 scope:path 去重。非法条目跳过并 warn，返回合法条目 [{scope,path}]（path 统一正斜杠）。
 */
export function sanitizeDataDirs(entries, log = console) {
  const out = []
  const seen = new Set()
  for (const entry of Array.isArray(entries) ? entries : []) {
    const scope = entry?.scope
    const raw = entry?.path
    if (!SCOPES.has(scope)) {
      log.warn?.(`[app-store] dataDirs 非法 scope，跳过：${JSON.stringify(entry)}`)
      continue
    }
    if (typeof raw !== 'string' || !raw || path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
      log.warn?.(`[app-store] dataDirs path 必须是相对路径，跳过：${JSON.stringify(entry)}`)
      continue
    }
    const rel = raw.replace(/\\/g, '/')
    if (rel.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
      log.warn?.(`[app-store] dataDirs path 含空段或 '.'/'..'，跳过：${JSON.stringify(entry)}`)
      continue
    }
    const key = `${scope}:${rel}`
    if (seen.has(key)) {
      log.warn?.(`[app-store] dataDirs 重复声明，跳过：${key}`)
      continue
    }
    seen.add(key)
    out.push({ scope, path: rel })
  }
  return out
}

/** 递归求目录字节和；目录不存在返回 0。符号链接不跟随（防环与越界），只计普通文件。 */
export async function dirBytes(abs) {
  let total = 0
  const stack = [abs]
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) stack.push(p)
      else if (ent.isFile()) { try { total += (await fs.stat(p)).size } catch { /* 竞态消失，跳过 */ } }
    }
  }
  return total
}

/**
 * 清单根归一：数组或 path.delimiter 分隔字符串；配置优先，环境变量兜底。
 * 绝不从模块位置或 cwd 猜测套件仓路径。
 */
export function resolveManifestRoots({ manifestRoots, env = process.env } = {}) {
  const parse = (value) => {
    const raw = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(path.delimiter) : [])
    const out = []
    const seen = new Set()
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed) continue
      const abs = path.resolve(trimmed)
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs
      if (seen.has(key)) continue
      seen.add(key)
      out.push(abs)
    }
    return out
  }
  const configured = parse(manifestRoots)
  if (configured.length) return configured
  return parse(env?.CAPYCLAW_APP_MANIFEST_ROOTS)
}

/**
 * 清单读取器：只在显式给出的清单根内查找，按根顺序取第一个命中。
 * 每个根下先 <root>/<id>/capyclaw.app.json（工作区布局），
 * 再 <root>/<id>/package/capyclaw.app.json（拼装产物布局）。
 * 不缓存：后续改声明后商店无需重拼装即可读到最新。读不到→null。
 */
export function createManifestReader({ manifestRoots = [], profileDir = null, log = console } = {}) {
  const roots = resolveManifestRoots({ manifestRoots, env: {} })
  async function readManifest(appId) {
    if (typeof appId !== 'string' || !appId || /[\\/]/.test(appId) || appId.includes('..')) return null
    for (const root of roots) {
      for (const dir of [path.join(root, appId), path.join(root, appId, 'package')]) {
        try {
          const parsed = JSON.parse(await fs.readFile(path.join(dir, 'capyclaw.app.json'), 'utf8'))
          if (parsed && typeof parsed === 'object') return parsed
        } catch { /* 试下一个候选 */ }
      }
    }
    return null
  }
  /** 读一个 JSON 文件：不存在 / 不合法 → null。 */
  async function readJson(file) {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : null
    } catch { return null }
  }
  /**
   * 权限声明（安装预览 / 详情卡用）：已装包（profile node_modules/<pkg>/dsh-suite.json）优先，
   * 其次显式清单根里的 <root>/<id>/dsh-suite.json 或 <root>/<id>/package/dsh-suite.json。
   * 收集 packages[*].requires.capabilities + 成员 package.json 的 dsh.requires.capabilities + 外壳 package.json 的 dsh.requires.capabilities，
   * 经 permissions.mjs 归一成 [{ id, title, risk, via, from }]；都读不到 → []（调用方据此标 permissionsDeclared:false）。
   */
  async function readPermissions(appId, { packageName = null } = {}) {
    if (!appId || typeof appId !== 'string' || /[\\/]/.test(appId) || appId.includes('..')) return []
    const candidates = []
    if (profileDir && packageName && /^@[a-z0-9-]+\/[a-z0-9-]+$/.test(packageName)) {
      candidates.push({ dir: path.join(profileDir, 'node_modules', ...packageName.split('/')), from: 'installed' })
    }
    for (const root of roots) {
      candidates.push({ dir: path.join(root, appId), from: 'manifest' })
      candidates.push({ dir: path.join(root, appId, 'package'), from: 'manifest' })
    }
    for (const { dir, from } of candidates) {
      const suite = await readJson(path.join(dir, 'dsh-suite.json'))
      if (!suite || typeof suite !== 'object') continue
      const shell = await readJson(path.join(dir, 'package.json'))
      const list = await collectSuitePermissions(suite, {
        readMemberPackage: (memberPath) => readJson(path.join(dir, memberPath, 'package.json')),
        shellRequires: shell?.dsh?.requires?.capabilities || null,
      })
      return list.map((p) => ({ ...p, from }))
    }
    return []
  }
  return {
    readManifest,
    async readDataDirs(appId) { return sanitizeDataDirs((await readManifest(appId))?.lifecycle?.dataDirs, log) },
    async readSurface(appId) {
      const s = (await readManifest(appId))?.surface
      return typeof s === 'string' && s ? s : null
    },
    readPermissions,
  }
}
