#!/usr/bin/env node
/**
 * 部署面卫生闸：用户的 DSH profile 里，`@capyclaw/*` 不许出现**真实目录副本**。
 *
 * 为什么这不是洁癖：2026-11-27 实测到一次真事故。profile 的
 * `node_modules/@capyclaw/` 下有 35 个指回工作区的符号链接，却夹着两个**真实目录**——
 * `plugin-kit`（version 0.2.12）与 `.ignored_foundation`（version 0.1.14）。它们是
 * 2026-11-26 22:21 那次 `pnpm install` 留下的（profile 的 pnpm-workspace.yaml 设了
 * `nodeLinker: hoisted`）。当时源码已经走到 plugin-kit 0.2.14 / foundation 0.1.17。
 *
 * 后果不是「版本旧一点」，而是**同一个模块在运行态有两份实现**：
 *   · 谁先被解析到，谁的语义生效——而 profile 里的那份不会有我们后来的任何修复；
 *   · 它是真实目录，`realpathSync` 与链接指向的工作区**不是同一个目录**，DSH 的
 *     profile 解析（dsh-app-boot/src/profile-resolution/resolver.ts:483）会判
 *     `package-moved`，从此每次 toggle bundle 都回 `restart-required`，且返回值里
 *     没有包名——用户只看到一条无法定位的重启提示。
 * 这正是本仓一直在收口的那类问题的部署面变体：「同一个职责，两处实现」。
 *
 * 闸只认四条，都能从文件系统直接判定，不需要启动宿主：
 *   1. `node_modules/@capyclaw/*` 的每一项都必须是链接（symlink/junction）；
 *   2. 链接必须能解析到带 package.json 的真目录（断链是另一种「看不见的实现」）；
 *   3. 同一个包名不许在 profile 的 node_modules 树里出现第二份实体副本；
 *   4. 任何一个 self-name 声明为 `@capyclaw/*` 的包，不许挂在与该名字不同的 scope 下。
 *
 * 第 4 条来自 2026-11-30 实测：`node_modules/@local/skin-clean` 指向工作区里一份
 * 声明名是 `@capyclaw/skin-clean` 的 0.1.1 旧副本，而 bundles 真正引用的是
 * `@capyclaw/skin-clean`（0.2.7）。前三条都只看 `@capyclaw/*`，于是这份错名副本
 * 在 profile 里安静地躺了一轮——「名字对不上」本身就是第二份实现的一种伪装。
 *
 * 为什么**不进 `npm run check`**：它读的是用户本机的 profile 目录，不进仓库。
 * 把机器状态塞进仓库闸会让别人的 CI 红在一个跟他无关的路径上。所以它是独立脚本
 * （`npm run check:profile`），目录不存在时直接跳过并说明——它在哪都能安全地跑。
 *
 * 用法：
 *   node scripts/checks/check-profile-hygiene.mjs
 *   node scripts/checks/check-profile-hygiene.mjs --profile C:\path\to\profile
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 默认 profile：`~/.dsh/profiles/desktop`（DSH 的默认 profile 名）。 */
export function defaultProfileDir() {
  return path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
}

/**
 * 读一个链接条目的指向： junction 与 symlink 都要认。
 * Node 的 `lstatSync` 对 Windows junction 也报 `isSymbolicLink() === true`。
 */
function linkInfo(target) {
  const stat = fs.lstatSync(target)
  if (!stat.isSymbolicLink()) return { link: false }
  const raw = fs.readlinkSync(target)
  /* readlink 对相对链接返回相对串；相对谁——相对链接**所在目录**。 */
  const resolved = path.resolve(path.dirname(target), raw)
  let real = resolved
  try { real = fs.realpathSync(resolved) } catch { /* 断链：留着 resolved 好报错 */ }
  return { link: true, raw, resolved, real, broken: !fs.existsSync(resolved) }
}

/**
 * 检查一个 profile 目录。纯函数式：只读文件系统，不改任何东西。
 *
 * @param {string} profileDir
 * @returns {{ok: boolean, skipped?: boolean, reason?: string, checked: number, errors: string[]}}
 */
