#!/usr/bin/env node
/**
 * 检查公共插件元数据与各 bridge suite 的一致性。
 *
 * 三层闸：
 *   1. 仓库级：5 个公共插件（service-host 等）自己的 dsh-suite.json 自条目
 *      的 version 必须与自己的 package.json 一致，且声明 dsh.apiVersion——
 *      suite 经 components 组合时拉的就是这份自条目，版本滞后会让组合
 *      静默拿到旧元数据。
 *   2. suite 级：各 suite（BRIDGES 清单）都必须锁定
 *      @capyclaw/plugin-kit support 包，且 range 满足本地 kit 版本
 *      （真 semver 判断，不用字符串包含）。
 *   3. 引用级：suite 若（经 packages 或 components）引用公共插件，其条目
 *      （role/version/provides）必须与公共插件自条目一致。
 *
 * 用法：node tooling/build/check-suite-drift.mjs
 * 退出码 0 = 一致；1 = 漂移（打印具体字段）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePackageDirByName } from './base.mjs'

import { BRIDGES } from './bridges.mjs'
import { syncSharedDir } from './sync-shared.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')

const PUBLIC_PACKAGES = [
  'capyclaw-service-host',
  'capyclaw-tool-host',
  'capyclaw-asset-service',
  'capyclaw-editor-host',
]

/* 各 suite 必须引用的公共插件：来自 build/bridges.mjs 的唯一 bridge 清单。
 * journal/checkpoint 由 document-workbench 直接落盘（state-service 已于
 * 2026-11-15 退役）；canvas/browser/wall 的必需集合为空（公共代码走 build 时的
 * shared 快照；wall 经 components 组合 service-host/tool-host/asset-service 只为
 * 满足能力图，引用级闸仍会对账这些条目）。 */
const SUITES = BRIDGES.map((bridge) => ({
  id: bridge.id,
  dir: path.join(ROOT, 'layers/l3-suites', bridge.dir, 'artifacts', 'plugin', bridge.suite),
  required: bridge.requiredPublicPackages,
}))

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
/* suite manifest 的 packages key 统一用 npm 发布名（@capyclaw/*），本地目录名 = 包名去 scope（capyclaw-*） */
const npmNameOf = (pkg) => '@capyclaw/' + pkg.replace(/^capyclaw-/, '')
const pickProvides = (entry) => ({
  services: [...(entry.provides?.services || [])].sort(),
  capabilities: Object.fromEntries(Object.entries(entry.provides?.capabilities || {}).sort()),
})

/** ^X.Y.Z 范围满足判断。本仓引用只有 ^ 与精确两种形态；^0.x.y 不跨 minor，^0.0.z 不跨 patch。 */
export function satisfiesRange(range, version) {
  const caret = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(String(range).trim())
  if (!caret) return String(range).trim() === String(version).trim()
  const [maj, min, pat] = caret.slice(1).map(Number)
  const v = String(version).trim().split('.').map(Number)
  if (v.length < 3 || v.some((n) => Number.isNaN(n))) return false
  if (v[0] !== maj) return false
  if (maj === 0) {
    if (min === 0) return v[1] === 0 && v[2] >= pat // ^0.0.z
    return v[1] === min && v[2] >= pat // ^0.y.z
  }
  return v[1] > min || (v[1] === min && v[2] >= pat) // ^X.Y.Z
}

