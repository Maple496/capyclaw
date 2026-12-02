/**
 * 把 mirror/projects/capyclaw-core/src 组装成可分发的 mirror/official/capyclaw-core。
 *
 *   node build/build.mjs           生成
 *   node build/build.mjs --check   只比对（防漂移）
 *
 * 组织原则：src 是唯一手写源，official 是纯生成物，不许手改。
 *
 * 例外：`dependencies` 里的组件区间是**派生值**，不跟 src 手写值走。
 * 组件版本由 layers 的发布节奏决定，手写区间必然漂（2026-11-26 就出现过
 * core 写 ^0.1.5 而 D 里组件已是 0.1.9，自检报 7 处不符）。生成时按「实际会随
 * core 一起发出去的版本」重写区间，`--check` 也按派生值比对，从结构上消除漂移。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT = path.resolve(HERE, '..')
const SRC = path.join(PROJECT, 'src')
const OUT = path.resolve(PROJECT, '..', '..', 'official', 'capyclaw-core')
const REPO = path.resolve(PROJECT, '..', '..', '..')

const CHECK = process.argv.includes('--check')

/** src → official 的拷贝清单。 */
const COPY_FILES = [
  'package.json',
  'index.js',
  'cordis.patch.yml',
  'icon.svg',
  'locale/zh.json',
  'locale/en.json',
  'README.md',
  'LICENSE',
]

/**
 * 随 core 一起发出去的组件 → 版本来源。
 * mirror/official 下的是实体化副本（sync-components 从 layers 同步），portal 不进 D，直接读 layers。
 */
const COMPONENT_SOURCES = [
  ['@capyclaw/foundation', path.join(OUT, '..', 'capyclaw-foundation', 'package.json')],
  ['@capyclaw/tool-host', path.join(OUT, '..', 'capyclaw-tool-host', 'package.json')],
  ['@capyclaw/service-host', path.join(OUT, '..', 'capyclaw-service-host', 'package.json')],
  ['@capyclaw/asset-service', path.join(OUT, '..', 'capyclaw-asset-service', 'package.json')],
  ['@capyclaw/service-broker', path.join(OUT, '..', 'capyclaw-service-broker', 'package.json')],
  ['@capyclaw/editor-host', path.join(OUT, '..', 'capyclaw-editor-host', 'package.json')],
  ['@capyclaw/portal', path.join(REPO, 'layers', 'l2-libraries', 'capyclaw-portal', 'package.json')],
]

/** 期望由 core 声明的行，顺序即 patch 里的顺序。 */
const EXPECTED_ROWS = [
  'capyclaw-foundation',
  'tool-host',
  'service-host',
  'asset-service',
  'service-broker',
  'editor-host',
  'capyclaw-core',
]

