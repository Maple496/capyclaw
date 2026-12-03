#!/usr/bin/env node
/**
 * 产物回收：把「只在本地有用」的东西清掉，避免 dist/ 与各类 dist 目录无界增长。
 *
 * 五类目标（可多选；默认 dry-run，必须 --yes 才真正删除）：
 *   --verification [--keep N]  dist/verification/<run> 保留最新 N 次（默认 3）
 *   --runtime                  dist/runtime/<bridge>/ 下的状态目录与图片全清，
 *                              只留 bridge 根级 *.json（bench 基线）
 *   --source [--keep N]        dist/source 整源包保留最新 N 份（默认 1，与 packSource 一致）
 *   --plugins [--keep N]       artifacts/dist、artifacts/publish、C/dist 每个插件名保留最新 N 个版本（默认 1），
 *                              清完自动重建根 index.json
 *
 * 用法：
 *   node scripts/release/clean.mjs --verification --runtime          # 只看计划
 *   node scripts/release/clean.mjs --all --yes                       # 真删
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CLASS_IDS, classDir } from '../../tooling/tools/capyclaw-plugin-release/lib/classes.mjs'
import { buildIndex, DEFAULT_OUT } from '../../tooling/tools/capyclaw-plugin-release/lib/index.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SOURCE_ROOT = DEFAULT_OUT || ROOT

const PLUGIN_ZIP = /^(.+)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\.zip$/

/** 按名字（时间戳）倒序保留最新 keep 个，返回应删除的名字。 */
export function pickOldestByName(entries, keep) {
  if (!Number.isInteger(keep) || keep < 0) keep = 0
  return [...entries]
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
    .slice(keep)
    .map((entry) => entry.name)
}

/** 插件 zip：按包名分组，每组保留 mtime 最新的 keep 个版本。 */
export function pickOldPluginZips(entries, keep = 1) {
  if (!Number.isInteger(keep) || keep < 1) keep = 1
  const groups = new Map()
  for (const entry of entries) {
    const match = PLUGIN_ZIP.exec(entry.name)
    if (!match) continue
    if (!groups.has(match[1])) groups.set(match[1], [])
    groups.get(match[1]).push(entry)
  }
  const stale = []
  for (const group of groups.values()) {
    group.sort((a, b) => b.mtime - a.mtime)
    for (const entry of group.slice(keep)) stale.push(entry.name)
  }
  return stale.sort()
}

/** dist/runtime/<bridge>/ 下所有非 *.json 条目（目录连同内容）都算可回收。 */
export function pickRuntimeJunk(entries) {
  return entries.filter((entry) => !(entry.isFile && entry.name.endsWith('.json'))).map((entry) => entry.name)
}

function readEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      isFile: entry.isFile(),
      isDirectory: entry.isDirectory(),
      mtime: fs.statSync(path.join(dir, entry.name)).mtimeMs,
    }))
  } catch {
    return []
  }
}

function sizeOf(target) {
  let total = 0
  let stat
  try { stat = fs.statSync(target) } catch { return 0 }
  if (stat.isFile()) return stat.size
  let entries = []
  try { entries = fs.readdirSync(target, { withFileTypes: true }) } catch { return 0 }
  for (const entry of entries) total += sizeOf(path.join(target, entry.name))
  return total
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)}MB`

export function planClean({ keep = {}, kinds }) {
  const plan = []
  const add = (kind, dir, names, reason) => {
    for (const name of names) {
      const target = path.join(dir, name)
      plan.push({ kind, target, name, reason, size: sizeOf(target) })
    }
  }

  if (kinds.verification) {
    const dir = path.join(SOURCE_ROOT, 'dist', 'verification')
    add('verification', dir, pickOldestByName(readEntries(dir), keep.verification ?? 3), '旧一次验证运行的证据与日志')
  }
  if (kinds.runtime) {
    const base = path.join(SOURCE_ROOT, 'dist', 'runtime')
    for (const bridge of readEntries(base).filter((entry) => entry.isDirectory)) {
      const dir = path.join(base, bridge.name)
      add('runtime', dir, pickRuntimeJunk(readEntries(dir)), `${bridge.name} 的调试/测试运行时状态`)
    }
  }
  if (kinds.source) {
    const dir = path.join(SOURCE_ROOT, 'dist', 'source')
    const entries = readEntries(dir).filter((entry) => /^dsh-plugin-source-.*\.zip$/.test(entry.name))
    add('source', dir, pickOldestByName(entries, keep.source ?? 1), '旧整源包快照')
  }
  if (kinds.plugins) {
    for (const cls of CLASS_IDS) {
      const dir = classDir(SOURCE_ROOT, cls)
      add('plugins', dir, pickOldPluginZips(readEntries(dir), keep.plugins ?? 1), `同一插件的旧版本 zip（${cls} 类）`)
    }
  }
  return plan
}

function usage() {
  console.log(`
