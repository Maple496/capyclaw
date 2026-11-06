#!/usr/bin/env node
/**
 * 输出位置闸：dist/ 是唯一分发产物根。
 *
 * 检查五件事：
 *   1. 仓根没有 release/（整源包已收进 dist/source/）
 *   2. dist/ 之外没有名为 dist/ 的目录（bridge 本地测试/调试残留）
 *   3. dist/ 之外没有 *.zip / *.tgz（分发产物只能在 dist/plugins、dist/source）
 *   4. dist/ 顶层只有约定项：plugins/ index.json source/ suites/ runtime/ verification/
 *   5. 同一份交付里 index.json 与整源包不早于最新插件 zip（防「位置对了但内容是旧的」）
 *
 * 用法：node scripts/check-output-locations.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(ROOT, 'dist')
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.zcode', '.venv', 'venv', '__pycache__', '.cache', '.nyc_output', 'coverage',
])
const DIST_ENTRIES = new Set(['plugins', 'index.json', 'source', 'suites', 'runtime', 'verification'])
const ARCHIVE_RE = /\.(zip|tgz)$/i

const errors = []

const rel = (file) => path.relative(ROOT, file).replace(/\\/g, '/')

/** 目录里最新的 .zip 的 mtime（没有则 null）。 */
function newestZipMtime(dir) {
  let newest = null
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return null }
  for (const entry of entries) {
    if (!entry.isFile() || !ARCHIVE_RE.test(entry.name)) continue
    const time = fs.statSync(path.join(dir, entry.name)).mtimeMs
    if (newest === null || time > newest) newest = time
  }
  return newest
}

function scanOutsideDist(dir) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (dir === ROOT && entry.name === 'dist') continue
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      if (entry.name === 'dist') {
        errors.push(`发现 dist/ 之外的本地产物目录: ${rel(full)}（应统一到仓根 dist/）`)
        continue
      }
      scanOutsideDist(full)
    } else if (entry.isFile() && ARCHIVE_RE.test(entry.name)) {
      errors.push(`发现散落的分发压缩包: ${rel(full)}（只能放 dist/plugins/ 或 dist/source/）`)
    }
  }
}

if (fs.existsSync(path.join(ROOT, 'release'))) {
  errors.push('仓根存在 release/（整源包应放 dist/source/）')
}

scanOutsideDist(ROOT)

if (fs.existsSync(DIST)) {
  for (const entry of fs.readdirSync(DIST, { withFileTypes: true })) {
    if (!DIST_ENTRIES.has(entry.name)) {
      errors.push(`dist/ 顶层出现未约定产物: ${entry.name}`)
    }
  }
  const pluginsDir = path.join(DIST, 'plugins')
  if (fs.existsSync(pluginsDir)) {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !ARCHIVE_RE.test(entry.name)) {
        errors.push(`dist/plugins/ 只允许插件 zip: ${entry.name}`)
      }
    }
  }

  const newestPlugin = newestZipMtime(pluginsDir)
  if (newestPlugin !== null) {
    const indexFile = path.join(DIST, 'index.json')
    if (fs.existsSync(indexFile) && fs.statSync(indexFile).mtimeMs + 1000 < newestPlugin) {
      errors.push('dist/index.json 早于最新插件 zip（索引不含新包）——先跑 npm run release-index')
    }
    const newestSource = newestZipMtime(path.join(DIST, 'source'))
    if (newestSource !== null && newestSource + 1000 < newestPlugin) {
      errors.push('dist/source 整源包早于最新插件 zip（交付的整源包是旧的）——先跑 npm run release-source')
    }
  }
}

if (errors.length) {
  console.error('✗ 输出位置不统一：')
  for (const error of errors) console.error(`  - ${error}`)
  process.exitCode = 1
} else {
  console.log('✓ 输出位置统一：分发产物全部在 dist/（plugins / index.json / source / suites / runtime / verification），且索引与整源包不早于最新插件 zip')
}
