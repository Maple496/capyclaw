#!/usr/bin/env node
/**
 * 跨机构建对拍（CI 的 repro-compare 作业用它判红/绿）。
 *
 * 输入：若干份 `check-repro --fingerprint-out` 产出的 JSON（CI 里三套 OS 各一份）。
 * 判定两条，任一不满足即失败：
 *   1) 每份自身必须是「两遍干净构建一致」（passes.length === 2 且 equal === true）——
 *      这是同机确定性，单机由 check-repro 保证，这里防的是「上传了半截/被裁剪的文件」；
 *   2) 所有份之间 passes[0].digest 必须完全相同（该 digest 已覆盖逐文件相对路径 + sha256 +
 *      大小），不一致时用 diffManifests 打印前 N 条差异路径，直接看出是哪类产物在平台间漂移。
 *
 * 平台元数据（node/platform/arch）只打印不参与比较：node 版本由 .nvmrc 钉死，
 * 而 platform 本来就不同；若哪天要收紧到「跨 OS 也完全同字节」，差异会以具体路径暴露出来。
 *
 * 用法：
 *   node scripts/checks/repro-compare.mjs <file|dir>...
 *   目录参数会扫描其中的 *.json（CI 的 download-artifact 每份产物落在一个目录）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { diffManifests } from '../../tooling/build/lib/repro.mjs'

const SCHEMA = 1

/**
 * 把一份指纹 JSON 归一成可比较的形状。结构不对时把原因写进 problems 并返回 null。
 * 注意 passes[0].digest 才是「同一机两遍一致后的产物指纹」，equal===false 时该值仍可用，
 * 但这份文件本身已经代表一次失败，直接判问题。
 */
function normalizeFingerprint(label, raw, problems) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push(`${label}: 不是指纹对象（check-repro --fingerprint-out 的产物）`)
    return null
  }
  if (raw.schema !== SCHEMA) problems.push(`${label}: schema=${JSON.stringify(raw.schema)}，本工具只认 ${SCHEMA}`)
  const passes = Array.isArray(raw.passes) ? raw.passes : []
  if (!passes.length) {
    problems.push(`${label}: passes 为空，不是可用的指纹文件`)
    return null
  }
  const first = passes[0]
  if (!first || typeof first.digest !== 'string' || !first.digest) {
    problems.push(`${label}: passes[0].digest 缺失`)
    return null
  }
  const rows = Array.isArray(first.rows) ? first.rows : []
  if (passes.length < 2) {
    problems.push(`${label}: 只有 ${passes.length} 遍构建（跨机对拍要求 check-repro 跑完两遍，不能用 --once）`)
  }
  if (raw.equal === false) {
    problems.push(`${label}: 该机两遍干净构建不一致（check-repro 已失败），跨机对拍没有意义`)
  }
  return {
    label,
    digest: first.digest,
    files: typeof first.files === 'number' ? first.files : rows.length,
    rows,
    passes: passes.length,
    equal: raw.equal ?? null,
    platform: raw.platform ?? null,
    node: raw.node ?? null,
  }
}

/**
 * 纯函数入口（单测直接喂数组）。entries: [{ label, fingerprint }]。
 * 返回 { ok, results, problems, warnings, baseline, diffs }。
 */
export function compareReproFingerprints(entries, options = {}) {
  const limit = Number.isInteger(options.limit) ? options.limit : 20
  const problems = []
  const warnings = []
  const normalized = []
  for (const entry of entries) {
    const item = normalizeFingerprint(entry.label, entry.fingerprint, problems)
    if (item) normalized.push(item)
  }

  if (!normalized.length) {
    return { ok: false, results: [], problems, warnings, baseline: null, diffs: [] }
  }
  if (normalized.length < 2) {
    warnings.push('只有一个可用指纹，未做跨机对拍')
  }

  const baseline = normalized[0]
  const results = normalized.map((item, index) => ({
    label: item.label,
    digest: item.digest,
    files: item.files,
    platform: item.platform,
    node: item.node,
    same: item.digest === baseline.digest,
    baseline: index === 0,
  }))

  const diffs = []
  for (const item of normalized.slice(1)) {
    if (item.digest === baseline.digest) continue
    let total = null
    let shown = []
    if (baseline.rows.length && item.rows.length) {
      const diff = diffManifests({ rows: baseline.rows }, { rows: item.rows }, limit)
      total = diff.total
      shown = diff.shown
    }
    diffs.push({ label: item.label, baseline: baseline.label, total, shown })
    problems.push(
      `跨机不一致：${item.label} 与基线 ${baseline.label}`
        + (total === null ? '（任一侧缺少 rows，无法逐文件定位）' : `（${total} 处文件差异）`),
    )
  }

  return {
    ok: problems.length === 0,
    results,
    problems,
    warnings,
    baseline: { label: baseline.label, digest: baseline.digest, files: baseline.files },
    diffs,
  }
}

/* ---------------------------------------------------------------- CLI */

function labelFor(file) {
  const base = path.basename(file, '.json')
  /* check-repro 的默认文件名没信息量，用所在目录名（CI 里是 artifact 名）当标签。 */
  if (base === 'repro-fingerprint') return path.basename(path.dirname(file))
  return base
}

function collectFiles(args) {
  const files = []
  for (const arg of args) {
    const abs = path.resolve(process.cwd(), arg)
    if (!fs.existsSync(abs)) return { error: `找不到 ${abs}` }
    const stat = fs.statSync(abs)
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) {
        if (name.endsWith('.json')) files.push(path.join(abs, name))
      }
    } else {
      files.push(abs)
    }
  }
  return { files }
}

function main() {
  const args = process.argv.slice(2)
  if (!args.length) {
    console.error('用法：node scripts/checks/repro-compare.mjs <file|dir>...')
    process.exitCode = 2
    return
  }
  const collected = collectFiles(args)
  if (collected.error) {
    console.error(collected.error)
    process.exitCode = 2
    return
  }
  const { files } = collected
  if (!files.length) {
    console.error('没有找到任何指纹 JSON（目录里需要 *.json）')
    process.exitCode = 2
    return
  }

  const entries = []
  for (const file of files) {
    try {
      entries.push({ label: labelFor(file), fingerprint: JSON.parse(fs.readFileSync(file, 'utf8')) })
    } catch (error) {
      console.error(`读取指纹失败 ${file}: ${error.message}`)
      process.exitCode = 2
      return
    }
  }

  const result = compareReproFingerprints(entries)
  console.log(`指纹对拍（${entries.length} 份）：`)
  for (const item of result.results) {
    const meta = [item.platform, item.node ? `node ${item.node}` : ''].filter(Boolean).join(' / ')
    console.log(`- ${item.label}: ${item.digest.slice(0, 16)}…（${item.files} 个文件${meta ? `；${meta}` : ''}${item.same ? '' : '，与基线不一致'}）`)
  }
  for (const warning of result.warnings) console.log(`提示：${warning}`)

  if (result.ok) {
    console.log(`跨机对拍通过：${result.results.length} 份指纹逐字节一致（基线 ${result.baseline.label}）`)
    return
  }

  console.error('跨机对拍失败：')
  for (const problem of result.problems) console.error(`- ${problem}`)
  for (const diff of result.diffs) {
    for (const item of diff.shown) {
      console.error(`  ${item.reason}: ${item.path}（${diff.label} vs ${diff.baseline}）`)
    }
  }
  process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main()
}