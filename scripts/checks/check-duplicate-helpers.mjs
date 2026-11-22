#!/usr/bin/env node
/**
 * 重复实现闸：同一个轮子只许有一份。
 *
 * 这一闸盯的是「功能级重复」——不是长得像，而是**同一个职责被两个包各写了一遍**。
 * 历史教训：MIME 表 8 份、escapeHtml 4 份、isLoopback 7 份、常量时间比较 4 份，
 * 每份的键集合和边界条件都略有不同，于是「同一个 .json 在 A 处带 charset、在 B 处不带」，
 * 「同源判定在网关放行 localhost、在 broker 不放行」。这类偏差单看任何一处都像对的。
 *
 * 规矩：下表每个职责都指定了**唯一正主**（`owner`）。别处出现同形定义即判红，
 * 除非在 `ALLOWED` 里登记了理由（独立发包、第三方快照、跨包不能互相依赖等）。
 * 正主文件本身必须真实存在并命中，否则同样判红——正主被删掉之后闸就空转了。
 *
 * 只匹配**定义**，不匹配使用：`const isLoopback = isLoopbackAddress` 这种别名
 * 是收口的正常产物，不该被误报。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createVisibility } from '../lib/visibility.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const visibility = createVisibility(ROOT)

const PLUGIN_KIT_HTTP = 'C/packages/capyclaw-plugin-kit/src/util/http.mjs'

/* 每个职责一条：id、人话、定义形态、正主。 */
const RULES = [
  {
    id: 'mime-table',
    what: 'MIME 类型表',
    owner: PLUGIN_KIT_HTTP,
    re: /(?:\bMIME|\bMIME_TYPES|\bCONTENT_TYPES)\s*=\s*(?:\{|new Map\s*\(|Object\.freeze\s*\()/,
    hint: '改用 @capyclaw/plugin-kit/util/http 的 mimeFor()',
  },
  {
    id: 'escape-html',
    what: 'HTML 转义',
    owner: PLUGIN_KIT_HTTP,
    re: /(?:function\s+escapeHtml\b|(?:const|let|var)\s+escapeHtml\s*=)/,
    hint: '改用 @capyclaw/plugin-kit/util/http 的 escapeHtml()',
  },
  {
    id: 'timing-safe-equal',
    what: '常量时间字符串比较',
    owner: PLUGIN_KIT_HTTP,
    re: /import\s*\{[^}]*\btimingSafeEqual\b[^}]*\}\s*from\s*['"]node:crypto['"]/s,
    hint: '改用 @capyclaw/plugin-kit/util/http 的 timingSafeEqualText(actual, expected)',
  },
  {
    id: 'loopback-check',
    what: '回环地址/同源判定',
    owner: PLUGIN_KIT_HTTP,
    re: /function\s+isLoopback\w*\s*\(/,
    hint: '改用 @capyclaw/plugin-kit/util/http 的 isLoopbackAddress / isLoopbackRequest / isLoopbackOrigin',
  },
]

/* 允许在别处出现的同形定义。键是相对仓库根的 POSIX 路径，值是理由。 */
const ALLOWED = new Map([
  ['A/projects/ppt/src/core/text.js',
    'ppt 是独立发包（@capyclaw/ppt-bridge，依赖只有 pptxgenjs），不能反向依赖 capyclaw 基建；'
    + '包内已收口到这一份，deck-layout 从这里 re-export'],
])

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'artifacts', 'test', 'coverage',
  'vendor', 'fixtures', 'examples', 'demo',
])
const ROOTS = ['C/packages', 'C/tools', 'B/official', 'B/projects', 'A/projects', 'scripts']

function rel(target) {
  return path.relative(ROOT, target).split(path.sep).join('/')
}

function collectSources(dir, depth = 0, out = []) {
  if (depth > 9) return out
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      const child = path.join(dir, entry.name)
      if (!visibility.isVisible(child)) continue
      collectSources(child, depth + 1, out)
    } else if (/\.(mjs|cjs|js|ts)$/.test(entry.name)) {
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

/** 扫全仓，返回 { errors, scanned, duplicates, exempted }。测试直接调用，不 spawn。 */
export function scan() {
  const errors = []
  const scanned = []
  const used = new Set()
  let duplicates = 0
  let exempted = 0

  const ownersSeen = new Set()
  const hitsByRule = new Map(RULES.map((rule) => [rule.id, []]))

  for (const base of ROOTS) {
    const dir = path.join(ROOT, base)
    if (!fs.existsSync(dir)) continue
    for (const file of collectSources(dir)) {
      scanned.push(rel(file))
      const text = fs.readFileSync(file, 'utf8')
      for (const rule of RULES) {
        if (!rule.re.test(text)) continue
        const key = rel(file)
        if (key === rule.owner) { ownersSeen.add(rule.id); continue }
        if (ALLOWED.has(key)) { used.add(key); exempted += 1; continue }
        duplicates += 1
        hitsByRule.get(rule.id).push(key)
        errors.push(`${key} 又写了一份${rule.what}——${rule.hint}`
          + `（唯一正主是 ${rule.owner}；确实不能共用时，`
          + '在 scripts/checks/check-duplicate-helpers.mjs 的 ALLOWED 里登记理由）')
      }
    }
  }

  for (const rule of RULES) {
    if (!ownersSeen.has(rule.id)) {
      errors.push(`正主 ${rule.owner} 里找不到${rule.what}了——规矩失效，请同步更新 RULES`)
    }
  }
  for (const key of ALLOWED.keys()) {
    if (!used.has(key)) errors.push(`豁免条目 ${key} 已经没有重复定义了——请从 ALLOWED 清理`)
  }

  return { errors, scanned: scanned.length, duplicates, exempted, hitsByRule }
}

/** 给测试用：判断一段源码里出现了哪些被盯的职责。 */
export function inspectSource(text) {
  return RULES.filter((rule) => rule.re.test(text)).map((rule) => rule.id)
}

export const owners = () => Object.fromEntries(RULES.map((rule) => [rule.id, rule.owner]))
export const allowedEntries = () => new Map(ALLOWED)

function main() {
  const { errors, scanned, exempted } = scan()
  if (errors.length) {
    console.error(`重复实现闸失败（${errors.length}）：`)
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
    return
  }
  console.log(`重复实现闸通过：扫了 ${scanned} 个源文件，`
    + `${RULES.length} 类职责各只有一份实现，登记豁免 ${exempted} 处`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
