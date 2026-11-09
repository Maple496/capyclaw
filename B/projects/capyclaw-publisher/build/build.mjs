#!/usr/bin/env node
/**
 * CapyClaw npm 发布器构建器：源码工程 → 可分发的 B 类独立插件包。
 *
 * 输入  B/projects/capyclaw-publisher/src/
 * 输出  B/official/capyclaw-publisher/   （解压即装 / dsh plugin add 可直接用）
 *
 * 做三件事：
 *   1. 把 src/ 下的清单、宿主半、浏览器半、文案、图标原样组装成成品；
 *   2. 构建期自检：JS 语法（node --check）、YAML 形状、清单一致性、文案与图标、
 *      编码体检（不允许出现 U+FFFD，防止编辑器把中文写坏还进成品）；
 *   3. 写成品目录；`--check` 只做第 1–2 步并与现有成品逐文件比对（CI 防漂移）。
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

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(PROJECT_ROOT, '..', '..', '..')
const OUT_DIR = path.join(REPO_ROOT, 'B', 'official', 'capyclaw-publisher')
const CHECK_ONLY = process.argv.includes('--check')

const PACKAGE_NAME = '@capyclaw/publisher'
const ROUTE_PREFIX = '/publisher-drop'

/** 原样拷贝的文件（相对 src/）。 */
const COPY_FILES = [
  'package.json',
  'plugin.mjs',
  'server/archive.mjs',
  'server/drop.mjs',
  'server/impl.mjs',
  'server/relay.mjs',
  'server/routes.mjs',
  'server/tools.mjs',
  'client/client.js',
  'cordis.patch.yml',
  'locale/zh.json',
  'locale/en.json',
  'icon.svg',
  'README.md',
]

/** 成品必须随包分发的文件（package.json files 白名单要能覆盖它们）。 */
const REQUIRED_FILES = [
  'plugin.mjs',
  'server/routes.mjs',
  'server/drop.mjs',
  'server/archive.mjs',
  'client/client.js',
  'cordis.patch.yml',
  'locale/zh.json',
  'locale/en.json',
  'icon.svg',
  'README.md',
]

/** 宿主半必须命中的关键实现（改了架构就同步改这里，避免成品悄悄退化）。 */
const PLUGIN_MARKERS = [
  '@capyclaw/foundation/abi',
  'createPlugin',
  'rawPlugin',
  'webServer',
  'registerWithDsh',
  './server/routes.mjs',
]

/** 浏览器半必须命中的关键实现。 */
const CLIENT_MARKERS = [
  '__ModuleLoader__',
  `'${PACKAGE_NAME}'`,
  ROUTE_PREFIX,
  'publisher-drop',
  '--dsw-alias-',
]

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

/** 构建期校验：清单、patch、宿主半、浏览器半、文案、图标。 */
function validate({ pkg, patch, plugin, client, localeZh, localeEn, icon }) {
  // ── package.json ─────────────────────────────────────────────
  if (pkg.name !== PACKAGE_NAME) fail(`package.json name 应为 ${PACKAGE_NAME}，实际 ${pkg.name}`)
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? '')) fail(`package.json version 不是合法版本号：${pkg.version}`)
  if (pkg.type !== 'module') fail('package.json type 必须是 module')
  if (pkg.main !== './plugin.mjs') fail('package.json main 必须是 ./plugin.mjs')
  for (const sub of ['.', './client', './icon', './locale/*.json', './package.json']) {
    if (!pkg.exports?.[sub]) fail(`package.json exports 缺少 "${sub}"`)
  }
  if (pkg.exports['.'] !== './plugin.mjs') fail('package.json exports["."] 应指向 ./plugin.mjs')
  if (pkg.exports['./client'] !== './client/client.js') fail('package.json exports["./client"] 应指向 ./client/client.js')
  if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') fail('package.json dsh.bundle.patch 指向错误')
  if (pkg.dsh?.client?.platform !== 'web') fail('package.json dsh.client.platform 必须是 web')
  if (pkg.dsh?.client?.immediately !== true) fail('package.json dsh.client.immediately 必须是 true')
  if (pkg.dsh?.category !== 'tool') fail('package.json dsh.category 必须是 tool')
  if (pkg.dsh?.platform !== 'both') fail('package.json dsh.platform 必须是 both')
  if (!pkg.dsh?.requires?.capabilities?.['os.tools']) fail('package.json 缺少 dsh.requires.capabilities["os.tools"]')
  if (pkg.private === true) fail('分发包不能是 private: true')
  if (!pkg.engines?.dsh) fail('package.json 缺少 engines.dsh（发布闸要求）')
  if (!pkg.engines?.node) fail('package.json 缺少 engines.node')
  if (!pkg.publishConfig?.access) fail('package.json 缺少 publishConfig.access')
  if (pkg.scripts?.test) fail('分发包不要带 scripts.test（测试在源码工程里跑，成品里没有 test/）')
  if (!pkg.meta?.title || !pkg.meta?.description) fail('package.json 缺少 meta.title / meta.description')
  for (const file of REQUIRED_FILES) {
    if (!declares(pkg, file)) fail(`package.json files 缺少 ${file}`)
  }

  // ── 挂载 patch ───────────────────────────────────────────────
  // 公共行（foundation 的 os 内核、tool-host 的工具面）自 2026-11-08 起只由
  // @capyclaw/core 声明；本包只声明自己那一行。
  const rows = Array.isArray(patch) ? patch.flatMap((entry) => entry?.insert ?? []) : []
  const publisherRow = rows.find((row) => row.name === PACKAGE_NAME)
  if (!publisherRow) fail(`cordis.patch.yml 缺少 name: ${PACKAGE_NAME} 的 insert 行`)
  if (rows.length !== 1) fail(`cordis.patch.yml 应只声明自己那一行，实际 ${rows.length} 条（公共行交给 @capyclaw/core）`)

  // ── 宿主半 ──────────────────────────────────────────────────
  for (const marker of PLUGIN_MARKERS) {
    if (!plugin.includes(marker)) fail(`plugin.mjs 缺少关键实现：${marker}`)
  }
  if (!/inject:\s*\[[^\]]*'webServer'/.test(plugin)) fail("plugin.mjs 的 inject 里没有 'webServer'（拖拽路由挂不上去）")

  // ── 浏览器半 ────────────────────────────────────────────────
  for (const marker of CLIENT_MARKERS) {
    if (!client.includes(marker)) fail(`client.js 缺少关键实现：${marker}`)
  }
  if (client.includes('__PUBLISHER_')) fail('client.js 仍有未替换的构建占位符')

  // ── 文案 ────────────────────────────────────────────────────
  if (localeZh.meta?.title !== pkg.meta.title) {
    fail(`locale/zh.json meta.title 应等于 package.json meta.title（${pkg.meta.title}）`)
  }
  for (const [name, locale] of [['zh', localeZh], ['en', localeEn]]) {
    if (!locale.meta?.title) fail(`locale/${name}.json 缺少 meta.title`)
    if (!locale.meta?.description) fail(`locale/${name}.json 缺少 meta.description`)
  }

  // ── 图标：真正的 SVG、有 viewBox、体积在插件管理器的 256 KiB 限制内 ──
  const bytes = Buffer.byteLength(icon, 'utf8')
  if (bytes > 256 * 1024) fail(`icon.svg 超过 256 KiB（${bytes} 字节）`)
  if (!icon.trimStart().startsWith('<svg')) fail('icon.svg 不是以 <svg 开头的 SVG')
  if (!icon.includes('viewBox=')) fail('icon.svg 缺少 viewBox')
}

