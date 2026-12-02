#!/usr/bin/env node
/**
 * CapyClaw 品牌皮肤构建器：源码工程 → 可分发的 B 类独立插件包。
 *
 * 输入  archive/legacy-projects/capyclaw-skin-clean/src/
 * 输出  layers/l4-shell/capyclaw-skin-clean/   （解压即装 / dsh plugin add 可直接用）
 *
 * 做四件事：
 *   1. 把 src/brand.mjs 的 DEFAULTS / STYLE 与 src/logo.svg 编码成的 data URI
 *      注入浏览器半模板，生成 client.js（logo 随代码走，不额外请求文件）；
 *   2. 组装 package.json、brand.mjs、patch、locale、icon、logo、README、LICENSE；
 *   3. 构建期自检：JS 语法（node --check）、YAML 形状、清单一致性、文案与图标；
 *   4. 写成品目录；`--check` 只做第 1–3 步并与现有成品逐文件比对（CI 防漂移）。
 *
 * 不在这里做 zip —— 分发 zip 统一由 tooling/tools/capyclaw-plugin-release 生成，
 * 保证命名、自包含依赖和发布闸只有一份实现。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse as parseYaml } from 'yaml'

import { DEFAULTS, LIMITS, SKIN, STYLE } from '../src/brand.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(PROJECT_ROOT, '..', '..', '..')
const OUT_DIR = path.join(REPO_ROOT, 'layers', 'l4-shell', 'capyclaw-skin-clean')
const CHECK_ONLY = process.argv.includes('--check')

const COPY_FILES = [
  'package.json',
  'brand.mjs',
  'index.js',
  'cordis.patch.yml',
  'locale/zh.json',
  'locale/en.json',
  'icon.svg',
  'logo.svg',
  'README.md',
  'LICENSE',
]

/** 随成品分发的回归测试（源 test/ 是唯一真源；readText 只读 src/，故从工程根读）。 */
const TEST_FILES = ['test/client.test.cjs']

/** 成品必须随包分发的文件（package.json files 白名单要能覆盖它们）。 */
const REQUIRED_FILES = [
  'brand.mjs',
  'index.js',
  'client/client.js',
  'cordis.patch.yml',
  'icon.svg',
  'logo.svg',
  'locale/zh.json',
  'locale/en.json',
  'README.md',
  'LICENSE',
]

const HEX_RE = /^#[0-9a-fA-F]{6}$/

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

/**
 * 把 src/logo.svg 编码成 data URI。
 *
 * 为什么内联而不是发一个 logo.svg 让浏览器去取：客户端插件没有稳定的包内资源
 * URL（宿主不保证 /assets 路由映射到插件目录），data URI 才能保证「装完就有图」，
 * 也不多一次请求。压缩后约 4–6 KiB，一次注入可接受。
 */
function logoDataUri(svg) {
  const compact = svg.replace(/\r\n/g, '\n').replace(/\n\s*/g, ' ').trim()
  if (!compact.startsWith('<svg')) fail('logo.svg 必须以 <svg 开头')
  if (!compact.includes('viewBox=')) fail('logo.svg 缺少 viewBox')
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(compact)
}

