/**
 * D 集的交付自检。D 只装「大家共用的基础组件」：
 *   official/capyclaw-foundation, -tool-host, -service-host, -asset-service,
 *   -service-broker, -editor-host  →  六个 provider，各声明自己那一行；
 *   official/capyclaw-core         →  聚合包，声明六行 + 自己，装一次就齐。
 *
 * 检查项：
 *   1. mirror/official 的包集合正好是上面 7 个；
 *   2. 每个组件只声明自己那一行，且 name 正确；
 *   3. core 声明完整的六行 + 自己；
 *   4. 六行只允许在「组件自己」和 core 里出现，且两处 id+name 完全一致；
 *   5. 全仓其它插件（artifacts、layers/l4-shell）一律不得再声明这六行；
 *   6. 逐包过 tooling/tools/capyclaw-plugin-validator。
 *
 * 用法：node mirror/scripts/verify.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const D = path.resolve(HERE, '..')
const ROOT = path.resolve(D, '..')
const OFFICIAL = path.join(D, 'official')

const INFRA = {
  'capyclaw-foundation': '@capyclaw/foundation',
  'tool-host': '@capyclaw/tool-host',
  'service-host': '@capyclaw/service-host',
  'asset-service': '@capyclaw/asset-service',
  'service-broker': '@capyclaw/service-broker',
  'editor-host': '@capyclaw/editor-host',
}

/** 组件目录 → 所在层（迁移到 layers/<layer>/ 后组件不再平铺在 layers 根下） */
const COMPONENT_LAYERS = {
  'capyclaw-foundation': 'l0-foundation',
  'capyclaw-tool-host': 'l1-drivers',
  'capyclaw-service-host': 'l1-drivers',
  'capyclaw-asset-service': 'l1-drivers',
  'capyclaw-service-broker': 'l1-drivers',
  'capyclaw-editor-host': 'l1-drivers',
}

/** 组件目录 → 它负责的那一行 */
const COMPONENTS = {
  'capyclaw-foundation': 'capyclaw-foundation',
  'capyclaw-tool-host': 'tool-host',
  'capyclaw-service-host': 'service-host',
  'capyclaw-asset-service': 'asset-service',
  'capyclaw-service-broker': 'service-broker',
  'capyclaw-editor-host': 'editor-host',
}

const problems = []
const warn = []

function readPatch(dir) {
  const file = path.join(dir, 'cordis.patch.yml')
  if (!fs.existsSync(file)) return null
  const data = YAML.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(data)) throw new Error(`${file}: 顶层不是数组`)
  return data.flatMap((item) => (item && typeof item === 'object' && item.insert) ? item.insert : [])
}

const dirs = fs.readdirSync(OFFICIAL).filter((n) => fs.statSync(path.join(OFFICIAL, n)).isDirectory()).sort()

// ── 1. 包集合 ────────────────────────────────────────────────────────────
const expected = [...Object.keys(COMPONENTS), 'capyclaw-core'].sort()
if (JSON.stringify(dirs) !== JSON.stringify(expected)) {
  problems.push(`mirror/official 应正好是 ${expected.join(', ')}，实为 ${dirs.join(', ')}`)
}

// ── 2/3. 组件与 core 的行 ────────────────────────────────────────────────
const coreDir = path.join(OFFICIAL, 'capyclaw-core')
const coreRows = fs.existsSync(coreDir) ? (readPatch(coreDir) ?? []) : []
const coreInfra = coreRows.filter((row) => INFRA[row.id])
if (coreInfra.length !== 6) problems.push(`core 应声明 6 行公共基建，实际 ${coreInfra.length} 行`)
if (!coreRows.some((row) => row.id === 'capyclaw-core')) problems.push('core 没有声明自己那一行')

