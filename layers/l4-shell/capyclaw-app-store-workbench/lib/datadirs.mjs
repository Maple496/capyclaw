/**
 * 数据目录契约（archive/docs/APP-MARKETPLACE.md lifecycle.dataDirs）复活：
 * 每个 app 在清单里声明运行时产生的数据目录 {scope,path}；商店只信声明——
 * 预览（store.appData）/ 卸载随删（purgeData:true）/ 独立清除（store.purgeData）
 * 都以声明为唯一真源，绝不硬编码任何散落路径。
 *
 * scope → 绝对路径映射（实证结论）：
 * - home:    process.env.DSH_HOME || ~/.dsh
 *   证据：layers/l3-suites/ppt/src/server/store/sessions.mjs:52 与
 *   layers/l3-suites/canvas/src/server/store/sessions.mjs:46-47 都用 DSH_HOME||~/.dsh；
 *   磁盘上 ppt-sessions / canvas-sessions 实在 ~/.dsh 下（homedir 直下没有）。
 *   （规格字面是 DSH_HOME||os.homedir()，按实证调整为 ~/.dsh 回退。）
 * - profile: 宿主注入 profileDir（profileContext.dir）|| process.env.DSH_PROFILE_DIR || ~/.dsh
 *   证据：unkernel 数据实在 ~/.dsh/profiles/desktop/plugin-data/unkernel；
 *   DSH 服务器进程未设 DSH_PROFILE_DIR（状态文件落在 ~/.dsh/.capyclaw/），
 *   故由 host.mjs 经 profileContext.dir 注入真实 profile 目录。
 */
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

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

function isRepoRoot(dir) {
  return existsSync(path.join(dir, 'layers', 'l3-suites')) || existsSync(path.join(dir, 'artifacts', 'suites'))
}

/**
 * 仓库根解析：config.repoRoot 优先；其次 process.cwd()（须含工作区标志目录）；
 * 再从模块位置向上祖先游走（拼装包经 link 装在仓库 artifacts 内，向上必能命中）；
 * 2026-12-17 起商店是框架内置成员、住在框架仓里，app 清单在兄弟仓 capyclaw-app-suites，
 * 所以每层祖先再试一次它的兄弟目录 `../capyclaw-app-suites`。
 * DSH 服务器 cwd 不一定是仓库；都找不到回退 cwd（reader 读不到清单→[]）。
 */
export function resolveRepoRoot({ repoRoot, cwd = process.cwd(), moduleDir = fileURLToPath(new URL('.', import.meta.url)) } = {}) {
  if (repoRoot) return repoRoot
  if (isRepoRoot(cwd)) return cwd
  let dir = path.resolve(moduleDir)
  for (let i = 0; i < 12; i++) {
    if (isRepoRoot(dir)) return dir
    const sibling = path.join(dir, '..', 'capyclaw-app-suites')
    if (isRepoRoot(sibling)) return sibling
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return cwd
}

/**
 * 清单读取器（解析顺序）：先工作区真源 layers/l3-suites/<id>/capyclaw.app.json，
 * 回退拼装产物 artifacts/suites/<id>/package/capyclaw.app.json。
 * 不缓存：后续改声明后商店无需重拼装即可读到最新。读不到→null。
 */
export function createManifestReader({ repoRoot, log = console } = {}) {
  async function readManifest(appId) {
    if (!repoRoot || typeof appId !== 'string' || !appId || /[\\/]/.test(appId) || appId.includes('..')) return null
    const candidates = [
      path.join(repoRoot, 'layers', 'l3-suites', appId, 'capyclaw.app.json'),
      path.join(repoRoot, 'artifacts', 'suites', appId, 'package', 'capyclaw.app.json'),
    ]
    for (const file of candidates) {
      try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8'))
        if (parsed && typeof parsed === 'object') return parsed
      } catch { /* 试下一个候选 */ }
    }
    return null
  }
  return {
    readManifest,
    async readDataDirs(appId) { return sanitizeDataDirs((await readManifest(appId))?.lifecycle?.dataDirs, log) },
    async readSurface(appId) {
      const s = (await readManifest(appId))?.surface
      return typeof s === 'string' && s ? s : null
    },
  }
}
