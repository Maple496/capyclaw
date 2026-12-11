#!/usr/bin/env node
/**
 * 退役 npm 上的历史多包：列出本仓 `@capyclaw/*` 里除框架包之外的全部包名，
 * 逐个给出 `npm deprecate` 命令。默认只打印（干跑），加 `--apply` 才真正执行。
 *
 * 背景（2026-12-11 用户规则，见 AGENTS.md「仓库定位与 npm 同步范围」）：
 * npm 上只维护 `@capyclaw/framework`。其余基建库 / 桥 / skill / workbench / 工具链包
 * 不再发新版，历史版本留在 registry，按需逐步 deprecate（让装到旧包的人看到迁移提示）。
 *
 * 用法：
 *   node scripts/release/deprecate-legacy.mjs            # 干跑：只打印命令
 *   node scripts/release/deprecate-legacy.mjs --apply    # 真执行（需要 npm 登录）
 *   node scripts/release/deprecate-legacy.mjs --only @capyclaw/service-broker --apply
 *
 * 注意：deprecate 是「打标记」，不删包、不删版本，可随时用空消息撤销：
 *   npm deprecate <pkg> ""
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
const KEEP = new Set(['@capyclaw/framework'])
const MESSAGE =
  '@capyclaw/* 的独立包已于 2026-12 停止维护：能力已收敛进 @capyclaw/framework（框架）与 app suite 独立仓。请改用框架包。'
const SCAN_DIRS = ['layers', 'tooling']
const args = process.argv.slice(2)
const apply = args.includes('--apply')
const onlyIdx = args.indexOf('--only')
const only = onlyIdx >= 0 ? args[onlyIdx + 1] : null

/** 递归收集 package.json 里的公开包名（跳过 node_modules / artifacts / dist）。 */
function collect(dir, out) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (['node_modules', 'artifacts', 'dist', '.git', 'tmp'].includes(entry.name)) continue
    const next = path.join(dir, entry.name)
    const pkgFile = path.join(next, 'package.json')
    if (fs.existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
        if (pkg.name && pkg.name.startsWith('@capyclaw/')) out.set(pkg.name, path.relative(ROOT, next))
      } catch {
        /* 坏 JSON 跳过，check:exports 会另有报告 */
      }
    }
    collect(next, out)
  }
}

const found = new Map()
for (const rel of SCAN_DIRS) collect(path.join(ROOT, rel), found)
const targets = [...found.keys()].filter((name) => !KEEP.has(name) && (!only || name === only)).sort()

if (targets.length === 0) {
  console.log('没有需要退役的包（或 --only 未命中）。')
  process.exit(0)
}

console.log(`将退役 ${targets.length} 个包${apply ? '（真执行）' : '（干跑，只看命令）'}：\n`)
for (const name of targets) {
  console.log(`  ${name}   (${found.get(name)})`)
}
console.log('\n命令：\n')
for (const name of targets) {
  console.log(`npm deprecate ${name} "${MESSAGE}"`)
}

if (!apply) {
  console.log('\n未执行。确认无误后加 --apply；只想处理个别包可加 --only <包名>。')
  process.exit(0)
}

let failed = 0
for (const name of targets) {
  try {
    // 覆盖已有 deprecation 文案时 registry 要求 --force（否则 422 Unprocessable Entity）。
    const cmdArgs = ['deprecate', name, MESSAGE, '--force']
    const viaNode = fs.existsSync(NPM_CLI)
    execFileSync(viaNode ? process.execPath : 'npm', viaNode ? [NPM_CLI, ...cmdArgs] : cmdArgs, { cwd: ROOT, stdio: 'pipe' })
    console.log(`✓ ${name}`)
  } catch (err) {
    const full = `${err.stderr || ''}${err.stdout || ''}`
    if (/422|Unprocessable Entity/i.test(full)) {
      // registry 拒绝把已存在的同文案再写一遍（PUT 422）。已有文案即视为完成。
      console.log(`= ${name}  已是退役文案，跳过`)
      continue
    }
    if (/(^|\s)(E404|404)\b/.test(full) || /404 Not Found|is not in this registry/i.test(full)) {
      console.log(`- ${name}  未发布到 npm，跳过`)
      continue
    }
    failed += 1
    const text = `${err.stderr || ''}${err.stdout || ''}`.trim().split('\n').slice(-2).join(' | ')
    console.error(`✗ ${name}  ${text || err.message}`)
  }
}
console.log(`\n完成：${targets.length - failed} 成功，${failed} 失败。`)
process.exit(failed === 0 ? 0 : 1)
