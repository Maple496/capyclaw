#!/usr/bin/env node
/**
 * 基石层基准：旧实现（15 份独立 provider） vs 新规则（foundation ABI）。
 *
 * 每个数字来自独立子进程实测；报告同时输出 JSON 与 Markdown 表格。
 * 用法：node scripts/bench/foundation-bench.mjs [--runs 5]
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const WORKER = path.join(HERE, 'foundation-worker.mjs')
const OUT_DIR = path.join(ROOT, 'docs', 'reports')

const runsArg = process.argv.indexOf('--runs')
const RUNS = Number(runsArg > 0 ? process.argv[runsArg + 1] : (process.env.BENCH_RUNS || 5))

function runOnce(mode) {
  const stdout = execFileSync(process.execPath, [WORKER, mode], {
    encoding: 'utf8',
    timeout: 120000,
    cwd: ROOT,
  })
  const line = stdout.trim().split('\n').filter(Boolean).pop()
  return JSON.parse(line)
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return {
    min: Number(sorted[0].toFixed(3)),
    median: Number(median.toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
  }
}

function discoverSkillPackages() {
  const out = []
  for (const bridge of ['browser', 'canvas', 'ppt']) {
    const dir = path.join(ROOT, 'layers/l3-suites', bridge, 'artifacts', 'plugin')
    if (!fs.existsSync(dir)) continue
    for (const name of fs.readdirSync(dir)) {
      if (!name.includes('-skill-')) continue
      const pkgDir = path.join(dir, name)
      const skillsDir = path.join(pkgDir, 'skills')
      if (!fs.existsSync(path.join(pkgDir, 'package.json')) || !fs.existsSync(skillsDir)) continue
      const skill = fs.readdirSync(skillsDir).find((item) => fs.existsSync(path.join(skillsDir, item, 'SKILL.md')))
      if (!skill) continue
      const contractDir = path.join(pkgDir, 'contract')
      const contract = fs.existsSync(contractDir)
        ? fs.readdirSync(contractDir).find((file) => file.endsWith('.json')) || null
        : null
      out.push({ name, pkgDir, skill, contract })
    }
  }
  return out
}

function footprint() {
  const packages = discoverSkillPackages()
  const legacyIndex = fs.readFileSync(path.join(HERE, 'fixtures', 'legacy', 'index.mjs'), 'utf8')
  const legacyProvider = fs.readFileSync(path.join(HERE, 'fixtures', 'legacy', 'provider.mjs'), 'utf8')
  let oldBytes = 0
  let oldLines = 0
  let newBytes = 0
  let newLines = 0
  for (const item of packages) {
    /* 旧实现 = 每包一份 index.mjs + provider.mjs；迁移后文件已删除，
     * 用冻结夹具的等价字节数重放（provider 为原文件，index 为同构参数化版本）。 */
    oldBytes += Buffer.byteLength(legacyIndex) + Buffer.byteLength(legacyProvider)
    oldLines += legacyIndex.split('\n').length + legacyProvider.split('\n').length
    const pluginFile = path.join(item.pkgDir, 'plugin.mjs')
    if (!fs.existsSync(pluginFile)) continue
    const text = fs.readFileSync(pluginFile, 'utf8')
    newBytes += Buffer.byteLength(text)
    newLines += text.split('\n').length
  }
  return { packages: packages.length, oldBytes, oldLines, newBytes, newLines }
}

const results = { generatedAt: new Date().toISOString(), node: process.version, platform: process.platform, runs: RUNS, modes: {} }
for (const mode of ['old', 'new']) {
  const samples = []
  for (let i = 0; i < RUNS; i++) samples.push(runOnce(mode))
  const fields = ['importMs', 'registerMs', 'readMs', 'totalMs', 'heapMB']
  results.modes[mode] = { samples, stats: {} }
  for (const field of fields) {
    results.modes[mode].stats[field] = stats(samples.map((sample) => sample[field]))
  }
  results.modes[mode].providers = samples[0].providers
  results.modes[mode].skills = samples[0].skills
  results.modes[mode].packages = samples[0].packages
}

results.fault = {
  old: runOnce('fault-old'),
  new: runOnce('fault-new'),
}
results.footprint = footprint()
results.delta = {
  totalMs: Number((results.modes.new.stats.totalMs.median - results.modes.old.stats.totalMs.median).toFixed(3)),
  heapMB: Number((results.modes.new.stats.heapMB.median - results.modes.old.stats.heapMB.median).toFixed(3)),
  sourceBytes: results.footprint.newBytes - results.footprint.oldBytes,
  sourceLines: results.footprint.newLines - results.footprint.oldLines,
}

fs.mkdirSync(OUT_DIR, { recursive: true })
fs.writeFileSync(path.join(OUT_DIR, 'foundation-benchmark.json'), JSON.stringify(results, null, 2) + '\n')

const pct = (next, prev) => `${prev === 0 ? 'n/a' : ((next - prev) / prev * 100).toFixed(1)}%`
const table = [
  '| 指标 | 旧实现（中位数） | 新规则（中位数） | 变化 |',
  '|---|---:|---:|---:|',
  `| 15 包就绪总耗时 | ${results.modes.old.stats.totalMs.median} ms | ${results.modes.new.stats.totalMs.median} ms | ${pct(results.modes.new.stats.totalMs.median, results.modes.old.stats.totalMs.median)} |`,
  `| 模块导入 | ${results.modes.old.stats.importMs.median} ms | ${results.modes.new.stats.importMs.median} ms | ${pct(results.modes.new.stats.importMs.median, results.modes.old.stats.importMs.median)} |`,
  `| 注册 | ${results.modes.old.stats.registerMs.median} ms | ${results.modes.new.stats.registerMs.median} ms | ${pct(results.modes.new.stats.registerMs.median, results.modes.old.stats.registerMs.median)} |`,
  `| list+get | ${results.modes.old.stats.readMs.median} ms | ${results.modes.new.stats.readMs.median} ms | ${pct(results.modes.new.stats.readMs.median, results.modes.old.stats.readMs.median)} |`,
  `| 堆占用 | ${results.modes.old.stats.heapMB.median} MB | ${results.modes.new.stats.heapMB.median} MB | ${pct(results.modes.new.stats.heapMB.median, results.modes.old.stats.heapMB.median)} |`,
  `| 源码体积 | ${results.footprint.oldBytes} B | ${results.footprint.newBytes} B | ${pct(results.footprint.newBytes, results.footprint.oldBytes)} |`,
  `| 源码行数 | ${results.footprint.oldLines} | ${results.footprint.newLines} | ${pct(results.footprint.newLines, results.footprint.oldLines)} |`,
].join('\n')

console.log(table)
console.log('\n故障注入：')
console.log(JSON.stringify(results.fault, null, 2))
console.log(`\n原始数据：${path.relative(ROOT, path.join(OUT_DIR, 'foundation-benchmark.json'))}`)
