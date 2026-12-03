#!/usr/bin/env node
/**
 * 统一版本 bump 工具（取代 bump-patch.mjs / sync-suite-versions.mjs 两个
 * 硬编码清单脚本——它们的映射表每次发布都要手改，正是同版本冲突反复出现的根源）。
 *
 * 两个动作对应真实发布节奏：
 *   1. bump：提升本地版本号——package.json、bridge build 脚本的 SKILL_PACKAGES
 *      表行、workbench 的 src/mcp/contract.mjs PACKAGE_VERSION、suite 的
 *      dsh-suite.json 顶层 version。**不动任何引用**：suite 引用跟踪的是 npm
 *      已发布版本（如本地 2.2.4 而引用 ^2.2.3），何时收口由发布者决定。
 *   2. sync-refs：把所有 dsh-suite.json / services.json 里对本仓包的 ^ 引用
 *      重写为 ^本地当前版本（发布完成、准备发 suite 时的收口动作）。
 *      名字→版本映射从磁盘实时发现，无硬编码。
 *
 * 用法：
 *   node scripts/release/bump.mjs <pkg> <patch|minor|major> [--write]   # 单包（npm 名或目录名）
 *   node scripts/release/bump.mjs --all <patch|minor|major> [--write]   # 全部可发布包
 *   node scripts/release/bump.mjs <pkg> --set 1.2.3 [--write]           # 显式设版本
 *   node scripts/release/bump.mjs --sync-refs [--write]
 *
 * 默认 dry-run（只打印计划）；--write 才落盘。
 * bump 落盘后记得：npm run build（重生成 lock/契约快照）→ npm run gen-registry。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ROOT, allPublishableDirs, pkgOf } from '../lib/publish-set.mjs'

const args = process.argv.slice(2)
const WRITE = args.includes('--write')
const SYNC_REFS = args.includes('--sync-refs')
const positional = args.filter((a) => !a.startsWith('--'))
const ALL = positional[0] === '--all' || args.includes('--all')

const usage = () => {
  console.log('用法见文件头注释。示例：\n  node scripts/release/bump.mjs @capyclaw/ppt-skill-narrative patch --write\n  node scripts/release/bump.mjs --all patch --write\n  node scripts/release/bump.mjs --sync-refs --write')
  process.exitCode = 1
}

/** 读文本保持原始字节；写文本统一 LF（仓库 .gitattributes 已锁 eol=lf）。 */
const readText = (file) => fs.readFileSync(file, 'utf8')
const writeText = (file, text) => fs.writeFileSync(file, text.replaceAll('\r\n', '\n'))
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/')

function nextVersion(current, level, explicit) {
  if (explicit) return explicit
  const parts = String(current).split('.').map(Number)
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) {
    throw new Error(`无法解析版本号 ${current}（只支持 X.Y.Z）`)
  }
  if (level === 'major') { parts[0] += 1; parts[1] = 0; parts[2] = 0 }
  else if (level === 'minor') { parts[1] += 1; parts[2] = 0 }
  else if (level === 'patch') { parts[2] += 1 }
  else throw new Error(`未知级别 ${level}（patch|minor|major）`)
  return parts.join('.')
}

