#!/usr/bin/env node
/**
 * ddr0 账号插件构建器：源码工程 → 可分发的 B 类独立插件包。
 *
 * 输入  B/projects/capyclaw-ddr0-account/src/
 * 输出  B/official/capyclaw-ddr0-account/
 *
 * 做三件事：
 *   1. 把 src/ 下的清单、入口、patch、文案、图标、README、LICENSE 组装成成品；
 *   2. 构建期自检：清单字段、patch 形状、入口标记、文案与图标、清单与文件一致；
 *   3. 写成品目录；`--check` 只做第 1–2 步并与现有成品逐文件比对（CI 防漂移）。
 *
 * 不在这里做 zip —— 分发 zip 统一由 C/tools/capyclaw-plugin-release 生成。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse as parseYaml } from 'yaml'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(PROJECT_ROOT, '..', '..', '..')
const OUT_DIR = path.join(REPO_ROOT, 'B', 'official', 'capyclaw-ddr0-account')
const CHECK_ONLY = process.argv.includes('--check')

const PLUGIN_ID = '@capyclaw/ddr0-account'
const PATCH_ROW_ID = 'ddr0-account'

/** 成品相对路径 → 是否随包分发（都会被写进 package.json files 白名单）。 */
const COPY_FILES = [
  'package.json',
  'index.js',
  'cordis.patch.yml',
  'locale/zh.json',
  'locale/en.json',
  'icon.svg',
  'README.md',
  'LICENSE',
]

/** 随成品分发的回归测试（源 test/ 是唯一真源；readText 只读 src/，故从工程根读）。 */
const TEST_FILES = ['test/plugin.test.mjs']

function fail(message) {
  const error = new Error(message)
  error.isBuildFailure = true
  throw error
}

function readText(relPath) {
  return fs.readFileSync(path.join(PROJECT_ROOT, 'src', relPath), 'utf8')
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex')
}

/** package.json files 白名单是否覆盖某个相对路径（目录条目按前缀，支持一层 `*`）。 */
function declares(pkg, file) {
  return (pkg.files ?? []).some((entry) => {
    if (entry === file) return true
    if (entry.endsWith('/')) return file.startsWith(entry)
    const pattern = '^' + entry.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$'
    return new RegExp(pattern).test(file)
  })
}

