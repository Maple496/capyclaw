#!/usr/bin/env node
/** Validate published package exports/bin targets before install or release. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createVisibility } from '../lib/visibility.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SKIP = new Set(['node_modules', '.git', 'dist', '.dsh', '.zcode'])
const errors = []
const manifests = []

/* 与 git 索引对齐：被忽略的未准入目录（projects/ink、capyclaw-ink-capture）
 * 仍在磁盘上，但不应参与计数与校验，否则本机与 CI 结果不一致。 */
const visibility = createVisibility(ROOT)

function walk(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  if (entries.some((entry) => entry.isFile() && entry.name === 'package.json')) {
    manifests.push(path.join(dir, 'package.json'))
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP.has(entry.name)) continue
    const child = path.join(dir, entry.name)
    if (!visibility.isVisible(child)) continue
    walk(child)
  }
}

for (const base of ['C/packages', 'C/tools', 'B/official']) walk(path.join(ROOT, base))

function targets(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) targets(item, out)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) targets(item, out)
  return out
}

for (const manifest of manifests) {
  let pkg
  try { pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')) } catch (error) {
    errors.push(`${path.relative(ROOT, manifest)}: JSON 无效: ${error.message}`)
    continue
  }
  const base = path.dirname(manifest)
  const declared = [...targets(pkg.exports), ...targets(pkg.bin)]
  for (const target of declared) {
    if (!target.startsWith('./') || target.includes('*')) continue
    const resolved = path.resolve(base, target)
    if (!resolved.startsWith(base + path.sep) && resolved !== base) {
      errors.push(`${pkg.name || manifest}: 导出越界 ${target}`)
    } else if (!fs.existsSync(resolved)) {
      errors.push(`${pkg.name || manifest}: 导出目标不存在 ${target}`)
    }
  }
}

if (manifests.length === 0) {
  /* 空扫必须失败：0 个包"通过"是假绿，比红更危险。 */
  console.error('包导出校验失败：没有扫描到任何 package.json。')
  console.error('扫描根为 C/packages、C/tools、B/official。若仓库刚做过目录重构，'
    + '多半是 git 索引未更新（visibility 把目录全判成未准入）——先更新索引再跑。')
  process.exitCode = 1
} else if (errors.length) {
  console.error(`包导出校验失败（${errors.length}）:`)
  for (const error of errors) console.error(`- ${error}`)
  process.exitCode = 1
} else {
  console.log(`包导出校验通过：${manifests.length} 个 package.json`)
}
