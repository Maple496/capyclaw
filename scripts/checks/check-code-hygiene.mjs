#!/usr/bin/env node
/**
 * 代码卫生棘轮（2026-12-03 新增）。
 *
 * 评审发现两类「沉默的债」在库里持续增长，但没有闸：
 *   - 空 catch（`catch {}` / `catch (e) {}`）：失败被吞掉，排查时只剩「什么都没发生」；
 *   - 库代码里的 `console.log/debug`：CLI/脚本之外的调试残留。
 *
 * 这里不要求一次清零（很多空 catch 是尽力而为的清理路径，强行加日志反而吵），
 * 只做**只降不升的预算**：数量超过基线就红，改少了请把基线同步改小。
 *
 * 统计范围：layers/** 下的 lib/src/client/workbench，排除 test/tests/bench/vendor/
 * bin/scripts、vendored 的 hershey.js 与 CLI 入口 cli.mjs（那些 console 是产品输出）。
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const BUDGET = {
  emptyCatch: 56,
  console: 60,
}

const root = path.resolve(import.meta.dirname, '../..')
const SKIP_DIRS = new Set(['node_modules', 'test', 'tests', 'bench', 'vendor', 'bin', 'scripts'])
const CODE = /\.(mjs|js|cjs|ts|vue)$/
const files = []

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full)
      continue
    }
    if (!CODE.test(entry.name)) continue
    if (/hershey\.js$|cli\.mjs$/.test(full)) continue
    const posix = full.split(path.sep).join('/')
    if (!/\/(lib|src|client|workbench)\//.test(posix)) continue
    files.push(full)
  }
}

walk(path.join(root, 'layers'))

const counts = { emptyCatch: 0, console: 0 }
const worst = []
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  const emptyCatch = (source.match(/catch\s*(\([^)]*\))?\s*\{\s*\}/g) || []).length
  const consoleCalls = (source.match(/console\.(log|debug)\s*\(/g) || []).length
  counts.emptyCatch += emptyCatch
  counts.console += consoleCalls
  if (emptyCatch || consoleCalls) {
    worst.push({ file: path.relative(root, file).split(path.sep).join('/'), emptyCatch, console: consoleCalls })
  }
}

const over = Object.entries(BUDGET).filter(([key, max]) => counts[key] > max)
if (over.length) {
  console.error('代码卫生预算被突破（只允许下降）：')
  for (const [key, max] of over) console.error(`  - ${key}: ${counts[key]} > ${max}`)
  console.error('\n数量最多的文件：')
  for (const row of worst.sort((a, b) => (b.emptyCatch + b.console) - (a.emptyCatch + a.console)).slice(0, 10)) {
    console.error(`  - ${row.file}  emptyCatch=${row.emptyCatch} console=${row.console}`)
  }
  console.error('\n新增日志请走宿主 logger；空 catch 至少写一句为什么可以吞（或降级）。')
  process.exit(1)
}

console.log(`code hygiene within budget: emptyCatch=${counts.emptyCatch}/${BUDGET.emptyCatch}, `
  + `console=${counts.console}/${BUDGET.console} across ${files.length} files.`)
