#!/usr/bin/env node
/**
 * 极光皮肤构建器：源码工程 → 可分发的独立插件包。
 *
 * 输入  B/projects/capyclaw-skin-aurora/src/
 * 输出  B/official/capyclaw-skin-aurora/   （B 类独立插件成品，可直接安装）
 *
 * 做四件事：
 *   1. 把 src/skin.mjs 的 token / 缺省值 / 强度档位注入浏览器半模板，生成 client.js；
 *   2. 组装 package.json、patch、locale、icon、README、LICENSE；
 *   3. 构建期自检：JS 语法（node --check）、YAML 形状、清单一致性、图标与文案；
 *   4. 写成品目录；`--check` 只做第 1–3 步并与现有成品逐文件比对（CI 防漂移）。
 *
 * 不在这里做 zip —— 分发 zip 统一由 C/tools/capyclaw-plugin-release 生成，
 * 保证命名、自包含依赖和发布闸只有一份实现。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse as parseYaml } from 'yaml'

import { DEFAULTS, INTENSITY, SKIN, TOKENS } from '../src/skin.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(PROJECT_ROOT, '..', '..', '..')
const OUT_DIR = path.join(REPO_ROOT, 'B', 'official', 'capyclaw-skin-aurora')
const CHECK_ONLY = process.argv.includes('--check')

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
const TEST_FILES = ['test/client.test.cjs']

const COLOR_RE = /^(#[0-9a-fA-F]{6}|rgba?\([^)]*\)|transparent)$/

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

/** 渲染浏览器半：三个占位符必须各命中一次。 */
function renderClient() {
  const template = readText('client.template.js')
  const replacements = [
    ['__SKIN_TOKENS__', JSON.stringify(TOKENS, null, 2)],
    ['__SKIN_DEFAULTS__', JSON.stringify(DEFAULTS)],
    ['__SKIN_INTENSITY__', JSON.stringify(INTENSITY)],
  ]
  let output = template
  for (const [placeholder, value] of replacements) {
    const hits = output.split(placeholder).length - 1
    if (hits !== 1) fail(`client.template.js 中 ${placeholder} 应出现 1 次，实际 ${hits} 次`)
    output = output.replace(placeholder, value)
  }
  return `/* 由 build/build.mjs 生成，勿手改。源：src/client.template.js + src/skin.mjs */\n${output}`
}

/** 构建期校验：清单、文案、patch、token、图标。 */
function validate({ pkg, patch, client, localeZh, localeEn, icon }) {
  // package.json
  if (pkg.name !== SKIN.id) fail(`package.json name 应为 ${SKIN.id}，实际 ${pkg.name}`)
  if (pkg.version !== SKIN.version) fail(`package.json version 应为 ${SKIN.version}，实际 ${pkg.version}`)
  if (pkg.type !== 'module') fail('package.json type 必须是 module')
  if (pkg.main !== './index.js') fail('package.json main 必须是 ./index.js')
  if (!pkg.exports?.['./client']) fail('package.json exports 缺少 "./client"')
  if (!pkg.exports?.['./icon']) fail('package.json exports 缺少 "./icon"')
  if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') fail('package.json dsh.bundle.patch 指向错误')
  if (pkg.dsh?.client?.platform !== 'web') fail('package.json dsh.client.platform 必须是 web')
  if (pkg.dsh?.client?.immediately !== true) fail('package.json dsh.client.immediately 必须是 true')
  if (pkg.dsh?.category !== 'ui') fail('package.json dsh.category 必须是 ui')
  if (pkg.dsh?.platform !== 'web') fail('package.json dsh.platform 必须是 web')
  if (!pkg.dependencies?.['@capyclaw/foundation']) fail('必须依赖 @capyclaw/foundation（发布闸要求）')
  if (pkg.private === true) fail('分发包不能是 private: true')
  if (!pkg.engines?.dsh) fail('package.json 缺少 engines.dsh')
  if (!pkg.publishConfig?.access) fail('package.json 缺少 publishConfig.access')
  if (pkg.meta?.title !== SKIN.title) fail('package.json meta.title 与 src/skin.mjs 不一致')
  const declared = (file) => (pkg.files ?? []).some((entry) => {
    if (entry === file) return true
    const pattern = '^' + entry.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'
    return new RegExp(pattern).test(file)
  })
  for (const file of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json', 'README.md', 'LICENSE']) {
    if (!declared(file)) fail(`package.json files 缺少 ${file}`)
  }

  // 挂载 patch：公共行自 2026-11-08 起只由 @capyclaw/core 声明
  const rows = Array.isArray(patch) ? patch.flatMap((entry) => entry?.insert ?? []) : []
  const skinRow = rows.find((row) => row.id === 'skin-aurora')
  if (!skinRow) fail('cordis.patch.yml 缺少 id: skin-aurora 的 insert 行')
  if (skinRow.name !== SKIN.id) fail(`cordis.patch.yml 中 skin-aurora.name 应为 ${SKIN.id}`)
  if (rows.length !== 1) fail(`cordis.patch.yml 应只声明自己那一行，实际 ${rows.length} 行（公共行交给 @capyclaw/core）`)
  if (typeof skinRow.config?.enabled !== 'boolean') fail('patch config.enabled 必须是布尔值')
  const intensity = Number(skinRow.config?.intensity)
  if (!Number.isFinite(intensity) || intensity < INTENSITY.min || intensity > INTENSITY.max) {
    fail(`patch config.intensity 必须在 ${INTENSITY.min}–${INTENSITY.max} 之间`)
  }

  // 浏览器半：占位符已全部替换，且仍引用关键服务
  if (client.includes('__SKIN_')) fail('client.js 仍有未替换的构建占位符')
  for (const marker of ['overrideTokens', 'data-skin-aurora', 'settings.general.item', 'localStorage']) {
    if (!client.includes(marker)) fail(`client.js 缺少关键实现：${marker}`)
  }

  // 文案
  if (localeZh.meta?.title !== SKIN.title) fail('locale/zh.json meta.title 与 skin.mjs 不一致')
  if (localeEn.meta?.title !== SKIN.titleEn) fail('locale/en.json meta.title 与 skin.mjs 不一致')
  if (!localeZh.meta?.description || !localeEn.meta?.description) fail('locale 缺少 meta.description')

  // 图标：真正的 SVG、有 viewBox、体积在插件管理器的 256 KiB 限制内
  const bytes = Buffer.byteLength(icon, 'utf8')
  if (bytes > 256 * 1024) fail(`icon.svg 超过 256 KiB（${bytes} 字节）`)
  if (!icon.trimStart().startsWith('<svg')) fail('icon.svg 不是以 <svg 开头的 SVG')
  if (!icon.includes('viewBox=')) fail('icon.svg 缺少 viewBox')

  // 配色 token
  const names = Object.keys(TOKENS)
  if (names.length < 70) fail(`token 数量过少（${names.length}），皮肤覆盖不完整`)
  for (const [name, modes] of Object.entries(TOKENS)) {
    if (!name.startsWith('--dsw-')) fail(`token 名必须以 --dsw- 开头：${name}`)
    for (const mode of ['light', 'dark']) {
      const value = modes?.[mode]
      if (typeof value !== 'string' || !COLOR_RE.test(value)) {
        fail(`token ${name} 的 ${mode} 值不是合法颜色：${String(value)}`)
      }
    }
  }
  if (TOKENS['--dsw-alias-bg-base'].light !== 'transparent') {
    fail('设计约束：--dsw-alias-bg-base 必须透明，星云底色才能透出')
  }
  if (TOKENS['--dsw-alias-bg-base'].dark !== 'transparent') {
    fail('设计约束：--dsw-alias-bg-base 必须透明，星云底色才能透出')
  }
}

