/**
 * 编辑器资产解析：界面在可选成员包里（与 headless 运行时拆包）。
 * 这里只回答「静态资产目录在哪」，不产生副作用。
 *
 * 机制与业务分离：createEditorAssetResolver(spec) 是通用工厂——解析顺序、
 * 资产齐全闸、契约 major 闸都不含具体业务字样；任何工作台（ppt/canvas/…）
 * 传入自己的 spec 即可复用。文件底部是 PPT 的实例（唯一含业务名的地方）。
 *
 * 解析顺序（先命中先用）：
 *   1. 显式 override（options.editorDir / spec.envOverride）——开发调试用；
 *   2. createRequire 解析 '<pkgName>/package.json'——npm 平铺与 suite 嵌套
 *      （bundledDependencies）两种布局都命中 sibling；
 *   3. 开发态 artifacts 同级目录（spec.devDirName）；
 *   4. profile 扫描（DSH_HOME/profiles 下各 node_modules/<scope>/…，loadPortal 同模式）。
 *
 * 命中后做两道闸：资产齐全（spec.requiredAssets）+ 契约锁步（快照 major ==
 * spec.contractVersion major）。**不要求包版本相等**——UI 线独立 semver，
 * 兼容判定只认契约（与 contract-snapshots 同口径）。任一不过 → 返回 null 并
 * warn，工作台降级 headless（桥声明 editor:'optional'，工具面照常）。
 * 找不到包不 warn——headless 是合法形态。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { CONTRACT_VERSION } from './contract.mjs'

const majorOf = (version) => String(version || '').split('.')[0]

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

/**
 * 通用解析器工厂。
 * @param {object} spec
 * @param {string} spec.pkgName        编辑器包 npm 名（如 '@capyclaw/ppt-editor'）
 * @param {string} spec.devDirName     开发态 artifacts 同级磁盘目录名
 * @param {string} spec.contractFile   契约快照文件名（相对 contract/ 目录）
 * @param {string} spec.contractVersion 运行时契约版本（major 闸的基准）
 * @param {string[]} spec.requiredAssets 包根必须齐全的文件
 * @param {string} [spec.envOverride]  显式 override 的环境变量名
 * @param {string[]} [spec.suiteScopes] profile 扫描时要探的 suite 目录名
 * @param {string} [spec.logTag]       warn 前缀
 */
export function createEditorAssetResolver(spec) {
  const {
    pkgName, devDirName, contractFile, contractVersion, requiredAssets,
    envOverride = null, suiteScopes = [], logTag = 'workbench',
  } = spec
  const scope = pkgName.startsWith('@') ? pkgName.split('/')[0] : null
  const bareName = scope ? pkgName.slice(scope.length + 1) : pkgName

  const assetsComplete = (dir) => requiredAssets.every((name) => {
    try { return fs.statSync(path.join(dir, name)).isFile() } catch { return false }
  })

  /* 契约锁步：装了就必须契约 major 配套，不配套宁可不挂（半套界面比没有界面更难诊断）。
   * 包版本不参与判定——UI 线与运行时各自独立 semver。 */
  const contractLocked = (dir) => {
    const snapshot = readJson(path.join(dir, 'contract', contractFile))
    return !!snapshot && majorOf(snapshot.contractVersion) === majorOf(contractVersion)
  }

  const candidateDirs = (packageDir) => {
    const dirs = []
    /* 2. require 解析（exports 含 './package.json'，平铺/嵌套都命中）。 */
    try {
      const require = createRequire(import.meta.url)
      dirs.push(path.dirname(require.resolve(`${pkgName}/package.json`)))
    } catch { /* 未安装：继续找开发态布局 */ }
    /* 3. 开发态 artifacts/plugin 同级目录。 */
    dirs.push(path.join(path.dirname(packageDir), devDirName))
    /* 4. profile 扫描：suite 安装态成员嵌套在 suite/node_modules/<scope> 下。 */
    const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh')
    const profilesDir = path.join(home, 'profiles')
    let profiles = []
    try { profiles = fs.readdirSync(profilesDir, { withFileTypes: true }) } catch { /* 无 profiles */ }
    for (const p of profiles) {
      if (!p.isDirectory()) continue
      const scopeDir = path.join(profilesDir, p.name, 'node_modules', ...(scope ? [scope] : []))
      dirs.push(path.join(scopeDir, bareName))
      for (const suite of suiteScopes) {
        dirs.push(path.join(scopeDir, suite, 'node_modules', ...(scope ? [scope] : []), bareName))
      }
    }
    return dirs
  }

  /**
   * @param {string} packageDir workbench 包目录（ctx.packageDir）
   * @param {{editorDir?: string}} [options] 显式 override
   * @returns {{dir: string, source: string}|null} null = headless（未安装或不配套）
   */
  return function resolve(packageDir, { editorDir } = {}) {
    const override = editorDir || (envOverride ? process.env[envOverride] : null) || null
    const candidates = override
      ? [{ dir: path.resolve(override), source: 'override' }]
      : candidateDirs(packageDir).map((dir) => ({ dir, source: 'resolve' }))

    let sawPackage = false
    for (const { dir, source } of candidates) {
      const pkg = readJson(path.join(dir, 'package.json'))
      if (!pkg || pkg.name !== pkgName) continue
      sawPackage = true
      if (!assetsComplete(dir)) {
        console.warn(`[${logTag}] 编辑器资产不全（${dir}），降级 headless；请重装 ${pkgName}`)
        continue
      }
      if (!contractLocked(dir)) {
        console.warn(`[${logTag}] ${pkgName} 契约与工作台不配套（需要契约 major ${majorOf(contractVersion)}），降级 headless；请重装配套 suite`)
        continue
      }
      return { dir, source }
    }
    if (override && !sawPackage) {
      console.warn(`[${logTag}] override 指向的目录不是 ${pkgName}（${override}），降级 headless`)
    }
    return null
  }
}

/* PPT 实例：业务名只出现在这一处配置里。 */
export const resolveEditorAssets = createEditorAssetResolver({
  pkgName: '@capyclaw/ppt-editor',
  devDirName: 'capyclaw-ppt-editor',
  contractFile: 'ppt-contract.json',
  contractVersion: CONTRACT_VERSION,
  requiredAssets: ['index.html', 'app.js', 'ppt-full-app.js', 'heartbeat-worker.js'],
  envOverride: 'PPT_EDITOR_DIR',
  suiteScopes: ['core', 'ppt-suite'],
  logTag: 'ppt-workbench',
})