/** 渲染浏览器半：三个占位符必须各命中一次。 */
function renderClient(logo) {
  const template = readText('client.template.js')
  const replacements = [
    ['__SKIN_DEFAULTS__', JSON.stringify(DEFAULTS)],
    ['__SKIN_STYLE__', JSON.stringify(STYLE)],
    ['__SKIN_LOGO__', JSON.stringify(logo)],
  ]
  let output = template
  for (const [placeholder, value] of replacements) {
    const hits = output.split(placeholder).length - 1
    if (hits !== 1) fail(`client.template.js 中 ${placeholder} 应出现 1 次，实际 ${hits} 次`)
    output = output.replace(placeholder, () => value)
  }
  return `/* 由 build/build.mjs 生成，勿手改。源：src/client.template.js + src/brand.mjs + src/logo.svg */\n${output}`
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

/** 构建期校验：清单、patch、浏览器半、文案、图标、数据源。 */
function validate({ pkg, patch, index, client, localeZh, localeEn, icon, logo }) {
  // ── package.json ─────────────────────────────────────────────
  if (pkg.name !== SKIN.id) fail(`package.json name 应为 ${SKIN.id}，实际 ${pkg.name}`)
  if (pkg.version !== SKIN.version) fail(`package.json version 应为 ${SKIN.version}，实际 ${pkg.version}`)
  if (pkg.type !== 'module') fail('package.json type 必须是 module')
  if (pkg.main !== './index.js') fail('package.json main 必须是 ./index.js')
  for (const sub of ['.', './client', './icon', './logo', './package.json']) {
    if (!pkg.exports?.[sub]) fail(`package.json exports 缺少 "${sub}"`)
  }
  if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') fail('package.json dsh.bundle.patch 指向错误')
  if (pkg.dsh?.client?.platform !== 'web') fail('package.json dsh.client.platform 必须是 web')
  if (pkg.dsh?.client?.immediately !== true) fail('package.json dsh.client.immediately 必须是 true')
  if (pkg.dsh?.category !== 'ui') fail('package.json dsh.category 必须是 ui')
  if (pkg.dsh?.platform !== 'web') fail('package.json dsh.platform 必须是 web')
  if (!pkg.dependencies?.['@capyclaw/foundation']) fail('必须依赖 @capyclaw/foundation（发布闸要求）')
  if (pkg.private === true) fail('分发包不能是 private: true')
  if (!pkg.engines?.dsh) fail('package.json 缺少 engines.dsh')
  if (!pkg.publishConfig?.access) fail('package.json 缺少 publishConfig.access')
  if (pkg.meta?.title !== SKIN.title) fail('package.json meta.title 与 src/brand.mjs 不一致')
  if (pkg.meta?.description !== SKIN.description) fail('package.json meta.description 与 src/brand.mjs 不一致')
  for (const file of REQUIRED_FILES) {
    if (!declares(pkg, file)) fail(`package.json files 缺少 ${file}`)
  }

  // ── 挂载 patch ───────────────────────────────────────────────
  // 公共行（foundation 提供 os 内核）自 2026-11-08 起只由 @capyclaw/core 声明：
  // 重复声明会让卸载任一 bundle 撞上 plugin-manager 的 bundle-in-use 守卫。
  const rows = Array.isArray(patch) ? patch.flatMap((entry) => entry?.insert ?? []) : []
  const skinRow = rows.find((row) => row.id === 'capyclaw-skin-clean')
  if (!skinRow) fail('cordis.patch.yml 缺少 id: capyclaw-skin-clean 的 insert 行')
  if (skinRow.name !== SKIN.id) fail(`cordis.patch.yml 中该行的 name 应为 ${SKIN.id}`)
  if (rows.length !== 1) fail(`cordis.patch.yml 应只声明自己那一行，实际 ${rows.length} 行（公共行交给 @capyclaw/core）`)
  if (skinRow.config?.brand !== DEFAULTS.brand) fail('patch config.brand 与 src/brand.mjs 的 DEFAULTS 不一致')
  if (skinRow.config?.headline !== DEFAULTS.headline) fail('patch config.headline 与 src/brand.mjs 的 DEFAULTS 不一致')

  // ── 宿主半：必须走 foundation，且不得与浏览器半耦合 ─────────────────
  for (const marker of ['@capyclaw/foundation/abi', 'clientPanel', './brand.mjs']) {
    if (!index.includes(marker)) fail(`index.js 缺少关键实现：${marker}`)
  }
  if (/\bctx\./.test(index)) fail('index.js 不应直接访问 ctx（foundation 负责装配）')

  // ── 浏览器半：占位符已全部替换，且仍引用关键选择器 ──────────────────
  if (client.includes('__SKIN_')) fail('client.js 仍有未替换的构建占位符')
  const markers = [
    '__DSH_SKIN_CLEAN__',
    '_brandIdentity',
    '_fishHitbox',
    '_railMark',
    '_previewBadge',
    '--dsw-alias-brand-primary',
    "document.createElement('style')",
    'document.title',
    'MutationObserver',
    'data:image/svg+xml;charset=utf-8,',
    JSON.stringify(DEFAULTS.brand),
    JSON.stringify(DEFAULTS.headline),
  ]
  for (const marker of markers) {
    if (!client.includes(marker)) fail(`client.js 缺少关键实现：${marker}`)
  }

  // ── 文案 ────────────────────────────────────────────────────
  if (localeZh.meta?.title !== SKIN.title) fail('locale/zh.json meta.title 与 brand.mjs 不一致')
  if (localeEn.meta?.title !== SKIN.titleEn) fail('locale/en.json meta.title 与 brand.mjs 不一致')
  if (localeZh.meta?.description !== SKIN.description) fail('locale/zh.json meta.description 与 brand.mjs 不一致')
  if (localeEn.meta?.description !== SKIN.descriptionEn) fail('locale/en.json meta.description 与 brand.mjs 不一致')

  // ── 图标与 logo：真正的 SVG、有 viewBox、体积在 256 KiB 之内 ──────────
  for (const [name, content] of [['icon.svg', icon], ['logo.svg', logo]]) {
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > 256 * 1024) fail(`${name} 超过 256 KiB（${bytes} 字节）`)
    if (!content.trimStart().startsWith('<svg')) fail(`${name} 不是以 <svg 开头的 SVG`)
    if (!content.includes('viewBox=')) fail(`${name} 缺少 viewBox`)
  }
  /* logo 是要画的图：只剩背景色说明裁切或剥离出了错，界面会白块。 */
  if (!/<path[\s>]/.test(logo)) fail('logo.svg 不含任何 <path>，可能是空图形')
  /* logo 的背景是透明通道：画布本身不铺底色，底板只由界面决定。 */
  if (/<rect[\s>]/.test(logo)) fail('logo.svg 不应含 <rect>，logo 背景必须是透明通道')

  // ── 数据源自身 ───────────────────────────────────────────────
  for (const key of ['brand', 'headline']) {
    const value = DEFAULTS[key]
    if (typeof value !== 'string' || !value.trim()) fail(`DEFAULTS.${key} 必须是非空字符串`)
    if (value.length > LIMITS[key]) fail(`DEFAULTS.${key} 超过长度上限 ${LIMITS[key]}`)
  }
  for (const key of ['markFrom', 'markTo']) {
    if (!HEX_RE.test(STYLE[key])) fail(`STYLE.${key} 必须是 6 位 hex：${STYLE[key]}`)
  }
  if (!STYLE.font.trim()) fail('STYLE.font 不能为空')
}

