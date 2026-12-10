#!/usr/bin/env node
/**
 * 输出位置闸：产物各有归处。
 *
 * 约定（源根 = 仓库根）：
 *   1. 分发 zip 只允许在 `<类>/dist/`（artifacts/dist、artifacts/publish、artifacts/publish-c、mirror/dist）与 `dist/source/`；
 *   2. 源索引只有一份：仓库根 `index.json`；
 *   3. 仓库根 `dist/` 只放跨类的东西：`source/`、`verification/`、`runtime/`、`suites/`、`release/`；
 *   4. 仓根不允许 `release/`，其它位置不允许散落 zip/tgz；
 *   5. 新鲜度：`index.json` 与整源包不得早于最新插件 zip。
 *
 * 用法：node scripts/checks/check-output-locations.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CLASS_IDS, LEGACY_V1_DIR, classDir } from '../../tooling/tools/capyclaw-plugin-release/lib/classes.mjs'
import { isResearchInputDir } from '../lib/output-locations.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIST = path.join(ROOT, 'dist')
const CLASS_DIRS = CLASS_IDS.map((cls) => classDir(ROOT, cls))
/**
 * 额外的合法产物根：D 是「公共基建收敛」的独立分发单元，自带 official/dist/index.json，
 * 不打进仓库根 index.json（同名包在 B 里还有一份旧形态，避免索引里出现重名）。
 */
const EXTRA_DIST_DIRS = [path.join(ROOT, 'mirror', 'dist')]
const ALLOWED_DIST_DIRS = [...CLASS_DIRS, ...EXTRA_DIST_DIRS]
/* `suites` 是 C 段拼装产物的稳定入口：真身是 artifacts/suites（junction），
 * 但 release 流水线（scripts/release/release.mjs 的 assemble 步）、
 * tooling/build/suite-fingerprint.mjs 与发布 CLI 都按 `dist/suites/<bridge>/package` 读它，
 * 属于约定布局而非散落产物。 */
/* `release` 是 `npm run release:framework` 的固定输出（scripts/release/release-framework.mjs
 * 的 DIST 常量）：框架 tarball + 发版证据 JSON。目录已被 git 忽略，属于约定布局而非散落产物。 */
const SHARED_ENTRIES = new Set(['source', 'runtime', 'verification', 'suites', 'release', LEGACY_V1_DIR])
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.zcode', '.venv', 'venv', '__pycache__', '.cache', '.nyc_output', 'coverage',
])
// Research inputs may contain upstream source snapshots and their original archives;
// they are not capyclaw distribution artifacts. Keep all other archive locations gated.
const ARCHIVE_RE = /\.(zip|tgz)$/i

const errors = []
const rel = (file) => path.relative(ROOT, file).replace(/\\/g, '/')
const isClassDir = (full) => ALLOWED_DIST_DIRS.some((dir) => path.resolve(dir) === path.resolve(full))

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
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (dir === ROOT && entry.name === 'dist') continue          // 共享产物根，单独校验
    if (isResearchInputDir(full, ROOT)) continue                // 第三方源码/原始压缩包研究输入，不是本仓分发物
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      if (isClassDir(full)) continue                              // <类>/dist：本类是允许的
      if (entry.name === 'dist') {
        errors.push(`发现未归类的 dist/ 目录: ${rel(full)}（产物应在 artifacts/dist、artifacts/publish、artifacts/publish-c，或 mirror/dist）`)
        continue
      }
      scanOutsideDist(full)
    } else if (entry.isFile() && ARCHIVE_RE.test(entry.name)) {
      errors.push(`发现散落的分发压缩包: ${rel(full)}（只能放 artifacts/dist、artifacts/publish、artifacts/publish-c 或 dist/source）`)
    }
  }
}

if (fs.existsSync(path.join(ROOT, 'release'))) {
  errors.push('仓根存在 release/（整源包应放 dist/source/）')
}

scanOutsideDist(ROOT)

/* 1. 各类别产物目录只允许 zip */
for (const [i, dir] of CLASS_DIRS.entries()) {
  if (!fs.existsSync(dir)) continue
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !ARCHIVE_RE.test(entry.name)) {
      errors.push(`${CLASS_IDS[i]}/dist/ 只允许插件 zip: ${entry.name}`)
    }
  }
}

/* 2. 仓库根 dist/ 只允许共享产物 */
if (fs.existsSync(DIST)) {
  for (const entry of fs.readdirSync(DIST, { withFileTypes: true })) {
    if (!SHARED_ENTRIES.has(entry.name)) {
      errors.push(`dist/ 顶层出现未约定产物: ${entry.name}（dist/ 只放 source/ verification/ runtime/ suites/ release/）`)
    }
  }
  if (fs.existsSync(path.join(DIST, LEGACY_V1_DIR))) {
    errors.push(`dist/${LEGACY_V1_DIR}/ 是旧布局（已改为 <类>/dist）——先跑 npm run release-all 自动迁移`)
  }
}

/* 3. 新鲜度：index.json 与整源包不早于最新插件 zip */
const newestPlugin = CLASS_DIRS
  .map((dir) => newestZipMtime(dir))
  .filter((time) => time !== null)
  .reduce((newest, time) => (newest === null || time > newest ? time : newest), null)

const indexFile = path.join(ROOT, 'index.json')
if (newestPlugin !== null) {
  if (!fs.existsSync(indexFile)) {
    errors.push('仓库根缺少 index.json（源索引）——先跑 npm run release-index')
  } else if (fs.statSync(indexFile).mtimeMs + 1000 < newestPlugin) {
    errors.push('index.json 早于最新插件 zip（索引不含新包）——先跑 npm run release-index')
  }
  const newestSource = newestZipMtime(path.join(DIST, 'source'))
  if (newestSource !== null && newestSource + 1000 < newestPlugin) {
    errors.push('dist/source 整源包早于最新插件 zip（交付的整源包是旧的）——先跑 npm run release-source')
  }
}

if (errors.length) {
  console.error('✗ 输出位置不统一：')
  for (const error of errors) console.error(`  - ${error}`)
  process.exitCode = 1
} else {
  console.log('✓ 输出位置统一：插件 zip 在 artifacts/dist、artifacts/publish、artifacts/publish-c、mirror/dist，index.json 在仓库根，dist/ 只放 source/ verification/ runtime/ suites/ release/；索引与整源包不早于最新 zip')
}
