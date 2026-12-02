#!/usr/bin/env node
/**
 * DSH 插件发布 CLI（生产中心侧）。
 *
 *   dsh-release release <name|path>   发布单个插件（规范闸 + 发布闸 + 打 zip）
 *   dsh-release release --all         发布本仓所有「可独立消费」的插件
 *                                     （已被 suite 内嵌的成员不再单独打 zip）
 *   dsh-release index                 只重建 index.json（扫 <类>/dist/*.zip）
 *   dsh-release bundle                把源根打成单一 zip（dist/source/）
 *   dsh-release list                  列出源里有什么
 *   dsh-release verify <源目录|URL>    按 docs/reference/plugin-source-standard.md 校验任意源
 *
 * 选项：--out <源根>（默认仓库根）、--root <dir>、--channel <name>、--json、
 *       --include-embedded（连已内嵌于 suite 的成员一起打 zip，调试用）
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_OUT, REPO_ROOT, buildIndex, discoverPlugins, findAssembledSuite, packSource,
  releasePlugin, resolvePluginDir, readIndex,
} from '../lib/index.mjs'
import { CLASS_IDS } from '../lib/classes.mjs'
import { distributionSurface, migrateLegacyZips } from '../lib/surface.mjs'
import { verifySource } from '../lib/verify.mjs'
import { checkSuiteDir } from '../../../../tooling/build/lib/app-assemble.mjs'

function usage(code = 0) {
  const text = `DSH 插件发布 CLI

用法:
  dsh-release release <插件名|目录>     发布单个插件（自动按类别落 A/B/C）
  dsh-release release --all             发布本仓所有可发布插件，按 A/B/C 分类落盘
  dsh-release index                     重建 index.json
  dsh-release bundle                    把源打成单一 zip
  dsh-release list                      列出源内容
  dsh-release verify <源目录|URL>        按 plugin-source/1 校验任意源

分发分类（dist 下）:
  A 套件类    需要 A 类流水线（build → assemble → 打包），成员已内嵌
  B 独立类    解压即装、独立运行
  C 组件类    被套件清单列为成员，供 A 类流水线拼装；不直接给用户安装

选项:
  --out <dir>         源根（默认仓库根；产物落 <源根>/<类>/dist）
  --root <dir>        生产中心根（默认自动探测）
  --channel <name>    渠道名（默认 stable）
  --json              机器可读输出
`
  ;(code === 0 ? console.log : console.error)(text)
  process.exit(code)
}

function parseArgs(argv) {
  const args = { _: [], out: DEFAULT_OUT, root: REPO_ROOT, channel: 'stable', json: false }
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i]
    if (item === '--out') args.out = path.resolve(argv[++i])
    else if (item === '--root') args.root = path.resolve(argv[++i])
    else if (item === '--channel') args.channel = argv[++i]
    else if (item === '--json') args.json = true
    else if (item === '-h' || item === '--help') usage(0)
    else args._.push(item)
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const command = args._[0]

try {
  if (command === 'release') {
    const target = args._[1]
    /* 三类分发物各归其位（见 lib/surface.mjs）：
     *   A 套件（要拼装）、B 独立插件（解压即装）、C 组件（供 A 类拼装，不直接给用户装）。
     * 单包 release 也按类别落盘：<源根>/<类>/dist。 */
    const surface = distributionSurface({ root: args.root, out: args.out })
    const list = target === '--all'
      ? surface.plugins.map((entry) => ({ item: entry.dir, cls: entry.cls }))
      : target ? [{ item: target, cls: null }] : usage(1)
    const skipped = discoverPlugins.lastSkipped || []
    if (!args.json && target === '--all') {
      const counts = CLASS_IDS.map((cls) => `${cls} ${surface.byClass[cls].length}`).join(' / ')
      console.log(`分发分类：${counts}`)
      if (skipped.length) {
        console.log(`未就绪（未进源，可用 release <路径> 单独看原因）：`)
        for (const item of skipped) {
          console.log(`  · ${item.name}: ${item.reasons[0]}${item.reasons.length > 1 ? ` 等 ${item.reasons.length} 项` : ''}`)
        }
      }
      /* 旧布局（dist/plugins 或 dist/A|B|C）按类别迁入 <类>/dist；旧拼装产物迁入 artifacts。 */
      const migration = migrateLegacyZips({ out: args.out, surface, apply: true })
      if (migration.moved.length) {
        const byClass = CLASS_IDS.map((cls) => `${cls} ${migration.moved.filter((m) => m.cls === cls).length}`).join(' / ')
        console.log(`旧布局产物：已迁入 artifacts/dist、artifacts/publish、artifacts/publish-c 共 ${migration.moved.length} 个 zip（${byClass}）`)
      }
      if (migration.unknown.length) {
        console.log(`  ! 无法归类，留在原目录：${migration.unknown.join(', ')}`)
      }
      if (migration.suitesMoved) {
        console.log('  旧拼装产物：dist/suites → artifacts/suites')
      }
      console.log('')
    }
    /* suite 必须从 C 段拼装产物打包：源码目录里的 dsh-suite.json 用的是仓库相对路径，
     * 直接打 zip 会得到一个解压即断的包（成员不在包里）。
     * 判据是「清单里有没有真实成员目录」，不是「是不是 projects/<id> 桥套件」——
     * capyclaw / rsp 这类**直接源码套件**（layers/l3-suites/<id> 下，成员是 workbench/、file-center/、
     * skill/ 子目录）同样有成员，2026-11-26 就是它们被误从源码目录打包，发出两个
     * 「解压即断」的套件包（suite 成员不在包内: ./workbench, ./file-center）。
     * 拼装产物还必须是最新的——否则打出来的是「上一代成员」，装得上但内容是旧的。 */
    const resolveTarget = (item) => {
      if (typeof item !== 'string') return item
      try {
        const dir = resolvePluginDir(item, { root: args.root })
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
        if (!pkg.dsh?.suite) return dir
        /* 公共插件的 dsh-suite.json 是「自条目」（path 全是 . 或没有 path），从源码目录打包即可。 */
        const manifest = JSON.parse(fs.readFileSync(path.resolve(dir, pkg.dsh.suite), 'utf8'))
        const memberPaths = Object.values(manifest?.packages || {})
          .map((entry) => entry?.path)
          .filter((rel) => rel && rel !== '.' && rel !== './')
        if (!memberPaths.length) return dir
        const assembled = findAssembledSuite(pkg.name, { out: args.out })
        if (!assembled) {
          throw new Error(`${pkg.name} 是套件（清单里有成员目录），必须先从 C 段拼装产物打包——先跑 npm run assemble / assemble:<app>`)
        }
        /* 新鲜度与自包含对两种 app 形态是同一道检查（tooling/build/lib/app-assemble.mjs），
         * 不再按「是不是桥套件」分两支。指纹对不上 ⇒ 打的是旧成员；自包含不过 ⇒
         * 装出来缺件。两者都不许发。 */
        const id = path.basename(path.dirname(assembled))
        const row = checkSuiteDir({ suiteDir: dir, id, out: args.out })
        if (row.status !== 'fresh') {
          const detail = row.status === 'invalid'
            ? `拼装产物不自包含（${row.errors.join('；')}）`
            : `拼装产物已落后于套件源码（${String(row.recordedHash).slice(0, 12)}… ≠ ${String(row.currentHash).slice(0, 12)}…）`
          throw new Error(`${pkg.name} 的${detail}——先跑 npm run assemble:${id}`)
        }
        return assembled
      } catch (error) {
        if (!args.json) console.log(`  ! ${error.message}`)
        return { __error: error.message }
      }
    }
    /* 单包 release 没带类别：按包名查分发面，查不到就按独立类落盘。 */
    const classOfDir = (dir) => {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
        return surface.plugins.find((entry) => entry.name === pkg.name)?.cls || 'B'
      } catch {
        return 'B'
      }
    }
    const resolved = list.map((entry) => ({ ...entry, dir: resolveTarget(entry.item) }))
    const released = []
    const failed = []
    for (const [index, entry] of resolved.entries()) {
      if (entry.dir && typeof entry.dir === 'object' && entry.dir.__error) {
        failed.push({ item: String(entry.item), error: entry.dir.__error })
        continue
      }
      const className = entry.cls || classOfDir(entry.dir)
      try {
        const result = await releasePlugin(entry.dir, { out: args.out, root: args.root, className })
        released.push({
          name: result.pkg.name,
          version: result.pkg.version,
          class: className,
          file: result.outFile,
          assembled: !!result.assembled,
        })
        if (!args.json) {
          console.log(`  ✓ ${result.pkg.name}@${result.pkg.version} → ${path.relative(process.cwd(), result.outFile)}（${className} 类${result.assembled ? '，拼装包' : ''}）`)
        }
      } catch (error) {
        failed.push({ item: String(entry.item), error: error.message })
        if (!args.json) console.error(`  ✗ ${entry.item}\n${String(error.message).split('\n').map((l) => `    ${l}`).join('\n')}`)
      }
    }
    const index = buildIndex(args.out, { channel: args.channel })
    if (args.json) {
      console.log(JSON.stringify({
        released, failed,
        skipped: skipped.map((s) => ({ name: s.name, reasons: s.reasons })),
        classes: Object.fromEntries(CLASS_IDS.map((cls) => [cls, index.plugins.filter((p) => p.class === cls && p.latest).length])),
        index: { plugins: index.plugins.length },
      }, null, 2))
    } else {
      console.log(`\n源索引: ${path.relative(process.cwd(), path.join(args.out, 'index.json'))}（${index.plugins.length} 条）`)
    }
    if (failed.length) process.exitCode = 1
  } else if (command === 'index') {
    const index = buildIndex(args.out, { channel: args.channel })
    console.log(args.json ? JSON.stringify(index, null, 2) : `index.json: ${index.plugins.length} 条插件版本`)
  } else if (command === 'bundle') {
    const result = packSource(args.out)
    console.log(args.json ? JSON.stringify(result, null, 2)
      : `源已打成单一文件: ${path.relative(process.cwd(), result.outFile)}（${result.files} 个文件）`)
  } else if (command === 'list') {
    const index = readIndex(args.out)
    if (args.json) console.log(JSON.stringify(index, null, 2))
    else {
      console.log(`源: ${args.out}（channel ${index.channel}）`)
      for (const p of index.plugins) {
        console.log(`  ${p.latest ? '★' : ' '} [${p.class || '?'}] ${p.name}@${p.version}  dsh ${p.dsh || '?'}  ${p.file}`)
      }
    }
  } else if (command === 'verify') {
    const target = args._[1] || args.out
    const report = await verifySource(target)
    if (args.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      const head = `源: ${report.target}（channel ${report.channel || '?'}）`
      console.log(head)
      for (const item of report.plugins) {
        console.log(`  ${item.ok ? '✓' : '✗'} ${item.name}@${item.version}` +
          (item.error ? '' : '') + `  ${item.file}`)
        for (const err of item.errors) console.log(`      · ${err}`)
      }
      for (const warn of report.warnings) console.log(`  ⚠ ${warn}`)
      for (const err of report.errors.filter((e) => !e.includes(':'))) console.log(`  ✗ ${err}`)
      console.log(report.ok
        ? `\n✓ 源符合 plugin-source/1（${report.plugins.length} 个插件版本）`
        : `\n✗ 源不符合 plugin-source/1（${report.errors.length} 项问题）`)
    }
    if (!report.ok) process.exitCode = 1
  } else {
    usage(command ? 1 : 0)
  }
} catch (error) {
  console.error(`✗ ${error.message}`)
  process.exit(1)
}