产物回收（默认 dry-run）

用法: node scripts/release/clean.mjs <目标…> [--keep N] [--yes]

目标:
  --verification   清 dist/verification 旧运行（--keep，默认 3）
  --runtime        清 dist/runtime 状态目录（保留 bridge 根级 *.json）
  --source         清旧整源包（--keep，默认 1）
  --plugins        每个插件只留最新 N 个版本（--keep，默认 1；扫 artifacts/dist、artifacts/publish、C/dist），并重建 index.json
  --all            以上全部

  --keep N         覆盖本次所有目标的保留数
  --yes            真正删除；不加则只打印计划
`)
}

function parseArgs(argv) {
  const kinds = { verification: false, runtime: false, source: false, plugins: false }
  const keep = {}
  let yes = false
  let keepAll
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { usage(); process.exit(0) }
    else if (arg === '--all') for (const key of Object.keys(kinds)) kinds[key] = true
    else if (arg === '--verification') kinds.verification = true
    else if (arg === '--runtime') kinds.runtime = true
    else if (arg === '--source') kinds.source = true
    else if (arg === '--plugins') kinds.plugins = true
    else if (arg === '--yes') yes = true
    else if (arg === '--keep') keepAll = Number(argv[++i])
    else if (arg.startsWith('--keep=')) keepAll = Number(arg.slice('--keep='.length))
    else throw new Error(`未知参数: ${arg}`)
  }
  if (keepAll !== undefined) {
    if (!Number.isInteger(keepAll) || keepAll < 0) throw new Error(`--keep 必须是非负整数: ${keepAll}`)
    for (const key of Object.keys(kinds)) keep[key] = keepAll
  }
  return { kinds, keep, yes }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`✗ ${error.message}`)
    usage()
    process.exit(1)
  }
  const selected = Object.entries(options.kinds).filter(([, enabled]) => enabled).map(([key]) => key)
  if (!selected.length) {
    usage()
    process.exit(1)
  }

  const plan = planClean(options)
  if (!plan.length) {
    console.log(`✓ 无可回收产物（${selected.join(' / ')}）`)
    process.exit(0)
  }

  let freed = 0
  let current = null
  for (const item of plan) {
    if (item.kind !== current) {
      current = item.kind
      console.log(`\n· ${current}`)
    }
    freed += item.size
    console.log(`  ${options.yes ? '删' : '将删'} ${path.relative(ROOT, item.target)}  ${mb(item.size)}  （${item.reason}）`)
  }
  console.log(`\n合计 ${plan.length} 项 / ${mb(freed)}；${options.yes ? '已执行' : 'dry-run——加 --yes 执行'}`)

  if (options.yes) {
    for (const item of plan) fs.rmSync(item.target, { recursive: true, force: true })
    if (options.kinds.plugins) {
      const index = buildIndex(SOURCE_ROOT)
      console.log(`✓ 已重建 index.json（${index.plugins.length} 条）`)
    }
  }
}