/** 收集一个包 bump 到 next 时需要落盘的所有编辑（不写文件）。 */
function planBump(dir, next) {
  const pkg = pkgOf(dir)
  const edits = []
  const isGeneratedArtifact = /[\\/]artifacts[\\/]plugin[\\/]/.test(dir)

  /* 1. package.json —— 只是「普通包」的版本源。
   *    artifacts/plugin 下的包是构建产物，版本有自己的源文件（见 2/3/4），
   *    直接改产物既会被下一次 build 覆盖，也违反「B 段无手写」的约定。 */
  if (!isGeneratedArtifact) {
    edits.push({
      file: path.join(dir, 'package.json'),
      apply() {
        const json = JSON.parse(readText(this.file))
        json.version = next
        writeText(this.file, JSON.stringify(json, null, 2) + '\n')
      },
      note: `version ${pkg.version} -> ${next}`,
    })
  }

  /* 2026-12-02 按层布局：套件源码从 projects/<bridge>/ 迁到 layers/l3-suites/<bridge>/，
   * 两种布局都要能识别出 bridge。 */
  const bridge = /(?:l3-suites|projects)[\\/]([a-z0-9-]+)[\\/]/.exec(dir)?.[1]

  /* 1.5 公共插件自条目（dsh-suite.json 的 packages[<自己>].version）。
   *    suite 的 dsh-suite.json 是从各成员 package.json 派生的，而构建期的
   *    check-suite-drift 又要求「成员 package.json 版本 === 它自己 suite 里的自条目」。
   *    只改 package.json 会让下一次 build 直接失败（suite 元数据漂移）。 */
  if (!isGeneratedArtifact) {
    const ownSuite = path.join(dir, 'dsh-suite.json')
    if (fs.existsSync(ownSuite)) {
      const manifest = JSON.parse(readText(ownSuite))
      const selfEntry = manifest?.packages?.[pkg.name]
      if (selfEntry && typeof selfEntry.version === 'string') {
        edits.push({
          file: ownSuite,
          apply() {
            const json = JSON.parse(readText(this.file))
            json.packages[pkg.name].version = '^' + next
            writeText(this.file, JSON.stringify(json, null, 2) + '\n')
          },
          note: `自条目 ${selfEntry.version} -> ^${next}`,
        })
      }
    }
  }

  /* 2. skill 包：build-plugin.mjs 的 SKILL_PACKAGES 表行 */
  if (/-skill-/.test(pkg.name) && bridge) {
    const buildScript = path.join(ROOT, 'layers/l3-suites', bridge, 'build', 'build-plugin.mjs')
    edits.push({
      file: buildScript,
      apply() {
        const lines = readText(this.file).split('\n')
        const row = lines.findIndex((l) => l.includes(`name: '${pkg.name}'`) && l.includes("version: '"))
        if (row < 0) throw new Error(`${rel(buildScript)} 中未找到 ${pkg.name} 的表行`)
        lines[row] = lines[row].replace(/(version: ')[^']+(')/, `$1${next}$2`)
        writeText(this.file, lines.join('\n'))
      },
      note: `SKILL_PACKAGES 表行 ${pkg.version} -> ${next}`,
    })
  }

  /* 3. workbench：contract.mjs 的 PACKAGE_VERSION（<bridge>/src/mcp/contract.mjs）
   *    产物布局：dir = projects/<bridge>/artifacts/plugin/<pkg>/，退两级（plugin →
   *    artifacts）再退一级到 projects/<bridge>/，然后进 src/mcp/。
   *    源码布局（capyclaw）：dir = projects/<bridge>/workbench 自身即项目根；
   *    该包没有 contract.mjs，版本真源只有 package.json（分支 1 已改），显式跳过。
   *    早期版本只写了一次 dirname，解析成 projects/<bridge>/artifacts/src/mcp/contract.mjs
   *    （不存在），于是 workbench 被静默跳过、版本号原地不动。 */
  if (pkg.name === `@capyclaw/${bridge}-workbench`) {
    const projectDir = isGeneratedArtifact ? path.resolve(path.dirname(dir), '..', '..') : dir
    const contractFile = path.join(projectDir, 'src', 'mcp', 'contract.mjs')
    if (fs.existsSync(contractFile)) {
      edits.push({
        file: contractFile,
        apply() {
          writeText(this.file, readText(this.file).replace(
            /(export const PACKAGE_VERSION = ')[^']+(')/, `$1${next}$2`))
        },
        note: `PACKAGE_VERSION ${pkg.version} -> ${next}`,
      })
    } else if (isGeneratedArtifact) {
      /* 找不到版本源时必须显式报错：静默跳过会让「内容已变、版本没变」的包
       * 在发布时被判同版本漂移（npm 拒绝重发同版本同内容的包）。
       * 源码布局无 contract.mjs 属正常（版本真源仅 package.json），不报错。 */
      throw new Error(`${pkg.name}: 找不到版本源 ${rel(contractFile)}（期望 projects/<bridge>/src/mcp/contract.mjs）`)
    }

    /* 3.5 项目 package.json 的 version 是同一事实的副本。
     *     没人读它并不代表可以漂：仓库里出现 2.0.0 / 0.2.2 这种旧数字，
     *     排查问题时会被误当成当前版本（守卫见 scripts/test/single-source.test.mjs）。
     *     源码布局下项目根即 dir，分支 1 已改同一份 package.json，不重复编辑。 */
    const projectPkg = path.join(projectDir, 'package.json')
    if (projectDir !== dir && fs.existsSync(projectPkg)) {
      const current = JSON.parse(readText(projectPkg)).version
      if (current !== next) {
        edits.push({
          file: projectPkg,
          apply() {
            const json = JSON.parse(readText(this.file))
            json.version = next
            writeText(this.file, JSON.stringify(json, null, 2) + '\n')
          },
          note: `package.json 版本 ${current} -> ${next}`,
        })
      }
    }
  }

  /* 3.6 editor 成员包：build-plugin.mjs 的 editorPackage 块版本字面量。
   *    UI 线独立 semver（不跟 workbench 锁步）——bump editor 只动这一处，
   *    兼容判定走契约 major，不走包版本相等。块内多行，先取块再替换 version。 */
  if (pkg.name === `@capyclaw/${bridge}-editor` && bridge) {
    const buildScript = path.join(ROOT, 'layers/l3-suites', bridge, 'build', 'build-plugin.mjs')
    if (fs.existsSync(buildScript)) {
      edits.push({
        file: buildScript,
        apply() {
          const text = readText(this.file)
          const blockRe = /(editorPackage:\s*\{[\s\S]*?\n\s*\},)/
          const block = blockRe.exec(text)?.[1]
          if (!block) throw new Error(`${rel(buildScript)} 中未找到 editorPackage 块`)
          const nextBlock = block.replace(/(\bversion:\s*')[^']+(')/, `$1${next}$2`)
          if (nextBlock === block) throw new Error(`${rel(buildScript)} editorPackage 块中未找到 version 字面量`)
          writeText(this.file, text.replace(blockRe, nextBlock))
        },
        note: `editorPackage.version ${pkg.version} -> ${next}`,
      })
    } else {
      throw new Error(`${pkg.name}: 找不到版本源 ${rel(buildScript)}（期望 projects/<bridge>/build/build-plugin.mjs）`)
    }
  }

  /* 4. suite：build-plugin.mjs 的版本源（包外壳与 dsh-suite.json 都由它派生）。
   *    两种写法都要认：
   *      suiteVersion: '2.5.5'            —— 直接写在 config 里（canvas/browser）
   *      const SUITE_VERSION = '2.5.5'    —— 提成常量、config 引用它（ppt）
   *    只认前者会让「改成常量」的 bridge 在 bump 时静默失败（2026-11-10 实测）。 */
  if (pkg.dsh?.suite && isGeneratedArtifact && bridge) {
    const buildScript = path.join(ROOT, 'layers/l3-suites', bridge, 'build', 'build-plugin.mjs')
    if (fs.existsSync(buildScript)) {
      edits.push({
        file: buildScript,
        apply() {
          const text = readText(this.file)
          const inline = /(\bsuiteVersion:\s*')[^']+(')/
          const constant = /(\bconst SUITE_VERSION\s*=\s*')[^']+(')/
          const pattern = constant.test(text) ? constant : inline
          const nextText = text.replace(pattern, `$1${next}$2`)
          if (nextText === text) throw new Error(`${rel(buildScript)} 中未找到 suiteVersion / SUITE_VERSION 声明`)
          writeText(this.file, nextText)
        },
        note: `suiteVersion ${pkg.version} -> ${next}`,
      })
    }
  }

  return edits
}

/** sync-refs：重写所有 dsh-suite.json / services.json 中对本仓包的 ^ 引用。 */
function planSyncRefs() {
  const versions = new Map() // npm 名 / 目录名 -> 本地当前版本
  for (const dir of allPublishableDirs()) {
    const pkg = pkgOf(dir)
    versions.set(pkg.name, pkg.version)
    versions.set(pkg.name.split('/').pop(), pkg.version)
  }
  const manifests = []
  const walk = (base) => {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (['node_modules', '.git', 'dist', 'archive'].includes(entry.name)) continue
      const full = path.join(base, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name === 'dsh-suite.json' || entry.name === 'services.json') manifests.push(full)
      /* 注意：不能跳过 artifacts/plugin ——三个 suite 的 dsh-suite.json（引用的主要消费方）就在其中 */
    }
  }
  for (const base of ['layers', 'layers/l3-suites', 'layers/l4-shell', 'tooling/tools']) walk(path.join(ROOT, base))

  const edits = []
  for (const file of manifests) {
    const raw = readText(file)
    const json = JSON.parse(raw)
    const changes = []
    const visit = (node) => {
      if (!node || typeof node !== 'object') return
      for (const [key, val] of Object.entries(node)) {
        if (val && typeof val === 'object' && typeof val.version === 'string' && versions.has(key)) {
          const want = '^' + versions.get(key)
          if (val.version !== want) {
            changes.push(`${key} ${val.version} -> ${want}`)
            val.version = want
          }
        }
        visit(val)
      }
    }
    visit(json)
    if (!changes.length) continue
    edits.push({
      file,
      note: changes.join(', '),
      apply: () => writeText(file, JSON.stringify(json, null, 2) + '\n'),
    })
  }
  return edits
}

async function main() {
  if (SYNC_REFS) {
    const edits = planSyncRefs()
    if (!edits.length) { console.log('· 所有引用已跟踪本地版本，无需更新'); return }
    console.log(`sync-refs 计划（${edits.length} 个文件${WRITE ? '' : '，dry-run'}）：`)
    for (const edit of edits) {
      console.log(`  ${rel(edit.file)}: ${edit.note}`)
      if (WRITE) edit.apply()
    }
    if (WRITE) console.log('\n已落盘。记得 npm run build（lock 会随之更新）。')
    return
  }

  const levelOrSet = args.find((a) => a === 'patch' || a === 'minor' || a === 'major')
  const setIdx = args.indexOf('--set')
  const explicit = setIdx >= 0 ? args[setIdx + 1] : null
  if (!explicit && !levelOrSet) return usage()

  let targets
  if (ALL) targets = allPublishableDirs()
  else {
    const { packageDirIndex } = await import('../lib/publish-set.mjs')
    const idx = packageDirIndex()
    const dir = idx.get(positional[0])
    if (!dir) {
      /* 把候选打出来：此前只报"未找到包"，纯库（portal/state-service 这类无 dsh
       * 字段的）漏在 SUPPORT_LIBS 里时，人只能猜为什么找不到。 */
      const names = [...new Set([...idx.keys()].filter((one) => one.includes('/')))].sort()
      console.error(`未找到包 ${positional[0]}（可用 npm 名或目录名）`)
      console.error(`候选 ${names.length} 个：${names.join(', ')}`)
      process.exitCode = 1
      return
    }
    targets = [dir]
  }

  const allEdits = []
  for (const dir of targets) {
    const pkg = pkgOf(dir)
    const next = nextVersion(pkg.version, levelOrSet, explicit)
    if (next === pkg.version) { console.log(`· ${pkg.name} 已是 ${next}，跳过`); continue }
    const edits = planBump(dir, next)
    console.log(`${pkg.name} ${pkg.version} -> ${next}${WRITE ? '' : '（dry-run）'}`)
    for (const edit of edits) {
      console.log(`  ${rel(edit.file)}: ${edit.note}`)
      if (WRITE) edit.apply()
    }
    allEdits.push(...edits)
  }
  if (WRITE && allEdits.length) {
    console.log(`\n已落盘 ${allEdits.length} 处。下一步：npm run build（重生成 lock/契约）→ npm run gen-registry。`)
  }
}

main().catch((error) => {
  console.error('bump 异常:', error.message)
  process.exitCode = 1
})