/** 用 Node 解析器检查每个源文件，避免把语法错误带进成品。 */
function syntaxCheck(files) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-build-'))
  try {
    for (const [relPath, content] of files) {
      if (!/\.(mjs|js)$/.test(relPath)) continue
      const tempFile = path.join(tempDir, relPath.replace(/\//g, '__'))
      fs.writeFileSync(tempFile, content)
      /* stdio 用 inherit 而不是 pipe：受限沙箱里 pipe 会以 EPERM 失败。 */
      try {
        execFileSync(process.execPath, ['--check', tempFile], { stdio: 'inherit' })
      } catch {
        fail(`${relPath} 语法检查失败`)
      }
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

/** 编码体检：U+FFFD 意味着某次编辑把 UTF-8 写坏了，绝不能进成品。 */
function encodingCheck(files) {
  for (const [relPath, content] of files) {
    if (content.includes('\uFFFD')) fail(`${relPath} 含 U+FFFD 替换字符（文件已被写坏，请整份重写）`)
  }
}

/** 生成完整产物内容（相对路径 → 字符串）。 */
function generate() {
  const pkg = JSON.parse(readText('package.json'))
  const patch = parseYaml(readText('cordis.patch.yml'))
  const plugin = readText('plugin.mjs')
  const client = readText('client/client.js')
  const localeZh = JSON.parse(readText('locale/zh.json'))
  const localeEn = JSON.parse(readText('locale/en.json'))
  const icon = readText('icon.svg')

  validate({ pkg, patch, plugin, client, localeZh, localeEn, icon })

  const files = new Map()
  for (const relPath of COPY_FILES) files.set(relPath, readText(relPath))

  syntaxCheck(files)
  encodingCheck(files)
  return files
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
      console.error(`[publisher] 成品与源码不同步（${drift.length} 处）：`)
      for (const line of drift) console.error(`  - ${line}`)
      console.error('运行 npm run build 重新生成。')
      process.exit(1)
    }
    console.log(`[publisher] 成品与源码一致（${files.size} 个文件）`)
    return
  }

  writeOut(files)
  const total = [...files.values()].reduce((sum, content) => sum + Buffer.byteLength(content, 'utf8'), 0)
  console.log(`[publisher] 已生成 ${path.relative(REPO_ROOT, OUT_DIR)}`)
  for (const [relPath, content] of files) {
    console.log(`  ${relPath.padEnd(22)} ${String(Buffer.byteLength(content, 'utf8')).padStart(7)} B  ${sha256(content).slice(0, 12)}`)
  }
  console.log(`  共 ${files.size} 个文件，${(total / 1024).toFixed(1)} KiB`)
  console.log('  分发 zip: npm run release-plugin -- capyclaw-publisher')
}

try {
  main()
} catch (error) {
  if (!error.isBuildFailure) throw error
  console.error(`[publisher] 构建失败：${error.message}`)
  process.exit(1)
}