for (const [dirName, rowId] of Object.entries(COMPONENTS)) {
  const dir = path.join(OFFICIAL, dirName)
  if (!fs.existsSync(dir)) { problems.push(`缺少 mirror/official/${dirName}`); continue }
  const rows = readPatch(dir)
  if (!rows || rows.length !== 1) { problems.push(`${dirName}: 应声明且只声明自己那一行，实际 ${rows?.length ?? 0} 行`); continue }
  const [row] = rows
  if (row.id !== rowId) problems.push(`${dirName}: 行 id 应为 ${rowId}，实为 ${row.id}`)
  if (row.name !== INFRA[rowId]) problems.push(`${dirName}: 行 name 应为 ${INFRA[rowId]}，实为 ${row.name}`)
}

// ── 4. 组件与 core 的重复必须是同一条 ────────────────────────────────────
const byId = new Map()
for (const [dirName, rowId] of Object.entries(COMPONENTS)) {
  const rows = readPatch(path.join(OFFICIAL, dirName)) ?? []
  for (const row of rows) if (INFRA[row.id]) byId.set(row.id, { component: row, core: null })
}
for (const row of coreInfra) {
  const entry = byId.get(row.id)
  if (!entry) { problems.push(`core 声明的 ${row.id} 没有对应组件包`); continue }
  entry.core = row
}
for (const [id, entry] of byId) {
  if (!entry.core) { problems.push(`组件 ${id} 没被 core 声明`); continue }
  if (entry.component.name !== entry.core.name) problems.push(`行 ${id} 在组件与 core 里 name 不一致`)
  if (INFRA[id] !== entry.core.name) problems.push(`核心行 ${id} 的 name 不是 ${INFRA[id]}`)
}

// ── 5. 全仓其它插件不得声明这六行 ────────────────────────────────────────
function scanPluginDirs() {
  const roots = []
  const push = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      if (fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, 'package.json'))) roots.push(full)
    }
  }
  push(path.join(ROOT, 'layers', 'l4-shell'))
  push(path.join(ROOT, 'artifacts', 'plugin'))
  const projRoot = path.join(ROOT, 'layers', 'l3-suites')
  if (fs.existsSync(projRoot)) {
    for (const area of fs.readdirSync(projRoot)) push(path.join(projRoot, area, 'artifacts', 'plugin'))
  }
  return roots
}

let scanned = 0
for (const dir of scanPluginDirs()) {
  if (path.resolve(dir).startsWith(path.resolve(OFFICIAL))) continue
  const rows = readPatch(dir)
  if (!rows) continue
  scanned++
  const leaked = rows.filter((row) => INFRA[row.id])
  if (leaked.length) {
    problems.push(`${path.relative(ROOT, dir)} 仍声明公共基建行：${leaked.map((r) => r.id).join(', ')}（应由 @capyclaw/core 唯一声明）`)
  }
}

// ── 7. 组件产物必须与 layers 源逐字节一致 ────────────────────────────
// D 是「声明权唯一」，代码仍以 layers 为源。sync-components 复制一步不能悄悄漂移，
// 否则 D 发出去的 core 与 C 里被测过的组件就不是同一份代码。
function walkFiles(dir, base = dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, base))
    else out.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return out
}

const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

for (const dirName of Object.keys(COMPONENTS)) {
  const official = path.join(OFFICIAL, dirName)
  const source = path.join(ROOT, 'layers', COMPONENT_LAYERS[dirName] || '', dirName)
  if (!fs.existsSync(official) || !fs.existsSync(source)) continue
  const officialFiles = new Set(walkFiles(official))
  const srcFiles = new Set(walkFiles(source).filter((rel) => !rel.startsWith('node_modules/')))
  for (const rel of officialFiles) {
    const from = path.join(source, rel)
    if (!srcFiles.has(rel)) { problems.push(`${dirName}: D 里有 ${rel}，layers 里没有（来源不明）`); continue }
    if (sha(path.join(official, rel)) !== sha(from)) problems.push(`${dirName}: ${rel} 与 layers 不一致（先跑 node mirror/scripts/sync-components.mjs）`)
  }
  // 源里声明的 files 必须都在产物里（否则发出去的包缺件）
  const pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'))
  for (const spec of pkg.files ?? []) {
    if (spec.includes('*')) continue // 通配由上面整目录比对覆盖
    const rel = spec.replace(/\/$/, '')
    const prefix = rel + '/'
    const present = officialFiles.has(rel) || [...officialFiles].some((f) => f.startsWith(prefix))
    if (!present) problems.push(`${dirName}: 产物缺 files 声明的 ${spec}`)
  }
}

