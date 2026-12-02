// 把 6 个公共基础组件从 layers 同步成 D 类的成品。
// D 只放「大家共用的基础组件」：六个 provider + 一个把它们装齐的 @capyclaw/core。
// 组件自身仍带着「声明自己那一行」的 patch（单独安装也成立）；core 再声明一遍整组，
// 两处 id+name 完全一致，Loader 按 id 去重，只会挂一个实例。
//
// 两种模式：
//   node mirror/scripts/sync-components.mjs          同步（写盘）
//   node mirror/scripts/sync-components.mjs --check  只比对（不写盘，防「先写再检查」的假绿）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const SRC = path.join(ROOT, 'layers')
/** 组件目录名 → 所在层（迁移到 layers/<layer>/ 后组件不再平铺在 layers 根下）。 */
const COMPONENT_LAYERS = {
  'capyclaw-foundation': 'l0-foundation',
  'capyclaw-tool-host': 'l1-drivers',
  'capyclaw-service-host': 'l1-drivers',
  'capyclaw-asset-service': 'l1-drivers',
  'capyclaw-service-broker': 'l1-drivers',
  'capyclaw-editor-host': 'l1-drivers',
}
const OUT = path.join(ROOT, 'mirror', 'official')
const CHECK = process.argv.includes('--check')

/** 目录名 → npm 包名 */
const COMPONENTS = [
  ['capyclaw-foundation', '@capyclaw/foundation'],
  ['capyclaw-tool-host', '@capyclaw/tool-host'],
  ['capyclaw-service-host', '@capyclaw/service-host'],
  ['capyclaw-asset-service', '@capyclaw/asset-service'],
  ['capyclaw-service-broker', '@capyclaw/service-broker'],
  ['capyclaw-editor-host', '@capyclaw/editor-host'],
]

/** files 里可能带尾斜杠（目录）或通配（locale/*.json），统一展开成文件清单 */
function expand(dir, spec) {
  const full = path.join(dir, spec)
  if (!spec.includes('*')) {
    if (!fs.existsSync(full)) return []
    if (fs.statSync(full).isDirectory()) return listFiles(full, dir).sort()
    return [spec]
  }
  const [head, tail] = spec.split('*')
  const base = path.join(dir, head)
  if (!fs.existsSync(base)) return []
  return fs
    .readdirSync(base, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join('/'))
    .filter((rel) => rel.startsWith(head) && rel.endsWith(tail.replace(/^\//, '')))
}

/** 组件「应该长成什么样」：rel → bytes。同步与自检共用这一份口径。 */
function planComponent(dir, name) {
  const srcDir = path.join(SRC, COMPONENT_LAYERS[dir] || '', dir)
  const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'))
  if (pkg.name !== name) throw new Error(`${dir}: package.json 里是 ${pkg.name}，期望 ${name}`)

  const rels = new Set(['package.json'])
  for (const spec of pkg.files ?? ['README.md', 'cordis.patch.yml']) {
    for (const rel of expand(srcDir, spec)) rels.add(rel)
  }
  for (const rel of ['README.md', 'LICENSE']) {
    if (fs.existsSync(path.join(srcDir, rel))) rels.add(rel)
  }

  const files = new Map()
  for (const rel of rels) {
    const from = path.join(srcDir, rel)
    if (!fs.existsSync(from)) throw new Error(`${dir}: 缺文件 ${rel}`)
    files.set(rel, fs.readFileSync(from))
  }

  const patch = files.get('cordis.patch.yml')?.toString('utf8') ?? ''
  const rowName = new RegExp(`name:\\s*["']${name.replace(/[/@.]/g, (m) => '\\' + m)}["']`)
  if (!rowName.test(patch)) throw new Error(`${dir}: patch 里没有声明 ${name} 这一行`)

  return files
}

/** 目录下的全部文件（相对路径，POSIX 分隔符）。 */
function listFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) listFiles(full, base, out)
    else out.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return out
}

/** 比对 expected 与 target 目录，返回问题列表；不写盘。 */
function compare(target, expected) {
  if (!fs.existsSync(target)) return [`缺少目录 ${path.relative(ROOT, target)}`]
  const actual = new Set(listFiles(target))
  const problems = []
  for (const [rel, bytes] of expected) {
    if (!actual.has(rel)) { problems.push(`缺少 ${rel}`); continue }
    if (!bytes.equals(fs.readFileSync(path.join(target, rel)))) problems.push(`内容不同：${rel}`)
  }
  for (const rel of actual) {
    if (!expected.has(rel)) problems.push(`多余文件：${rel}`)
  }
  return problems
}

/** 递归写盘：files 是 rel → bytes。 */
function materialize(target, files) {
  fs.rmSync(target, { recursive: true, force: true })
  for (const [rel, bytes] of files) {
    const to = path.join(target, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.writeFileSync(to, bytes)
  }
}

/** 对全部组件做「C 源 vs D 成品」比对，返回 [{ dir, name, target, problems }]。给 --check 与测试共用。 */
export function checkComponents() {
  const results = []
  for (const [dir, name] of COMPONENTS) {
    const target = path.join(OUT, dir)
    results.push({ dir, name, target, problems: compare(target, planComponent(dir, name)) })
  }
  return results
}

function main() {
  const results = checkComponents()
  let count = 0

  for (const { dir, name, target, problems } of results) {
    if (CHECK) {
      if (problems.length) {
        console.error(`✗ ${name} 与 layers 不一致：`)
        for (const problem of problems) console.error(`    ${problem}`)
        continue
      }
      console.log(`✓ ${name}：D 成品与 C 源一致`)
    } else {
      const files = planComponent(dir, name)
      materialize(target, files)
      const size = [...files.values()].reduce((sum, bytes) => sum + bytes.length, 0)
      console.log(`✓ ${name} ${JSON.parse(files.get('package.json').toString('utf8')).version}`
        + ` → mirror/official/${dir}（${files.size} 个顶层条目，${(size / 1024).toFixed(1)} KiB）`)
    }
    count += 1
  }

  if (!CHECK) {
    console.log(`\n共 ${count} 个基础组件已同步。下一步：node mirror/scripts/release.mjs`)
    return
  }
  const drifted = results.filter((item) => item.problems.length).length
  if (drifted) {
    console.error(`\n✗ ${drifted} 个组件与 layers 不一致——先跑 npm run d:sync（或 mirror/scripts/sync-components.mjs）再提交`)
    process.exitCode = 1
    return
  }
  console.log(`\n✓ ${count} 个基础组件与 layers 一致`)
}

export { COMPONENTS, compare, listFiles, materialize, planComponent }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