/** 生成完整产物内容（相对路径 → 字符串）。 */
function generate() {
  const pkg = JSON.parse(readText('package.json'))
  const patch = parseYaml(readText('cordis.patch.yml'))
  const index = readText('index.js')
  const localeZh = JSON.parse(readText('locale/zh.json'))
  const localeEn = JSON.parse(readText('locale/en.json'))
  const icon = readText('icon.svg')
  const logo = readText('logo.svg')
  const client = renderClient(logoDataUri(logo))

  validate({ pkg, patch, index, client, localeZh, localeEn, icon, logo })

  const files = new Map()
  for (const relPath of COPY_FILES) files.set(relPath, readText(relPath))
  files.set('client/client.js', client)
  for (const relPath of TEST_FILES) files.set(relPath, fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8'))

  syntaxCheck(files)
  return files
}

/** 用 Node 解析器检查生成文件，避免把语法错误带进成品。 */
function syntaxCheck(files) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skc-build-'))
  try {
    for (const relPath of ['client/client.js', 'index.js']) {
      const tempFile = path.join(tempDir, path.basename(relPath).replace(/\.js$/, '.mjs'))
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
      console.error(`[skin-clean] 成品与源码不同步（${drift.length} 处）：`)
      for (const line of drift) console.error(`  - ${line}`)
      console.error('运行 npm run build 重新生成。')
      process.exit(1)
    }
    console.log(`[skin-clean] 成品与源码一致（${files.size} 个文件）`)
    return
  }

  writeOut(files)
  const total = [...files.values()].reduce((sum, content) => sum + Buffer.byteLength(content, 'utf8'), 0)
  console.log(`[skin-clean] 已生成 ${path.relative(REPO_ROOT, OUT_DIR)}`)
  for (const [relPath, content] of files) {
    console.log(`  ${relPath.padEnd(20)} ${String(Buffer.byteLength(content, 'utf8')).padStart(7)} B  ${sha256(content).slice(0, 12)}`)
  }
  console.log(`  共 ${files.size} 个文件，${(total / 1024).toFixed(1)} KiB`)
}

try {
  main()
} catch (error) {
  if (!error.isBuildFailure) throw error
  console.error(`[skin-clean] 构建失败：${error.message}`)
  process.exit(1)
}