const fail = (message) => {
  console.error(`✗ ${message}`)
  process.exit(1)
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

function validate() {
  const pkg = readJson(path.join(SRC, 'package.json'))
  if (pkg.name !== '@capyclaw/core') fail(`package.json name 应为 @capyclaw/core，实为 ${pkg.name}`)
  if (pkg.type !== 'module') fail('package.json type 必须是 module')
  if (pkg.main !== './index.js') fail(`package.json main 应为 ./index.js，实为 ${pkg.main}`)
  if (pkg.private) fail('包不能是 private（要发布）')
  if (!pkg.publishConfig || pkg.publishConfig.access !== 'public') fail('缺少 publishConfig.access = public')
  if (pkg.dsh?.category !== 'service') fail(`dsh.category 应为 service，实为 ${pkg.dsh?.category}`)
  if (pkg.dsh?.platform !== 'both') fail(`dsh.platform 应为 both，实为 ${pkg.dsh?.platform}`)
  if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') fail('dsh.bundle.patch 应指向 ./cordis.patch.yml')
  if (!pkg.meta?.title) fail('缺少 meta.title')
  if (pkg.engines?.dsh !== '^0.2.0-rc.2') fail(`engines.dsh 应为 ^0.2.0-rc.2，实为 ${pkg.engines?.dsh}`)
  // 六个组件必须都在 dependencies 里：core 的 zip 要把它们的代码一起实体化，
  // 否则装上 core 只有行没有实现（name 解析不到）。
  for (const name of [
    '@capyclaw/foundation',
    '@capyclaw/tool-host',
    '@capyclaw/service-host',
    '@capyclaw/asset-service',
    '@capyclaw/service-broker',
    '@capyclaw/editor-host',
    // portal 不声明 row（纯库），但 service-broker 运行时动态 import 它来开窗。
    // 不写进 core 的依赖里，装上 core 就只有 broker 没有 portal，窗口能力静默失效。
    '@capyclaw/portal',
  ]) {
    if (!pkg.dependencies?.[name]) fail(`必须声明 ${name} 依赖`)
  }

  for (const rel of COPY_FILES) {
    if (!fs.existsSync(path.join(SRC, rel))) fail(`src 缺少 ${rel}`)
  }

  // patch：必须是一段 insert，行与 EXPECTED_ROWS 完全一致
  const patch = YAML.parse(fs.readFileSync(path.join(SRC, 'cordis.patch.yml'), 'utf8'))
  if (!Array.isArray(patch) || patch.length !== 1 || !patch[0]?.insert) {
    fail('cordis.patch.yml 必须是单个 insert 段')
  }
  const rows = patch[0].insert
  const ids = rows.map((row) => row.id)
  if (JSON.stringify(ids) !== JSON.stringify(EXPECTED_ROWS)) {
    fail(`patch 行不匹配：期望 ${EXPECTED_ROWS.join(' ')}，实为 ${ids.join(' ')}`)
  }
  const NAME_BY_ID = {
    'capyclaw-foundation': '@capyclaw/foundation',
    'tool-host': '@capyclaw/tool-host',
    'service-host': '@capyclaw/service-host',
    'asset-service': '@capyclaw/asset-service',
    'service-broker': '@capyclaw/service-broker',
    'editor-host': '@capyclaw/editor-host',
    'capyclaw-core': '@capyclaw/core',
  }
  for (const row of rows) {
    if (row.name !== NAME_BY_ID[row.id]) fail(`行 ${row.id} 的 name 应为 ${NAME_BY_ID[row.id]}，实为 ${row.name}`)
  }
  const broker = rows.find((row) => row.id === 'service-broker')
  if (broker?.config?.discover !== 'suites') fail('service-broker 行必须带 config.discover = suites')

  // index.js：导出面 + ROWS 与 patch 一致
  const code = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8')
  const markers = [
    "export const name = 'capyclaw-core'",
    'export const ROWS',
    'export function apply(ctx)',
    "ctx.provide('capyclawCore', service)",
  ]
  for (const marker of markers) {
    if (!code.includes(marker)) fail(`index.js 缺少标记：${marker}`)
  }
  const declared = [...code.matchAll(/'([a-z-]+)',$/gm)].map((m) => m[1])
  for (const id of EXPECTED_ROWS.slice(0, -1)) {
    if (!declared.includes(id)) fail(`index.js 的 ROWS 里缺少 ${id}`)
  }

  // locale：meta.title 必须与 package.json 一致
  const zh = readJson(path.join(SRC, 'locale/zh.json'))
  const en = readJson(path.join(SRC, 'locale/en.json'))
  if (zh.meta?.title !== pkg.meta.title) fail('locale/zh.json 的 meta.title 与 package.json 不一致')
  if (!en.meta?.title) fail('locale/en.json 缺少 meta.title')

  const icon = fs.readFileSync(path.join(SRC, 'icon.svg'), 'utf8')
  if (!icon.includes('<svg') || !/viewBox="0 0 24 24"/.test(icon)) fail('icon.svg 不是 24×24 的 svg')
}

function syntaxCheck() {
  for (const rel of ['index.js']) {
    execFileSync(process.execPath, ['--check', path.join(SRC, rel)], { stdio: 'inherit' })
  }
}

/** 生成期重写后的 package.json 文本：组件区间取实际版本，其余字段原样保留。 */
function resolvedPackageJsonText() {
  const pkg = readJson(path.join(SRC, 'package.json'))
  const deps = { ...(pkg.dependencies || {}) }
  const drift = []
  for (const [name, pkgFile] of COMPONENT_SOURCES) {
    const version = readJson(pkgFile).version
    const want = `^${version}`
    if (deps[name] && deps[name] !== want) drift.push(`${name}: ${deps[name]} → ${want}`)
    deps[name] = want
  }
  pkg.dependencies = deps
  return { text: `${JSON.stringify(pkg, null, 2)}\n`, drift }
}

function copy() {
  fs.mkdirSync(OUT, { recursive: true })
  const { text, drift } = resolvedPackageJsonText()
  if (drift.length) console.log(`  ~ 组件依赖区间按实际版本重写（手写值已过期）：\n    ${drift.join('\n    ')}`)
  for (const rel of COPY_FILES) {
    const to = path.join(OUT, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    if (rel === 'package.json') fs.writeFileSync(to, text)
    else fs.copyFileSync(path.join(SRC, rel), to)
  }
}

function drift() {
  const problems = []
  const { text } = resolvedPackageJsonText()
  for (const rel of COPY_FILES) {
    const from = path.join(SRC, rel)
    const to = path.join(OUT, rel)
    if (!fs.existsSync(to)) { problems.push(`缺少 ${rel}`); continue }
    const actual = fs.readFileSync(to)
    const expected = rel === 'package.json' ? Buffer.from(text) : fs.readFileSync(from)
    if (expected.compare(actual) !== 0) problems.push(`内容不同：${rel}`)
  }
  return problems
}

validate()
syntaxCheck()

if (CHECK) {
  if (!fs.existsSync(OUT)) fail(`official 目录不存在：${path.relative(process.cwd(), OUT)}`)
  const problems = drift()
  if (problems.length) fail(`成品与源码不一致：\n  ${problems.join('\n  ')}`)
  console.log('✓ capyclaw-core：成品与源码一致')
} else {
  copy()
  const size = COPY_FILES.reduce((sum, rel) => sum + fs.statSync(path.join(OUT, rel)).size, 0)
  console.log(`✓ capyclaw-core → ${path.relative(process.cwd(), OUT)}（${COPY_FILES.length} 个文件，${(size / 1024).toFixed(1)} KiB）`)
}