/** 构建期校验：清单、patch、入口、文案、图标。 */
function validate({ pkg, patch, index, localeZh, localeEn, icon }) {
  // ── package.json ─────────────────────────────────────────────
  if (pkg.name !== PLUGIN_ID) fail(`package.json name 应为 ${PLUGIN_ID}，实际 ${pkg.name}`)
  if (pkg.type !== 'module') fail('package.json type 必须是 module')
  if (pkg.main !== './index.js') fail('package.json main 必须是 ./index.js')
  for (const sub of ['.', './icon', './package.json']) {
    if (!pkg.exports?.[sub]) fail(`package.json exports 缺少 "${sub}"`)
  }
  if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') fail('package.json dsh.bundle.patch 指向错误')
  if (pkg.dsh?.category !== 'service') fail('package.json dsh.category 必须是 service')
  if (pkg.dsh?.platform !== 'both') fail('package.json dsh.platform 必须是 both')
  if (pkg.dsh?.client) fail('本包没有页面半，package.json 不应声明 dsh.client')
  if (!pkg.dependencies?.['@capyclaw/foundation']) fail('必须依赖 @capyclaw/foundation（发布闸要求）')
  if (pkg.private === true) fail('分发包不能是 private: true')
  if (!pkg.engines?.dsh) fail('package.json 缺少 engines.dsh')
  if (!pkg.publishConfig?.access) fail('package.json 缺少 publishConfig.access')
  if (!pkg.meta?.title) fail('package.json 缺少 meta.title')
  if (!pkg.meta?.description) fail('package.json 缺少 meta.description')
  for (const file of COPY_FILES) {
    if (file === 'package.json') continue // npm 总是随包分发清单本身
    if (!declares(pkg, file)) fail(`package.json files 缺少 ${file}`)
  }

  // ── 挂载 patch：必须先关掉内置账号行，再插入本包 ─────────────────────
  if (!Array.isArray(patch)) fail('cordis.patch.yml 顶层必须是数组')
  const disableRow = patch.find((entry) => !entry?.insert && entry?.id === 'deepseek-account')
  if (!disableRow) fail('cordis.patch.yml 缺少 id: deepseek-account 的禁用行')
  if (disableRow.disabled !== true) fail('禁用内置账号行必须写 disabled: true')

  const rows = patch.flatMap((entry) => entry?.insert ?? [])
  const ownRow = rows.find((row) => row.id === PATCH_ROW_ID)
  if (!ownRow) fail(`cordis.patch.yml 缺少 id: ${PATCH_ROW_ID} 的 insert 行`)
  if (ownRow.name !== PLUGIN_ID) fail(`cordis.patch.yml 中该行的 name 应为 ${PLUGIN_ID}`)
  if (ownRow.config?.port !== undefined) fail('patch config 不该再有 port：登录页挂在宿主网页端口的前缀下')
  if (!/^https:\/\//.test(ownRow.config?.origin ?? '')) fail('patch config.origin 必须是 https 地址')

  // ── 宿主半：服务名、账号注入点、余额换算、会话失效事件 ──────────────
  if (!/export const inject = \['webServer'\]/.test(index)) fail("index.js 必须 inject ['webServer']：登录页挂在宿主网页端口上")
  if (/createServer/.test(index)) fail('index.js 不得再自建 http server：登录页挂到 ctx.webServer 前缀下')
  const markers = [
    "export const name = 'ddr0-account'",
    "ctx.provide('deepseekAccount', service)",
    "join(profileDir, 'plugin-data', 'ddr0-account')",
    "ctx.emit('deepseek-account/session-expired')",
    'points / 100',
  ]
  for (const marker of markers) {
    if (!index.includes(marker)) fail(`index.js 缺少关键实现：${marker}`)
  }

  // ── 文案 ────────────────────────────────────────────────────
  if (localeZh.meta?.title !== pkg.meta.title) fail('locale/zh.json meta.title 与 package.json 不一致')
  if (!localeZh.meta?.description) fail('locale/zh.json 缺少 meta.description')
  if (!localeEn.meta?.title) fail('locale/en.json 缺少 meta.title')
  if (!localeEn.meta?.description) fail('locale/en.json 缺少 meta.description')

  // ── 图标：真正的 SVG、有 viewBox、体积在插件管理器的 256 KiB 限制内 ──
  const bytes = Buffer.byteLength(icon, 'utf8')
  if (bytes > 256 * 1024) fail(`icon.svg 超过 256 KiB（${bytes} 字节）`)
  if (!icon.trimStart().startsWith('<svg')) fail('icon.svg 不是以 <svg 开头的 SVG')
  if (!icon.includes('viewBox=')) fail('icon.svg 缺少 viewBox')
}

/** 生成完整产物内容（相对路径 → 字符串）。 */
function generate() {
  const pkg = JSON.parse(readText('package.json'))
  const patch = parseYaml(readText('cordis.patch.yml'))
  const index = readText('index.js')
  const localeZh = JSON.parse(readText('locale/zh.json'))
  const localeEn = JSON.parse(readText('locale/en.json'))
  const icon = readText('icon.svg')

  validate({ pkg, patch, index, localeZh, localeEn, icon })

  const files = new Map()
  for (const relPath of COPY_FILES) files.set(relPath, readText(relPath))
  for (const relPath of TEST_FILES) files.set(relPath, fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8'))

  syntaxCheck(files)
  return files
}

/** 用 Node 解析器检查生成文件，避免把语法错误带进成品。 */
function syntaxCheck(files) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddr0-build-'))
  try {
    const tempFile = path.join(tempDir, 'index.mjs')
    fs.writeFileSync(tempFile, files.get('index.js'))
    /* stdio 用 inherit 而不是 pipe：受限沙箱里 pipe 会以 EPERM 失败。 */
    execFileSync(process.execPath, ['--check', tempFile], { stdio: 'inherit' })
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

function writeOut(files) {
  fs.rmSync(OUT_DIR, { recursive: true, force: true })
  for (const [relPath, content] of files) {
    const target = path.join(OUT_DIR, relPath)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
}

function walk(dir, prefix = '') {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel))
    else out.push(rel.split(path.sep).join('/'))
  }
  return out.sort()
}

function checkOut(files) {
  const drift = []
  for (const relPath of walk(OUT_DIR)) {
    if (!files.has(relPath)) drift.push(`多余文件  ${relPath}`)
  }
  for (const [relPath, content] of files) {
    const target = path.join(OUT_DIR, relPath)
    if (!fs.existsSync(target)) {
      drift.push(`缺少文件  ${relPath}`)
      continue
    }
    if (fs.readFileSync(target, 'utf8') !== content) drift.push(`内容不同  ${relPath}`)
  }
  return drift
}

function main() {
  const files = generate()
  if (CHECK_ONLY) {
    const drift = checkOut(files)
    if (drift.length) {
      console.error(`[ddr0-account] 成品与源码不同步（${drift.length} 处）：`)
      for (const line of drift) console.error(`  - ${line}`)
      console.error('运行 npm run build 重新生成。')
      process.exit(1)
    }
    console.log(`[ddr0-account] 成品与源码一致（${files.size} 个文件）`)
    return
  }

  writeOut(files)
  const total = [...files.values()].reduce((sum, content) => sum + Buffer.byteLength(content, 'utf8'), 0)
  console.log(`[ddr0-account] 已生成 ${path.relative(REPO_ROOT, OUT_DIR)}`)
  for (const [relPath, content] of files) {
    console.log(`  ${relPath.padEnd(20)} ${String(Buffer.byteLength(content, 'utf8')).padStart(7)} B  ${sha256(content).slice(0, 12)}`)
  }
  console.log(`  共 ${files.size} 个文件，${(total / 1024).toFixed(1)} KiB`)
}

try {
  main()
} catch (error) {
  if (!error.isBuildFailure) throw error
  console.error(`[ddr0-account] 构建失败：${error.message}`)
  process.exit(1)
}