// ── 8. core 的依赖必须与 D 里组件的实际版本一致 ──────────────────────────
// 例外：纯库依赖（不声明 row、没有自己的 patch）。它们不是 D 的组件目录，
// 但 core 必须把它们写进 dependencies，否则 zip 里不会实体化，运行期 import 失败。
// 版本一律对着 layers 的源比，避免两边各写一个版本号。
const LIB_DEPS = new Map([['@capyclaw/portal', 'capyclaw-portal']])
if (fs.existsSync(coreDir)) {
  const corePkg = JSON.parse(fs.readFileSync(path.join(coreDir, 'package.json'), 'utf8'))
  const want = new Map(Object.entries(COMPONENTS).map(([dirName, rowId]) => [INFRA[rowId], dirName]))
  for (const [name, range] of Object.entries(corePkg.dependencies ?? {})) {
    if (LIB_DEPS.has(name)) {
      const libPkg = path.join(ROOT, 'layers', 'l2-libraries', LIB_DEPS.get(name), 'package.json')
      if (!fs.existsSync(libPkg)) { problems.push(`core 依赖 ${name}，但 layers 里找不到它的源`); continue }
      const expect = `^${JSON.parse(fs.readFileSync(libPkg, 'utf8')).version}`
      if (range !== expect) problems.push(`core 依赖 ${name} 写的是 ${range}，layers 里是 ${expect}`)
      continue
    }
    const dirName = want.get(name)
    if (!dirName) { problems.push(`core 多声明了依赖 ${name}（不在六个组件里）`); continue }
    const pkg = JSON.parse(fs.readFileSync(path.join(OFFICIAL, dirName, 'package.json'), 'utf8'))
    const expect = `^${pkg.version}`
    if (range !== expect) problems.push(`core 依赖 ${name} 写的是 ${range}，D 里组件版本是 ${pkg.version}（应为 ${expect}）`)
  }
  for (const name of want.keys()) {
    if (!(name in (corePkg.dependencies ?? {}))) problems.push(`core 没声明依赖 ${name}（zip 里就不会带这个组件）`)
  }
}

// ── 6. validator ─────────────────────────────────────────────────────────
const validator = path.join(ROOT, 'tooling', 'tools', 'capyclaw-plugin-validator', 'bin', 'cli.mjs')
if (fs.existsSync(validator)) {
  for (const name of dirs) {
    let out = ''
    try {
      out = execFileSync(process.execPath, [validator, path.join(OFFICIAL, name)], { encoding: 'utf8' })
    } catch (error) {
      out = String(error.stdout ?? error.message)
    }
    if (!out.includes('验证通过')) {
      const line = `${name} 未通过 validator：${out.split('\n').filter(Boolean).slice(-2).join(' | ')}`
      if (name === 'capyclaw-core') problems.push(line)
      else warn.push(line)
    }
  }
}

for (const line of warn) console.log(`  · ${line}`)
if (problems.length) {
  console.error(`\n✗ ${problems.length} 个问题：`)
  for (const line of problems) console.error(`  - ${line}`)
  process.exit(1)
}
console.log(`\n✓ D 集 ${dirs.length} 个包：六行只由组件自己与 core 声明；A/B 侧扫描 ${scanned} 个插件包，无越权声明`)