/** 生成完整产物内容（相对路径 → 字符串）。 */
function generate() {
  const pkg = JSON.parse(readText('package.json'))
  const patch = parseYaml(readText('cordis.patch.yml'))
  const localeZh = JSON.parse(readText('locale/zh.json'))
  const localeEn = JSON.parse(readText('locale/en.json'))
  const icon = readText('icon.svg')
  const client = renderClient()

  validate({ pkg, patch, client, localeZh, localeEn, icon })

  const files = new Map()
  for (const relPath of COPY_FILES) files.set(relPath, readText(relPath))
  files.set('client.js', client)
  for (const relPath of TEST_FILES) files.set(relPath, fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8'))

  syntaxCheck(files)
  return files
}

/** 用 Node 解析器检查生成文件，避免把语法错误带进成品。 */
function syntaxCheck(files) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ska-build-'))
  try {
    for (const relPath of ['client.js', 'index.js']) {
      const tempFile = path.join(tempDir, relPath.replace(/\.js$/, '.mjs'))
      fs.writeFileSync(tempFile, files.get(relPath))
      /* stdio 用 inherit 而不是 pipe：受限沙箱里 pipe 会以 EPERM 失败。 */
      execFileSync(process.execPath, ['--check', tempFile], { stdio: 'inherit' })
    }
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
  const existing = walk(OUT_DIR)
  for (const relPath of existing) {
    if (!files.has(relPath)) drift.push(`多余文件  ${relPath}`)
  }
  for (const [relPath, content] of files) {
    const target = path.join(OUT_DIR, relPath)
    if (!fs.existsSync(target)) {
      drift.push(`缺少文件  ${relPath}`)
      continue
    }
    const actual = fs.readFileSync(target, 'utf8')
    if (actual !== content) drift.push(`内容不同  ${relPath}`)
  }
  return drift
}

function main() {
  const files = generate()
  if (CHECK_ONLY) {
    const drift = checkOut(files)
    if (drift.length) {
      console.error(`[skin-aurora] 成品与源码不同步（${drift.length} 处）：`)
      for (const line of drift) console.error(`  - ${line}`)
      console.error('运行 npm run build 重新生成。')
      process.exit(1)
    }
    console.log(`[skin-aurora] 成品与源码一致（${files.size} 个文件）`)
    return
  }

  writeOut(files)
  const total = [...files.values()].reduce((sum, content) => sum + Buffer.byteLength(content, 'utf8'), 0)
  console.log(`[skin-aurora] 已生成 ${path.relative(REPO_ROOT, OUT_DIR)}`)
  for (const [relPath, content] of files) {
    console.log(`  ${relPath.padEnd(20)} ${String(Buffer.byteLength(content, 'utf8')).padStart(7)} B  ${sha256(content).slice(0, 12)}`)
  }
  console.log(`  共 ${files.size} 个文件，${(total / 1024).toFixed(1)} KiB`)
}

try {
  main()
} catch (error) {
  if (!error.isBuildFailure) throw error
  console.error(`[skin-aurora] 构建失败：${error.message}`)
  process.exit(1)
}
