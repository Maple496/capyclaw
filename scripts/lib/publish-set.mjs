/**
 * 本仓「可发布包」集合的唯一定义：框架成员 + 支撑库。
 *
 * 2026-12-11 起 npm 只维护 `@capyclaw/framework`（历史多包已全部 deprecate），
 * 所以发现范围就是本仓 `layers/` 与 `tooling/tools`，不再借用多包时代的
 * `tooling/tools/capyclaw-plugin-release` 发现器（该工具随 zip 交付链一起退役）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 支撑库目录（相对仓库根）。历史上单独发包，现在只作为框架成员被打进框架包。 */
export const SUPPORT_LIBS = [
  'layers/l0-foundation/capyclaw-plugin-kit',
  'layers/l2-libraries/capyclaw-suite-kit',
  'layers/l2-libraries/capyclaw-host-shell',
  'layers/l2-libraries/capyclaw-portal',
]

const SCAN_BASES = ['layers', 'tooling/tools']
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'test', 'artifacts', 'generated'])
const PUBLISHABLE_NAME = /^((@[\w.-]+\/)?dsh-[\w.-]+|@capyclaw\/[\w.-]+|capyclaw)$/

/**
 * 扫本仓的框架包与工具包。判据与历史 discoverPlugins 相同：
 * 名字属于可发布命名空间，且 package.json 声明了 dsh 能力（bundle/client/suite/member/framework）。
 */
export function discoverFrameworkPackages({ root = ROOT } = {}) {
  const out = []
  const seen = new Set()
  const visit = (dir) => {
    const pkgPath = path.join(dir, 'package.json')
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        const dsh = pkg.dsh || {}
        const publishable =
          PUBLISHABLE_NAME.test(pkg.name || '') &&
          Boolean(dsh.bundle || dsh.client || dsh.suite || dsh.member || dsh.framework)
        if (publishable && !seen.has(pkg.name)) {
          seen.add(pkg.name)
          out.push(dir)
        }
      } catch {
        /* 坏 package.json 由验证器报，不在这里中断扫描 */
      }
    }
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
      visit(path.join(dir, entry.name))
    }
  }
  for (const base of SCAN_BASES) {
    const dir = path.join(root, base)
    if (fs.existsSync(dir)) visit(dir)
  }
  return out.sort()
}

/** 全部可发布包目录（支撑库在前：发布顺序「先库后插件」的依赖要求）。 */
export function allPublishableDirs() {
  const dirs = [...SUPPORT_LIBS.map((rel) => path.join(ROOT, rel)), ...discoverFrameworkPackages()]
  return dirs.filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
}

export function pkgOf(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
}

/** 名字（npm 名或目录名形如 capyclaw-<x>）→ 目录 的解析表。 */
export function packageDirIndex() {
  const map = new Map()
  for (const dir of allPublishableDirs()) {
    const pkg = pkgOf(dir)
    map.set(pkg.name, dir)
    map.set('capyclaw-' + pkg.name.split('/').pop(), dir)
  }
  return map
}
