#!/usr/bin/env node
/**
 * 生成 npm 包清单：meta/npm-table.md + README 内嵌表格块。
 *
 * 2026-12-11 起，npm 上只维护框架包 `@capyclaw/framework`（用户规则，见 AGENTS.md
 * 「仓库定位与 npm 同步范围」）。所以行集合不再从「仓库里有多少可发布包」派生
 * （旧做法：discoverPlugins() + SUPPORT_LIBS），而是固定为框架包一行：
 * 清单跟着发布策略走，不跟着目录数量走。多包时代的历史表见 git 历史。
 *
 * 用法：
 *   node scripts/release/gen-npm-table.mjs           # 写回 meta/npm-table.md 与 README 内嵌块
 *   node scripts/release/gen-npm-table.mjs --check   # 只比对，不一致 exit 1
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const TABLE_FILE = path.join(ROOT, 'meta', 'npm-table.md')
const README_FILE = path.join(ROOT, 'README.md')
const FRAMEWORK_DIR = path.join(ROOT, 'layers/l0-foundation/capyclaw-framework')
const checkOnly = process.argv.includes('--check')

const pkg = JSON.parse(fs.readFileSync(path.join(FRAMEWORK_DIR, 'package.json'), 'utf8'))
// 只有一行，不截断：完整一句说明比 40 字硬切更有用（旧版逐包表才需要短说明）。
const desc = (pkg.description || '').split(/[。\n]/)[0].trim()

const table = [
  '### 框架包（唯一同步到 npm 的产物）',
  '',
  '| 包 | 版本 | 说明 |',
  '|---|---|---|',
  `| [\`${pkg.name}\`](https://www.npmjs.com/package/${pkg.name}) | ${pkg.version} | ${desc || '—'} |`,
  '',
].join('\n')

const readme = fs.readFileSync(README_FILE, 'utf8')
const start = readme.indexOf('<!-- npm-table-start')
const end = readme.indexOf('<!-- npm-table-end -->')
if (start < 0 || end < 0 || end < start) throw new Error('README.md 缺少 npm-table 标记块')
const startLineEnd = readme.indexOf('\n', start) + 1
const nextReadme = readme.slice(0, startLineEnd) + '\n' + table.trim() + '\n' + readme.slice(end)

if (checkOnly) {
  const current = fs.existsSync(TABLE_FILE) ? fs.readFileSync(TABLE_FILE, 'utf8') : ''
  const drifted = []
  if (current !== table) drifted.push('meta/npm-table.md')
  if (readme !== nextReadme) drifted.push('README.md 的 npm-table 块')
  if (drifted.length) {
    console.error(`✗ npm 包清单与仓库事实不一致：${drifted.join(' / ')}——请运行 npm run gen-npm-table`)
    process.exitCode = 1
  } else {
    console.log(`npm 包清单一致（只列框架包 ${pkg.name}@${pkg.version}）`)
  }
} else {
  fs.writeFileSync(TABLE_FILE, table, 'utf8')
  if (readme !== nextReadme) fs.writeFileSync(README_FILE, nextReadme, 'utf8')
  console.log(`已生成 npm 包清单（只列框架包 ${pkg.name}@${pkg.version} → meta/npm-table.md + README 内嵌块）`)
}