export function checkSuiteDrift({ quiet = false } = {}) {
  const issues = []
  const kitVersion = readJson(path.join(ROOT, 'layers', 'l0-foundation', 'capyclaw-plugin-kit', 'package.json')).version

  /* 1. 仓库级：公共插件自条目与自己的 package.json 对账 */
  const ownEntries = new Map()
  for (const name of PUBLIC_PACKAGES) {
    const ownPath = path.join(resolvePackageDirByName(name, ROOT) || path.join(ROOT, 'layers', name), 'dsh-suite.json')
    if (!fs.existsSync(ownPath)) {
      issues.push(`${name}: 缺少自己的 dsh-suite.json`)
      continue
    }
    const own = readJson(ownPath)
    const ownEntry = own.packages?.[npmNameOf(name)] || own.packages?.[name]
    if (!ownEntry) { issues.push(`${name}: 自己的 suite 缺少 package 条目`); continue }
    const pkg = readJson(path.join(resolvePackageDirByName(name, ROOT) || path.join(ROOT, 'layers', name), 'package.json'))
    if (pkg.version !== String(ownEntry.version).replace(/^\^/, '')) {
      issues.push(`${name}: package.json version=${pkg.version} 与自条目 version=${ownEntry.version} 不一致`)
    }
    if (!pkg.dsh?.apiVersion) issues.push(`${name}: package.json 缺少 dsh.apiVersion`)
    ownEntries.set(npmNameOf(name), ownEntry)
  }

  /* 2+3. suite 级：plugin-kit 锁；引用级：公共插件条目与自条目对账。
   *
   * 2026-11-30 起底座走「按名字依赖」（清单 base: [...]，条目由底座自己拥有），
   * 所以这里不再要求 packages 里有手抄的条目，也不再存在 components 组合路径：
   * base 里出现的包 = 引用它，一致性由「条目只有一个来源」保证。 */
  for (const suite of SUITES) {
    const file = path.join(suite.dir, 'dsh-suite.json')
    /* suite 清单现在是构建产物（build/bridge-build.mjs 的 renderSuiteManifest 生成），
     * 首次构建时可能还不存在——缺文件不算漂移，生成后再跑本闸。 */
    if (!fs.existsSync(file)) continue
    const manifest = readJson(file)
    const base = new Set(manifest.base || [])
    /* plugin-kit 是纯库（无组件清单），进不了 base；它的锁定写在 suite package.json 的依赖里。 */
    const suitePkgFile = path.join(suite.dir, 'package.json')
    const suiteDeps = fs.existsSync(suitePkgFile) ? readJson(suitePkgFile).dependencies || {} : {}
    const locked = suiteDeps['@capyclaw/plugin-kit']
    if (!locked) issues.push(`${suite.id} suite 的 package.json 缺少 @capyclaw/plugin-kit 依赖`)
    else if (!satisfiesRange(locked, kitVersion)) {
      issues.push(`@capyclaw/plugin-kit: package.json=${kitVersion} 不满足 ${suite.id} suite 锁定 ${locked}`)
    }
    for (const name of PUBLIC_PACKAGES) {
      const npmName = npmNameOf(name)
      const ownEntry = ownEntries.get(npmName)
      if (!ownEntry) continue /* 仓库级闸已报 */
      const suiteEntry = manifest.packages?.[npmName] || (base.has(npmName) ? ownEntry : null)
      if (!suiteEntry) {
        if (suite.required.includes(name)) {
          issues.push(`${name}: ${suite.id} suite 缺少引用（base 声明或 packages 条目）`)
        }
        continue
      }
      /* base 引用的条目就是底座自己的条目，不会漂移；只有手写进 packages 的才需要对账。 */
      if (base.has(npmName) && !manifest.packages?.[npmName]) continue
      for (const field of ['role', 'version']) {
        if (String(ownEntry[field]) !== String(suiteEntry[field])) {
          issues.push(`${name}.${field}: own=${ownEntry[field]} ${suite.id}=${suiteEntry[field]}`)
        }
      }
      const a = pickProvides(ownEntry)
      const b = pickProvides(suiteEntry)
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        issues.push(`${name}.provides: own=${JSON.stringify(a)} ${suite.id}=${JSON.stringify(b)}`)
      }
    }
  }

  /* 4. 快照级：公共代码快照必须与 packages 源逐字节一致。
   * 桥的运行时是三份拷贝（src/mcp/shared + 两个 server/shared），
   * 只靠 sync 脚本“记得跑”会在升级时留下半新半旧的副本。 */
  for (const bridge of BRIDGES) {
    const workbench = bridge.suite.replace(/-suite$/, '-workbench')
    const dirs = [
      path.join(ROOT, 'layers/l3-suites', bridge.dir, 'src', 'mcp', 'shared'),
      path.join(ROOT, 'layers/l3-suites', bridge.dir, 'artifacts', 'plugin', workbench, 'server', 'shared'),
    ]
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue
      try {
        syncSharedDir(dir, { check: true })
      } catch (error) {
        const detail = String(error.message || error).split('\n').slice(1).filter(Boolean).join(', ')
        issues.push(`${bridge.id}: shared 快照与源包不一致（${path.relative(ROOT, dir)}${detail ? `: ${detail}` : ''}）`)
      }
    }
  }

  if (!quiet) {
    if (issues.length) console.error('✗ suite 元数据漂移:\n- ' + issues.join('\n- '))
    else console.log(`✓ 公共插件元数据与 ${SUITES.length} 个 suite（${SUITES.map((s) => s.id).join('/')}）一致`)
  }
  return { ok: issues.length === 0, issues }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkSuiteDrift()
  process.exit(result.ok ? 0 : 1)
}
