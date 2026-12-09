/**
 * 可复现构建的公共工具：构建时间戳与目录树指纹。
 *
 * 规则（P0）：
 *   - 产物里任何时间字段只能来自 buildTimestamp()，不得直接 new Date()；
 *   - 设置了 SOURCE_DATE_EPOCH 时，时间戳完全由它决定（两次构建必然一致）；
 *   - 未设置时回落当前时间（本机手跑需要知道产物是哪次构建的），
 *     因此「可复现」的判定必须显式钉 SOURCE_DATE_EPOCH，见 scripts/checks/check-repro.mjs。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 解析 SOURCE_DATE_EPOCH（秒）。未设置或空串返回 null。 */
export function resolveBuildEpoch(raw = process.env.SOURCE_DATE_EPOCH) {
  const value = raw == null ? '' : String(raw).trim()
  if (value === '') return null
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(`SOURCE_DATE_EPOCH 非法（必须是 >=0 的秒数）: ${JSON.stringify(raw)}`)
  }
  return Math.floor(seconds)
}

/** 产物时间戳：有 SOURCE_DATE_EPOCH 用它，否则回落当前时间。 */
export function buildTimestamp(raw = process.env.SOURCE_DATE_EPOCH) {
  const seconds = resolveBuildEpoch(raw)
  return new Date(seconds === null ? Date.now() : seconds * 1000).toISOString()
}

const DEFAULT_IGNORE = new Set(['.git', '.DS_Store', 'Thumbs.db'])

function toPosix(rel) {
  return rel.split(path.sep).join('/')
}

/**
 * 目录树指纹：按相对路径排序后逐项算 sha256（文件）、记录链接目标（符号链接）。
 * 返回 { rows, digest }，rows 形如 { path, kind, size, sha256 }。
 */
export function treeManifest(dir, options = {}) {
  const ignore = options.ignore instanceof Set ? options.ignore : new Set(options.ignore || [])
  const rows = []

  const walk = (current) => {
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    const sorted = entries.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of sorted) {
      if (DEFAULT_IGNORE.has(entry.name) || ignore.has(entry.name)) continue
      const abs = path.join(current, entry.name)
      const rel = toPosix(path.relative(dir, abs))
      let stat
      try {
        stat = fs.lstatSync(abs)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) {
        const target = toPosix(fs.readlinkSync(abs))
        rows.push({ path: rel, kind: 'symlink', size: 0, sha256: sha256Text(`link:${target}`) })
        continue
      }
      if (stat.isDirectory()) {
        walk(abs)
        continue
      }
      if (!stat.isFile()) continue
      rows.push({ path: rel, kind: 'file', size: stat.size, sha256: sha256File(abs) })
    }
  }

  if (fs.existsSync(dir)) walk(dir)
  rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { rows, digest: manifestDigest(rows) }
}

export function manifestDigest(rows) {
  return sha256Text(JSON.stringify(rows.map(({ path: p, kind, size, sha256 }) => [p, kind, size, sha256])))
}

export function sha256File(file) {
  const hash = createHash('sha256')
  hash.update(fs.readFileSync(file))
  return hash.digest('hex')
}

export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 两份指纹的差异摘要（供闸口打印；最多列 limit 条）。 */
export function diffManifests(left, right, limit = 20) {
  const map = new Map(left.rows.map((row) => [row.path, row]))
  const diffs = []
  for (const row of right.rows) {
    const prev = map.get(row.path)
    if (!prev) diffs.push({ path: row.path, reason: 'only-in-right' })
    else if (prev.sha256 !== row.sha256) diffs.push({ path: row.path, reason: 'content' })
    map.delete(row.path)
  }
  for (const [p] of map) diffs.push({ path: p, reason: 'only-in-left' })
  return { total: diffs.length, shown: diffs.slice(0, limit) }
}