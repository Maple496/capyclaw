/**
 * 从任意 cordis.patch.yml 里删掉「公共基建行」的声明（text 级手术，保留所有注释）。
 *
 * 背景：六行（foundation / tool-host / service-host / asset-service / service-broker /
 * editor-host）从今往后只由 D 类的 @capyclaw/core（以及组件包自己）声明。其它插件
 * 重复声明会同时带来两个后果：
 *   1. 同一个 provider 被多份 bundle 挂载，卸载任一 bundle 时 plugin-manager 的
 *      bundle-in-use 守卫会拦住（因为它声明的行还被别人挂着）；
 *   2. 多份声明之间 config 不一致时，谁先挂载谁赢，行为变得不确定。
 *
 * 用法：node mirror/scripts/strip-infra.mjs <dir>...      （dir 里有 cordis.patch.yml）
 *      node mirror/scripts/strip-infra.mjs --check <dir>...  只报告，不改
 */
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

const INFRA = new Set([
  'capyclaw-foundation',
  'tool-host',
  'service-host',
  'asset-service',
  'service-broker',
  'editor-host',
])

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
const dirs = args.filter((a) => !a.startsWith('--'))

let changed = 0
let remaining = 0

for (const dir of dirs) {
  const file = fs.existsSync(path.join(dir, 'cordis.patch.yml'))
    ? path.join(dir, 'cordis.patch.yml')
    : dir
  if (!fs.existsSync(file)) {
    console.warn(`· 跳过（没有 patch）：${dir}`)
    continue
  }
  const before = fs.readFileSync(file, 'utf8')
  const parsed = YAML.parse(before)
  if (!Array.isArray(parsed)) throw new Error(`${file}: 顶层不是数组`)
  const ids = parsed.flatMap((item) => (item?.insert ?? []).map((row) => row.id))
  const leaked = ids.filter((id) => INFRA.has(id))
  if (!leaked.length) {
    console.log(`· 无需修改：${path.relative(process.cwd(), file)}`)
    continue
  }
  if (checkOnly) {
    console.log(`✗ 仍声明公共行：${path.relative(process.cwd(), file)} → ${leaked.join(', ')}`)
    remaining++
    continue
  }

  // 文本级删除：一行以 "- id: <leaked>" 开头，删到下一个同级 "- id:" 之前
  const lines = before.split('\n')
  const drop = new Set()
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)- id:\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (!m || !INFRA.has(m[2])) continue
    const indent = m[1].length
    let j = i + 1
    while (j < lines.length) {
      const next = lines[j].match(/^(\s*)- id:/)
      if (next && next[1].length <= indent) break
      if (/^\S/.test(lines[j]) && !lines[j].startsWith('-')) break
      j++
    }
    for (let k = i; k < j; k++) drop.add(k)
    i = j - 1
  }
  const out = lines.filter((_, idx) => !drop.has(idx)).join('\n')
  const reparsed = YAML.parse(out)
  const after = reparsed.flatMap((item) => (item?.insert ?? []).map((row) => row.id))
  if (after.some((id) => INFRA.has(id))) throw new Error(`${file}: 删除后仍残留公共行`)
  if (!after.length) throw new Error(`${file}: 删除后一行不剩，需要手工处理`)
  fs.writeFileSync(file, out, 'utf8')
  console.log(`✓ ${path.relative(process.cwd(), file)}：删掉 ${leaked.join(', ')}（剩 ${after.length} 行）`)
  changed++
}

if (checkOnly && remaining) {
  console.error(`\n✗ ${remaining} 个 patch 仍声明公共行`)
  process.exit(1)
}
console.log(`\n完成：改动 ${changed} 个文件${checkOnly ? '（check 模式）' : ''}`)
