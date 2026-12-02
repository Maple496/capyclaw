#!/usr/bin/env node
/**
 * 地址闸：仓里一切说明文字，地址只能写「同源相对路径」，不能带端口。
 *
 * 为什么要有这一条：作品呈现统一映射到 `dsh 所在 origin + /s/<会话id>/`，工作台统一挂在
 * 宿主的同源前缀（`/capyclaw/<x>/`）下。端口是宿主的内部实现细节，一旦写进说明，agent 就会
 * 把它抄给用户——换个会话、换台机器、换个端口，那个地址就打不开了。
 *
 * 这个仓里没有「人类读者」这个角色：读说明的全是 agent（写代码的、调工具的、答问题的）。
 * 所以扫的范围是整个仓的说明文字，而不是只扫技能。唯一例外是 `docs/history/`：那里是当时
 * 事实的归档，改写它等于篡改历史；agent 不该把归档当现状，需要现状就看 `docs/reference/`。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createVisibility } from '../lib/visibility.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** 说明文字：Markdown，加上会被模型直接读到的 MCP instructions。 */
const TARGETS = [
  { id: 'doc', test: (name) => name.endsWith('.md') },
  { id: 'instructions', test: (name) => /^instructions.*\.mjs$/.test(name) },
]

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'artifacts', 'test', 'tests', 'coverage',
  'vendor', 'fixtures', 'examples', 'demo', 'locale', 'archive',
  // 历史归档：记录当时的事实，不改写（见文件头注释）。
  'history',
])

const RULES = [
  {
    id: 'loopback-url',
    what: '带端口的回环地址',
    re: /\b(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):\d{2,5}\b/gi,
    hint: '写成同源相对路径：作品 `/s/<会话id>/...`，工作台 `/capyclaw/<名字>/`',
  },
  {
    id: 'port-placeholder',
    what: '端口占位符',
    re: /:\s*<\s*(?:dsh\s*)?端口\s*>|:\s*端口\b/gi,
    hint: '不要用端口占位符：地址里根本不出现端口',
  },
  {
    id: 'port-sentence',
    what: '「端口 xxxxx」这类说法',
    re: /端口\s*\d{2,5}\b/g,
    hint: '端口不进用户可见的文字；需要指路就用相对路径',
  },
]

/**
 * 已知豁免：极少数说明必须提到端口才能讲清「不要用它」的对照。
 * 每条都要写明理由；没被用到的豁免同样报错（防止长期挂账）。
 */
const ALLOWED = []

function walk(dir, out, visibility) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      if (visibility && !visibility.isVisible(abs)) continue
      walk(abs, out, visibility)
      continue
    }
    if (!entry.isFile()) continue
    const target = TARGETS.find((t) => t.test(entry.name))
    if (!target) continue
    out.push({ abs, kind: target.id })
  }
  return out
}

function relOf(abs) {
  return path.relative(ROOT, abs).split(path.sep).join('/')
}

/** 纯文本检查：给测试用，也方便单文件复现。 */
export function inspectSource(text) {
  const hits = []
  const lines = String(text || '').split(/\r?\n/)
  for (const rule of RULES) {
    lines.forEach((line, index) => {
      rule.re.lastIndex = 0
      const match = rule.re.exec(line)
      if (!match) return
      hits.push({ rule: rule.id, what: rule.what, hint: rule.hint, line: index + 1, sample: match[0] })
    })
  }
  return hits
}

export function scan(root = ROOT) {
  const visibility = createVisibility(root)
  const files = []
  for (const seg of ['A', 'B', 'C', 'docs', 'scripts']) {
    const abs = path.join(root, seg)
    if (fs.existsSync(abs)) walk(abs, files, visibility)
  }
  const allowed = new Map(ALLOWED.map((entry) => [entry.file, entry]))
  const usedAllowed = new Set()
  const errors = []
  const duplicates = []

  for (const file of files) {
    const rel = relOf(file.abs)
    const hits = inspectSource(fs.readFileSync(file.abs, 'utf8'))
    if (!hits.length) continue
    if (allowed.has(rel)) {
      usedAllowed.add(rel)
      duplicates.push({ file: rel, hits, reason: allowed.get(rel).reason })
      continue
    }
    errors.push({ file: rel, hits })
  }

  for (const entry of ALLOWED) {
    if (!usedAllowed.has(entry.file)) {
      errors.push({
        file: entry.file,
        hits: [{ rule: 'stale-allow', what: '豁免已失效', hint: '这条豁免没有命中任何文件内容，删掉它', line: 0, sample: '' }],
      })
    }
  }

  return { errors, files: files.length, duplicates, exempted: usedAllowed.size }
}

export function rules() {
  return RULES.map(({ id, what, hint }) => ({ id, what, hint }))
}

export function allowedEntries() {
  return ALLOWED.map((entry) => ({ ...entry }))
}

export function main() {
  const result = scan()
  if (result.errors.length) {
    for (const item of result.errors) {
      console.error(`✗ ${item.file}`)
      for (const hit of item.hits) {
        console.error(`    ${hit.line ? `:${hit.line} ` : ''}[${hit.rule}] ${hit.what}${hit.sample ? ` → ${hit.sample}` : ''}`)
        console.error(`    ${hit.hint}`)
      }
    }
    console.error(`\n地址闸失败：${result.errors.length} 个文件把端口写进了说明。`)
    process.exitCode = 1
    return
  }
  console.log(`地址闸通过：扫了 ${result.files} 个面向模型的说明文件，地址里没有端口，登记豁免 ${result.exempted} 处`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