export function inspectProfile(profileDir) {
  const scope = path.join(profileDir, 'node_modules', '@capyclaw')
  if (!fs.existsSync(profileDir)) {
    return { ok: true, skipped: true, reason: `没有这个 profile 目录：${profileDir}`, checked: 0, errors: [] }
  }
  if (!fs.existsSync(scope)) {
    return { ok: true, skipped: true, reason: `profile 里没有 node_modules/@capyclaw：${scope}`, checked: 0, errors: [] }
  }

  const errors = []
  const names = fs.readdirSync(scope)
  for (const name of names) {
    const target = path.join(scope, name)
    const info = linkInfo(target)
    if (!info.link) {
      errors.push(
        `@capyclaw/${name} 是真实目录，不是链接：${target}\n`
        + `  → 这是某次 pnpm install（nodeLinker: hoisted）留下的实体副本。`
        + `它是运行态的第二份实现，且 realpath 与工作区不同源，会让 DSH 判 package-moved。\n`
        + `  → 处置：移出 profile 后改建成链接（指向工作区里真正的包目录）。`,
      )
      continue
    }
    if (info.broken) {
      errors.push(
        `@capyclaw/${name} 是断链：${info.raw}\n`
        + `  → 解析后不存在：${info.resolved}。装上这个包之前，它的能力在运行态是静默缺席的。`,
      )
      continue
    }
    if (!fs.existsSync(path.join(info.resolved, 'package.json'))) {
      errors.push(`@capyclaw/${name} 指到的目录里没有 package.json：${info.resolved}`)
    }
  }

  /* 第 3 条：同一包名在 node_modules 树里只许有一份实体。
   * 只走 node_modules 目录，不跟链接（否则会走进整个工作区）。 */
  const duplicates = findNestedCopies(profileDir, new Set(names))
  for (const dup of duplicates) {
    errors.push(
      `${dup.name} 在 profile 里有两份实体：${dup.top}\n`
      + `  与 ${dup.nested}\n`
      + '  → 运行时解析到哪份取决于依赖解析顺序，等价于「同一个职责两处实现」。',
    )
  }

  /* 第 4 条：声明名是 @capyclaw/* 的包，必须挂在与声明一致的 scope 下。
   * 只看 self-name，不动第三方包的 alias 习惯。 */
  for (const bad of findMisnamedCapyclawLinks(profileDir)) {
    errors.push(
      `${bad.key} 里装的是 ${bad.name}@${bad.version}（${bad.real}）\n`
      + `  → 包自己声明的是 ${bad.name}，却挂在 ${bad.key} 下：这是一份「换了名字」的副本，`
      + 'bundles 引用的是另一个 scope 的同名包，两份会同时存在。\n'
      + `  → 处置：删掉 ${bad.key} 这个链接；需要本地调试就把它挂到 ${bad.name} 的位置。`,
    )
  }

  return { ok: errors.length === 0, checked: names.length, errors }
}

/**
 * 找「self-name 是 @capyclaw/*、但挂载位置不是这个名字」的链接。
 * 只扫 node_modules 顶层的 scope 目录，不进入包内部。
 */
export function findMisnamedCapyclawLinks(profileDir) {
  const found = []
  const nm = path.join(profileDir, 'node_modules')
  let scopes = []
  try { scopes = fs.readdirSync(nm, { withFileTypes: true }) } catch { return found }
  for (const scope of scopes) {
    if (!scope.isDirectory() || !scope.name.startsWith('@')) continue
    const scopeDir = path.join(nm, scope.name)
    let entries = []
    try { entries = fs.readdirSync(scopeDir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const key = `${scope.name}/${entry.name}`
      const target = path.join(scopeDir, entry.name)
      if (!isLink(target)) continue
      let pkg = null
      try { pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')) } catch { continue }
      if (typeof pkg.name !== 'string' || !pkg.name.startsWith('@capyclaw/')) continue
      if (pkg.name === key) continue
      let real = target
      try { real = fs.realpathSync(target) } catch { /* 断链已在第 2 条报过 */ }
      found.push({ key, name: pkg.name, version: pkg.version || '?', real })
    }
  }
  return found
}

/**
 * 在 node_modules 树里找「顶层已有同名，却又在别处出现实体副本」的包。
 * 不跟随链接：只下钻真实目录形且名字是 node_modules 的层。
 */
export function findNestedCopies(profileDir, topNames) {
  const found = []
  const seenTop = new Map()
  for (const name of topNames) seenTop.set(`@capyclaw/${name}`, path.join(profileDir, 'node_modules', '@capyclaw', name))

  const walk = (dir, depth) => {
    if (depth > 4) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const here = path.join(dir, entry.name)
      if (entry.name.startsWith('@')) {
        /* scope 目录：把里面的每个包按相对 profile 的路径判断是不是顶层那份。
         * 键必须带 scope——`@jimp/core` 与 `@capyclaw/core` 是两个完全不同的包，
         * 只按 basename 比会凭空造出「重复」。 */
        let inner = []
        try { inner = fs.readdirSync(here, { withFileTypes: true }) } catch { continue }
        for (const pkg of inner) {
          const pkgDir = path.join(here, pkg.name)
          const key = `${entry.name}/${pkg.name}`
          const top = seenTop.get(key)
          if (top && path.resolve(pkgDir) !== path.resolve(top) && !isLink(pkgDir)) {
            found.push({ name: key, top, nested: pkgDir })
          }
        }
        continue
      }
      if (entry.name === 'node_modules') walk(here, depth + 1)
      else if (depth === 0) walk(here, depth + 1)
    }
  }
  walk(path.join(profileDir, 'node_modules'), 0)
  return found
}

function isLink(target) {
  try { return fs.lstatSync(target).isSymbolicLink() } catch { return false }
}

/* ----------------------------- CLI ----------------------------- */

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const argv = process.argv.slice(2)
  const at = argv.indexOf('--profile')
  const profileDir = (at >= 0 && argv[at + 1])
    ? path.resolve(argv[at + 1])
    : (process.env.CAPYCLAW_PROFILE_DIR || defaultProfileDir())

  const result = inspectProfile(profileDir)
  if (result.skipped) {
    console.log(`[check-profile] 跳过：${result.reason}`)
    process.exit(0)
  }
  if (result.ok) {
    console.log(`[check-profile] OK：${profileDir} 下 ${result.checked} 个 @capyclaw 包全部是链接，无实体副本`)
    process.exit(0)
  }
  console.error(`[check-profile] ${result.errors.length} 个问题（${profileDir}）：`)
  for (const line of result.errors) console.error(`  · ${line}`)
  process.exit(1)
}

export { ROOT }