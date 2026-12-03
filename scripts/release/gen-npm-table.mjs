#!/usr/bin/env node
/**
 * 生成 npm 包清单：meta/npm-table.md + README 内嵌表格块。
 *
 * 行集合不再手写，唯一来源是仓库事实：
 *   - 构建库：scripts/lib/publish-set.mjs 的 SUPPORT_LIBS
 *   - 可发布插件/基建：tools/capyclaw-plugin-release 的 discoverPlugins()
 *   - 工具链里不声明 dsh.bundle 的两个包（生成器 / 验证器）显式列出
 *
 * 用法：
 *   node scripts/release/gen-npm-table.mjs           # 写回 meta/npm-table.md 与 README 内嵌块
 *   node scripts/release/gen-npm-table.mjs --check   # 只比对，不一致 exit 1
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { discoverPlugins } from '../../tooling/tools/capyclaw-plugin-release/lib/index.mjs'
import { SUPPORT_LIBS } from '../lib/publish-set.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const TABLE_FILE = path.join(ROOT, 'meta', 'npm-table.md')
const README_FILE = path.join(ROOT, 'README.md')
const checkOnly = process.argv.includes('--check')

/** 不声明 dsh.bundle/suite/client 的工具链包（discoverPlugins 不收）。 */
const TOOLCHAIN_PACKAGES = ['tooling/tools/capyclaw-plugin-generator', 'tooling/tools/capyclaw-plugin-validator']

const titles = {
  libs: '### 构建库(layers/ · registry 外单独发布)',
  infra: '### 基建插件(layers/)',
  tools: '### 工具链(tooling/tools/)',
  official: '### 官方插件(layers/l4-shell/)',
  ppt: '### PPT 桥(layers/l3-suites/ppt/)',
  canvas: '### Canvas 桥(layers/l3-suites/canvas/)',
  browser: '### Browser 桥(layers/l3-suites/browser/)',
  wall: '### Wall 桥(layers/l3-suites/wall/)',
  mail: '### Mail 邮件工作台(layers/l3-suites/mail/)',
  capyclaw: '### CapyClaw 顶栏会话标签宿主(layers/l3-suites/capyclaw/)',
  rsp: '### RSP 远程屏幕(layers/l3-suites/rsp/)',
}
const order = ['libs', 'infra', 'tools', 'official', 'ppt', 'canvas', 'browser', 'wall', 'mail', 'capyclaw', 'rsp']

function groupOf(rel) {
  if (SUPPORT_LIBS.includes(rel)) return 'libs'
  if (rel.startsWith('layers/')) return 'infra'
  if (rel.startsWith('tooling/tools/')) return 'tools'
  if (rel.startsWith('layers/l4-shell/')) return 'official'
  /* 直装套件（capyclaw/rsp）的根目录本身可发布，无尾斜杠也要归档。 */
  const bridge = /^A\/projects\/(ppt|canvas|browser|wall|mail|capyclaw|rsp)(\/|$)/.exec(rel)
  return bridge ? bridge[1] : null
}

const dirs = new Set([
  ...SUPPORT_LIBS.map((rel) => path.join(ROOT, rel)),
  ...discoverPlugins(),
  ...TOOLCHAIN_PACKAGES.map((rel) => path.join(ROOT, rel)),
])

const rows = []
for (const dir of dirs) {
  const rel = path.relative(ROOT, dir).split(path.sep).join('/')
  const group = groupOf(rel)
  if (!group) throw new Error(`无法归档的包目录: ${rel}（请在 groupOf 补规则）`)
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  rows.push({ g: group, name: pkg.name, ver: pkg.version, desc: (pkg.description || '').split(/[。;；\n]/)[0].slice(0, 40) })
}

let out = ''
for (const g of order) {
  const groupRows = rows.filter((row) => row.g === g).sort((a, b) => a.name.localeCompare(b.name))
  if (!groupRows.length) continue
  out += `\n${titles[g]}\n\n| 包 | 版本 | 说明 |\n|---|---|---|\n`
  for (const row of groupRows) out += `| [\`${row.name}\`](https://www.npmjs.com/package/${row.name}) | ${row.ver} | ${row.desc || '—'} |\n`
}
const table = out.trimEnd() + '\n'

const readme = fs.readFileSync(README_FILE, 'utf8')
const start = readme.indexOf('<!-- npm-table-start')
const end = readme.indexOf('<!-- npm-table-end -->')
if (start < 0 || end < 0 || end < start) throw new Error('README.md 缺少 npm-table 标记块')
const startLineEnd = readme.indexOf('\n', start) + 1
const nextReadme = readme.slice(0, startLineEnd) + '\n\n' + table.trim() + '\n' + readme.slice(end)

if (checkOnly) {
  const current = fs.existsSync(TABLE_FILE) ? fs.readFileSync(TABLE_FILE, 'utf8') : ''
  const drifted = []
  if (current !== table) drifted.push('meta/npm-table.md')
  if (readme !== nextReadme) drifted.push('README.md 的 npm-table 块')
  if (drifted.length) {
    console.error(`✗ npm 包清单与仓库事实不一致：${drifted.join(' / ')}——请运行 npm run gen-npm-table`)
    process.exitCode = 1
  } else {
    console.log(`npm 包清单一致（${rows.length} 个包）`)
  }
} else {
  fs.writeFileSync(TABLE_FILE, table, 'utf8')
  if (readme !== nextReadme) fs.writeFileSync(README_FILE, nextReadme, 'utf8')
  console.log(`已生成 npm 包清单（${rows.length} 个包 → meta/npm-table.md + README 内嵌块）`)
}
